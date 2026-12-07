-- IA03b1: private, auditable credential inventory and resumable rotation.
-- The executor is a separate NOINHERIT login with no direct table or capability
-- privileges. It must SET ROLE to the NOLOGIN capability after the CLI validates
-- a live global platform-admin session.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  maintenance_oid oid;
  executor_oid oid;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF to_regclass(format('%I.tenant_ai_configs', app_schema)) IS NULL OR
     to_regclass(format('%I.tenants', app_schema)) IS NULL OR
     to_regclass(format('%I.principals', control_schema)) IS NULL OR
     to_regclass(format('%I.audit_events', control_schema)) IS NULL THEN
    RAISE EXCEPTION 'IA03b1 required tenant/platform relations are missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') THEN
    RAISE EXCEPTION 'IA03b1 requires existing capability/runtime roles';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_ai_maintenance') THEN
    CREATE ROLE platform_ai_maintenance NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_ai_maintenance_executor') THEN
    CREATE ROLE platform_ai_maintenance_executor LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  SELECT oid INTO maintenance_oid FROM pg_roles WHERE rolname='platform_ai_maintenance';
  SELECT oid INTO executor_oid FROM pg_roles WHERE rolname='platform_ai_maintenance_executor';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid=maintenance_oid AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolinherit)) THEN
    RAISE EXCEPTION 'IA03b1 maintenance capability role has unsafe attributes';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid=executor_oid AND (NOT rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolinherit)) THEN
    RAISE EXCEPTION 'IA03b1 executor role has unsafe attributes';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.member=executor_oid AND m.roleid<>maintenance_oid
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.roleid=maintenance_oid AND m.member IN (
      (SELECT oid FROM pg_roles WHERE rolname='app_rw'),
      (SELECT oid FROM pg_roles WHERE rolname='platform_rw'),
      (SELECT oid FROM pg_roles WHERE rolname='platform_provisioner')
    )
  ) THEN
    RAISE EXCEPTION 'IA03b1 maintenance role has an unexpected membership';
  END IF;
  GRANT platform_ai_maintenance TO platform_ai_maintenance_executor;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_ai_maintenance', control_schema);
  EXECUTE format('REVOKE ALL ON TABLE %I.tenant_ai_configs FROM PUBLIC,platform_ai_maintenance,platform_ai_maintenance_executor', app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_read_tenant_ai_credentials_for_rotation(
      p_actor_id text,p_tenant_id text,p_reason text
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record; fields jsonb;
    BEGIN
      IF p_reason IS NULL OR length(btrim(p_reason))<3 OR length(p_reason)>200 THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_ROTATION_REASON';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE' AND role='platform_admin') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','NOT_FOUND','tenantId',p_tenant_id);
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_CONFIGURED','tenantId',p_tenant_id,'version',0); END IF;
      fields:=jsonb_build_object(
        'deepseek',jsonb_build_object('encrypted',r.deepseek_api_key_enc,'plaintext',r.deepseek_api_key),
        'openai',jsonb_build_object('encrypted',r.openai_api_key_enc,'plaintext',r.openai_api_key),
        'gemini',jsonb_build_object('encrypted',r.gemini_api_key_enc,'plaintext',r.gemini_api_key)
      );
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,reason,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(random()::text||clock_timestamp()::text||p_tenant_id||':read:'||r.config_version),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AI_CREDENTIAL_ROTATION_READ',p_tenant_id,'tenant_ai_config',r.id,'SUCCESS',btrim(p_reason),
        'rotate-read-'||md5(p_tenant_id||':'||r.config_version::text||':'||clock_timestamp()::text),
        jsonb_build_object('version',r.config_version,'secretValuesRecorded',false),floor(extract(epoch FROM clock_timestamp())*1000)::bigint);
      RETURN jsonb_build_object('status','OK','tenantId',r.tenant_id,'configVersion',r.config_version,'credentials',fields);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_rotate_tenant_ai_credentials(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_ciphertexts jsonb,p_reason text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record; next_version integer; fields jsonb;
    BEGIN
      IF p_reason IS NULL OR length(btrim(p_reason))<3 OR length(p_reason)>200 THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_ROTATION_REASON';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE' AND role='platform_admin') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_expected_version<0 OR p_ciphertexts IS NULL OR jsonb_typeof(p_ciphertexts)<>'object' OR p_ciphertexts='{}'::jsonb OR
         p_ciphertexts-ARRAY['deepseek_api_key_enc','openai_api_key_enc','gemini_api_key_enc']<>'{}'::jsonb OR
         EXISTS (SELECT 1 FROM jsonb_each(p_ciphertexts) e WHERE jsonb_typeof(e.value)<>'string' OR
           (e.value#>>'{}') !~ '^aiv2:[A-Za-z0-9._-]{1,64}:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]+$') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_ROTATION_CIPHERTEXTS';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_CONFIGURED','version',0); END IF;
      IF r.config_version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.config_version); END IF;
      next_version:=r.config_version+1;
      fields:=coalesce((SELECT jsonb_agg(key ORDER BY key) FROM jsonb_object_keys(p_ciphertexts) key),'[]'::jsonb);
      UPDATE %2$I.tenant_ai_configs SET
        deepseek_api_key_enc=CASE WHEN p_ciphertexts ? 'deepseek_api_key_enc' THEN p_ciphertexts->>'deepseek_api_key_enc' ELSE deepseek_api_key_enc END,
        deepseek_api_key=CASE WHEN p_ciphertexts ? 'deepseek_api_key_enc' THEN NULL ELSE deepseek_api_key END,
        openai_api_key_enc=CASE WHEN p_ciphertexts ? 'openai_api_key_enc' THEN p_ciphertexts->>'openai_api_key_enc' ELSE openai_api_key_enc END,
        openai_api_key=CASE WHEN p_ciphertexts ? 'openai_api_key_enc' THEN NULL ELSE openai_api_key END,
        gemini_api_key_enc=CASE WHEN p_ciphertexts ? 'gemini_api_key_enc' THEN p_ciphertexts->>'gemini_api_key_enc' ELSE gemini_api_key_enc END,
        gemini_api_key=CASE WHEN p_ciphertexts ? 'gemini_api_key_enc' THEN NULL ELSE gemini_api_key END,
        config_version=next_version,updated_by_platform_id=p_actor_id,updated_at=p_now
      WHERE tenant_id=p_tenant_id;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,reason,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(random()::text||clock_timestamp()::text||p_tenant_id||':rotate:'||next_version),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AI_CREDENTIALS_ROTATED',p_tenant_id,'tenant_ai_config',r.id,'SUCCESS',btrim(p_reason),
        'rotate-write-'||md5(p_tenant_id||':'||next_version::text||':'||clock_timestamp()::text),
        jsonb_build_object('previousVersion',r.config_version,'version',next_version,'fields',fields,'format','aiv2','secretValuesRecorded',false),p_now);
      RETURN jsonb_build_object('status','ROTATED','version',next_version,'fields',fields);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_read_tenant_ai_credentials_for_rotation(text,text,text) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_rotate_tenant_ai_credentials(text,text,integer,jsonb,text,bigint) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_read_tenant_ai_credentials_for_rotation(text,text,text) FROM PUBLIC,app_rw,platform_rw,platform_provisioner,platform_ai_maintenance_executor', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_rotate_tenant_ai_credentials(text,text,integer,jsonb,text,bigint) FROM PUBLIC,app_rw,platform_rw,platform_provisioner,platform_ai_maintenance_executor', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_read_tenant_ai_credentials_for_rotation(text,text,text) TO platform_ai_maintenance', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_rotate_tenant_ai_credentials(text,text,integer,jsonb,text,bigint) TO platform_ai_maintenance', control_schema);
END $$;
