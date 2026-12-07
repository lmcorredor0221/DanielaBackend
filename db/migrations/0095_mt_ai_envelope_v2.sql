-- IA03a2: aceptar credenciales IA con envelope legacy v1 o codec contextual aiv2.
-- Se conserva la capability SECURITY DEFINER de 0073 (CAS, validaciones, auditoría y grants).
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'IA03a2 requiere los roles de capacidad de plataforma';
  END IF;
  EXECUTE format($fn$CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_ai_config(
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
      IF (p_patch ? 'deepseek_api_key_enc' AND p_patch->>'deepseek_api_key_enc' IS NOT NULL AND p_patch->>'deepseek_api_key_enc' !~ '^(v1:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*|aiv2:[A-Za-z0-9._-]{1,64}:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]+)$') OR
         (p_patch ? 'openai_api_key_enc' AND p_patch->>'openai_api_key_enc' IS NOT NULL AND p_patch->>'openai_api_key_enc' !~ '^(v1:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*|aiv2:[A-Za-z0-9._-]{1,64}:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]+)$') OR
         (p_patch ? 'gemini_api_key_enc' AND p_patch->>'gemini_api_key_enc' IS NOT NULL AND p_patch->>'gemini_api_key_enc' !~ '^(v1:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*|aiv2:[A-Za-z0-9._-]{1,64}:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]+)$') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AI_SECRET_MUST_BE_ENCRYPTED'; END IF;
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
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_ai_config(text,text,integer,text,jsonb,bigint) OWNER TO platform_provisioner', control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_ai_config(text,text,integer,text,jsonb,bigint) FROM PUBLIC,app_rw', control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_ai_config(text,text,integer,text,jsonb,bigint) TO platform_rw', control_schema);
END $$;
