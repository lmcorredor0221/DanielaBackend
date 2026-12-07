-- AP-09-01: persistencia global y versionada para configuración LLM y acceso tenant.
-- El runtime global solo recibe EXECUTE sobre capacidades SECURITY DEFINER;
-- app_rw conserva el canal institucional hasta el corte controlado de AP-09-05.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  migration_role text := current_user;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'AP-09-01 requiere los roles de capacidad AP-03';
  END IF;

  EXECUTE format('ALTER TABLE %I.tenant_ai_configs ADD COLUMN IF NOT EXISTS config_version integer NOT NULL DEFAULT 1', app_schema);
  EXECUTE format('ALTER TABLE %I.tenant_ai_configs ADD COLUMN IF NOT EXISTS updated_by_platform_id varchar(64)', app_schema);
  EXECUTE format('ALTER TABLE %I.auth_providers ADD COLUMN IF NOT EXISTS config_version integer NOT NULL DEFAULT 1', app_schema);
  EXECUTE format('ALTER TABLE %I.auth_providers ADD COLUMN IF NOT EXISTS updated_by_platform_id varchar(64)', app_schema);
  EXECUTE format('ALTER TABLE %I.auth_providers ADD COLUMN IF NOT EXISTS validation_status varchar(16) NOT NULL DEFAULT ''NOT_VALIDATED''', app_schema);
  EXECUTE format('ALTER TABLE %I.auth_providers ADD COLUMN IF NOT EXISTS validated_at bigint', app_schema);

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=app_schema AND t.relname='tenant_ai_configs' AND c.conname='tenant_ai_configs_platform_version_check') THEN
    EXECUTE format('ALTER TABLE %I.tenant_ai_configs ADD CONSTRAINT tenant_ai_configs_platform_version_check CHECK (config_version > 0)', app_schema);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=app_schema AND t.relname='auth_providers' AND c.conname='auth_providers_platform_version_check') THEN
    EXECUTE format('ALTER TABLE %I.auth_providers ADD CONSTRAINT auth_providers_platform_version_check CHECK (config_version > 0)', app_schema);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=app_schema AND t.relname='auth_providers' AND c.conname='auth_providers_validation_status_check') THEN
    EXECUTE format('ALTER TABLE %I.auth_providers ADD CONSTRAINT auth_providers_validation_status_check CHECK (validation_status IN (''NOT_VALIDATED'',''VALID'',''INVALID'',''UNKNOWN''))', app_schema);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=app_schema AND t.relname='tenant_ai_configs' AND c.conname='tenant_ai_configs_platform_actor_fk') THEN
    EXECUTE format('ALTER TABLE %I.tenant_ai_configs ADD CONSTRAINT tenant_ai_configs_platform_actor_fk FOREIGN KEY (updated_by_platform_id) REFERENCES %I.principals(id) ON DELETE RESTRICT', app_schema, control_schema);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=app_schema AND t.relname='auth_providers' AND c.conname='auth_providers_platform_actor_fk') THEN
    EXECUTE format('ALTER TABLE %I.auth_providers ADD CONSTRAINT auth_providers_platform_actor_fk FOREIGN KEY (updated_by_platform_id) REFERENCES %I.principals(id) ON DELETE RESTRICT', app_schema, control_schema);
  END IF;

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.tenant_auth_policies (
      tenant_id varchar(64) PRIMARY KEY REFERENCES %2$I.tenants(id) ON DELETE CASCADE,
      mode varchar(24) NOT NULL CHECK (mode IN ('LOCAL','LOCAL_AND_OIDC','OIDC')),
      provider_id varchar(64),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      updated_by_platform_id varchar(64) REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      updated_at bigint NOT NULL,
      CONSTRAINT tenant_auth_policy_provider_fk FOREIGN KEY (tenant_id,provider_id)
        REFERENCES %2$I.auth_providers(tenant_id,id) ON DELETE RESTRICT,
      CONSTRAINT tenant_auth_policy_mode_provider_check CHECK
        ((mode='LOCAL' AND provider_id IS NULL) OR (mode IN ('LOCAL_AND_OIDC','OIDC') AND provider_id IS NOT NULL))
    )
  $ddl$, control_schema, app_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS tenant_auth_policy_provider_idx ON %I.tenant_auth_policies(tenant_id,provider_id)', control_schema);

  -- La política se precarga sin cambiar el login actual: proveedores OIDC habilitados
  -- quedan registrados como elección existente; la política solo entra en runtime en AP-09-05.
  EXECUTE format($backfill$
    INSERT INTO %1$I.tenant_auth_policies(tenant_id,mode,provider_id,version,updated_at)
    SELECT t.id, CASE WHEN p.id IS NULL THEN 'LOCAL' ELSE 'LOCAL_AND_OIDC' END,p.id,1,t.updated_at
    FROM %2$I.tenants t
    LEFT JOIN LATERAL (
      SELECT ap.id FROM %2$I.auth_providers ap
      WHERE ap.tenant_id=t.id AND ap.enabled=TRUE AND upper(ap.type)='OIDC'
      ORDER BY ap.created_at,ap.id LIMIT 1
    ) p ON TRUE
    ON CONFLICT (tenant_id) DO NOTHING
  $backfill$, control_schema, app_schema);

  EXECUTE format('ALTER TABLE %I.tenant_auth_policies ENABLE ROW LEVEL SECURITY', control_schema);
  EXECUTE format('ALTER TABLE %I.tenant_auth_policies FORCE ROW LEVEL SECURITY', control_schema);
  EXECUTE format('DROP POLICY IF EXISTS tenant_settings_platform_scope ON %I.tenant_auth_policies', control_schema);
  EXECUTE format('CREATE POLICY tenant_settings_platform_scope ON %I.tenant_auth_policies FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_settings_scoped ON %I.tenant_ai_configs', app_schema);
  EXECUTE format('CREATE POLICY platform_settings_scoped ON %I.tenant_ai_configs FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_settings_scoped ON %I.auth_providers', app_schema);
  EXECUTE format('CREATE POLICY platform_settings_scoped ON %I.auth_providers FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', app_schema);

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner,platform_rw', app_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner,platform_rw', control_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I.tenant_ai_configs,%I.auth_providers TO platform_provisioner', app_schema, app_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I.tenant_auth_policies TO platform_provisioner', control_schema);
  EXECUTE format('GRANT SELECT ON %I.tenants TO platform_provisioner', app_schema);
  EXECUTE format('GRANT INSERT ON %I.audit_events TO platform_provisioner', control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_seed_tenant_auth_policy()
    RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    BEGIN
      PERFORM set_config('app.tenant_id',NEW.id,true);
      PERFORM set_config('app.current_tenant_id',NEW.id,true);
      INSERT INTO %1$I.tenant_auth_policies(tenant_id,mode,provider_id,version,updated_at)
        VALUES(NEW.id,'LOCAL',NULL,1,NEW.updated_at) ON CONFLICT (tenant_id) DO NOTHING;
      RETURN NEW;
    END $body$
  $fn$, control_schema, app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_seed_tenant_auth_policy() OWNER TO platform_provisioner', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_seed_tenant_auth_policy() FROM PUBLIC,platform_rw,app_rw', control_schema);
  EXECUTE format('DROP TRIGGER IF EXISTS platform_seed_tenant_auth_policy ON %I.tenants', app_schema);
  EXECUTE format('CREATE TRIGGER platform_seed_tenant_auth_policy AFTER INSERT ON %I.tenants FOR EACH ROW EXECUTE FUNCTION %I.platform_seed_tenant_auth_policy()', app_schema, control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_read_tenant_ai_config(p_actor_id text,p_tenant_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_CONFIGURED','tenantId',p_tenant_id,'version',0); END IF;
      RETURN jsonb_build_object('tenantId',r.tenant_id,'version',r.config_version,'configured',true,'activeProvider',r.active_provider,
        'providers',jsonb_build_object(
          'deepseek',jsonb_build_object('model',r.deepseek_model,'credentialConfigured',coalesce(r.deepseek_api_key_enc,'')<>''),
          'openai',jsonb_build_object('model',r.openai_model,'credentialConfigured',coalesce(r.openai_api_key_enc,'')<>''),
          'gemini',jsonb_build_object('model',r.gemini_model,'credentialConfigured',coalesce(r.gemini_api_key_enc,'')<>'')),
        'temperature',r.temperature,'maxOutputTokens',r.max_output_tokens,'forcePromptCache',r.force_prompt_cache,
        'quotas',jsonb_build_object('monthlyTokenLimit',r.monthly_token_limit,'monthlyBudgetUsd',r.monthly_budget_usd,
          'dailyTokensPerUser',r.daily_tokens_per_user,'tokensPerMinute',r.tokens_per_minute,
          'purposeQuotaLimits',r.purpose_quota_limits,'alertThresholdPct',r.alert_threshold_pct),'updatedAt',r.updated_at);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_ai_config(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_config_id text,p_patch jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record; next_version integer; fields jsonb; patch_keys text[];
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_expected_version<0 OR p_patch IS NULL OR jsonb_typeof(p_patch)<>'object' OR p_patch='{}'::jsonb THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_TENANT_AI_PATCH'; END IF;
      IF p_patch - ARRAY['active_provider','deepseek_model','openai_model','gemini_model','deepseek_api_key_enc','openai_api_key_enc','gemini_api_key_enc','temperature','max_output_tokens','force_prompt_cache','monthly_token_limit','monthly_budget_usd','daily_tokens_per_user','tokens_per_minute','purpose_quota_limits','alert_threshold_pct'] <> '{}'::jsonb THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='UNKNOWN_TENANT_AI_FIELD'; END IF;
      IF p_patch ? 'active_provider' AND coalesce(p_patch->>'active_provider','') NOT IN ('deepseek','openai','gemini') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_PROVIDER'; END IF;
      IF p_patch ? 'temperature' AND ((p_patch->>'temperature')::numeric<0 OR (p_patch->>'temperature')::numeric>2) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_TEMPERATURE'; END IF;
      IF p_patch ? 'max_output_tokens' AND ((p_patch->>'max_output_tokens')::integer<1 OR (p_patch->>'max_output_tokens')::integer>1000000) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_OUTPUT_LIMIT'; END IF;
      IF p_patch ? 'monthly_budget_usd' AND ((p_patch->>'monthly_budget_usd')::numeric<0 OR (p_patch->>'monthly_budget_usd')::numeric>99999999.99) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_BUDGET'; END IF;
      IF p_patch ? 'tokens_per_minute' AND ((p_patch->>'tokens_per_minute')::bigint<0 OR (p_patch->>'tokens_per_minute')::bigint>2147483647) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_RATE_LIMIT'; END IF;
      IF p_patch ? 'alert_threshold_pct' AND ((p_patch->>'alert_threshold_pct')::integer<1 OR (p_patch->>'alert_threshold_pct')::integer>100) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_ALERT_THRESHOLD'; END IF;
      IF p_patch ? 'purpose_quota_limits' AND jsonb_typeof(p_patch->'purpose_quota_limits')<>'object' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_PURPOSE_QUOTAS'; END IF;
      IF p_patch ? 'purpose_quota_limits' AND EXISTS (
        SELECT 1 FROM jsonb_each(p_patch->'purpose_quota_limits') purpose
        WHERE purpose.key NOT IN ('TUTOR_OPEN','WORKSHOP_EVALUATION','AUTHORING','TEACHER_TESTING','OTHER')
          OR jsonb_typeof(purpose.value)<>'object'
          OR purpose.value-ARRAY['monthlyTokenLimit','monthlyBudgetUsd','dailyTokensPerUser']<>'{}'::jsonb
          OR EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(purpose.value)='object' THEN purpose.value ELSE '{}'::jsonb END) limit_field
            WHERE jsonb_typeof(limit_field.value)<>'number' OR (limit_field.value#>>'{}')::numeric<=0
              OR (limit_field.key IN ('monthlyTokenLimit','dailyTokensPerUser') AND (limit_field.value#>>'{}')::numeric<>trunc((limit_field.value#>>'{}')::numeric))
              OR (limit_field.key='monthlyBudgetUsd' AND (limit_field.value#>>'{}')::numeric>99999999.99)
              OR (limit_field.key IN ('monthlyTokenLimit','dailyTokensPerUser') AND (limit_field.value#>>'{}')::numeric>9007199254740991))
      ) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AI_PURPOSE_QUOTAS'; END IF;
      IF (p_patch ? 'deepseek_api_key_enc' AND p_patch->>'deepseek_api_key_enc' IS NOT NULL AND p_patch->>'deepseek_api_key_enc' !~ '^v[0-9]+:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*$') OR
         (p_patch ? 'openai_api_key_enc' AND p_patch->>'openai_api_key_enc' IS NOT NULL AND p_patch->>'openai_api_key_enc' !~ '^v[0-9]+:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*$') OR
         (p_patch ? 'gemini_api_key_enc' AND p_patch->>'gemini_api_key_enc' IS NOT NULL AND p_patch->>'gemini_api_key_enc' !~ '^v[0-9]+:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*$') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AI_SECRET_MUST_BE_ENCRYPTED'; END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id FOR UPDATE;
      IF FOUND THEN
        IF r.config_version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.config_version); END IF;
        next_version:=r.config_version+1;
        UPDATE %2$I.tenant_ai_configs SET
          active_provider=coalesce(p_patch->>'active_provider',active_provider),
          deepseek_model=coalesce(p_patch->>'deepseek_model',deepseek_model),openai_model=coalesce(p_patch->>'openai_model',openai_model),gemini_model=coalesce(p_patch->>'gemini_model',gemini_model),
          deepseek_api_key_enc=CASE WHEN p_patch ? 'deepseek_api_key_enc' THEN p_patch->>'deepseek_api_key_enc' ELSE deepseek_api_key_enc END,
          openai_api_key_enc=CASE WHEN p_patch ? 'openai_api_key_enc' THEN p_patch->>'openai_api_key_enc' ELSE openai_api_key_enc END,
          gemini_api_key_enc=CASE WHEN p_patch ? 'gemini_api_key_enc' THEN p_patch->>'gemini_api_key_enc' ELSE gemini_api_key_enc END,
          temperature=coalesce((p_patch->>'temperature')::numeric,temperature),max_output_tokens=coalesce((p_patch->>'max_output_tokens')::integer,max_output_tokens),
          force_prompt_cache=coalesce((p_patch->>'force_prompt_cache')::boolean,force_prompt_cache),
          monthly_token_limit=coalesce((p_patch->>'monthly_token_limit')::bigint,monthly_token_limit),monthly_budget_usd=coalesce((p_patch->>'monthly_budget_usd')::numeric,monthly_budget_usd),
          daily_tokens_per_user=coalesce((p_patch->>'daily_tokens_per_user')::bigint,daily_tokens_per_user),tokens_per_minute=coalesce((p_patch->>'tokens_per_minute')::integer,tokens_per_minute),
          purpose_quota_limits=coalesce(p_patch->'purpose_quota_limits',purpose_quota_limits),alert_threshold_pct=coalesce((p_patch->>'alert_threshold_pct')::integer,alert_threshold_pct),
          config_version=next_version,updated_at=p_now,updated_by_platform_id=p_actor_id
        WHERE tenant_id=p_tenant_id RETURNING * INTO r;
      ELSE
        IF p_expected_version<>0 THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',0); END IF;
        next_version:=1;
        INSERT INTO %2$I.tenant_ai_configs(id,tenant_id,active_provider,deepseek_model,openai_model,gemini_model,
          deepseek_api_key_enc,openai_api_key_enc,gemini_api_key_enc,temperature,max_output_tokens,force_prompt_cache,
          monthly_token_limit,monthly_budget_usd,daily_tokens_per_user,tokens_per_minute,purpose_quota_limits,alert_threshold_pct,
          config_version,updated_at,updated_by_platform_id)
        VALUES(p_config_id,p_tenant_id,coalesce(p_patch->>'active_provider','deepseek'),coalesce(p_patch->>'deepseek_model','deepseek-chat'),
          coalesce(p_patch->>'openai_model','gpt-4o-mini'),coalesce(p_patch->>'gemini_model','gemini-1.5-flash'),
          p_patch->>'deepseek_api_key_enc',p_patch->>'openai_api_key_enc',p_patch->>'gemini_api_key_enc',
          coalesce((p_patch->>'temperature')::numeric,0.3),coalesce((p_patch->>'max_output_tokens')::integer,400),coalesce((p_patch->>'force_prompt_cache')::boolean,true),
          coalesce((p_patch->>'monthly_token_limit')::bigint,5000000),coalesce((p_patch->>'monthly_budget_usd')::numeric,100),
          coalesce((p_patch->>'daily_tokens_per_user')::bigint,100000),coalesce((p_patch->>'tokens_per_minute')::integer,50000),
          coalesce(p_patch->'purpose_quota_limits','{}'::jsonb),coalesce((p_patch->>'alert_threshold_pct')::integer,80),next_version,p_now,p_actor_id)
        RETURNING * INTO r;
      END IF;
      SELECT coalesce(jsonb_agg(k ORDER BY k),'[]'::jsonb) INTO fields FROM jsonb_object_keys(p_patch) AS keys(k);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':ai:'||next_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AI_CONFIGURATION_UPDATED',p_tenant_id,'tenant_ai_config',r.id,'SUCCESS','ai-'||md5(p_tenant_id||':'||next_version::text),
        jsonb_build_object('version',next_version,'fields',fields,'secretValuesRecorded',false),p_now);
      RETURN %1$I.platform_read_tenant_ai_config(p_actor_id,p_tenant_id);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_read_tenant_auth_settings(p_actor_id text,p_tenant_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE policy_row record; providers jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO policy_row FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id;
      SELECT coalesce(jsonb_agg(jsonb_build_object('tenantId',ap.tenant_id,'id',ap.id,'version',ap.config_version,'name',ap.name,
        'type','OIDC','clientId',ap.client_id,'issuer',ap.issuer_url,'domainRestriction',coalesce(ap.domain_restriction,''),
        'defaultRole',ap.default_role,'enabled',ap.enabled,'credentialConfigured',coalesce(ap.client_secret_encrypted,'')<>'',
        'validationStatus',ap.validation_status,'updatedAt',ap.updated_at) ORDER BY ap.created_at,ap.id),'[]'::jsonb)
        INTO providers FROM %2$I.auth_providers ap WHERE ap.tenant_id=p_tenant_id AND upper(ap.type)='OIDC';
      RETURN jsonb_build_object('status','OK','policy',jsonb_build_object('tenantId',policy_row.tenant_id,'version',policy_row.version,
        'mode',policy_row.mode,'providerId',policy_row.provider_id,'updatedAt',policy_row.updated_at),'providers',providers);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_upsert_tenant_auth_provider(
      p_actor_id text,p_tenant_id text,p_provider_id text,p_expected_version integer,p_provider jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record; next_version integer; action text; secret_value text; fields jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_expected_version<0 OR jsonb_typeof(p_provider)<>'object' OR p_provider - ARRAY['name','client_id','issuer_url','domain_restriction','default_role','enabled','secret_action','secret_encrypted'] <> '{}'::jsonb THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_PROVIDER_PATCH'; END IF;
      IF p_provider->>'name' IS NULL OR p_provider->>'client_id' IS NULL OR p_provider->>'issuer_url' IS NULL OR coalesce(p_provider->>'default_role','') NOT IN ('estudiante','docente') OR coalesce(jsonb_typeof(p_provider->'enabled'),'')<>'boolean' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_PROVIDER_FIELDS'; END IF;
      IF NOT ((p_provider->>'issuer_url') ~ '^https://[^[:space:]]+$' OR (p_provider->>'issuer_url') ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/[^[:space:]]*)?$') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_PROVIDER_ISSUER'; END IF;
      action:=p_provider->>'secret_action';
      IF coalesce(action,'') NOT IN ('preserve','replace','clear') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_SECRET_ACTION'; END IF;
      secret_value:=p_provider->>'secret_encrypted';
      IF action='replace' AND (secret_value IS NULL OR secret_value !~ '^v[0-9]+:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*$') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AUTH_SECRET_MUST_BE_ENCRYPTED'; END IF;
      IF action<>'replace' AND p_provider ? 'secret_encrypted' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='UNEXPECTED_AUTH_SECRET'; END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %2$I.auth_providers WHERE tenant_id=p_tenant_id AND id=p_provider_id FOR UPDATE;
      IF FOUND THEN
        IF upper(r.type)<>'OIDC' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AUTH_PROVIDER_TYPE_IMMUTABLE'; END IF;
        IF r.config_version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.config_version); END IF;
        next_version:=r.config_version+1;
        UPDATE %2$I.auth_providers SET name=p_provider->>'name',enabled=(p_provider->>'enabled')::boolean,connected=FALSE,
          client_id=p_provider->>'client_id',client_secret_encrypted=CASE action WHEN 'replace' THEN secret_value WHEN 'clear' THEN NULL ELSE client_secret_encrypted END,
          issuer_url=p_provider->>'issuer_url',domain_restriction=nullif(p_provider->>'domain_restriction',''),default_role=p_provider->>'default_role',
          config_version=next_version,updated_by_platform_id=p_actor_id,updated_at=p_now,validation_status='NOT_VALIDATED',validated_at=NULL
        WHERE tenant_id=p_tenant_id AND id=p_provider_id RETURNING * INTO r;
      ELSE
        IF p_expected_version<>0 THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',0); END IF;
        IF action='preserve' THEN secret_value:=NULL; ELSIF action='clear' THEN secret_value:=NULL; END IF;
        next_version:=1;
        INSERT INTO %2$I.auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,issuer_url,domain_restriction,default_role,
          created_at,updated_at,config_version,updated_by_platform_id,validation_status,validated_at)
        VALUES(p_provider_id,p_tenant_id,p_provider->>'name','OIDC',(p_provider->>'enabled')::boolean,FALSE,p_provider->>'client_id',secret_value,
          p_provider->>'issuer_url',nullif(p_provider->>'domain_restriction',''),p_provider->>'default_role',p_now,p_now,next_version,p_actor_id,'NOT_VALIDATED',NULL)
        RETURNING * INTO r;
      END IF;
      SELECT coalesce(jsonb_agg(k ORDER BY k),'[]'::jsonb) INTO fields FROM jsonb_object_keys(p_provider) AS keys(k);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':auth-provider:'||p_provider_id||':'||next_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AUTH_PROVIDER_UPDATED',p_tenant_id,'auth_provider',p_provider_id,'SUCCESS','auth-provider-'||md5(p_tenant_id||':'||p_provider_id||':'||next_version::text),
        jsonb_build_object('version',next_version,'fields',fields,'secretValuesRecorded',false),p_now);
      RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'id',r.id,'version',r.config_version,'enabled',r.enabled,'validationStatus',r.validation_status);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_auth_policy(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_mode text,p_provider_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record; next_version integer;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_mode NOT IN ('LOCAL','LOCAL_AND_OIDC','OIDC') OR (p_mode='LOCAL' AND p_provider_id IS NOT NULL) OR (p_mode<>'LOCAL' AND p_provider_id IS NULL) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_POLICY'; END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO r FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF r.version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.version); END IF;
      IF p_mode<>'LOCAL' AND NOT EXISTS (SELECT 1 FROM %2$I.auth_providers ap WHERE ap.tenant_id=p_tenant_id AND ap.id=p_provider_id
        AND upper(ap.type)='OIDC' AND ap.enabled=TRUE AND ap.validation_status='VALID' AND coalesce(ap.client_secret_encrypted,'')<>'') THEN
        RETURN jsonb_build_object('status','PROVIDER_NOT_VALIDATED');
      END IF;
      next_version:=r.version+1;
      UPDATE %1$I.tenant_auth_policies SET mode=p_mode,provider_id=p_provider_id,version=next_version,updated_by_platform_id=p_actor_id,updated_at=p_now
        WHERE tenant_id=p_tenant_id;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':auth-policy:'||next_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AUTH_POLICY_UPDATED',p_tenant_id,'tenant_auth_policy',p_tenant_id,'SUCCESS','auth-policy-'||md5(p_tenant_id||':'||next_version::text),
        jsonb_build_object('version',next_version,'mode',p_mode,'providerId',p_provider_id),p_now);
      RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'version',next_version,'mode',p_mode,'providerId',p_provider_id,'updatedAt',p_now);
    END $body$
  $fn$, control_schema, app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_record_auth_provider_validation(
      p_actor_id text,p_tenant_id text,p_provider_id text,p_expected_version integer,p_status text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE r record;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_status NOT IN ('VALID','INVALID','UNKNOWN') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_VALIDATION_STATUS'; END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      UPDATE %2$I.auth_providers SET validation_status=p_status,validated_at=p_now,updated_by_platform_id=p_actor_id,updated_at=p_now
        WHERE tenant_id=p_tenant_id AND id=p_provider_id AND config_version=p_expected_version
        RETURNING id,config_version,validation_status,validated_at INTO r;
      IF NOT FOUND THEN
        IF NOT EXISTS (SELECT 1 FROM %2$I.auth_providers WHERE tenant_id=p_tenant_id AND id=p_provider_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
        RETURN jsonb_build_object('status','VERSION_CONFLICT');
      END IF;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':auth-validation:'||p_provider_id||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AUTH_PROVIDER_VALIDATED',p_tenant_id,'auth_provider',p_provider_id,'SUCCESS','auth-validation-'||md5(p_tenant_id||':'||p_provider_id||':'||p_now::text),
        jsonb_build_object('configVersion',r.config_version,'validationStatus',p_status),p_now);
      RETURN jsonb_build_object('status',r.validation_status,'providerId',r.id,'configVersion',r.config_version,'checkedAt',r.validated_at);
    END $body$
  $fn$, control_schema, app_schema);

  -- El disparador solo inserta la política inicial; runtime global recibe EXECUTE y
  -- ningún permiso DML/SELECT directo sobre tablas institucionales.
  EXECUTE format('ALTER FUNCTION %I.platform_read_tenant_ai_config(text,text) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_ai_config(text,text,integer,text,jsonb,bigint) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_read_tenant_auth_settings(text,text) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_upsert_tenant_auth_provider(text,text,text,integer,jsonb,bigint) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_record_auth_provider_validation(text,text,text,integer,text,bigint) OWNER TO platform_provisioner', control_schema);

  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_read_tenant_ai_config(text,text) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_ai_config(text,text,integer,text,jsonb,bigint) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_read_tenant_auth_settings(text,text) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_upsert_tenant_auth_provider(text,text,text,integer,jsonb,bigint) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_record_auth_provider_validation(text,text,text,integer,text,bigint) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_read_tenant_ai_config(text,text) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_ai_config(text,text,integer,text,jsonb,bigint) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_read_tenant_auth_settings(text,text) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_upsert_tenant_auth_provider(text,text,text,integer,jsonb,bigint) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) TO platform_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_record_auth_provider_validation(text,text,text,integer,text,bigint) TO platform_rw', control_schema);
  EXECUTE format('COMMENT ON COLUMN %I.tenant_ai_configs.config_version IS %L', app_schema,'Versión optimista para gobierno global de IA; inicia en 1 para filas existentes.');
  EXECUTE format('COMMENT ON COLUMN %I.auth_providers.config_version IS %L', app_schema,'Versión optimista de configuración; cualquier cambio invalida la validación del proveedor.');
END $$;
