-- AP-05-01: audited tenant lifecycle transitions and atomic session revocation.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'AP-05 requires AP-03 platform capability roles';
  END IF;

  ALTER TABLE tenants ADD COLUMN IF NOT EXISTS archived_from_status VARCHAR(16);
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.tenants',app_schema)::regclass AND conname='tenants_archived_from_status_check'
  ) THEN
    ALTER TABLE tenants ADD CONSTRAINT tenants_archived_from_status_check
      CHECK (archived_from_status IS NULL OR archived_from_status IN ('PROVISIONING','ACTIVE','PILOT','SUSPENDED')) NOT VALID;
    ALTER TABLE tenants VALIDATE CONSTRAINT tenants_archived_from_status_check;
  END IF;

  EXECUTE format('GRANT UPDATE (status,archived_from_status,updated_at,control_version) ON %I.tenants TO platform_provisioner',app_schema);
  EXECUTE format('GRANT SELECT,UPDATE (revoked) ON %I.auth_sessions TO platform_provisioner',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_provisioner_session_revoke ON %I.auth_sessions',app_schema);
  EXECUTE format('CREATE POLICY platform_provisioner_session_revoke ON %I.auth_sessions FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))',app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_change_tenant_status(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_target_status text,p_reason text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE current_status text; next_status text; prior_status text; current_version integer; updated_version integer;
      tenant_exists boolean; refreshed jsonb; audit_action text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_target_status NOT IN ('ACTIVE','SUSPENDED','ARCHIVED','RESTORE') OR length(trim(COALESCE(p_reason,'')))<3 OR length(p_reason)>500 THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_TENANT_STATUS_REQUEST';
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT status,archived_from_status,control_version INTO current_status,prior_status,current_version
        FROM %2$I.tenants WHERE id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF current_version<>p_expected_version THEN
        RETURN jsonb_build_object('status','VERSION_CONFLICT','controlVersion',current_version);
      END IF;

      IF p_target_status='RESTORE' THEN
        IF current_status<>'ARCHIVED' OR prior_status IS NULL THEN RETURN jsonb_build_object('status','INVALID_TRANSITION'); END IF;
        next_status:=prior_status;
      ELSIF p_target_status='ARCHIVED' THEN
        IF current_status='ARCHIVED' THEN RETURN jsonb_build_object('status','INVALID_TRANSITION'); END IF;
        next_status:='ARCHIVED';
      ELSE
        next_status:=p_target_status;
        IF NOT ((current_status='ACTIVE' AND next_status='SUSPENDED') OR
                (current_status='SUSPENDED' AND next_status='ACTIVE') OR
                (current_status='PILOT' AND next_status IN ('ACTIVE','SUSPENDED'))) THEN
          RETURN jsonb_build_object('status','INVALID_TRANSITION');
        END IF;
      END IF;

      UPDATE %2$I.tenants SET status=next_status,
        archived_from_status=CASE WHEN next_status='ARCHIVED' THEN current_status WHEN current_status='ARCHIVED' THEN NULL ELSE archived_from_status END,
        updated_at=p_now,control_version=control_version+1
      WHERE id=p_tenant_id RETURNING control_version INTO updated_version;

      IF next_status IN ('SUSPENDED','ARCHIVED') THEN
        UPDATE %2$I.auth_sessions SET revoked=TRUE WHERE tenant_id=p_tenant_id AND revoked=FALSE;
      END IF;

      audit_action:=CASE WHEN next_status='SUSPENDED' THEN 'TENANT_SUSPENDED'
        WHEN next_status='ARCHIVED' THEN 'TENANT_ARCHIVED'
        WHEN current_status='ARCHIVED' THEN 'TENANT_RESTORED'
        WHEN next_status='ACTIVE' THEN 'TENANT_REACTIVATED' ELSE 'TENANT_STATUS_CHANGED' END;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':lifecycle:'||txid_current()::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',audit_action,
        p_tenant_id,'tenant',p_tenant_id,'SUCCESS',md5(p_tenant_id||':lifecycle-correlation:'||txid_current()::text),
        jsonb_build_object('from',current_status,'to',next_status,'reason',trim(p_reason),'controlVersion',updated_version),p_now);
      SELECT %1$I.platform_tenant_catalog(p_tenant_id,NULL,NULL,1,0)->0 INTO refreshed;
      RETURN jsonb_build_object('status','UPDATED','tenant',refreshed);
    END $body$;
  $fn$,control_schema,app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_change_tenant_status(text,text,integer,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_change_tenant_status(text,text,integer,text,text,bigint) FROM PUBLIC',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_change_tenant_status(text,text,integer,text,text,bigint) TO platform_rw',control_schema);
END $$;
