-- AP-04: console global uses small capability functions; runtime keeps no table DML/SELECT.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'AP-04 requires the AP-03 platform capability roles';
  END IF;

  -- Cross-tenant read policies apply only while executing SECURITY DEFINER functions
  -- owned by the non-login provisioner. platform_rw is not a member of that role.
  EXECUTE format('DROP POLICY IF EXISTS platform_provisioner_catalog_read ON %I.tenants', app_schema);
  EXECUTE format('CREATE POLICY platform_provisioner_catalog_read ON %I.tenants FOR SELECT TO platform_provisioner USING (true)', app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_provisioner_user_summary_read ON %I.users', app_schema);
  EXECUTE format('CREATE POLICY platform_provisioner_user_summary_read ON %I.users FOR SELECT TO platform_provisioner USING (true)', app_schema);
  EXECUTE format('GRANT SELECT ON %I.tenants,%I.users TO platform_provisioner', app_schema, app_schema);
  EXECUTE format('GRANT UPDATE (name,domain,branding,regional,updated_at,control_version) ON %I.tenants TO platform_provisioner', app_schema);
  EXECUTE format('GRANT SELECT ON %I.admin_invitations,%I.audit_events TO platform_provisioner', control_schema, control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenant_catalog(
      p_tenant_id text DEFAULT NULL, p_status text DEFAULT NULL, p_search text DEFAULT NULL,
      p_limit integer DEFAULT 50, p_offset integer DEFAULT 0
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE result jsonb;
    BEGIN
      IF p_limit < 1 OR p_limit > 100 OR p_offset < 0 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_PAGE'; END IF;
      IF p_status IS NOT NULL AND p_status NOT IN ('PROVISIONING','ACTIVE','PILOT','SUSPENDED','ARCHIVED') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_TENANT_STATUS';
      END IF;
      IF p_search IS NOT NULL AND length(p_search) > 100 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_SEARCH'; END IF;
      SELECT COALESCE(jsonb_agg(item ORDER BY created_at DESC, id), '[]'::jsonb) INTO result
      FROM (
        SELECT t.created_at, t.id,
          jsonb_build_object(
            'id',t.id,'slug',t.slug,'name',t.name,'domain',t.domain,'status',t.status,
            'dataProtectionMode',t.data_protection_mode,'zeroDataRetention',t.zero_data_retention,
            'branding',t.branding,'regional',t.regional,'controlVersion',t.control_version,
            'createdAt',t.created_at,'updatedAt',t.updated_at,
            'initialAdmin',CASE WHEN a.id IS NULL THEN NULL ELSE jsonb_build_object('id',a.id,'login',a.email,'name',a.name,'status',a.status) END,
            'invitationStatus',inv.status,'invitationExpiresAt',inv.expires_at
          ) AS item
        FROM %2$I.tenants t
        LEFT JOIN LATERAL (
          SELECT u.id,u.email,u.name,u.status FROM %2$I.users u
          WHERE u.tenant_id=t.id AND u.role='admin'
          ORDER BY u.created_at ASC,u.id ASC LIMIT 1
        ) a ON true
        LEFT JOIN LATERAL (
          SELECT i.status,i.expires_at FROM %1$I.admin_invitations i
          WHERE i.tenant_id=t.id AND i.purpose='INITIAL_ADMIN'
          ORDER BY i.created_at DESC,i.version DESC LIMIT 1
        ) inv ON true
        WHERE (p_tenant_id IS NULL OR t.id=p_tenant_id)
          AND (p_status IS NULL OR t.status=p_status)
          AND (p_search IS NULL OR t.name ILIKE '%%'||p_search||'%%' OR t.slug ILIKE '%%'||p_search||'%%')
        ORDER BY t.created_at DESC,t.id LIMIT p_limit OFFSET p_offset
      ) listed;
      RETURN COALESCE(result,'[]'::jsonb);
    END $body$;
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenant_activity(p_tenant_id text DEFAULT NULL,p_limit integer DEFAULT 50)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE result jsonb;
    BEGIN
      IF p_limit < 1 OR p_limit > 100 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_PAGE'; END IF;
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',a.id,'actorId',a.actor_id,'tenantId',a.target_tenant_id,'action',a.action,
        'entity',a.entity,'entityId',a.entity_id,'outcome',a.outcome,'reason',a.reason,
        'correlationId',a.correlation_id,'createdAt',a.created_at
      ) ORDER BY a.created_at DESC,a.id DESC),'[]'::jsonb) INTO result
      FROM (
        SELECT id,actor_id,target_tenant_id,action,entity,entity_id,outcome,reason,correlation_id,created_at
        FROM %1$I.audit_events
        WHERE (p_tenant_id IS NULL OR target_tenant_id=p_tenant_id)
          AND action IN ('TENANT_PROVISION_INITIAL_ADMIN','TENANT_ADMIN_LOCAL_LINK_ISSUED','INITIAL_ADMIN_ACTIVATED','TENANT_CONFIGURATION_UPDATED')
        ORDER BY created_at DESC,id DESC LIMIT p_limit
      ) a;
      RETURN COALESCE(result,'[]'::jsonb);
    END $body$;
  $fn$, control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_configuration(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_config jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE updated_tenant record; tenant_exists boolean; tenant_json jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %2$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      UPDATE %2$I.tenants t SET
        name=p_config->>'name',domain=p_config->>'domain',
        branding=jsonb_set(jsonb_set(COALESCE(t.branding,'{}'::jsonb),'{color}',p_config->'branding'->'color',true),'{tagline}',p_config->'branding'->'tagline',true),
        regional=jsonb_set(jsonb_set(COALESCE(t.regional,'{}'::jsonb),'{locale}',p_config->'regional'->'locale',true),'{timezone}',p_config->'regional'->'timezone',true),
        updated_at=p_now,control_version=t.control_version+1
      WHERE t.id=p_tenant_id AND t.control_version=p_expected_version
      RETURNING t.id,t.slug,t.name,t.domain,t.status,t.control_version,t.updated_at INTO updated_tenant;
      IF NOT FOUND THEN
        SELECT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) INTO tenant_exists;
        IF NOT tenant_exists THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
        RETURN jsonb_build_object('status','VERSION_CONFLICT');
      END IF;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':configuration:'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_CONFIGURATION_UPDATED',p_tenant_id,'tenant',p_tenant_id,'SUCCESS','tenant-config-'||p_tenant_id||'-'||p_now::text,
        jsonb_build_object('version',updated_tenant.control_version,'fields',jsonb_build_array('name','domain','branding','regional')),p_now);
      SELECT result->0 INTO tenant_json FROM (SELECT %1$I.platform_tenant_catalog(p_tenant_id,NULL,NULL,1,0) AS result) refreshed;
      RETURN jsonb_build_object('status','UPDATED','tenant',tenant_json);
    END $body$;
  $fn$, control_schema, app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_tenant_catalog(text,text,text,integer,integer) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_tenant_activity(text,integer) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_configuration(text,text,integer,jsonb,bigint) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenant_catalog(text,text,text,integer,integer) FROM PUBLIC', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenant_activity(text,integer) FROM PUBLIC', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_configuration(text,text,integer,jsonb,bigint) FROM PUBLIC', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenant_catalog(text,text,text,integer,integer) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenant_activity(text,integer) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_configuration(text,text,integer,jsonb,bigint) TO platform_rw', control_schema);
END $$;
