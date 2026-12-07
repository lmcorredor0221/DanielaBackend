-- AP-11-03: fixed global analytics capabilities; the runtime receives EXECUTE only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_analytics_owner') THEN
    CREATE ROLE platform_analytics_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_analytics_owner'
      AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)) THEN
    RAISE EXCEPTION 'platform_analytics_owner no cumple el perfil de rol de capacidad';
  END IF;
END $$;

DO $$
DECLARE app_schema text := current_schema();
  control_schema text := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_analytics_owner,platform_rw',app_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_analytics_owner,platform_rw',control_schema);
  EXECUTE format('GRANT platform_analytics_owner TO %I',current_user);

  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_read ON %I.ai_calls',app_schema);
  EXECUTE format('CREATE POLICY platform_analytics_read ON %I.ai_calls FOR SELECT TO platform_analytics_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (id,tenant_id,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,estimated_cost_usd,simulated,created_at,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count,license_period_id) ON %I.ai_calls TO platform_analytics_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_tenants_read ON %I.tenants',app_schema);
  EXECUTE format('CREATE POLICY platform_analytics_tenants_read ON %I.tenants FOR SELECT TO platform_analytics_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (id,name,status) ON %I.tenants TO platform_analytics_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_license_periods_read ON %I.tenant_license_periods',control_schema);
  EXECUTE format('CREATE POLICY platform_analytics_license_periods_read ON %I.tenant_license_periods FOR SELECT TO platform_analytics_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,id,name,start_at,end_at,status,current_revision) ON %I.tenant_license_periods TO platform_analytics_owner',control_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_license_revisions_read ON %I.tenant_license_period_revisions',control_schema);
  EXECUTE format('CREATE POLICY platform_analytics_license_revisions_read ON %I.tenant_license_period_revisions FOR SELECT TO platform_analytics_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,license_period_id,version,capacity) ON %I.tenant_license_period_revisions TO platform_analytics_owner',control_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_activations_read ON %I.license_activations',control_schema);
  EXECUTE format('CREATE POLICY platform_analytics_activations_read ON %I.license_activations FOR SELECT TO platform_analytics_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,license_period_id,activated_at) ON %I.license_activations TO platform_analytics_owner',control_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_costs_read ON %I.tenant_period_cost_entries',control_schema);
  EXECUTE format('CREATE POLICY platform_analytics_costs_read ON %I.tenant_period_cost_entries FOR SELECT TO platform_analytics_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,license_period_id,id,category,amount,currency,service_from,service_to) ON %I.tenant_period_cost_entries TO platform_analytics_owner',control_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_cost_reversals_read ON %I.tenant_period_cost_reversals',control_schema);
  EXECUTE format('CREATE POLICY platform_analytics_cost_reversals_read ON %I.tenant_period_cost_reversals FOR SELECT TO platform_analytics_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,license_period_id,cost_entry_id) ON %I.tenant_period_cost_reversals TO platform_analytics_owner',control_schema);
  EXECUTE format('GRANT SELECT (id,role,status) ON %I.principals TO platform_analytics_owner',control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_analytics_feature(p_workflow text,p_task text,p_stage text)
    RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $body$
      SELECT CASE
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('TUTOR_TURN','WORKSHOP_SUPPORT','SUBJECT_TUTOR')
          AND upper(coalesce(p_task,'')) IN ('NORMALIZE_MATH_NOTATION','NORMALIZE_EVIDENCE','SEMANTIC_EVALUATION')
          AND upper(coalesce(p_stage,'')) IN ('MATH_NOTATION_NORMALIZATION','SEMANTIC_EVALUATION','ANSWER_EVALUATION','ANSWER_VERIFICATION') THEN 'EVALUATION'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('AUTHORING_DOCUMENT','ACADEMIC_CURRICULUM_IMPORT','DOCUMENT_INGESTION') THEN 'DOCUMENTS'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('AUTHORING_GUIDANCE','AUTHORING_INSTRUCTION') THEN 'AUTHORING_HELP'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('AUTHORING_PREVIEW','TUTOR_PREVIEW','TEACHER_PREVIEW') THEN 'TEACHER_TESTS'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('REMEDIATION_TUTOR','REMEDIATION') THEN 'REMEDIATION'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('WORKSHOP_EVALUATION','COMPONENT_REASSESSMENT','ANSWER_EVALUATION') THEN 'EVALUATION'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('SUBJECT_TUTOR','WORKSHOP_SUPPORT','TUTOR_TURN','TUTORING') THEN 'TUTORING'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('PLATFORM_AI_CONNECTION_PROBE','PLATFORM_OPERATION','PLATFORM_OPERATIONS') THEN 'PLATFORM_OPERATIONS'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g'))='OTHER' THEN 'OTHER'
        WHEN upper(regexp_replace(coalesce(p_workflow,''),'[-[:space:]]+','_','g')) IN ('AUTHORING_GENERATION','AUTHORING_REVIEW','AUTHORING') THEN 'AUTHORING'
        WHEN upper(coalesce(p_task,'')) IN ('COURSE_CURRICULUM_CATALOG_EXTRACTION','CURRICULUM_EXTRACTION','DOCUMENT_EXTRACTION','DOCUMENT_EMBEDDING') THEN 'DOCUMENTS'
        WHEN upper(coalesce(p_task,'')) IN ('CONTEXTUAL_GUIDANCE','INSTRUCTION_COMPOSITION') THEN 'AUTHORING_HELP'
        WHEN upper(coalesce(p_task,'')) IN ('AUTHORING_ITEM_ASSESSMENT','ITEM_ASSESSMENT','PEDAGOGICAL_WELCOME','PEDAGOGICAL_DESIGN_REVIEW') OR left(upper(coalesce(p_task,'')),10)='AUTHORING_' THEN 'AUTHORING'
        WHEN upper(coalesce(p_task,'')) IN ('PLATFORM_AI_CONNECTION_PROBE','PLATFORM_OPERATION') THEN 'PLATFORM_OPERATIONS'
        WHEN upper(coalesce(p_task,'')) IN ('SOCRATIC_GUIDANCE','SOCRATIC_HINT','HINT_QUALITY_REVIEW') THEN 'TUTORING'
        WHEN upper(coalesce(p_task,'')) IN ('NORMALIZE_MATH_NOTATION','NORMALIZE_EVIDENCE','SEMANTIC_EVALUATION')
          AND upper(coalesce(p_stage,'')) IN ('MATH_NOTATION_NORMALIZATION','SEMANTIC_EVALUATION','ANSWER_EVALUATION','ANSWER_VERIFICATION') THEN 'EVALUATION'
        ELSE 'UNCLASSIFIED'
      END
    $body$
  $fn$,control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_analytics_read(
      p_actor_id text,p_view text,p_group_by text,p_tenant_id text,p_from bigint,p_to bigint,p_timezone text,
      p_provider text,p_model text,p_feature text,p_include_simulated boolean,p_limit integer
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I SET statement_timeout='5s' AS $body$
    DECLARE rows jsonb := '[]'::jsonb; totals jsonb := '{}'::jsonb; truncated boolean := false; row_count integer := 0; now_ms bigint;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND role='platform_admin' AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_view NOT IN ('SUMMARY','TIMESERIES','BREAKDOWN','CALLS','LICENSES') OR
         p_group_by NOT IN ('TENANT','PROVIDER','MODEL','FEATURE','STAGE') OR
         p_from<=0 OR p_to<=p_from OR p_to-p_from>31622400000 OR
         p_timezone IS NULL OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name=p_timezone) OR
         p_limit NOT BETWEEN 1 AND 100 OR
         (p_feature IS NOT NULL AND p_feature NOT IN ('AUTHORING','AUTHORING_HELP','TUTORING','REMEDIATION','EVALUATION','TEACHER_TESTS','DOCUMENTS','PLATFORM_OPERATIONS','OTHER','UNCLASSIFIED')) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_ANALYTICS_FILTER_INVALID';
      END IF;
      IF p_tenant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','TENANT_NOT_FOUND');
      END IF;
      now_ms:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;

      IF p_view='SUMMARY' THEN
        SELECT jsonb_build_object(
          'calls',count(*)::bigint,
          'inputTokens',CASE WHEN count(a.input_tokens)=0 THEN NULL ELSE sum(a.input_tokens)::bigint END,
          'knownInputCalls',count(a.input_tokens)::bigint,
          'outputTokens',CASE WHEN count(a.output_tokens)=0 THEN NULL ELSE sum(a.output_tokens)::bigint END,
          'knownOutputCalls',count(a.output_tokens)::bigint,
          'cachedTokens',CASE WHEN count(a.cached_tokens)=0 THEN NULL ELSE sum(a.cached_tokens)::bigint END,
          'knownCachedCalls',count(a.cached_tokens)::bigint,
          'estimatedCostUsd',CASE WHEN count(a.estimated_cost_usd)=0 THEN NULL ELSE sum(a.estimated_cost_usd)::numeric END,
          'knownCostCalls',count(a.estimated_cost_usd)::bigint,
          'callsWithUnknownTokens',count(*) FILTER(WHERE a.input_tokens IS NULL OR a.output_tokens IS NULL)::bigint,
          'callsWithUnknownCost',count(*) FILTER(WHERE a.estimated_cost_usd IS NULL)::bigint,
          'averageLatencyMs',CASE WHEN count(a.latency_ms)=0 THEN NULL ELSE round(avg(a.latency_ms))::bigint END,
          'providerAttempts',sum(a.attempt_count)::bigint,
          'simulatedCalls',count(*) FILTER(WHERE a.simulated)::bigint
        ) INTO totals
        FROM %2$I.ai_calls a
        WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
          AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
          AND (p_include_simulated OR a.simulated=FALSE)
          AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature);

        SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.calls DESC,q.tenant_id,q.provider,q.model),'[]'::jsonb) INTO rows
        FROM (
          SELECT a.tenant_id,t.name AS tenant_name,a.provider,a.model,
            %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage) AS feature,
            a.workflow_type,a.task_type,a.usage_stage,a.call_status,a.usage_source,a.simulated,
            count(*)::bigint AS calls,CASE WHEN count(a.input_tokens)=0 THEN NULL ELSE sum(a.input_tokens)::bigint END AS input_tokens,
            count(a.input_tokens)::bigint AS known_input_calls,CASE WHEN count(a.output_tokens)=0 THEN NULL ELSE sum(a.output_tokens)::bigint END AS output_tokens,
            count(a.output_tokens)::bigint AS known_output_calls,
            CASE WHEN count(a.estimated_cost_usd)=0 THEN NULL ELSE sum(a.estimated_cost_usd)::numeric END AS estimated_cost_usd,
            count(a.estimated_cost_usd)::bigint AS known_cost_calls
          FROM %2$I.ai_calls a JOIN %2$I.tenants t ON t.id=a.tenant_id
          WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
            AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
            AND (p_include_simulated OR a.simulated=FALSE)
            AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature)
          GROUP BY a.tenant_id,t.name,a.provider,a.model,%1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage),
            a.workflow_type,a.task_type,a.usage_stage,a.call_status,a.usage_source,a.simulated
          ORDER BY count(*) DESC,a.tenant_id,a.provider,a.model LIMIT 5000
        ) q;
        row_count:=jsonb_array_length(rows);truncated:=row_count>=5000;
        RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'summary',totals,'rows',rows,'truncated',truncated);
      ELSIF p_view='TIMESERIES' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.day,q.feature),'[]'::jsonb) INTO rows FROM (
          SELECT to_char(date_trunc('day',to_timestamp(a.created_at::double precision/1000) AT TIME ZONE p_timezone),'YYYY-MM-DD') AS day,
            %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage) AS feature,
            count(*)::bigint AS calls,CASE WHEN count(a.input_tokens)=0 THEN NULL ELSE sum(a.input_tokens)::bigint END AS input_tokens,
            count(a.input_tokens)::bigint AS known_input_calls,CASE WHEN count(a.output_tokens)=0 THEN NULL ELSE sum(a.output_tokens)::bigint END AS output_tokens,
            count(a.output_tokens)::bigint AS known_output_calls,
            CASE WHEN count(a.estimated_cost_usd)=0 THEN NULL ELSE sum(a.estimated_cost_usd)::numeric END AS estimated_cost_usd,
            count(a.estimated_cost_usd)::bigint AS known_cost_calls
          FROM %2$I.ai_calls a
          WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
            AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
            AND (p_include_simulated OR a.simulated=FALSE)
            AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature)
          GROUP BY 1,2 ORDER BY 1,2 LIMIT 5000
        ) q;
        row_count:=jsonb_array_length(rows);truncated:=row_count>=5000;
        RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'rows',rows,'truncated',truncated);
      ELSIF p_view='BREAKDOWN' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.calls DESC,q.dimension_key),'[]'::jsonb) INTO rows FROM (
          SELECT CASE p_group_by
              WHEN 'TENANT' THEN a.tenant_id WHEN 'PROVIDER' THEN a.provider WHEN 'MODEL' THEN a.model
              WHEN 'FEATURE' THEN %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)
              ELSE coalesce(a.usage_stage,'UNCLASSIFIED') END AS dimension_key,
            CASE WHEN p_group_by='TENANT' THEN max(t.name) END AS tenant_name,
            count(*)::bigint AS calls,CASE WHEN count(a.input_tokens)=0 THEN NULL ELSE sum(a.input_tokens)::bigint END AS input_tokens,
            count(a.input_tokens)::bigint AS known_input_calls,CASE WHEN count(a.output_tokens)=0 THEN NULL ELSE sum(a.output_tokens)::bigint END AS output_tokens,
            count(a.output_tokens)::bigint AS known_output_calls,
            CASE WHEN count(a.estimated_cost_usd)=0 THEN NULL ELSE sum(a.estimated_cost_usd)::numeric END AS estimated_cost_usd,
            count(a.estimated_cost_usd)::bigint AS known_cost_calls
          FROM %2$I.ai_calls a JOIN %2$I.tenants t ON t.id=a.tenant_id
          WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
            AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
            AND (p_include_simulated OR a.simulated=FALSE)
            AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature)
          GROUP BY 1 ORDER BY count(*) DESC,1 LIMIT 5000
        ) q;
        row_count:=jsonb_array_length(rows);truncated:=row_count>=5000;
        RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'groupBy',p_group_by,'rows',rows,'truncated',truncated);
      ELSIF p_view='CALLS' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.call_id DESC),'[]'::jsonb) INTO rows FROM (
          SELECT a.id AS call_id,a.tenant_id,t.name AS tenant_name,a.provider,a.model,
            a.workflow_type,a.task_type,a.usage_stage AS stage,a.usage_source,a.call_status,a.input_tokens,a.output_tokens,a.cached_tokens,
            a.estimated_cost_usd,a.latency_ms,a.attempt_count,a.simulated,a.created_at,
            %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage) AS feature
          FROM %2$I.ai_calls a JOIN %2$I.tenants t ON t.id=a.tenant_id
          WHERE a.created_at>=p_from AND a.created_at<p_to AND (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id)
            AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
            AND (p_include_simulated OR a.simulated=FALSE)
            AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature)
          ORDER BY a.created_at DESC,a.id DESC LIMIT p_limit
        ) q;
        RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'rows',rows,'truncated',jsonb_array_length(rows)=p_limit);
      ELSE
        SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.tenant_id,q.start_at,q.period_id),'[]'::jsonb) INTO rows FROM (
          SELECT p.tenant_id,t.name AS tenant_name,p.id AS period_id,p.name AS period_name,p.status,p.start_at,p.end_at,
            coalesce(r.capacity,0)::integer AS capacity,count(a.license_period_id)::bigint AS used,
            greatest(coalesce(r.capacity,0)-count(a.license_period_id),0)::bigint AS available,
            greatest(count(a.license_period_id)-coalesce(r.capacity,0),0)::bigint AS overage,
            CASE WHEN coalesce(r.capacity,0)=0 THEN NULL ELSE round(count(a.license_period_id)::numeric*100/r.capacity,2) END AS utilization_pct,
            coalesce(c.costs,'[]'::jsonb) AS documented_costs
          FROM %1$I.tenant_license_periods p JOIN %2$I.tenants t ON t.id=p.tenant_id
          LEFT JOIN %1$I.tenant_license_period_revisions r ON r.tenant_id=p.tenant_id AND r.license_period_id=p.id AND r.version=p.current_revision
          LEFT JOIN %1$I.license_activations a ON a.tenant_id=p.tenant_id AND a.license_period_id=p.id
          LEFT JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object('currency',costs.currency,'category',costs.category,'amount',costs.amount) ORDER BY costs.currency,costs.category) AS costs
            FROM (SELECT ce.currency,ce.category,sum(ce.amount)::numeric AS amount
              FROM %1$I.tenant_period_cost_entries ce
              WHERE ce.tenant_id=p.tenant_id AND ce.license_period_id=p.id
                AND NOT EXISTS(SELECT 1 FROM %1$I.tenant_period_cost_reversals cr
                  WHERE cr.tenant_id=ce.tenant_id AND cr.license_period_id=ce.license_period_id AND cr.cost_entry_id=ce.id)
              GROUP BY ce.currency,ce.category) costs
          ) c ON TRUE
          WHERE p.status IN ('CONFIRMED','CLOSED') AND p.start_at<p_to AND p.end_at>p_from
            AND (p_tenant_id IS NULL OR p.tenant_id=p_tenant_id)
          GROUP BY p.tenant_id,t.name,p.id,p.name,p.status,p.start_at,p.end_at,r.capacity,c.costs
          ORDER BY p.tenant_id,p.start_at,p.id LIMIT 5000
        ) q;
        row_count:=jsonb_array_length(rows);truncated:=row_count>=5000;
        RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'rows',rows,'truncated',truncated);
      END IF;
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_analytics_feature(text,text,text) OWNER TO platform_analytics_owner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_analytics_read(text,text,text,text,bigint,bigint,text,text,text,text,boolean,integer) OWNER TO platform_analytics_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_analytics_feature(text,text,text) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_analytics_feature(text,text,text) TO platform_analytics_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_analytics_read(text,text,text,text,bigint,bigint,text,text,text,text,boolean,integer) FROM PUBLIC,platform_analytics_owner',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_analytics_read(text,text,text,text,bigint,bigint,text,text,text,text,boolean,integer) TO platform_rw',control_schema);
  EXECUTE format('REVOKE platform_analytics_owner FROM %I',current_user);
END $$;
