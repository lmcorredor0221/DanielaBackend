-- IA03b3: retire legacy provider-key columns only after encrypted envelopes
-- are current and no SQL consumer still reads the old fields. Operational
-- databases require an explicit, session-scoped release gate.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  value_predicate text;
  plaintext_rows bigint := 0;
  legacy_consumer boolean := false;
BEGIN
  IF current_database() !~* '(test|disposable|isolated)'
     AND current_setting('app.mt_ai_plaintext_drop_enabled', true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION USING ERRCODE='55000', MESSAGE='IA03B3_OPERATIONAL_DROP_REQUIRES_EXPLICIT_GATE';
  END IF;

  IF to_regclass(format('%I.%I', app_schema, 'tenant_ai_configs')) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='55000', MESSAGE='IA03B3_TENANT_AI_CONFIGS_MISSING';
  END IF;
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;

  -- Replace both privileged maintenance capabilities before the consumer guard.
  -- The rotation reader now returns encrypted envelopes only; the writer updates
  -- ciphertext only and remains tenant-scoped, audited and compare-and-swap safe.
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
      SELECT id,tenant_id,config_version,deepseek_api_key_enc,openai_api_key_enc,gemini_api_key_enc
        INTO r FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_CONFIGURED','tenantId',p_tenant_id,'version',0); END IF;
      fields:=jsonb_build_object(
        'deepseek',jsonb_build_object('encrypted',r.deepseek_api_key_enc),
        'openai',jsonb_build_object('encrypted',r.openai_api_key_enc),
        'gemini',jsonb_build_object('encrypted',r.gemini_api_key_enc)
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
        openai_api_key_enc=CASE WHEN p_ciphertexts ? 'openai_api_key_enc' THEN p_ciphertexts->>'openai_api_key_enc' ELSE openai_api_key_enc END,
        gemini_api_key_enc=CASE WHEN p_ciphertexts ? 'gemini_api_key_enc' THEN p_ciphertexts->>'gemini_api_key_enc' ELSE gemini_api_key_enc END,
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

  SELECT string_agg(format('NULLIF(BTRIM(%I),'''') IS NOT NULL', column_name), ' OR ')
    INTO value_predicate
    FROM information_schema.columns
   WHERE table_schema=app_schema AND table_name='tenant_ai_configs'
     AND column_name IN ('deepseek_api_key','openai_api_key','gemini_api_key');
  IF value_predicate IS NOT NULL THEN
    EXECUTE format('SELECT count(*) FROM %I.tenant_ai_configs WHERE %s', app_schema, value_predicate)
      INTO plaintext_rows;
  END IF;
  IF plaintext_rows>0 THEN
    RAISE EXCEPTION USING ERRCODE='55000', MESSAGE='IA03B3_PLAINTEXT_CREDENTIALS_REMAIN';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname IN (app_schema,control_schema)
       AND p.prosrc ~* '(^|[^[:alnum:]_])(deepseek_api_key|openai_api_key|gemini_api_key)([^[:alnum:]_]|$)'
    UNION ALL
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname IN (app_schema,control_schema) AND c.relkind IN ('v','m')
       AND pg_get_viewdef(c.oid,true) ~* '(^|[^[:alnum:]_])(deepseek_api_key|openai_api_key|gemini_api_key)([^[:alnum:]_]|$)'
  ) INTO legacy_consumer;
  IF legacy_consumer THEN
    RAISE EXCEPTION USING ERRCODE='55000', MESSAGE='IA03B3_LEGACY_CREDENTIAL_CONSUMER_REMAINS';
  END IF;

  EXECUTE format('ALTER TABLE %I.tenant_ai_configs DROP COLUMN IF EXISTS deepseek_api_key, DROP COLUMN IF EXISTS openai_api_key, DROP COLUMN IF EXISTS gemini_api_key', app_schema);
END $$;
