-- AP-11-06b: bounded, cursor-paged AI usage export under the existing analytics capability.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
BEGIN
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_analytics_export_count(
      p_actor_id text,p_tenant_id text,p_from bigint,p_to bigint,p_timezone text,
      p_provider text,p_model text,p_feature text,p_include_simulated boolean
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
      SET search_path=pg_catalog,%1$I SET statement_timeout='5s' AS $body$
    DECLARE total bigint;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND role='platform_admin' AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_from<=0 OR p_to<=p_from OR p_to-p_from>31622400000 OR
         p_timezone IS NULL OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name=p_timezone) OR
         (p_provider IS NOT NULL AND (length(p_provider)>32 OR p_provider !~ '^[A-Za-z0-9._-]+$')) OR
         (p_model IS NOT NULL AND (length(p_model)>64 OR p_model !~ '^[A-Za-z0-9._:-]+$')) OR
         (p_feature IS NOT NULL AND p_feature NOT IN ('AUTHORING','AUTHORING_HELP','TUTORING','REMEDIATION','EVALUATION','TEACHER_TESTS','DOCUMENTS','PLATFORM_OPERATIONS','OTHER','UNCLASSIFIED')) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_ANALYTICS_FILTER_INVALID';
      END IF;
      IF p_tenant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','TENANT_NOT_FOUND');
      END IF;
      SELECT count(*)::bigint INTO total FROM %2$I.ai_calls a
      WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
        AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
        AND (p_include_simulated OR a.simulated=FALSE)
        AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature);
      RETURN jsonb_build_object('status','OK','count',total,'asOf',floor(extract(epoch FROM clock_timestamp())*1000)::bigint);
    END
    $body$
  $fn$,control_schema,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_analytics_export_page(
      p_actor_id text,p_tenant_id text,p_from bigint,p_to bigint,p_provider text,p_model text,p_feature text,
      p_include_simulated boolean,p_after_created_at bigint,p_after_tenant_id text,p_after_id text,p_page_size integer
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
      SET search_path=pg_catalog,%1$I SET statement_timeout='5s' AS $body$
    DECLARE rows jsonb;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND role='platform_admin' AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_from<=0 OR p_to<=p_from OR p_to-p_from>31622400000 OR p_page_size NOT BETWEEN 1 AND 500 OR
         ((p_after_created_at IS NULL) <> (p_after_tenant_id IS NULL)) OR
         ((p_after_created_at IS NULL) <> (p_after_id IS NULL)) OR
         (p_feature IS NOT NULL AND p_feature NOT IN ('AUTHORING','AUTHORING_HELP','TUTORING','REMEDIATION','EVALUATION','TEACHER_TESTS','DOCUMENTS','PLATFORM_OPERATIONS','OTHER','UNCLASSIFIED')) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_ANALYTICS_EXPORT_CURSOR_INVALID';
      END IF;
      IF p_tenant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','TENANT_NOT_FOUND');
      END IF;
      SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.tenant_id DESC,q.id DESC),'[]'::jsonb) INTO rows
      FROM (
        SELECT a.id,a.tenant_id,t.name AS tenant_name,a.provider,a.model,
          %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage) AS feature,
          a.usage_stage,a.input_tokens,a.output_tokens,a.cached_tokens,a.estimated_cost_usd,a.latency_ms,
          a.call_status,a.simulated,a.attempt_count,a.created_at
        FROM %2$I.ai_calls a JOIN %2$I.tenants t ON t.id=a.tenant_id
        WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
          AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
          AND (p_include_simulated OR a.simulated=FALSE)
          AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature)
          AND (p_after_created_at IS NULL OR (a.created_at,a.tenant_id,a.id)<(p_after_created_at,p_after_tenant_id,p_after_id))
        ORDER BY a.created_at DESC,a.tenant_id DESC,a.id DESC LIMIT p_page_size
      ) q;
      RETURN jsonb_build_object('status','OK','rows',rows);
    END
    $body$
  $fn$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_analytics_export_count(text,text,bigint,bigint,text,text,text,text,boolean) OWNER TO platform_analytics_owner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_analytics_export_page(text,text,bigint,bigint,text,text,text,boolean,bigint,text,text,integer) OWNER TO platform_analytics_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_analytics_export_count(text,text,bigint,bigint,text,text,text,text,boolean) FROM PUBLIC,platform_analytics_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_analytics_export_page(text,text,bigint,bigint,text,text,text,boolean,bigint,text,text,integer) FROM PUBLIC,platform_analytics_owner',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_analytics_export_count(text,text,bigint,bigint,text,text,text,text,boolean) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_analytics_export_page(text,text,bigint,bigint,text,text,text,boolean,bigint,text,text,integer) TO platform_rw',control_schema);
END $$;
