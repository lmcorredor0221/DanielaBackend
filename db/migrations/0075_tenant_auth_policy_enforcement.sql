-- AP-09-03: institutional authentication policy is enforced by every auth path.
-- The platform control schema remains private; app_rw gets one scoped read function.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') THEN
    RAISE EXCEPTION 'AP-09-03 requires platform_provisioner and app_rw';
  END IF;

  ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS auth_method varchar(16) NOT NULL DEFAULT 'LEGACY';
  ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS auth_policy_version integer NOT NULL DEFAULT 1;
  ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS auth_provider_id varchar(64);
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_sessions',app_schema)::regclass AND conname='auth_sessions_auth_method_check') THEN
    ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check
      CHECK (auth_method IN ('LOCAL','OIDC','DEMO','LEGACY')) NOT VALID;
    ALTER TABLE auth_sessions VALIDATE CONSTRAINT auth_sessions_auth_method_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_sessions',app_schema)::regclass AND conname='auth_sessions_auth_policy_version_check') THEN
    ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_auth_policy_version_check CHECK (auth_policy_version > 0) NOT VALID;
    ALTER TABLE auth_sessions VALIDATE CONSTRAINT auth_sessions_auth_policy_version_check;
  END IF;

  -- Existing sessions are classified by the stored authentication provider.
  -- Previously created users defaulted to LOCAL; known OIDC providers are marked OIDC.
  EXECUTE format($backfill$
    UPDATE %1$I.auth_sessions s
       SET auth_method=CASE WHEN lower(coalesce(u.provider,'')) IN ('oidc','microsoft','google','saml') THEN 'OIDC' ELSE 'LOCAL' END,
           auth_policy_version=coalesce(p.version,1),
           auth_provider_id=CASE WHEN lower(coalesce(u.provider,'')) IN ('oidc','microsoft','google','saml') THEN p.provider_id ELSE NULL END
      FROM %1$I.users u
      LEFT JOIN %2$I.tenant_auth_policies p ON p.tenant_id=u.tenant_id
     WHERE s.tenant_id=u.tenant_id AND s.user_id=u.id AND s.auth_method='LEGACY'
  $backfill$,app_schema,control_schema);

  -- A configured but unvalidated provider is not evidence that OIDC is usable.
  -- Keep those tenants on their safe local baseline until a platform operator validates it.
  EXECUTE format($normalize$
    UPDATE %1$I.tenant_auth_policies p
       SET mode='LOCAL',provider_id=NULL,version=version+1
     WHERE mode<>'LOCAL' AND NOT EXISTS (
       SELECT 1 FROM %2$I.auth_providers ap
        WHERE ap.tenant_id=p.tenant_id AND ap.id=p.provider_id AND upper(ap.type)='OIDC'
          AND ap.enabled=TRUE AND ap.validation_status='VALID' AND coalesce(ap.client_secret_encrypted,'')<>''
     )
  $normalize$,control_schema,app_schema);

  -- The application sees only its own current policy. FOR SHARE serializes login,
  -- refresh and callbacks against a platform policy update/revocation transaction.
  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.app_tenant_auth_policy()
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog,%2$I,%1$I AS $body$
    DECLARE tenant_key text; r record;
    BEGIN
      tenant_key:=nullif(current_setting('app.tenant_id',true),'');
      IF tenant_key IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='TENANT_CONTEXT_REQUIRED'; END IF;
      SELECT tenant_id,mode,provider_id,version,updated_at INTO r
        FROM %2$I.tenant_auth_policies WHERE tenant_id=tenant_key FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      RETURN jsonb_build_object('status','OK','tenantId',r.tenant_id,'mode',r.mode,
        'providerId',r.provider_id,'version',r.version,'updatedAt',r.updated_at);
    END $body$
  $function$,app_schema,control_schema);
  EXECUTE format('ALTER FUNCTION %I.app_tenant_auth_policy() OWNER TO platform_provisioner',app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.app_tenant_auth_policy() FROM PUBLIC,platform_rw',app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.app_tenant_auth_policy() TO app_rw',app_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw,platform_provisioner',control_schema);
  EXECUTE format('GRANT SELECT,UPDATE (revoked) ON %I.auth_sessions TO platform_provisioner',app_schema);

  -- Replace the prior setter so a policy revision and revocation of sessions
  -- incompatible with it commit atomically with the platform audit event.
  EXECUTE format($update$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_auth_policy(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_mode text,p_provider_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE r record; next_version integer; revoked_count integer:=0;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_mode NOT IN ('LOCAL','LOCAL_AND_OIDC','OIDC') OR
         (p_mode='LOCAL' AND p_provider_id IS NOT NULL) OR (p_mode<>'LOCAL' AND p_provider_id IS NULL) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_POLICY';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF r.version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.version); END IF;
      IF p_mode<>'LOCAL' AND NOT EXISTS (
        SELECT 1 FROM %2$I.auth_providers ap WHERE ap.tenant_id=p_tenant_id AND ap.id=p_provider_id
          AND upper(ap.type)='OIDC' AND ap.enabled=TRUE AND ap.validation_status='VALID'
          AND coalesce(ap.client_secret_encrypted,'')<>''
      ) THEN RETURN jsonb_build_object('status','PROVIDER_NOT_VALIDATED'); END IF;

      -- OIDC-only would remove the local recovery path. Require a current, successful
      -- OIDC admin session against this provider and policy revision before allowing it.
      IF p_mode='OIDC' AND NOT EXISTS (
        SELECT 1 FROM %2$I.auth_sessions s JOIN %2$I.users u ON u.tenant_id=s.tenant_id AND u.id=s.user_id
         WHERE s.tenant_id=p_tenant_id AND s.auth_method='OIDC' AND s.auth_provider_id=p_provider_id
           AND s.auth_policy_version=r.version AND s.revoked=FALSE AND s.expires_at>p_now
           AND u.status='ACTIVE' AND lower(u.role)='admin'
      ) THEN RETURN jsonb_build_object('status','OIDC_ADMIN_LOGIN_REQUIRED','version',r.version); END IF;

      next_version:=r.version+1;
      UPDATE %1$I.tenant_auth_policies SET mode=p_mode,provider_id=p_provider_id,version=next_version,
        updated_by_platform_id=p_actor_id,updated_at=p_now WHERE tenant_id=p_tenant_id;

      UPDATE %2$I.auth_sessions s SET revoked=TRUE
       WHERE s.tenant_id=p_tenant_id AND s.revoked=FALSE AND NOT (
         (p_mode='LOCAL' AND s.auth_method IN ('LOCAL','DEMO')) OR
         (p_mode='LOCAL_AND_OIDC' AND (s.auth_method IN ('LOCAL','DEMO') OR
           (s.auth_method='OIDC' AND (s.auth_provider_id IS NULL OR s.auth_provider_id=p_provider_id)))) OR
         (p_mode='OIDC' AND s.auth_method='OIDC' AND s.auth_provider_id=p_provider_id)
       );
      GET DIAGNOSTICS revoked_count=ROW_COUNT;

      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':auth-policy:'||next_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AUTH_POLICY_UPDATED',p_tenant_id,'tenant_auth_policy',p_tenant_id,'SUCCESS',
        'auth-policy-'||md5(p_tenant_id||':'||next_version::text),
        jsonb_build_object('version',next_version,'mode',p_mode,'providerId',p_provider_id,'revokedSessions',revoked_count),p_now);
      RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'version',next_version,'mode',p_mode,
        'providerId',p_provider_id,'updatedAt',p_now,'revokedSessions',revoked_count);
    END $body$
  $update$,control_schema,app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) FROM PUBLIC,app_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) TO platform_rw',control_schema);
END $$;
