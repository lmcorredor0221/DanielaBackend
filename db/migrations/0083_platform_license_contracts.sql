-- AP-11-02a: versioned institutional license periods and documented costs.
-- Global access is exposed only through narrow SECURITY DEFINER capabilities.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') THEN
    RAISE EXCEPTION 'AP-11-02a requiere los roles globales existentes';
  END IF;

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.tenant_license_periods (
      tenant_id varchar(64) NOT NULL REFERENCES %2$I.tenants(id) ON DELETE RESTRICT,
      id varchar(64) NOT NULL,
      academic_period_id varchar(64),
      name varchar(120) NOT NULL,
      timezone varchar(64) NOT NULL,
      start_at bigint NOT NULL,
      end_at bigint NOT NULL,
      contract_reference varchar(128),
      status varchar(16) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CONFIRMED','CANCELLED','CLOSED')),
      version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
      current_revision integer NOT NULL DEFAULT 0 CHECK (current_revision >= 0),
      created_by_platform_id varchar(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL,
      confirmed_at bigint,
      cancelled_at bigint,
      closed_at bigint,
      PRIMARY KEY (tenant_id,id),
      CONSTRAINT tenant_license_period_window_check CHECK (start_at > 0 AND end_at > start_at),
      CONSTRAINT tenant_license_period_name_check CHECK (length(btrim(name)) BETWEEN 2 AND 120),
      CONSTRAINT tenant_license_period_timezone_check CHECK (length(btrim(timezone)) BETWEEN 1 AND 64),
      CONSTRAINT tenant_license_academic_period_fk FOREIGN KEY (tenant_id,academic_period_id)
        REFERENCES %2$I.academic_periods(tenant_id,id) ON DELETE RESTRICT
    )
  $ddl$, control_schema, app_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS tenant_license_periods_tenant_window_idx ON %I.tenant_license_periods(tenant_id,start_at,end_at)', control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS tenant_license_periods_tenant_status_idx ON %I.tenant_license_periods(tenant_id,status,updated_at DESC)', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.tenant_license_period_revisions (
      tenant_id varchar(64) NOT NULL,
      license_period_id varchar(64) NOT NULL,
      version integer NOT NULL CHECK (version > 0),
      capacity integer NOT NULL CHECK (capacity > 0),
      unit_price numeric(16,4) CHECK (unit_price IS NULL OR unit_price >= 0),
      contract_total numeric(16,4) CHECK (contract_total IS NULL OR contract_total >= 0),
      currency char(3),
      tax_basis varchar(20) NOT NULL CHECK (tax_basis IN ('INCLUDED','EXCLUDED','NOT_APPLICABLE')),
      effective_at bigint NOT NULL CHECK (effective_at > 0),
      recorded_at bigint NOT NULL,
      actor_id varchar(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      reason varchar(500) NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
      previous_version integer,
      PRIMARY KEY (tenant_id,license_period_id,version),
      FOREIGN KEY (tenant_id,license_period_id) REFERENCES %1$I.tenant_license_periods(tenant_id,id) ON DELETE RESTRICT,
      FOREIGN KEY (tenant_id,license_period_id,previous_version)
        REFERENCES %1$I.tenant_license_period_revisions(tenant_id,license_period_id,version) ON DELETE RESTRICT,
      CHECK ((unit_price IS NULL AND contract_total IS NULL AND currency IS NULL) OR currency ~ '^[A-Z]{3}$')
    )
  $ddl$, control_schema, control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS tenant_license_revisions_history_idx ON %I.tenant_license_period_revisions(tenant_id,license_period_id,version DESC)', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.license_activations (
      tenant_id varchar(64) NOT NULL,
      license_period_id varchar(64) NOT NULL,
      student_key char(64) NOT NULL CHECK (student_key ~ '^[0-9a-f]{64}$'),
      first_interaction_id varchar(128) NOT NULL,
      origin varchar(24) NOT NULL CHECK (origin IN ('WORKSHOP','TUTOR','REINFORCEMENT')),
      activated_at bigint NOT NULL CHECK (activated_at > 0),
      recorded_at bigint NOT NULL,
      provenance varchar(16) NOT NULL DEFAULT 'LIVE' CHECK (provenance IN ('LIVE','BACKFILL')),
      PRIMARY KEY (tenant_id,license_period_id,student_key),
      UNIQUE (tenant_id,first_interaction_id),
      FOREIGN KEY (tenant_id,license_period_id) REFERENCES %1$I.tenant_license_periods(tenant_id,id) ON DELETE RESTRICT
    )
  $ddl$, control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS license_activations_period_time_idx ON %I.license_activations(tenant_id,license_period_id,activated_at)', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.tenant_period_cost_entries (
      tenant_id varchar(64) NOT NULL,
      license_period_id varchar(64) NOT NULL,
      id varchar(64) NOT NULL,
      category varchar(24) NOT NULL CHECK (category IN ('INFRASTRUCTURE','SUPPORT','OTHER','AI_RECONCILED')),
      amount numeric(16,4) NOT NULL CHECK (amount > 0),
      currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
      service_from bigint NOT NULL CHECK (service_from > 0),
      service_to bigint NOT NULL CHECK (service_to > service_from),
      source_type varchar(16) NOT NULL CHECK (source_type IN ('MANUAL','DOCUMENT','IMPORT','INVOICE')),
      source_reference varchar(160) NOT NULL CHECK (length(btrim(source_reference)) > 0),
      allocation_method varchar(20) NOT NULL CHECK (allocation_method IN ('DIRECT','SHARED','NOT_APPLICABLE')),
      coverage_reference varchar(160),
      note varchar(1000),
      actor_id varchar(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      recorded_at bigint NOT NULL,
      PRIMARY KEY (tenant_id,license_period_id,id),
      UNIQUE (tenant_id,source_type,source_reference),
      FOREIGN KEY (tenant_id,license_period_id) REFERENCES %1$I.tenant_license_periods(tenant_id,id) ON DELETE RESTRICT,
      CHECK (category <> 'AI_RECONCILED' OR length(btrim(coalesce(coverage_reference,''))) > 0)
    )
  $ddl$, control_schema, control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS tenant_period_cost_entries_window_idx ON %I.tenant_period_cost_entries(tenant_id,license_period_id,service_from,service_to)', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.tenant_period_cost_reversals (
      tenant_id varchar(64) NOT NULL,
      license_period_id varchar(64) NOT NULL,
      id varchar(64) NOT NULL,
      cost_entry_id varchar(64) NOT NULL,
      actor_id varchar(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      reason varchar(500) NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
      idempotency_key varchar(128) NOT NULL,
      request_hash varchar(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
      recorded_at bigint NOT NULL,
      PRIMARY KEY (tenant_id,license_period_id,id),
      UNIQUE (tenant_id,license_period_id,cost_entry_id),
      UNIQUE (tenant_id,idempotency_key),
      FOREIGN KEY (tenant_id,license_period_id,cost_entry_id)
        REFERENCES %1$I.tenant_period_cost_entries(tenant_id,license_period_id,id) ON DELETE RESTRICT
    )
  $ddl$, control_schema, control_schema);

  FOREACH control_schema IN ARRAY ARRAY[
    CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END
  ] LOOP
    EXECUTE format('ALTER TABLE %I.tenant_license_periods ENABLE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_license_periods FORCE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_license_period_revisions ENABLE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_license_period_revisions FORCE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.license_activations ENABLE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.license_activations FORCE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_period_cost_entries ENABLE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_period_cost_entries FORCE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_period_cost_reversals ENABLE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_period_cost_reversals FORCE ROW LEVEL SECURITY', control_schema);
    EXECUTE format('DROP POLICY IF EXISTS license_period_platform_scope ON %I.tenant_license_periods', control_schema);
    EXECUTE format('DROP POLICY IF EXISTS license_revision_platform_scope ON %I.tenant_license_period_revisions', control_schema);
    EXECUTE format('DROP POLICY IF EXISTS license_activation_platform_scope ON %I.license_activations', control_schema);
    EXECUTE format('DROP POLICY IF EXISTS license_activation_app_scope ON %I.license_activations', control_schema);
    EXECUTE format('DROP POLICY IF EXISTS period_cost_platform_scope ON %I.tenant_period_cost_entries', control_schema);
    EXECUTE format('DROP POLICY IF EXISTS period_cost_reversal_platform_scope ON %I.tenant_period_cost_reversals', control_schema);
    EXECUTE format('CREATE POLICY license_period_platform_scope ON %I.tenant_license_periods FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);
    EXECUTE format('CREATE POLICY license_revision_platform_scope ON %I.tenant_license_period_revisions FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);
    EXECUTE format('CREATE POLICY license_activation_platform_scope ON %I.license_activations FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);
    EXECUTE format('CREATE POLICY license_activation_app_scope ON %I.license_activations FOR INSERT TO app_rw WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);
    EXECUTE format('CREATE POLICY period_cost_platform_scope ON %I.tenant_period_cost_entries FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);
    EXECUTE format('CREATE POLICY period_cost_reversal_platform_scope ON %I.tenant_period_cost_reversals FOR ALL TO platform_provisioner USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', control_schema);
    EXECUTE format('REVOKE ALL ON %I.tenant_license_periods,%I.tenant_license_period_revisions,%I.tenant_period_cost_entries,%I.tenant_period_cost_reversals FROM PUBLIC,app_rw,platform_rw', control_schema,control_schema,control_schema,control_schema);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I.tenant_license_periods TO platform_provisioner', control_schema);
    EXECUTE format('GRANT SELECT,INSERT ON %I.tenant_license_period_revisions,%I.tenant_period_cost_entries,%I.tenant_period_cost_reversals TO platform_provisioner', control_schema,control_schema,control_schema);
    EXECUTE format('GRANT SELECT ON %I.license_activations TO platform_provisioner', control_schema);
    EXECUTE format('GRANT SELECT,INSERT ON %I.license_activations TO app_rw', control_schema);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner,platform_rw', control_schema);
    EXECUTE format('GRANT SELECT ON %I.tenants,%I.academic_periods TO platform_provisioner', app_schema,app_schema);
    EXECUTE format('GRANT INSERT ON %I.audit_events TO platform_provisioner', control_schema);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I.operations TO platform_provisioner', control_schema);
  END LOOP;

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_list_tenant_license_periods(p_actor_id text,p_tenant_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE result jsonb;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','NOT_FOUND','periods','[]'::jsonb);
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'tenantId',p.tenant_id,'id',p.id,'academicPeriodId',p.academic_period_id,'name',p.name,'timezone',p.timezone,
        'startAt',p.start_at,'endAt',p.end_at,'contractReference',p.contract_reference,'status',p.status,
        'version',p.version,'currentRevision',p.current_revision,'capacity',r.capacity,'unitPrice',r.unit_price,
        'contractTotal',r.contract_total,'currency',r.currency,'taxBasis',r.tax_basis,'createdAt',p.created_at,'updatedAt',p.updated_at
      ) ORDER BY p.start_at,p.id),'[]'::jsonb) INTO result
      FROM %1$I.tenant_license_periods p LEFT JOIN %1$I.tenant_license_period_revisions r
        ON r.tenant_id=p.tenant_id AND r.license_period_id=p.id AND r.version=p.current_revision
      WHERE p.tenant_id=p_tenant_id;
      RETURN jsonb_build_object('status','OK','periods',result);
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_create_tenant_license_period(
      p_actor_id text,p_tenant_id text,p_period_id text,p_name text,p_academic_period_id text,p_timezone text,
      p_start_at bigint,p_end_at bigint,p_contract_reference text,p_idempotency_key text,p_request_hash text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE old_op record; result jsonb; op_id text;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_start_at<=0 OR p_end_at<=p_start_at OR length(btrim(p_name)) NOT BETWEEN 2 AND 120 OR length(btrim(p_timezone)) NOT BETWEEN 1 AND 64 OR
        p_idempotency_key !~ '^[A-Za-z0-9_.:-]{16,128}$' OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_LICENSE_PERIOD';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id||':LICENSE_PERIOD_CREATE:'||p_idempotency_key,0));
      SELECT * INTO old_op FROM %1$I.operations WHERE actor_id=p_actor_id AND action='LICENSE_PERIOD_CREATE' AND idempotency_key=p_idempotency_key FOR UPDATE;
      IF FOUND THEN
        IF old_op.request_hash<>p_request_hash THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
        RETURN old_op.result;
      END IF;
      IF NOT EXISTS(SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      INSERT INTO %1$I.tenant_license_periods(tenant_id,id,academic_period_id,name,timezone,start_at,end_at,contract_reference,status,
        version,current_revision,created_by_platform_id,created_at,updated_at)
      VALUES(p_tenant_id,p_period_id,p_academic_period_id,nullif(btrim(p_name),''),nullif(btrim(p_timezone),''),p_start_at,p_end_at,
        nullif(btrim(coalesce(p_contract_reference,'')),''),'DRAFT',0,0,p_actor_id,p_now,p_now);
      result:=jsonb_build_object('status','CREATED','tenantId',p_tenant_id,'id',p_period_id,'academicPeriodId',p_academic_period_id,
        'name',btrim(p_name),'timezone',btrim(p_timezone),'startAt',p_start_at,'endAt',p_end_at,
        'contractReference',nullif(btrim(coalesce(p_contract_reference,'')),''),'periodStatus','DRAFT','version',0,'currentRevision',0,'createdAt',p_now,'updatedAt',p_now);
      op_id:='lop_'||md5(p_actor_id||':LICENSE_PERIOD_CREATE:'||p_idempotency_key);
      INSERT INTO %1$I.operations(id,actor_id,action,target_tenant_id,idempotency_key,request_hash,status,result,created_at,updated_at)
        VALUES(op_id,p_actor_id,'LICENSE_PERIOD_CREATE',p_tenant_id,p_idempotency_key,p_request_hash,'COMPLETED',result,p_now,p_now);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_period_id||':created:'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL','LICENSE_PERIOD_CREATED',p_tenant_id,
          'license_period',p_period_id,'SUCCESS',md5(p_period_id||':created:'||p_now::text),jsonb_build_object('status','DRAFT'),p_now);
      RETURN result;
    END $body$
  $fn$,control_schema,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_command_tenant_license_period(
      p_actor_id text,p_tenant_id text,p_period_id text,p_action text,p_expected_version integer,p_payload jsonb,
      p_idempotency_key text,p_request_hash text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE p record; old_op record; new_version integer; revision_version integer; cap integer; effective bigint;
      unit numeric(16,4); total numeric(16,4); curr text; tax text; why text; usage_count integer; result jsonb; op_id text;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_action NOT IN ('CONFIRM','AMEND','CLOSE','CANCEL') OR p_expected_version<0 OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR
        p_idempotency_key !~ '^[A-Za-z0-9_.:-]{16,128}$' OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_LICENSE_PERIOD_COMMAND';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id||':LICENSE_PERIOD_'||p_action||':'||p_idempotency_key,0));
      PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id||':LICENSE_PERIOD:'||p_period_id,0));
      PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id||':LICENSE_COVERAGE_OVERLAP',0));
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO old_op FROM %1$I.operations WHERE actor_id=p_actor_id AND action=('LICENSE_PERIOD_'||p_action) AND idempotency_key=p_idempotency_key FOR UPDATE;
      IF FOUND THEN
        IF old_op.request_hash<>p_request_hash THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
        RETURN old_op.result;
      END IF;
      SELECT * INTO p FROM %1$I.tenant_license_periods WHERE tenant_id=p_tenant_id AND id=p_period_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF p.version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',p.version); END IF;
      why:=nullif(btrim(coalesce(p_payload->>'reason','')),'');
      IF length(coalesce(why,''))<3 OR length(why)>500 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_LICENSE_PERIOD_REASON'; END IF;
      CASE WHEN p_action IN ('CONFIRM','AMEND') THEN
          cap:=nullif(p_payload->>'capacity','')::integer;
          effective:=nullif(p_payload->>'effectiveAt','')::bigint;
          unit:=nullif(p_payload->>'unitPrice','')::numeric;
          total:=nullif(p_payload->>'contractTotal','')::numeric;
          curr:=nullif(p_payload->>'currency',''); tax:=coalesce(nullif(p_payload->>'taxBasis',''),'NOT_APPLICABLE');
          IF cap IS NULL OR cap<=0 OR cap>100000000 OR effective IS NULL OR effective<=0 OR tax NOT IN ('INCLUDED','EXCLUDED','NOT_APPLICABLE') OR
            ((unit IS NOT NULL OR total IS NOT NULL) AND curr !~ '^[A-Z]{3}$') OR (curr IS NOT NULL AND curr !~ '^[A-Z]{3}$') OR
            effective<p.start_at OR effective>=p.end_at OR
            coalesce(length(why),0)<3 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_LICENSE_TERMS'; END IF;
          IF p_action='CONFIRM' THEN
            IF p.status<>'DRAFT' OR p.version<>0 THEN RETURN jsonb_build_object('status','INVALID_TRANSITION','version',p.version); END IF;
            IF EXISTS(SELECT 1 FROM %1$I.tenant_license_periods x WHERE x.tenant_id=p_tenant_id AND x.id<>p_period_id AND x.status IN ('CONFIRMED','CLOSED')
              AND x.start_at<p.end_at AND p.start_at<x.end_at) THEN RETURN jsonb_build_object('status','LICENSE_PERIOD_OVERLAP'); END IF;
            revision_version:=1;
            INSERT INTO %1$I.tenant_license_period_revisions(tenant_id,license_period_id,version,capacity,unit_price,contract_total,currency,tax_basis,effective_at,recorded_at,actor_id,reason)
              VALUES(p_tenant_id,p_period_id,revision_version,cap,unit,total,curr,tax,effective,p_now,p_actor_id,why);
            UPDATE %1$I.tenant_license_periods SET status='CONFIRMED',version=version+1,current_revision=revision_version,confirmed_at=p_now,updated_at=p_now
              WHERE tenant_id=p_tenant_id AND id=p_period_id RETURNING * INTO p;
          ELSE
            IF p.status<>'CONFIRMED' OR p.current_revision<=0 THEN RETURN jsonb_build_object('status','INVALID_TRANSITION','version',p.version); END IF;
            SELECT coalesce(count(*),0)::integer INTO usage_count FROM %1$I.license_activations WHERE tenant_id=p_tenant_id AND license_period_id=p_period_id;
            IF cap<usage_count THEN RETURN jsonb_build_object('status','CAPACITY_BELOW_USAGE','used',usage_count); END IF;
            revision_version:=p.current_revision+1;
            INSERT INTO %1$I.tenant_license_period_revisions(tenant_id,license_period_id,version,capacity,unit_price,contract_total,currency,tax_basis,effective_at,recorded_at,actor_id,reason,previous_version)
              VALUES(p_tenant_id,p_period_id,revision_version,cap,unit,total,curr,tax,effective,p_now,p_actor_id,why,p.current_revision);
            UPDATE %1$I.tenant_license_periods SET version=version+1,current_revision=revision_version,updated_at=p_now
              WHERE tenant_id=p_tenant_id AND id=p_period_id RETURNING * INTO p;
          END IF;
        WHEN p_action='CLOSE' THEN
          IF p.status<>'CONFIRMED' THEN RETURN jsonb_build_object('status','INVALID_TRANSITION','version',p.version); END IF;
          UPDATE %1$I.tenant_license_periods SET status='CLOSED',version=version+1,closed_at=p_now,updated_at=p_now
            WHERE tenant_id=p_tenant_id AND id=p_period_id RETURNING * INTO p;
        WHEN p_action='CANCEL' THEN
          IF p.status NOT IN ('DRAFT','CONFIRMED') THEN RETURN jsonb_build_object('status','INVALID_TRANSITION','version',p.version); END IF;
          SELECT coalesce(count(*),0)::integer INTO usage_count FROM %1$I.license_activations WHERE tenant_id=p_tenant_id AND license_period_id=p_period_id;
          IF usage_count>0 THEN RETURN jsonb_build_object('status','PERIOD_HAS_ACTIVATIONS','used',usage_count); END IF;
          UPDATE %1$I.tenant_license_periods SET status='CANCELLED',version=version+1,cancelled_at=p_now,updated_at=p_now
            WHERE tenant_id=p_tenant_id AND id=p_period_id RETURNING * INTO p;
      END CASE;
      IF p.current_revision>0 AND p_action IN ('CLOSE','CANCEL') THEN
        SELECT capacity INTO cap FROM %1$I.tenant_license_period_revisions
          WHERE tenant_id=p_tenant_id AND license_period_id=p_period_id AND version=p.current_revision;
      END IF;
      result:=jsonb_build_object('status','UPDATED','tenantId',p.tenant_id,'id',p.id,'statusValue',p.status,'version',p.version,
        'currentRevision',p.current_revision,'updatedAt',p.updated_at,'capacity',CASE WHEN p.current_revision>0 THEN cap ELSE NULL END);
      op_id:='lop_'||md5(p_actor_id||':LICENSE_PERIOD_'||p_action||':'||p_idempotency_key);
      INSERT INTO %1$I.operations(id,actor_id,action,target_tenant_id,idempotency_key,request_hash,status,result,created_at,updated_at)
        VALUES(op_id,p_actor_id,'LICENSE_PERIOD_'||p_action,p_tenant_id,p_idempotency_key,p_request_hash,'COMPLETED',result,p_now,p_now);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_period_id||':'||p_action||':'||p_idempotency_key),p_actor_id,'AUTHENTICATED_PRINCIPAL',
          CASE p_action WHEN 'CONFIRM' THEN 'LICENSE_PERIOD_CONFIRMED' WHEN 'AMEND' THEN 'LICENSE_PERIOD_AMENDED' WHEN 'CLOSE' THEN 'LICENSE_PERIOD_CLOSED' ELSE 'LICENSE_PERIOD_CANCELLED' END,p_tenant_id,
          'license_period',p_period_id,'SUCCESS',md5(p_period_id||':'||p_action||':'||p_idempotency_key),jsonb_build_object('version',p.version,'reason',why),p_now);
      RETURN result;
    END $body$
  $fn$,control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_list_tenant_license_history(p_actor_id text,p_tenant_id text,p_period_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE revisions jsonb; costs jsonb;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      IF NOT EXISTS(SELECT 1 FROM %1$I.tenant_license_periods WHERE tenant_id=p_tenant_id AND id=p_period_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('tenantId',tenant_id,'periodId',license_period_id,'version',version,'capacity',capacity,
        'unitPrice',unit_price,'contractTotal',contract_total,'currency',currency,'taxBasis',tax_basis,'effectiveAt',effective_at,
        'recordedAt',recorded_at,'actorId',actor_id,'reason',reason,'previousVersion',previous_version) ORDER BY version),'[]'::jsonb)
        INTO revisions FROM %1$I.tenant_license_period_revisions WHERE tenant_id=p_tenant_id AND license_period_id=p_period_id;
      SELECT coalesce(jsonb_agg(jsonb_build_object('tenantId',c.tenant_id,'periodId',c.license_period_id,'id',c.id,'category',c.category,
        'amount',c.amount,'currency',c.currency,'serviceFrom',c.service_from,'serviceTo',c.service_to,'sourceType',c.source_type,
        'sourceReference',c.source_reference,'allocationMethod',c.allocation_method,'coverageReference',c.coverage_reference,'note',c.note,
        'recordedAt',c.recorded_at,'actorId',c.actor_id,'reversedAt',r.recorded_at,'reversalReason',r.reason) ORDER BY c.recorded_at,c.id),'[]'::jsonb)
        INTO costs FROM %1$I.tenant_period_cost_entries c LEFT JOIN %1$I.tenant_period_cost_reversals r
          ON r.tenant_id=c.tenant_id AND r.license_period_id=c.license_period_id AND r.cost_entry_id=c.id
        WHERE c.tenant_id=p_tenant_id AND c.license_period_id=p_period_id;
      RETURN jsonb_build_object('status','OK','revisions',revisions,'costEntries',costs);
    END $body$
  $fn$,control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_create_tenant_period_cost(
      p_actor_id text,p_tenant_id text,p_period_id text,p_cost_id text,p_payload jsonb,p_idempotency_key text,p_request_hash text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE old_op record; result jsonb; op_id text; entry_ref text;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF p_idempotency_key !~ '^[A-Za-z0-9_.:-]{16,128}$' OR p_request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_COST_ENTRY'; END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id||':PERIOD_COST_CREATE:'||p_idempotency_key,0));
      SELECT * INTO old_op FROM %1$I.operations WHERE actor_id=p_actor_id AND action='LICENSE_COST_CREATE' AND idempotency_key=p_idempotency_key FOR UPDATE;
      IF FOUND THEN IF old_op.request_hash<>p_request_hash THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF; RETURN old_op.result; END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      IF NOT EXISTS(SELECT 1 FROM %1$I.tenant_license_periods WHERE tenant_id=p_tenant_id AND id=p_period_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      entry_ref:=nullif(btrim(p_payload->>'sourceReference'),'');
      IF nullif(p_payload->>'amount','')::numeric<=0 OR coalesce(p_payload->>'currency','') !~ '^[A-Z]{3}$' OR
        nullif(p_payload->>'serviceTo','')::bigint<=nullif(p_payload->>'serviceFrom','')::bigint OR
        (p_payload->>'category'='AI_RECONCILED' AND length(btrim(coalesce(p_payload->>'coverageReference','')))=0) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_COST_ENTRY';
      END IF;
      INSERT INTO %1$I.tenant_period_cost_entries(tenant_id,license_period_id,id,category,amount,currency,service_from,service_to,source_type,
        source_reference,allocation_method,coverage_reference,note,actor_id,recorded_at)
      VALUES(p_tenant_id,p_period_id,p_cost_id,p_payload->>'category',(p_payload->>'amount')::numeric,p_payload->>'currency',
        (p_payload->>'serviceFrom')::bigint,(p_payload->>'serviceTo')::bigint,p_payload->>'sourceType',entry_ref,p_payload->>'allocationMethod',
        nullif(p_payload->>'coverageReference',''),nullif(p_payload->>'note',''),p_actor_id,p_now);
      result:=jsonb_build_object('status','CREATED','tenantId',p_tenant_id,'periodId',p_period_id,'id',p_cost_id,
        'category',p_payload->>'category','amount',(p_payload->>'amount')::numeric,'currency',p_payload->>'currency','sourceReference',entry_ref,'recordedAt',p_now);
      op_id:='lop_'||md5(p_actor_id||':LICENSE_COST_CREATE:'||p_idempotency_key);
      INSERT INTO %1$I.operations(id,actor_id,action,target_tenant_id,idempotency_key,request_hash,status,result,created_at,updated_at)
        VALUES(op_id,p_actor_id,'LICENSE_COST_CREATE',p_tenant_id,p_idempotency_key,p_request_hash,'COMPLETED',result,p_now,p_now);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_cost_id||':created:'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL','PERIOD_COST_CREATED',p_tenant_id,
          'period_cost',p_cost_id,'SUCCESS',md5(p_cost_id||':created:'||p_now::text),jsonb_build_object('category',p_payload->>'category','currency',p_payload->>'currency'),p_now);
      RETURN result;
    END $body$
  $fn$,control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_reverse_tenant_period_cost(
      p_actor_id text,p_tenant_id text,p_period_id text,p_cost_id text,p_reversal_id text,p_reason text,p_idempotency_key text,p_request_hash text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE result jsonb; old record; old_op record; op_id text; request_hash text;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF length(btrim(p_reason)) NOT BETWEEN 3 AND 500 OR p_idempotency_key !~ '^[A-Za-z0-9_.:-]{16,128}$' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_COST_REVERSAL'; END IF;
      request_hash:=p_request_hash;
      IF request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_COST_REVERSAL'; END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id||':LICENSE_COST_REVERSE:'||p_idempotency_key,0));
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      SELECT * INTO old_op FROM %1$I.operations WHERE actor_id=p_actor_id AND action='LICENSE_COST_REVERSE' AND idempotency_key=p_idempotency_key FOR UPDATE;
      IF FOUND THEN
        IF old_op.request_hash<>request_hash THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
        RETURN old_op.result;
      END IF;
      SELECT * INTO old FROM %1$I.tenant_period_cost_reversals WHERE tenant_id=p_tenant_id AND license_period_id=p_period_id AND cost_entry_id=p_cost_id;
      IF FOUND THEN
        IF old.idempotency_key=p_idempotency_key AND old.request_hash=p_request_hash THEN RETURN jsonb_build_object('status','REVERSED','id',old.id,'recordedAt',old.recorded_at); END IF;
        IF old.idempotency_key=p_idempotency_key AND old.request_hash<>p_request_hash THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
        RETURN jsonb_build_object('status','ALREADY_REVERSED');
      END IF;
      IF NOT EXISTS(SELECT 1 FROM %1$I.tenant_period_cost_entries WHERE tenant_id=p_tenant_id AND license_period_id=p_period_id AND id=p_cost_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      INSERT INTO %1$I.tenant_period_cost_reversals(tenant_id,license_period_id,id,cost_entry_id,actor_id,reason,idempotency_key,request_hash,recorded_at)
        VALUES(p_tenant_id,p_period_id,p_reversal_id,p_cost_id,p_actor_id,btrim(p_reason),p_idempotency_key,p_request_hash,p_now);
      result:=jsonb_build_object('status','REVERSED','id',p_reversal_id,'costId',p_cost_id,'recordedAt',p_now);
      op_id:='lop_'||md5(p_actor_id||':LICENSE_COST_REVERSE:'||p_idempotency_key);
      INSERT INTO %1$I.operations(id,actor_id,action,target_tenant_id,idempotency_key,request_hash,status,result,created_at,updated_at)
        VALUES(op_id,p_actor_id,'LICENSE_COST_REVERSE',p_tenant_id,p_idempotency_key,request_hash,'COMPLETED',result,p_now,p_now);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_reversal_id||':created:'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL','PERIOD_COST_REVERSED',p_tenant_id,
          'period_cost',p_cost_id,'SUCCESS',md5(p_reversal_id||':created:'||p_now::text),jsonb_build_object('reason',p_reason,'reversalId',p_reversal_id),p_now);
      RETURN result;
    END $body$
  $fn$,control_schema);

  -- Runtime receives EXECUTE only; direct table reads/writes remain unavailable.
  EXECUTE format('ALTER FUNCTION %I.platform_list_tenant_license_periods(text,text) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_create_tenant_license_period(text,text,text,text,text,text,bigint,bigint,text,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_command_tenant_license_period(text,text,text,text,integer,jsonb,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_list_tenant_license_history(text,text,text) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_create_tenant_period_cost(text,text,text,text,jsonb,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_reverse_tenant_period_cost(text,text,text,text,text,text,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_list_tenant_license_periods(text,text) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_create_tenant_license_period(text,text,text,text,text,text,bigint,bigint,text,text,text,bigint) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_command_tenant_license_period(text,text,text,text,integer,jsonb,text,text,bigint) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_list_tenant_license_history(text,text,text) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_create_tenant_period_cost(text,text,text,text,jsonb,text,text,bigint) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_reverse_tenant_period_cost(text,text,text,text,text,text,text,text,bigint) FROM PUBLIC,app_rw,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_list_tenant_license_periods(text,text) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_create_tenant_license_period(text,text,text,text,text,text,bigint,bigint,text,text,text,bigint) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_command_tenant_license_period(text,text,text,text,integer,jsonb,text,text,bigint) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_list_tenant_license_history(text,text,text) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_create_tenant_period_cost(text,text,text,text,jsonb,text,text,bigint) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_reverse_tenant_period_cost(text,text,text,text,text,text,text,text,bigint) TO platform_rw',control_schema);
  EXECUTE format('COMMENT ON TABLE %I.tenant_license_periods IS %L',control_schema,'Contrato de licencias de una institución. La ventana es semiabierta; el calendario académico solo se enlaza opcionalmente.');
  EXECUTE format('COMMENT ON TABLE %I.tenant_license_period_revisions IS %L',control_schema,'Historial append-only de capacidad y términos con vigencia, actor y motivo.');
  EXECUTE format('COMMENT ON TABLE %I.tenant_period_cost_entries IS %L',control_schema,'Costos documentados por servicio/contrato; no sustituye el ledger de llamadas IA.');
END $$;
