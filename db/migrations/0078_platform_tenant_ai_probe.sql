-- AP-09-06: durable, idempotent provider probe through the existing outbox.
-- The control receipt and tenant outbox event are created atomically. The
-- worker receives only operation/config IDs; credentials stay in tenant_ai_configs.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw',control_schema);
  EXECUTE format('GRANT INSERT ON %I.outbox_events TO platform_provisioner',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_ai_probe_outbox_scope ON %I.outbox_events',app_schema);
  EXECUTE format('CREATE POLICY platform_ai_probe_outbox_scope ON %I.outbox_events FOR INSERT TO platform_provisioner WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))',app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_start_tenant_ai_probe(
      p_actor_id text,p_operation_id text,p_tenant_id text,p_expected_version integer,
      p_idempotency_key text,p_request_hash text,p_event_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE existing_op record; tenant_status text; cfg record; receipt jsonb; provider_name text; model_name text; has_secret boolean;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_expected_version<1 OR p_idempotency_key !~ '^[[:alnum:]_.:-]{16,128}$' OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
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

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_read_tenant_ai_probe(p_actor_id text,p_tenant_id text,p_operation_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE receipt jsonb;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      SELECT result INTO receipt FROM %1$I.operations WHERE id=p_operation_id AND target_tenant_id=p_tenant_id
        AND action='TENANT_AI_CONNECTION_PROBE';
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      RETURN receipt;
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_claim_tenant_ai_probe(p_tenant_id text,p_operation_id text,p_expected_version integer,p_now bigint,p_lease_ms integer)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE op record; current_version integer; tenant_status text; receipt jsonb; has_secret boolean;
    BEGIN
      SELECT * INTO op FROM %1$I.operations WHERE id=p_operation_id AND target_tenant_id=p_tenant_id
        AND action='TENANT_AI_CONNECTION_PROBE' FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      receipt:=op.result;
      IF coalesce((receipt->>'configVersion')::integer,0)<>p_expected_version THEN RETURN jsonb_build_object('status','INVALID_EVENT'); END IF;
      IF op.status<>'PENDING' OR receipt->>'status'<>'PENDING' THEN RETURN jsonb_build_object('status','TERMINAL','receipt',receipt); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT status INTO tenant_status FROM %2$I.tenants WHERE id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','TENANT_NOT_FOUND'); END IF;
      IF tenant_status<>'ACTIVE' THEN RETURN jsonb_build_object('status','TENANT_INACTIVE'); END IF;
      SELECT config_version,CASE active_provider WHEN 'deepseek' THEN coalesce(deepseek_api_key_enc,'')<>''
        WHEN 'openai' THEN coalesce(openai_api_key_enc,'')<>'' WHEN 'gemini' THEN coalesce(gemini_api_key_enc,'')<>'' ELSE false END
        INTO current_version,has_secret FROM %2$I.tenant_ai_configs WHERE tenant_id=p_tenant_id;
      IF NOT FOUND OR current_version<>p_expected_version OR receipt->>'provider'='mock' OR NOT coalesce(has_secret,false) THEN
        receipt:=receipt||jsonb_build_object('status','FAILED','resultCode','AI_CONFIG_STALE','message','La configuración cambió o dejó de estar disponible antes de probarla.','completedAt',p_now,'dispatchState','DONE');
        UPDATE %1$I.operations SET status='FAILED',result=receipt,updated_at=p_now WHERE id=op.id;
        INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
          VALUES('paud_'||md5(p_operation_id||':stale'),op.actor_id,'AUTHENTICATED_PRINCIPAL','TENANT_AI_CONNECTION_PROBE_FAILED',p_tenant_id,
            'ai_probe',p_operation_id,'FAILED',p_operation_id,jsonb_build_object('code','AI_CONFIG_STALE'),p_now) ON CONFLICT(id) DO NOTHING;
        RETURN jsonb_build_object('status','TERMINAL','receipt',receipt);
      END IF;
      IF receipt->>'dispatchState'='STARTED' THEN
        IF coalesce((receipt->>'leaseUntil')::bigint,0)>p_now THEN RETURN jsonb_build_object('status','IN_PROGRESS'); END IF;
        receipt:=receipt||jsonb_build_object('status','UNKNOWN','resultCode','PROBE_OUTCOME_UNKNOWN',
          'message','El worker perdió confirmación durante la llamada; no se repetirá para evitar un segundo cobro.','completedAt',p_now,'dispatchState','DONE');
        UPDATE %1$I.operations SET status='FAILED',result=receipt,updated_at=p_now WHERE id=op.id;
        INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
          VALUES('paud_'||md5(p_operation_id||':unknown'),op.actor_id,'AUTHENTICATED_PRINCIPAL','TENANT_AI_CONNECTION_PROBE_UNKNOWN',p_tenant_id,
            'ai_probe',p_operation_id,'FAILED',p_operation_id,jsonb_build_object('code','PROBE_OUTCOME_UNKNOWN'),p_now) ON CONFLICT(id) DO NOTHING;
        RETURN jsonb_build_object('status','TERMINAL','receipt',receipt);
      END IF;
      receipt:=receipt||jsonb_build_object('dispatchState','STARTED','startedAt',p_now,'leaseUntil',p_now+greatest(1000,least(p_lease_ms,180000)));
      UPDATE %1$I.operations SET result=receipt,updated_at=p_now WHERE id=op.id;
      RETURN jsonb_build_object('status','CLAIMED','operationId',p_operation_id,'tenantId',p_tenant_id,
        'configVersion',p_expected_version,'provider',receipt->>'provider','model',receipt->>'model');
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_complete_tenant_ai_probe(
      p_tenant_id text,p_operation_id text,p_outcome text,p_result jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE op record; receipt jsonb; generic_status text; expected_version integer;
    BEGIN
      IF p_outcome NOT IN ('COMPLETED','FAILED','UNKNOWN') OR jsonb_typeof(p_result)<>'object'
        OR p_result-ARRAY['resultCode','message','consumption','simulated']<>'{}'::jsonb THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_RESULT';
      END IF;
      SELECT * INTO op FROM %1$I.operations WHERE id=p_operation_id AND target_tenant_id=p_tenant_id
        AND action='TENANT_AI_CONNECTION_PROBE' FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF op.status<>'PENDING' OR op.result->>'dispatchState'<>'STARTED' THEN RETURN op.result; END IF;
      expected_version:=(op.result->>'configVersion')::integer;
      IF (p_result->>'resultCode') IS NULL OR length(p_result->>'resultCode')>80 OR length(p_result->>'message')>500 THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_RESULT';
      END IF;
      IF p_outcome='COMPLETED' AND jsonb_typeof(p_result->'consumption') NOT IN ('object','null') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_CONSUMPTION';
      END IF;
      IF p_outcome='COMPLETED' AND p_result->'consumption' IS NOT NULL AND
        (p_result->'consumption'-ARRAY['inputTokens','outputTokens','costUsd']<>'{}'::jsonb OR
        coalesce((p_result->'consumption'->>'inputTokens')::numeric,0)<0 OR coalesce((p_result->'consumption'->>'outputTokens')::numeric,0)<0 OR
        coalesce((p_result->'consumption'->>'costUsd')::numeric,0)<0) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_CONSUMPTION';
      END IF;
      receipt:=op.result||p_result||jsonb_build_object('status',p_outcome,'completedAt',p_now,'dispatchState','DONE');
      generic_status:=CASE WHEN p_outcome='COMPLETED' THEN 'COMPLETED' ELSE 'FAILED' END;
      UPDATE %1$I.operations SET status=generic_status,result=receipt,updated_at=p_now WHERE id=op.id;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_operation_id||':terminal'),op.actor_id,'AUTHENTICATED_PRINCIPAL',
          CASE p_outcome WHEN 'COMPLETED' THEN 'TENANT_AI_CONNECTION_PROBE_COMPLETED' WHEN 'UNKNOWN' THEN 'TENANT_AI_CONNECTION_PROBE_UNKNOWN' ELSE 'TENANT_AI_CONNECTION_PROBE_FAILED' END,
          p_tenant_id,'ai_probe',p_operation_id,CASE WHEN p_outcome='COMPLETED' THEN 'SUCCESS' ELSE 'FAILED' END,p_operation_id,
          jsonb_build_object('configVersion',expected_version,'resultCode',p_result->>'resultCode','consumption',p_result->'consumption'),p_now)
        ON CONFLICT(id) DO NOTHING;
      RETURN receipt;
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_start_tenant_ai_probe(text,text,text,integer,text,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_read_tenant_ai_probe(text,text,text) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_claim_tenant_ai_probe(text,text,integer,bigint,integer) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_complete_tenant_ai_probe(text,text,text,jsonb,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_start_tenant_ai_probe(text,text,text,integer,text,text,text,bigint) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_read_tenant_ai_probe(text,text,text) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_claim_tenant_ai_probe(text,text,integer,bigint,integer) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_complete_tenant_ai_probe(text,text,text,jsonb,bigint) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_start_tenant_ai_probe(text,text,text,integer,text,text,text,bigint) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_read_tenant_ai_probe(text,text,text) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_claim_tenant_ai_probe(text,text,integer,bigint,integer) TO app_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_complete_tenant_ai_probe(text,text,text,jsonb,bigint) TO app_rw',control_schema);
END $$;
