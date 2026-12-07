-- AP-11-02b: durable, tenant-scoped student interaction receipts and license activation.
-- Runtime gets a narrow capability, never direct access to the control ledger.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
BEGIN
  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.student_interaction_receipts (
      tenant_id varchar(64) NOT NULL REFERENCES %2$I.tenants(id) ON DELETE RESTRICT,
      interaction_id varchar(128) NOT NULL,
      student_key char(64) NOT NULL CHECK (student_key ~ '^[0-9a-f]{64}$'),
      origin varchar(24) NOT NULL CHECK (origin IN ('WORKSHOP','TUTOR','REINFORCEMENT')),
      resource_id varchar(128) NOT NULL CHECK (length(btrim(resource_id)) BETWEEN 1 AND 128),
      request_hash char(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
      accepted_at bigint NOT NULL CHECK (accepted_at > 0),
      recorded_at bigint NOT NULL CHECK (recorded_at > 0),
      license_period_id varchar(64),
      period_resolution varchar(24) NOT NULL CHECK (period_resolution IN ('ASSIGNED','NO_ACTIVE_PERIOD','AMBIGUOUS_PERIOD')),
      activation_created boolean NOT NULL DEFAULT false,
      PRIMARY KEY (tenant_id,interaction_id),
      FOREIGN KEY (tenant_id,license_period_id) REFERENCES %1$I.tenant_license_periods(tenant_id,id) ON DELETE RESTRICT,
      CHECK ((period_resolution='ASSIGNED' AND license_period_id IS NOT NULL) OR
             (period_resolution<>'ASSIGNED' AND license_period_id IS NULL)),
      CHECK (NOT activation_created OR period_resolution='ASSIGNED')
    )
  $ddl$,control_schema,app_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS student_interaction_receipts_period_time_idx ON %I.student_interaction_receipts(tenant_id,license_period_id,accepted_at)',control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS student_interaction_receipts_student_idx ON %I.student_interaction_receipts(tenant_id,student_key,accepted_at)',control_schema);

  EXECUTE format('ALTER TABLE %I.student_interaction_receipts ENABLE ROW LEVEL SECURITY',control_schema);
  EXECUTE format('ALTER TABLE %I.student_interaction_receipts FORCE ROW LEVEL SECURITY',control_schema);
  EXECUTE format('DROP POLICY IF EXISTS student_interaction_platform_scope ON %I.student_interaction_receipts',control_schema);
  EXECUTE format('CREATE POLICY student_interaction_platform_scope ON %I.student_interaction_receipts FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))',control_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw',control_schema);
  EXECUTE format('REVOKE ALL ON %I.student_interaction_receipts,%I.license_activations FROM PUBLIC,app_rw,platform_rw',control_schema,control_schema);
  EXECUTE format('GRANT SELECT,INSERT ON %I.student_interaction_receipts,%I.license_activations TO platform_provisioner',control_schema,control_schema);

  EXECUTE format('ALTER TABLE %I.ai_calls ADD COLUMN IF NOT EXISTS interaction_id varchar(128)',app_schema);
  EXECUTE format('ALTER TABLE %I.ai_calls ADD COLUMN IF NOT EXISTS license_period_id varchar(64)',app_schema);
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='ai_calls_license_period_fk' AND conrelid=format('%I.ai_calls',app_schema)::regclass) THEN
    EXECUTE format('ALTER TABLE %I.ai_calls ADD CONSTRAINT ai_calls_license_period_fk FOREIGN KEY(tenant_id,license_period_id) REFERENCES %I.tenant_license_periods(tenant_id,id) ON DELETE RESTRICT',app_schema,control_schema);
  END IF;
  EXECUTE format('CREATE INDEX IF NOT EXISTS ai_calls_license_interaction_idx ON %I.ai_calls(tenant_id,license_period_id,interaction_id,created_at) WHERE interaction_id IS NOT NULL',app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_record_student_interaction(
      p_tenant_id text,p_student_id text,p_interaction_id text,p_student_key text,p_origin text,p_resource_id text,p_request_hash text
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE old_receipt record; student_role text; student_status text; accepted bigint; active_count integer; period_id text;
      resolution text; activated boolean := false; recorded bigint;
    BEGIN
      IF current_setting('app.tenant_id',true) IS DISTINCT FROM p_tenant_id THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='STUDENT_INTERACTION_TENANT_MISMATCH';
      END IF;
      IF length(p_interaction_id) NOT BETWEEN 8 AND 128 OR length(p_resource_id) NOT BETWEEN 1 AND 128 OR
         p_student_key !~ '^[0-9a-f]{64}$' OR p_request_hash !~ '^[0-9a-f]{64}$' OR
         p_origin NOT IN ('WORKSHOP','TUTOR','REINFORCEMENT') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='STUDENT_INTERACTION_INVALID';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='STUDENT_INTERACTION_TENANT_INACTIVE';
      END IF;
      SELECT role,status INTO student_role,student_status FROM %2$I.users WHERE tenant_id=p_tenant_id AND id=p_student_id;
      IF NOT FOUND OR student_role<>'estudiante' OR student_status<>'ACTIVE' THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='STUDENT_INTERACTION_ACTOR_INVALID';
      END IF;

      PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id||':interaction:'||p_interaction_id,0));
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      SELECT * INTO old_receipt FROM %1$I.student_interaction_receipts
        WHERE tenant_id=p_tenant_id AND interaction_id=p_interaction_id FOR UPDATE;
      IF FOUND THEN
        IF old_receipt.request_hash<>p_request_hash OR old_receipt.student_key<>p_student_key OR
           old_receipt.origin<>p_origin OR old_receipt.resource_id<>p_resource_id THEN
          RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='STUDENT_INTERACTION_IDEMPOTENCY_CONFLICT';
        END IF;
        RETURN jsonb_build_object('status','REPLAYED','interactionId',old_receipt.interaction_id,'licensePeriodId',old_receipt.license_period_id,
          'periodResolution',old_receipt.period_resolution,'activationCreated',old_receipt.activation_created,
          'acceptedAt',old_receipt.accepted_at,'recordedAt',old_receipt.recorded_at);
      END IF;

      accepted:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
      SELECT count(*)::integer,min(id) INTO active_count,period_id FROM %1$I.tenant_license_periods
        WHERE tenant_id=p_tenant_id AND status='CONFIRMED' AND start_at<=accepted AND accepted<end_at;
      resolution:=CASE WHEN active_count=1 THEN 'ASSIGNED' WHEN active_count=0 THEN 'NO_ACTIVE_PERIOD' ELSE 'AMBIGUOUS_PERIOD' END;
      IF active_count<>1 THEN period_id:=NULL; END IF;
      IF period_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id||':license:'||period_id||':'||p_student_key,0));
        INSERT INTO %1$I.license_activations(tenant_id,license_period_id,student_key,first_interaction_id,origin,activated_at,recorded_at,provenance)
          VALUES(p_tenant_id,period_id,p_student_key,p_interaction_id,p_origin,accepted,accepted,'LIVE')
          ON CONFLICT(tenant_id,license_period_id,student_key) DO NOTHING;
        activated:=FOUND;
      END IF;
      recorded:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
      INSERT INTO %1$I.student_interaction_receipts(tenant_id,interaction_id,student_key,origin,resource_id,request_hash,accepted_at,recorded_at,
        license_period_id,period_resolution,activation_created)
        VALUES(p_tenant_id,p_interaction_id,p_student_key,p_origin,p_resource_id,p_request_hash,accepted,recorded,period_id,resolution,activated);
      RETURN jsonb_build_object('status','RECORDED','interactionId',p_interaction_id,'licensePeriodId',period_id,
        'periodResolution',resolution,'activationCreated',activated,'acceptedAt',accepted,'recordedAt',recorded);
    END $body$
  $fn$,control_schema,app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_record_student_interaction(text,text,text,text,text,text,text) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_record_student_interaction(text,text,text,text,text,text,text) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_record_student_interaction(text,text,text,text,text,text,text) TO app_rw',control_schema);
  EXECUTE format('COMMENT ON TABLE %I.student_interaction_receipts IS %L',control_schema,'Recibo mínimo y pseudonimizado de una interacción pedagógica aceptada; fuente de verdad para asignación de licencia y deduplicación.');
END $$;
