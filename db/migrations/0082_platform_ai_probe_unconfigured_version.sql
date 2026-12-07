-- AP-10-05: allow a new tenant (configuration version 0) to receive the
-- explicit "provider not configured" response. No probe/outbox row is created.
-- This is additive: replace only the start capability; keep 0078 immutable.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_start_tenant_ai_probe(
      p_actor_id text,p_operation_id text,p_tenant_id text,p_expected_version integer,
      p_idempotency_key text,p_request_hash text,p_event_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE existing_op record; tenant_status text; cfg record; receipt jsonb; provider_name text; model_name text;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_expected_version<0 OR p_idempotency_key !~ '^[[:alnum:]_.:-]{16,128}$' OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_REQUEST';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id||':TENANT_AI_CONNECTION_PROBE:'||p_idempotency_key,0));
      SELECT * INTO existing_op FROM %1$I.operations
        WHERE actor_id=p_actor_id AND action='TENANT_AI_CONNECTION_PROBE' AND idempotency_key=p_idempotency_key FOR UPDATE;
      IF FOUND THEN
        IF existing_op.request_hash<>p_request_hash THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
        RETURN existing_op.result;
      END IF;
      SELECT status INTO tenant_status FROM %2$I.tenants WHERE id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','TENANT_NOT_FOUND'); END IF;
      IF tenant_status<>'ACTIVE' THEN RETURN jsonb_build_object('status','TENANT_UNAVAILABLE'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT config_version,active_provider,
        CASE active_provider WHEN 'deepseek' THEN deepseek_model WHEN 'openai' THEN openai_model WHEN 'gemini' THEN gemini_model ELSE 'mock' END AS model,
        CASE active_provider WHEN 'deepseek' THEN coalesce(deepseek_api_key_enc,'')<>'' WHEN 'openai' THEN coalesce(openai_api_key_enc,'')<>''
          WHEN 'gemini' THEN coalesce(gemini_api_key_enc,'')<>'' ELSE false END AS credential_configured
        INTO cfg FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','AI_NOT_CONFIGURED'); END IF;
      IF cfg.config_version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',cfg.config_version); END IF;
      IF cfg.active_provider='mock' OR NOT cfg.credential_configured THEN RETURN jsonb_build_object('status','AI_PROVIDER_NOT_CONFIGURED'); END IF;
      provider_name:=cfg.active_provider; model_name:=cfg.model;
      receipt:=jsonb_build_object('operationId',p_operation_id,'tenantId',p_tenant_id,'configVersion',cfg.config_version,
        'status','PENDING','provider',provider_name,'model',model_name,'resultCode','PROBE_QUEUED',
        'message','Prueba solicitada; esperando al worker.','createdAt',p_now);
      INSERT INTO %1$I.operations(id,actor_id,action,target_tenant_id,idempotency_key,request_hash,status,result,created_at,updated_at)
        VALUES(p_operation_id,p_actor_id,'TENANT_AI_CONNECTION_PROBE',p_tenant_id,p_idempotency_key,p_request_hash,'PENDING',receipt,p_now,p_now);
      INSERT INTO %2$I.outbox_events(id,tenant_id,event_type,payload,status,created_at,retry_count)
        VALUES(p_event_id,p_tenant_id,'platform_ai_connection_probe',jsonb_build_object('operationId',p_operation_id,'configVersion',cfg.config_version),'PENDING',p_now,0);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_operation_id||':requested'),p_actor_id,'AUTHENTICATED_PRINCIPAL','TENANT_AI_CONNECTION_PROBE_REQUESTED',p_tenant_id,
          'ai_probe',p_operation_id,'SUCCESS',p_operation_id,jsonb_build_object('configVersion',cfg.config_version,'provider',provider_name,'model',model_name),p_now);
      RETURN receipt;
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_start_tenant_ai_probe(text,text,text,integer,text,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_start_tenant_ai_probe(text,text,text,integer,text,text,text,bigint) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_start_tenant_ai_probe(text,text,text,integer,text,text,text,bigint) TO platform_rw',control_schema);
END $$;
