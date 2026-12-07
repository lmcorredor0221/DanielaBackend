-- AP-11-04b: comparison reads only a bounded set of institution/period pairs.
-- The runtime receives EXECUTE on aggregate output, never access to student keys.
DO $$
DECLARE app_schema text := current_schema();
  control_schema text := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_analytics_owner') THEN
    RAISE EXCEPTION 'AP-11-04b requiere la capacidad de analítica de AP-11-03';
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_analytics_owner,platform_rw',control_schema);
  EXECUTE format('GRANT platform_analytics_owner TO %I',current_user);
  EXECUTE format('DROP POLICY IF EXISTS platform_analytics_receipts_read ON %I.student_interaction_receipts',control_schema);
  EXECUTE format('CREATE POLICY platform_analytics_receipts_read ON %I.student_interaction_receipts FOR SELECT TO platform_analytics_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,license_period_id,student_key,origin,resource_id,accepted_at,period_resolution) ON %I.student_interaction_receipts TO platform_analytics_owner',control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_institution_comparison(
      p_actor_id text,p_pairs jsonb,p_mode text,p_from bigint,p_to bigint,p_first_days integer,
      p_provider text,p_model text,p_feature text,p_include_simulated boolean
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I SET statement_timeout='8s' AS $body$
    DECLARE rows jsonb := '[]'::jsonb; now_ms bigint; requested_count integer; matched_count integer; pair_value jsonb;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND role='platform_admin' AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_pairs IS NULL OR jsonb_typeof(p_pairs)<>'array' OR jsonb_array_length(p_pairs) NOT BETWEEN 2 AND 10 OR
         p_mode IS NULL OR p_mode NOT IN ('FULL_PERIOD','CALENDAR','FIRST_N_DAYS') OR
         (p_mode='CALENDAR' AND (p_from IS NULL OR p_to IS NULL OR p_from<=0 OR p_to<=p_from OR p_to-p_from>31622400000 OR p_first_days IS NOT NULL)) OR
         (p_mode='FIRST_N_DAYS' AND (p_first_days IS NULL OR p_first_days NOT BETWEEN 1 AND 366 OR p_from IS NOT NULL OR p_to IS NOT NULL)) OR
         (p_mode='FULL_PERIOD' AND (p_from IS NOT NULL OR p_to IS NOT NULL OR p_first_days IS NOT NULL)) OR
         (p_provider IS NOT NULL AND p_provider !~ '^[A-Za-z0-9._-]{1,32}$') OR
         (p_model IS NOT NULL AND p_model !~ '^[A-Za-z0-9._:-]{1,64}$') OR
         (p_feature IS NOT NULL AND p_feature NOT IN ('AUTHORING','AUTHORING_HELP','TUTORING','REMEDIATION','EVALUATION','TEACHER_TESTS','DOCUMENTS','PLATFORM_OPERATIONS','OTHER','UNCLASSIFIED')) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_COMPARISON_FILTER_INVALID';
      END IF;
      FOR pair_value IN SELECT value FROM jsonb_array_elements(p_pairs) LOOP
        IF jsonb_typeof(pair_value)<>'object' OR (SELECT count(*) FROM jsonb_object_keys(pair_value))<>2 OR
           NOT (pair_value ? 'tenantId') OR NOT (pair_value ? 'periodId') OR
           length(coalesce(pair_value->>'tenantId','')) NOT BETWEEN 1 AND 64 OR
           length(coalesce(pair_value->>'periodId','')) NOT BETWEEN 1 AND 64 THEN
          RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_COMPARISON_PAIR_INVALID';
        END IF;
      END LOOP;
      SELECT count(*) INTO requested_count FROM jsonb_array_elements(p_pairs);
      IF (SELECT count(DISTINCT (value->>'tenantId',value->>'periodId')) FROM jsonb_array_elements(p_pairs))<>requested_count THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_COMPARISON_PAIR_DUPLICATE';
      END IF;
      SELECT count(*) INTO matched_count
      FROM jsonb_array_elements(p_pairs) item
      JOIN %1$I.tenant_license_periods p ON p.tenant_id=item.value->>'tenantId' AND p.id=item.value->>'periodId'
      JOIN %2$I.tenants t ON t.id=p.tenant_id
      WHERE p.status IN ('CONFIRMED','CLOSED');
      IF matched_count<>requested_count THEN RETURN jsonb_build_object('status','PAIR_NOT_FOUND'); END IF;
      now_ms:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;

      WITH requested AS (
        SELECT (item.ordinality)::integer AS ord,item.value->>'tenantId' AS tenant_id,item.value->>'periodId' AS period_id
        FROM jsonb_array_elements(p_pairs) WITH ORDINALITY AS item(value,ordinality)
      ), base AS (
        SELECT r.ord,p.tenant_id,t.name AS tenant_name,p.id AS period_id,p.name AS period_name,p.status,p.start_at,p.end_at,
          coalesce(rev.capacity,0)::integer AS capacity
        FROM requested r
        JOIN %1$I.tenant_license_periods p ON p.tenant_id=r.tenant_id AND p.id=r.period_id
        JOIN %2$I.tenants t ON t.id=p.tenant_id
        LEFT JOIN %1$I.tenant_license_period_revisions rev ON rev.tenant_id=p.tenant_id AND rev.license_period_id=p.id AND rev.version=p.current_revision
        WHERE p.status IN ('CONFIRMED','CLOSED')
      ), windows AS (
        SELECT b.*,
          CASE WHEN p_mode='CALENDAR' THEN greatest(b.start_at,p_from) ELSE b.start_at END AS window_from,
          CASE WHEN p_mode='CALENDAR' THEN greatest(greatest(b.start_at,p_from),least(b.end_at,p_to))
               WHEN p_mode='FIRST_N_DAYS' THEN least(b.end_at,b.start_at+(p_first_days::bigint*86400000)) ELSE b.end_at END AS window_to
        FROM base b
      ), calculated AS (
        SELECT w.*,
          CASE WHEN w.window_to<=w.window_from THEN 0 ELSE ceil((w.window_to-w.window_from)::numeric/86400000)::integer END AS window_days,
          (w.window_to<=w.window_from) AS no_overlap,
          coalesce(lic.used,0)::bigint AS used,
          coalesce(adopt.metrics,'{}'::jsonb) AS adoption,
          coalesce(ai.metrics,'{}'::jsonb) AS ai,
          coalesce(costs.documented,'[]'::jsonb) AS documented_costs,
          coalesce(costs.reconciled,'[]'::jsonb) AS reconciled_costs,
          coalesce(costs.partial_entries,0)::bigint AS partial_cost_entries,
          coalesce(adopt.receipt_count,0)::bigint AS receipt_count
        FROM windows w
        LEFT JOIN LATERAL (
          SELECT count(*)::bigint AS used FROM %1$I.license_activations a
          WHERE a.tenant_id=w.tenant_id AND a.license_period_id=w.period_id
        ) lic ON TRUE
        LEFT JOIN LATERAL (
          WITH source AS (
            SELECT x.student_key,x.origin,x.resource_id
            FROM %1$I.student_interaction_receipts x
            WHERE x.tenant_id=w.tenant_id AND x.license_period_id=w.period_id AND x.period_resolution='ASSIGNED'
              AND w.window_to>w.window_from AND x.accepted_at>=w.window_from AND x.accepted_at<w.window_to
          ), students AS (
            SELECT student_key,bool_or(origin='WORKSHOP') AS workshop,bool_or(origin='TUTOR') AS tutor,
              count(*)::bigint AS interactions FROM source GROUP BY student_key
          )
          SELECT jsonb_build_object('activeStudents',count(*)::bigint,
            'workshopActiveStudents',count(*) FILTER(WHERE workshop)::bigint,
            'tutorActiveStudents',count(*) FILTER(WHERE tutor)::bigint,
            'workshopTutorIntersection',count(*) FILTER(WHERE workshop AND tutor)::bigint,
            'workshopResources',(SELECT count(DISTINCT resource_id)::bigint FROM source WHERE origin='WORKSHOP'),
            'tutorResources',(SELECT count(DISTINCT resource_id)::bigint FROM source WHERE origin='TUTOR'),
            'interactions',coalesce(sum(interactions),0)::bigint) AS metrics,
            coalesce(sum(interactions),0)::bigint AS receipt_count FROM students
        ) adopt ON TRUE
        LEFT JOIN LATERAL (
          SELECT jsonb_build_object('calls',count(*)::bigint,
            'inputTokens',CASE WHEN count(a.input_tokens)=0 THEN NULL ELSE sum(a.input_tokens)::bigint END,
            'knownInputCalls',count(a.input_tokens)::bigint,
            'outputTokens',CASE WHEN count(a.output_tokens)=0 THEN NULL ELSE sum(a.output_tokens)::bigint END,
            'knownOutputCalls',count(a.output_tokens)::bigint,
            'estimatedCostUsd',CASE WHEN count(a.estimated_cost_usd)=0 THEN NULL ELSE sum(a.estimated_cost_usd)::numeric END,
            'knownCostCalls',count(a.estimated_cost_usd)::bigint,
            'unknownTokenCalls',count(*) FILTER(WHERE a.input_tokens IS NULL OR a.output_tokens IS NULL)::bigint,
            'unknownCostCalls',count(*) FILTER(WHERE a.estimated_cost_usd IS NULL)::bigint) AS metrics
          FROM %2$I.ai_calls a
          WHERE a.tenant_id=w.tenant_id AND a.license_period_id=w.period_id AND w.window_to>w.window_from
            AND a.created_at>=w.window_from AND a.created_at<w.window_to
            AND (p_provider IS NULL OR a.provider=p_provider) AND (p_model IS NULL OR a.model=p_model)
            AND (p_include_simulated OR a.simulated=FALSE)
            AND (p_feature IS NULL OR %1$I.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)=p_feature)
        ) ai ON TRUE
        LEFT JOIN LATERAL (
          WITH entries AS (
            SELECT ce.currency,ce.category,ce.amount,
              greatest(0,least(ce.service_to,w.window_to)-greatest(ce.service_from,w.window_from))::numeric /
                nullif((ce.service_to-ce.service_from)::numeric,0) AS overlap_ratio
            FROM %1$I.tenant_period_cost_entries ce
            WHERE ce.tenant_id=w.tenant_id AND ce.license_period_id=w.period_id AND w.window_to>w.window_from
              AND ce.service_from<w.window_to AND ce.service_to>w.window_from
              AND NOT EXISTS(SELECT 1 FROM %1$I.tenant_period_cost_reversals cr
                WHERE cr.tenant_id=ce.tenant_id AND cr.license_period_id=ce.license_period_id AND cr.cost_entry_id=ce.id)
          ), grouped AS (
            SELECT currency,category,sum(amount*overlap_ratio)::numeric AS amount,count(*)::bigint AS entries,
              count(*) FILTER(WHERE overlap_ratio<1)::bigint AS partial_entries
            FROM entries WHERE overlap_ratio>0 GROUP BY currency,category
          )
          SELECT coalesce(jsonb_agg(jsonb_build_object('currency',currency,'category',category,'amount',round(amount,4),
              'entries',entries,'partialEntries',partial_entries) ORDER BY currency,category)
              FILTER(WHERE category<>'AI_RECONCILED'),'[]'::jsonb) AS documented,
            coalesce(jsonb_agg(jsonb_build_object('currency',currency,'amount',round(amount,4),'entries',entries,
              'partialEntries',partial_entries) ORDER BY currency)
              FILTER(WHERE category='AI_RECONCILED'),'[]'::jsonb) AS reconciled,
            coalesce(sum(partial_entries),0)::bigint AS partial_entries
          FROM grouped
        ) costs ON TRUE
      )
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'tenantId',tenant_id,'tenantName',tenant_name,'periodId',period_id,'periodName',period_name,'status',status,
        'startAt',start_at,'endAt',end_at,'windowFrom',window_from,'windowTo',window_to,'windowDays',window_days,'noOverlap',no_overlap,
        'capacity',capacity,'used',used,'available',greatest(capacity-used,0),'overage',greatest(used-capacity,0),
        'utilizationPct',CASE WHEN capacity=0 THEN NULL ELSE round(used::numeric*100/capacity,2) END,
        'adoption',adoption,'ai',ai,'documentedCosts',documented_costs,'reconciledAiCosts',reconciled_costs,
        'coverage',jsonb_build_object('receipts',receipt_count,'partialCostEntries',partial_cost_entries)
      ) ORDER BY ord),'[]'::jsonb) INTO rows FROM calculated;
      RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'pairs',rows);
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_institution_comparison(text,jsonb,text,bigint,bigint,integer,text,text,text,boolean) OWNER TO platform_analytics_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_institution_comparison(text,jsonb,text,bigint,bigint,integer,text,text,text,boolean) FROM PUBLIC,platform_analytics_owner',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_institution_comparison(text,jsonb,text,bigint,bigint,integer,text,text,text,boolean) TO platform_rw',control_schema);
  EXECUTE format('REVOKE platform_analytics_owner FROM %I',current_user);
END $$;
