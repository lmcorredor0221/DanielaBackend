-- AP-04 corrective follow-up. Keep 0066 immutable after its disposable application.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_configuration(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_config jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE updated_tenant record; tenant_exists boolean; tenant_json jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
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
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_configuration(text,text,integer,jsonb,bigint) OWNER TO platform_provisioner', control_schema);
END $$;
