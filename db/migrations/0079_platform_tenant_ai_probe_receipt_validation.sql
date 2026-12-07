-- AP-09-06 follow-up: PostgreSQL JSONB key validation must use object-key
-- inspection instead of array subtraction. The initial implementation was
-- rejected at runtime while writing a successful provider receipt.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_complete_tenant_ai_probe(
      p_tenant_id text,p_operation_id text,p_outcome text,p_result jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE op record; receipt jsonb; generic_status text; expected_version integer;
    BEGIN
      IF p_outcome NOT IN ('COMPLETED','FAILED','UNKNOWN') OR jsonb_typeof(p_result)<>'object'
        OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_result) AS key WHERE key NOT IN ('resultCode','message','consumption','simulated')) THEN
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
      IF p_result ? 'consumption' AND jsonb_typeof(p_result->'consumption')<>'object' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_CONSUMPTION';
      END IF;
      IF p_result ? 'consumption' AND EXISTS(
        SELECT 1 FROM jsonb_object_keys(p_result->'consumption') AS key WHERE key NOT IN ('inputTokens','outputTokens','costUsd')
      ) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_CONSUMPTION'; END IF;
      IF p_result ? 'consumption' AND (
        coalesce((p_result->'consumption'->>'inputTokens')::numeric,0)<0 OR
        coalesce((p_result->'consumption'->>'outputTokens')::numeric,0)<0 OR
        coalesce((p_result->'consumption'->>'costUsd')::numeric,0)<0
      ) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PLATFORM_AI_PROBE_CONSUMPTION'; END IF;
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
END $$;
