-- AP-11-05: bounded operational/adoption aggregates. The runtime receives EXECUTE only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_operations_owner') THEN
    CREATE ROLE platform_operations_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_operations_owner'
      AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)) THEN
    RAISE EXCEPTION 'platform_operations_owner no cumple el perfil de rol de capacidad';
  END IF;
END $$;

DO $$
DECLARE app_schema text := current_schema();
  control_schema text := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_operations_owner,platform_rw',app_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_operations_owner,platform_rw',control_schema);
  EXECUTE format('GRANT platform_operations_owner TO %I',current_user);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_tenants_read ON %I.tenants',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_tenants_read ON %I.tenants FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (id,name,status) ON %I.tenants TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_ai_calls_read ON %I.ai_calls',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_ai_calls_read ON %I.ai_calls FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,created_at,latency_ms,simulated) ON %I.ai_calls TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_authoring_read ON %I.authoring_operations',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_authoring_read ON %I.authoring_operations FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,status,created_at,updated_at,duration_ms) ON %I.authoring_operations TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_generation_read ON %I.workshop_generation_operations',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_generation_read ON %I.workshop_generation_operations FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,status,created_at,updated_at) ON %I.workshop_generation_operations TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_documents_read ON %I.document_jobs',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_documents_read ON %I.document_jobs FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,status,created_at,updated_at,completed_at) ON %I.document_jobs TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_ingestions_read ON %I.knowledge_ingestions',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_ingestions_read ON %I.knowledge_ingestions FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,status,created_at,updated_at,completed_at) ON %I.knowledge_ingestions TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_tutor_turns_read ON %I.subject_tutor_turn_operations',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_tutor_turns_read ON %I.subject_tutor_turn_operations FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,status,created_at,updated_at) ON %I.subject_tutor_turn_operations TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_outbox_read ON %I.outbox_events',app_schema);
  EXECUTE format('CREATE POLICY platform_operations_outbox_read ON %I.outbox_events FOR SELECT TO platform_operations_owner USING (true)',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,event_type,status,created_at,processed_at) ON %I.outbox_events TO platform_operations_owner',app_schema);

  EXECUTE format('DROP POLICY IF EXISTS platform_operations_receipts_read ON %I.student_interaction_receipts',control_schema);
  EXECUTE format('CREATE POLICY platform_operations_receipts_read ON %I.student_interaction_receipts FOR SELECT TO platform_operations_owner USING (true)',control_schema);
  EXECUTE format('GRANT SELECT (tenant_id,student_key,origin,accepted_at,period_resolution) ON %I.student_interaction_receipts TO platform_operations_owner',control_schema);

  EXECUTE format('GRANT SELECT (id,role,status) ON %I.principals TO platform_operations_owner',control_schema);
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_operations_snapshot(
      p_actor_id text,p_tenant_id text,p_from bigint,p_to bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I SET statement_timeout='8s' AS $body$
    DECLARE rows jsonb := '[]'::jsonb; now_ms bigint; truncated boolean := false; tenant_rows integer := 0;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND role='platform_admin' AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_from IS NULL OR p_to IS NULL OR p_from<=0 OR p_to<=p_from OR p_to-p_from>8035200000 OR
         (p_tenant_id IS NOT NULL AND length(p_tenant_id) NOT BETWEEN 1 AND 64) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PLATFORM_OPERATIONS_FILTER_INVALID';
      END IF;
      IF p_tenant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','TENANT_NOT_FOUND');
      END IF;
      now_ms:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;

      WITH candidates AS (
        SELECT t.id,t.name,t.status FROM %2$I.tenants t
        WHERE p_tenant_id IS NULL OR t.id=p_tenant_id
        ORDER BY t.name,t.id LIMIT 101
      ), selected AS (
        SELECT * FROM candidates ORDER BY name,id LIMIT 100
      ), source_authoring AS (
        SELECT o.tenant_id,
          count(*) FILTER(WHERE o.status='PENDING')::bigint AS pending,
          count(*) FILTER(WHERE o.created_at>=p_from AND o.created_at<p_to)::bigint AS started_in_window,
          count(*) FILTER(WHERE o.status='COMPLETED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS completed_in_window,
          count(*) FILTER(WHERE o.status='FAILED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS failed_in_window,
          count(*) FILTER(WHERE o.status='CANCELLED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS cancelled_in_window,
          min(o.created_at) FILTER(WHERE o.status='PENDING') AS oldest_pending_at,
          percentile_disc(0.5) WITHIN GROUP(ORDER BY o.duration_ms) FILTER(WHERE o.status='COMPLETED' AND o.duration_ms>0 AND o.updated_at>=p_from AND o.updated_at<p_to) AS p50_duration_ms,
          percentile_disc(0.95) WITHIN GROUP(ORDER BY o.duration_ms) FILTER(WHERE o.status='COMPLETED' AND o.duration_ms>0 AND o.updated_at>=p_from AND o.updated_at<p_to) AS p95_duration_ms,
          count(*) FILTER(WHERE o.status='COMPLETED' AND o.duration_ms>0 AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS duration_samples
        FROM %2$I.authoring_operations o JOIN selected s ON s.id=o.tenant_id
        WHERE o.status='PENDING' OR o.created_at>=p_from AND o.created_at<p_to OR o.updated_at>=p_from AND o.updated_at<p_to
        GROUP BY o.tenant_id
      ), source_generation AS (
        SELECT o.tenant_id,
          count(*) FILTER(WHERE o.status IN ('PENDING','RUNNING'))::bigint AS pending,
          count(*) FILTER(WHERE o.created_at>=p_from AND o.created_at<p_to)::bigint AS started_in_window,
          count(*) FILTER(WHERE o.status='SUCCEEDED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS completed_in_window,
          count(*) FILTER(WHERE o.status='FAILED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS failed_in_window,
          count(*) FILTER(WHERE o.status='UNCERTAIN' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS uncertain_in_window,
          min(o.created_at) FILTER(WHERE o.status IN ('PENDING','RUNNING')) AS oldest_pending_at
        FROM %2$I.workshop_generation_operations o JOIN selected s ON s.id=o.tenant_id
        WHERE o.status IN ('PENDING','RUNNING') OR o.created_at>=p_from AND o.created_at<p_to OR o.updated_at>=p_from AND o.updated_at<p_to
        GROUP BY o.tenant_id
      ), source_documents AS (
        SELECT o.tenant_id,
          count(*) FILTER(WHERE o.status IN ('PENDING','PROCESSING'))::bigint AS pending,
          count(*) FILTER(WHERE o.created_at>=p_from AND o.created_at<p_to)::bigint AS started_in_window,
          count(*) FILTER(WHERE o.status='COMPLETED' AND o.completed_at>=p_from AND o.completed_at<p_to)::bigint AS completed_in_window,
          count(*) FILTER(WHERE o.status='FAILED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS failed_in_window,
          min(o.created_at) FILTER(WHERE o.status IN ('PENDING','PROCESSING')) AS oldest_pending_at
        FROM %2$I.document_jobs o JOIN selected s ON s.id=o.tenant_id
        WHERE o.status IN ('PENDING','PROCESSING') OR o.created_at>=p_from AND o.created_at<p_to OR o.updated_at>=p_from AND o.updated_at<p_to
        GROUP BY o.tenant_id
      ), source_ingestions AS (
        SELECT o.tenant_id,
          count(*) FILTER(WHERE o.status='PENDING')::bigint AS pending,
          count(*) FILTER(WHERE o.created_at>=p_from AND o.created_at<p_to)::bigint AS started_in_window,
          count(*) FILTER(WHERE o.status='COMPLETED' AND o.completed_at>=p_from AND o.completed_at<p_to)::bigint AS completed_in_window,
          count(*) FILTER(WHERE o.status='FAILED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS failed_in_window,
          min(o.created_at) FILTER(WHERE o.status='PENDING') AS oldest_pending_at
        FROM %2$I.knowledge_ingestions o JOIN selected s ON s.id=o.tenant_id
        WHERE o.status='PENDING' OR o.created_at>=p_from AND o.created_at<p_to OR o.updated_at>=p_from AND o.updated_at<p_to
        GROUP BY o.tenant_id
      ), source_tutor AS (
        SELECT o.tenant_id,
          count(*) FILTER(WHERE o.status='PENDING')::bigint AS pending,
          count(*) FILTER(WHERE o.created_at>=p_from AND o.created_at<p_to)::bigint AS started_in_window,
          count(*) FILTER(WHERE o.status='COMPLETED' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS completed_in_window,
          count(*) FILTER(WHERE o.status='UNKNOWN' AND o.updated_at>=p_from AND o.updated_at<p_to)::bigint AS unknown_in_window,
          min(o.created_at) FILTER(WHERE o.status='PENDING') AS oldest_pending_at
        FROM %2$I.subject_tutor_turn_operations o JOIN selected s ON s.id=o.tenant_id
        WHERE o.status='PENDING' OR o.created_at>=p_from AND o.created_at<p_to OR o.updated_at>=p_from AND o.updated_at<p_to
        GROUP BY o.tenant_id
      ), source_outbox AS (
        SELECT o.tenant_id,
          count(*) FILTER(WHERE o.status='PENDING')::bigint AS pending_publication,
          count(*) FILTER(WHERE o.created_at>=p_from AND o.created_at<p_to)::bigint AS events_created,
          count(*) FILTER(WHERE o.status='PUBLISHED' AND o.processed_at>=p_from AND o.processed_at<p_to)::bigint AS published_in_window,
          count(*) FILTER(WHERE o.status NOT IN ('PENDING','PUBLISHED','CANCELLED','FAILED') AND o.created_at>=p_from AND o.created_at<p_to)::bigint AS other_status_in_window,
          min(o.created_at) FILTER(WHERE o.status='PENDING') AS oldest_pending_at
        FROM %2$I.outbox_events o JOIN selected s ON s.id=o.tenant_id
        WHERE o.status='PENDING' OR o.created_at>=p_from AND o.created_at<p_to OR o.processed_at>=p_from AND o.processed_at<p_to
        GROUP BY o.tenant_id
      ), source_adoption AS (
        SELECT r.tenant_id,count(DISTINCT r.student_key)::bigint AS active_students,count(*)::bigint AS interactions,
          count(DISTINCT r.student_key) FILTER(WHERE r.origin='WORKSHOP')::bigint AS workshop_students,
          count(DISTINCT r.student_key) FILTER(WHERE r.origin='TUTOR')::bigint AS tutor_students,
          count(DISTINCT r.student_key) FILTER(WHERE r.origin='REINFORCEMENT')::bigint AS reinforcement_students,
          count(DISTINCT r.student_key) FILTER(WHERE r.period_resolution='ASSIGNED')::bigint AS licensed_students
        FROM %3$I.student_interaction_receipts r JOIN selected s ON s.id=r.tenant_id
        WHERE r.accepted_at>=p_from AND r.accepted_at<p_to
        GROUP BY r.tenant_id
      ), source_latency AS (
        SELECT a.tenant_id,count(*)::bigint AS samples,
          percentile_disc(0.5) WITHIN GROUP(ORDER BY a.latency_ms) AS p50_ms,
          percentile_disc(0.95) WITHIN GROUP(ORDER BY a.latency_ms) AS p95_ms
        FROM %2$I.ai_calls a JOIN selected s ON s.id=a.tenant_id
        WHERE a.created_at>=p_from AND a.created_at<p_to AND a.latency_ms>0 AND a.simulated=FALSE
        GROUP BY a.tenant_id
      ), projected AS (
        SELECT s.id,s.name,s.status,
          jsonb_build_object('pending',coalesce(a.pending,0),'startedInWindow',coalesce(a.started_in_window,0),
            'completedInWindow',coalesce(a.completed_in_window,0),'failedInWindow',coalesce(a.failed_in_window,0),
            'cancelledInWindow',coalesce(a.cancelled_in_window,0),'oldestPendingAt',a.oldest_pending_at,
            'p50DurationMs',a.p50_duration_ms,'p95DurationMs',a.p95_duration_ms,'durationSamples',coalesce(a.duration_samples,0)) AS authoring,
          jsonb_build_object('pending',coalesce(g.pending,0),'startedInWindow',coalesce(g.started_in_window,0),
            'completedInWindow',coalesce(g.completed_in_window,0),'failedInWindow',coalesce(g.failed_in_window,0),
            'uncertainInWindow',coalesce(g.uncertain_in_window,0),'oldestPendingAt',g.oldest_pending_at) AS generation,
          jsonb_build_object('pending',coalesce(d.pending,0),'startedInWindow',coalesce(d.started_in_window,0),
            'completedInWindow',coalesce(d.completed_in_window,0),'failedInWindow',coalesce(d.failed_in_window,0),
            'oldestPendingAt',d.oldest_pending_at) AS documents,
          jsonb_build_object('pending',coalesce(k.pending,0),'startedInWindow',coalesce(k.started_in_window,0),
            'completedInWindow',coalesce(k.completed_in_window,0),'failedInWindow',coalesce(k.failed_in_window,0),
            'oldestPendingAt',k.oldest_pending_at) AS knowledge,
          jsonb_build_object('pending',coalesce(t.pending,0),'startedInWindow',coalesce(t.started_in_window,0),
            'completedInWindow',coalesce(t.completed_in_window,0),'unknownInWindow',coalesce(t.unknown_in_window,0),
            'oldestPendingAt',t.oldest_pending_at) AS tutor,
          jsonb_build_object('pendingPublication',coalesce(o.pending_publication,0),'eventsCreated',coalesce(o.events_created,0),
            'publishedInWindow',coalesce(o.published_in_window,0),'otherStatusInWindow',coalesce(o.other_status_in_window,0),
            'oldestPendingAt',o.oldest_pending_at) AS outbox,
          jsonb_build_object('activeStudents',coalesce(ad.active_students,0),'interactions',coalesce(ad.interactions,0),
            'workshopStudents',coalesce(ad.workshop_students,0),'tutorStudents',coalesce(ad.tutor_students,0),
            'reinforcementStudents',coalesce(ad.reinforcement_students,0),'licensedStudents',coalesce(ad.licensed_students,0)) AS adoption,
          jsonb_build_object('samples',coalesce(l.samples,0),'p50Ms',l.p50_ms,'p95Ms',l.p95_ms) AS ai_latency
        FROM selected s LEFT JOIN source_authoring a ON a.tenant_id=s.id
        LEFT JOIN source_generation g ON g.tenant_id=s.id LEFT JOIN source_documents d ON d.tenant_id=s.id
        LEFT JOIN source_ingestions k ON k.tenant_id=s.id LEFT JOIN source_tutor t ON t.tenant_id=s.id
        LEFT JOIN source_outbox o ON o.tenant_id=s.id LEFT JOIN source_adoption ad ON ad.tenant_id=s.id
        LEFT JOIN source_latency l ON l.tenant_id=s.id
      )
      SELECT coalesce(jsonb_agg(jsonb_build_object('tenantId',id,'name',name,'status',status,
        'operations',jsonb_build_object('authoring',authoring,'workshopGeneration',generation,'documentExtraction',documents,
          'courseKnowledge',knowledge,'tutorTurns',tutor,'outboxPublication',outbox),
        'adoption',adoption,'aiLatency',ai_latency) ORDER BY name,id),'[]'::jsonb)
      INTO rows FROM projected;
      SELECT count(*)::integer INTO tenant_rows FROM %2$I.tenants WHERE p_tenant_id IS NULL OR id=p_tenant_id;
      truncated:=tenant_rows>100;
      RETURN jsonb_build_object('status','OK','generatedAt',now_ms,'asOf',now_ms,'from',p_from,'to',p_to,
        'timezone','America/Bogota','tenantCount',jsonb_array_length(rows),'truncated',truncated,'tenants',rows,
        'quality',jsonb_build_object('adoptionBasis','ACCEPTED_INTERACTION_PSEUDONYMOUS_STUDENT_KEY',
          'accountActivity','NOT_AVAILABLE','outboxIsPgBossBacklog','false','aiLatencyBasis','RECORDED_NON_SIMULATED_CALLS'));
    END $body$
  $fn$,control_schema,app_schema,control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_operations_snapshot(text,text,bigint,bigint) OWNER TO platform_operations_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_operations_snapshot(text,text,bigint,bigint) FROM PUBLIC,platform_operations_owner',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_operations_snapshot(text,text,bigint,bigint) TO platform_rw',control_schema);
  EXECUTE format('REVOKE platform_operations_owner FROM %I',current_user);
END $$;
