-- PA10a: verified pre-tenant email flows and scoped membership capabilities.
-- No endpoint is enabled by this migration. Runtime roles never get direct
-- access to email_flows, email_deliveries, or cross-tenant user rows.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF length(auth_schema)>63 THEN RAISE EXCEPTION 'PA10a auth schema name too long'; END IF;
  IF to_regnamespace(app_schema) IS NULL OR to_regnamespace(control_schema) IS NULL OR to_regnamespace(auth_schema) IS NULL THEN
    RAISE EXCEPTION 'PA10a requires app, platform-control, and auth-access schemas';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'PA10a requires app_rw and platform_provisioner';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_access_capability') THEN
    CREATE ROLE auth_access_capability NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
  ALTER ROLE auth_access_capability NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_mail_executor') THEN
    CREATE ROLE auth_mail_executor NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
  ALTER ROLE auth_mail_executor NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid=m.roleid
    JOIN pg_roles member ON member.oid=m.member
    WHERE granted.rolname IN ('auth_access_capability','auth_mail_executor')
      AND member.rolname IN ('app_rw','platform_rw','platform_provisioner')
  ) THEN RAISE EXCEPTION 'PA10a capability roles must not be granted to runtime/platform roles'; END IF;

  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION auth_access_capability',auth_schema);
  EXECUTE format('ALTER SCHEMA %I OWNER TO auth_access_capability',auth_schema);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC',auth_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw',auth_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO auth_mail_executor',auth_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner',auth_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO auth_access_capability,platform_provisioner',app_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO auth_access_capability',control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.email_flows (
      flow_id varchar(64) PRIMARY KEY CHECK (flow_id ~ '^[A-Za-z0-9_-]{12,64}$'),
      context_id varchar(64) NOT NULL CHECK (context_id ~ '^[A-Za-z0-9_-]{12,64}$'),
      normalized_email varchar(320),
      channel varchar(24) NOT NULL CHECK (channel IN ('EMAIL_OTP','EMAIL_LINK')),
      state varchar(16) NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','VERIFIED','CONSUMED','EXPIRED','REVOKED')),
      challenge_mac char(64),
      challenge_key_id varchar(64),
      browser_nonce_hash char(64) NOT NULL CHECK (browser_nonce_hash ~ '^[a-f0-9]{64}$'),
      proof_ticket_hash char(64),
      proof_key_id varchar(64),
      proof_expires_at bigint,
      tenant_hint varchar(64),
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 5),
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL,
      expires_at bigint NOT NULL,
      verified_at bigint,
      consumed_at bigint,
      pii_purge_after bigint NOT NULL,
      CHECK (expires_at>created_at AND pii_purge_after>=expires_at),
      CHECK (normalized_email IS NULL OR (normalized_email=lower(btrim(normalized_email)) AND length(normalized_email) BETWEEN 3 AND 320 AND normalized_email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$')),
      CHECK (challenge_mac IS NULL OR challenge_mac ~ '^[a-f0-9]{64}$'),
      CHECK (proof_ticket_hash IS NULL OR proof_ticket_hash ~ '^[a-f0-9]{64}$'),
      CHECK ((state='VERIFIED' AND normalized_email IS NOT NULL AND proof_ticket_hash IS NOT NULL AND proof_key_id IS NOT NULL AND proof_expires_at IS NOT NULL AND verified_at IS NOT NULL) OR state<>'VERIFIED'),
      CHECK ((state='CONSUMED' AND normalized_email IS NULL AND proof_ticket_hash IS NULL AND challenge_mac IS NULL AND consumed_at IS NOT NULL) OR state<>'CONSUMED')
    )
  $ddl$,auth_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS email_flows_email_state_expiry_idx ON %I.email_flows(normalized_email,state,expires_at)',auth_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS email_flows_purge_idx ON %I.email_flows(pii_purge_after)',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_flows OWNER TO auth_access_capability',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_flows ENABLE ROW LEVEL SECURITY',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_flows FORCE ROW LEVEL SECURITY',auth_schema);
  EXECUTE format('DROP POLICY IF EXISTS auth_access_flow_capability_only ON %I.email_flows',auth_schema);
  EXECUTE format('CREATE POLICY auth_access_flow_capability_only ON %I.email_flows FOR ALL TO auth_access_capability USING (true) WITH CHECK (true)',auth_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_verified_flow_scoped_read ON %I.email_flows',auth_schema);
  EXECUTE format('CREATE POLICY platform_verified_flow_scoped_read ON %I.email_flows FOR SELECT TO platform_provisioner USING (flow_id=current_setting(''app.auth_email_flow_id'',true))',auth_schema);
  EXECUTE format('REVOKE ALL ON %I.email_flows FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor',auth_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I.email_flows TO auth_access_capability',auth_schema);
  EXECUTE format('GRANT SELECT (flow_id,context_id,normalized_email,channel,state,browser_nonce_hash,proof_ticket_hash,proof_key_id,proof_expires_at,expires_at,verified_at,tenant_hint) ON %I.email_flows TO platform_provisioner',auth_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.email_deliveries (
      delivery_id varchar(64) PRIMARY KEY CHECK (delivery_id ~ '^[A-Za-z0-9_-]{12,64}$'),
      flow_id varchar(64) NOT NULL REFERENCES %1$I.email_flows(flow_id) ON DELETE CASCADE,
      channel varchar(24) NOT NULL CHECK (channel IN ('EMAIL_OTP','EMAIL_LINK')),
      payload_ciphertext bytea NOT NULL CHECK (octet_length(payload_ciphertext) BETWEEN 29 AND 16384),
      payload_key_id varchar(64) NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','UNKNOWN','FAILED','EXPIRED')),
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 5),
      lease_id varchar(64),
      lease_expires_at bigint,
      next_attempt_at bigint NOT NULL,
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL,
      expires_at bigint NOT NULL,
      sent_at bigint,
      safe_error_code varchar(48),
      CHECK (expires_at>created_at),
      CHECK ((status='SENDING' AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL) OR status<>'SENDING')
    )
  $ddl$,auth_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS email_deliveries_flow_status_idx ON %I.email_deliveries(flow_id,status,created_at)',auth_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS email_deliveries_expiry_idx ON %I.email_deliveries(status,expires_at)',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_deliveries OWNER TO auth_access_capability',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_deliveries ENABLE ROW LEVEL SECURITY',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_deliveries FORCE ROW LEVEL SECURITY',auth_schema);
  EXECUTE format('DROP POLICY IF EXISTS auth_access_delivery_capability_only ON %I.email_deliveries',auth_schema);
  EXECUTE format('CREATE POLICY auth_access_delivery_capability_only ON %I.email_deliveries FOR ALL TO auth_access_capability USING (true) WITH CHECK (true)',auth_schema);
  EXECUTE format('REVOKE ALL ON %I.email_deliveries FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor',auth_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I.email_deliveries TO auth_access_capability',auth_schema);

  EXECUTE format('GRANT SELECT (id,tenant_id,email,role,status) ON %I.users TO auth_access_capability',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS auth_access_verified_flow_user_read ON %I.users',app_schema);
  EXECUTE format($policy$
    CREATE POLICY auth_access_verified_flow_user_read ON %1$I.users FOR SELECT TO auth_access_capability USING (
      EXISTS (SELECT 1 FROM %2$I.email_flows f
        WHERE f.flow_id=nullif(current_setting('app.auth_email_flow_id',true),'')
          AND f.state='VERIFIED' AND f.normalized_email=lower(btrim(users.email))
          AND f.proof_ticket_hash IS NOT NULL AND f.proof_expires_at>floor(extract(epoch from clock_timestamp())*1000)::bigint
          AND f.expires_at>floor(extract(epoch from clock_timestamp())*1000)::bigint)
    )
  $policy$,app_schema,auth_schema);
  EXECUTE format('GRANT SELECT (id,slug,name,status) ON %I.tenants TO auth_access_capability',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS auth_access_verified_flow_tenant_read ON %I.tenants',app_schema);
  EXECUTE format($policy$
    CREATE POLICY auth_access_verified_flow_tenant_read ON %1$I.tenants FOR SELECT TO auth_access_capability USING (
      EXISTS (SELECT 1 FROM %1$I.users u WHERE u.tenant_id=tenants.id)
    )
  $policy$,app_schema);
END $$;

DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.read_pilot_policy_for_verified_flow(
      p_flow_id text,p_context_id text,p_proof_ticket_hash text,p_nonce_hash text,p_tenant_id text,p_now bigint,p_lock_tenant boolean DEFAULT false
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I,%3$I AS $body$
    DECLARE f record; tenant_row record; policy_row record; user_row record; user_count integer;
      now_at timestamptz;
    BEGIN
      IF p_flow_id IS NULL OR p_context_id IS NULL OR p_tenant_id IS NULL OR p_now IS NULL OR
         p_proof_ticket_hash !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      PERFORM set_config('app.auth_email_flow_id',p_flow_id,true);
      SELECT flow_id,context_id,normalized_email,channel,state,browser_nonce_hash,proof_ticket_hash,proof_expires_at,expires_at,tenant_hint
        INTO f FROM %3$I.email_flows WHERE flow_id=p_flow_id;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.browser_nonce_hash<>p_nonce_hash OR f.proof_ticket_hash<>p_proof_ticket_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      IF p_lock_tenant THEN
        SELECT id,slug,name,status INTO tenant_row FROM %2$I.tenants WHERE id=p_tenant_id FOR NO KEY UPDATE;
      ELSE
        SELECT id,slug,name,status INTO tenant_row FROM %2$I.tenants WHERE id=p_tenant_id;
      END IF;
      IF NOT FOUND OR tenant_row.status<>'ACTIVE' THEN RETURN jsonb_build_object('status','NOT_ELIGIBLE'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT tenant_id,version,poc_access,poc_access_version INTO policy_row
        FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_ELIGIBLE'); END IF;
      SELECT count(*)::integer INTO user_count FROM %2$I.users
        WHERE tenant_id=p_tenant_id AND lower(btrim(email))=f.normalized_email
          AND status='ACTIVE' AND lower(role) IN ('docente','estudiante');
      IF user_count<>1 THEN RETURN jsonb_build_object('status','NOT_ELIGIBLE'); END IF;
      SELECT id,role,status INTO user_row FROM %2$I.users
        WHERE tenant_id=p_tenant_id AND lower(btrim(email))=f.normalized_email
          AND status='ACTIVE' AND lower(role) IN ('docente','estudiante');
      now_at:=to_timestamp(p_now/1000.0);
      IF coalesce((policy_row.poc_access->>'enabled')::boolean,FALSE) IS NOT TRUE OR
         nullif(policy_row.poc_access->>'startsAt','') IS NULL OR nullif(policy_row.poc_access->>'endsAt','') IS NULL OR
         (policy_row.poc_access->>'startsAt')::timestamptz>now_at OR (policy_row.poc_access->>'endsAt')::timestamptz<=now_at OR
         NOT (policy_row.poc_access->'channels' ? f.channel) THEN
        RETURN jsonb_build_object('status','NOT_ELIGIBLE');
      END IF;
      RETURN jsonb_build_object('status','ELIGIBLE','tenantId',tenant_row.id,'tenantSlug',tenant_row.slug,
        'tenantName',tenant_row.name,'userId',user_row.id,'role',user_row.role,'proofChannel',f.channel,
        'policyVersion',policy_row.version,'pocPolicyVersion',policy_row.poc_access_version);
    END
    $body$
  $fn$,control_schema,app_schema,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.read_pilot_policy_for_verified_flow(text,text,text,text,text,bigint,boolean) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.read_pilot_policy_for_verified_flow(text,text,text,text,text,bigint,boolean) FROM PUBLIC,app_rw,platform_rw,platform_provisioner',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.read_pilot_policy_for_verified_flow(text,text,text,text,text,bigint,boolean) TO auth_access_capability',control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.create_email_flow(
      p_flow_id text,p_context_id text,p_email text,p_channel text,p_challenge_mac text,p_challenge_key_id text,
      p_nonce_hash text,p_tenant_hint text,p_now bigint,p_expires_at bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    BEGIN
      IF p_flow_id IS NULL OR p_flow_id !~ '^[A-Za-z0-9_-]{12,64}$' OR p_context_id IS NULL OR p_context_id !~ '^[A-Za-z0-9_-]{12,64}$' OR
         p_email IS NULL OR length(p_email)>320 OR p_email<>lower(btrim(p_email)) OR p_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' OR
         p_channel NOT IN ('EMAIL_OTP','EMAIL_LINK') OR p_challenge_mac !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' OR
         p_challenge_key_id IS NULL OR length(p_challenge_key_id) NOT BETWEEN 1 AND 64 OR p_now IS NULL OR p_expires_at IS NULL OR
         p_expires_at<=p_now OR p_expires_at>p_now+600000 OR (p_tenant_hint IS NOT NULL AND length(p_tenant_hint)>64) THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT');
      END IF;
      INSERT INTO %1$I.email_flows(flow_id,context_id,normalized_email,channel,state,challenge_mac,challenge_key_id,browser_nonce_hash,
        tenant_hint,attempt_count,created_at,updated_at,expires_at,pii_purge_after)
      VALUES(p_flow_id,p_context_id,p_email,p_channel,p_challenge_mac,p_challenge_key_id,p_nonce_hash,p_tenant_hint,0,p_now,p_now,p_expires_at,p_expires_at+86400000);
      RETURN jsonb_build_object('status','CREATED','flowId',p_flow_id,'contextId',p_context_id,'expiresAt',p_expires_at);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.create_email_flow(text,text,text,text,text,text,text,text,bigint,bigint) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.verify_email_flow(
      p_flow_id text,p_context_id text,p_channel text,p_challenge_mac text,p_nonce_hash text,p_proof_ticket_hash text,p_proof_key_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE f record; next_attempt integer;
    BEGIN
      IF p_flow_id IS NULL OR p_context_id IS NULL OR p_channel NOT IN ('EMAIL_OTP','EMAIL_LINK') OR
         p_challenge_mac !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' OR
         p_proof_ticket_hash !~ '^[a-f0-9]{64}$' OR p_proof_key_id IS NULL OR length(p_proof_key_id) NOT BETWEEN 1 AND 64 OR p_now IS NULL THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT');
      END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF f.state<>'PENDING' THEN RETURN jsonb_build_object('status','INVALID'); END IF;
      IF f.expires_at<=p_now OR f.attempt_count>=5 THEN
        UPDATE %1$I.email_flows SET state='EXPIRED',challenge_mac=NULL,challenge_key_id=NULL,updated_at=p_now WHERE flow_id=p_flow_id;
        RETURN jsonb_build_object('status','EXPIRED');
      END IF;
      IF f.context_id<>p_context_id OR f.channel<>p_channel OR f.browser_nonce_hash<>p_nonce_hash OR f.challenge_mac<>p_challenge_mac THEN
        next_attempt:=LEAST(f.attempt_count+1,5);
        UPDATE %1$I.email_flows SET attempt_count=next_attempt,state=CASE WHEN next_attempt>=5 THEN 'EXPIRED' ELSE 'PENDING' END,
          challenge_mac=CASE WHEN next_attempt>=5 THEN NULL ELSE challenge_mac END,
          challenge_key_id=CASE WHEN next_attempt>=5 THEN NULL ELSE challenge_key_id END,updated_at=p_now WHERE flow_id=p_flow_id;
        RETURN jsonb_build_object('status','INVALID','attemptsRemaining',GREATEST(5-next_attempt,0));
      END IF;
      UPDATE %1$I.email_flows SET state='VERIFIED',challenge_mac=NULL,challenge_key_id=NULL,
        proof_ticket_hash=p_proof_ticket_hash,proof_key_id=p_proof_key_id,proof_expires_at=p_now+120000,
        verified_at=p_now,updated_at=p_now WHERE flow_id=p_flow_id;
      RETURN jsonb_build_object('status','VERIFIED','flowId',p_flow_id,'contextId',p_context_id,'proofExpiresAt',p_now+120000);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.verify_email_flow(text,text,text,text,text,text,text,bigint) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.list_verified_memberships(
      p_flow_id text,p_context_id text,p_proof_ticket_hash text,p_nonce_hash text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE f record; candidate record; policy_result jsonb; memberships jsonb:='[]'::jsonb; seen_tenants text[]:='{}';
    BEGIN
      IF p_now IS NULL OR p_proof_ticket_hash !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED','memberships','[]'::jsonb);
      END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.proof_ticket_hash<>p_proof_ticket_hash OR f.browser_nonce_hash<>p_nonce_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED','memberships','[]'::jsonb);
      END IF;
      PERFORM set_config('app.auth_email_flow_id',p_flow_id,true);
      FOR candidate IN SELECT u.id AS user_id,u.tenant_id,u.role,t.slug AS tenant_slug,t.name AS tenant_name
        FROM %2$I.users u JOIN %2$I.tenants t ON t.id=u.tenant_id
        WHERE lower(btrim(u.email))=f.normalized_email AND u.status='ACTIVE'
          AND lower(u.role) IN ('docente','estudiante') AND t.status='ACTIVE'
        ORDER BY u.tenant_id,u.id LOOP
        IF candidate.tenant_id=ANY(seen_tenants) THEN
          RETURN jsonb_build_object('status','AMBIGUOUS_MEMBERSHIP','memberships','[]'::jsonb);
        END IF;
        seen_tenants:=array_append(seen_tenants,candidate.tenant_id);
        policy_result:=%3$I.read_pilot_policy_for_verified_flow(p_flow_id,p_context_id,p_proof_ticket_hash,p_nonce_hash,candidate.tenant_id,p_now,FALSE);
        IF policy_result->>'status'='ELIGIBLE' THEN memberships:=memberships||jsonb_build_array(policy_result); END IF;
      END LOOP;
      RETURN jsonb_build_object('status','OK','memberships',memberships);
    END
    $body$
  $fn$,auth_schema,app_schema,control_schema);
  EXECUTE format('ALTER FUNCTION %I.list_verified_memberships(text,text,text,text,bigint) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.claim_verified_membership(
      p_flow_id text,p_context_id text,p_proof_ticket_hash text,p_nonce_hash text,p_tenant_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE f record; user_row record; policy_result jsonb;
    BEGIN
      IF p_now IS NULL OR p_flow_id IS NULL OR p_tenant_id IS NULL OR
         p_proof_ticket_hash !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.proof_ticket_hash<>p_proof_ticket_hash OR f.browser_nonce_hash<>p_nonce_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      PERFORM set_config('app.auth_email_flow_id',p_flow_id,true);
      policy_result:=%2$I.read_pilot_policy_for_verified_flow(p_flow_id,p_context_id,p_proof_ticket_hash,p_nonce_hash,p_tenant_id,p_now,TRUE);
      IF policy_result->>'status'<>'ELIGIBLE' THEN RETURN jsonb_build_object('status','MEMBERSHIP_NOT_ELIGIBLE'); END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id FOR UPDATE;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.proof_ticket_hash<>p_proof_ticket_hash OR f.browser_nonce_hash<>p_nonce_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      SELECT id,tenant_id,role,status INTO user_row FROM %3$I.users
        WHERE tenant_id=p_tenant_id AND lower(btrim(email))=f.normalized_email
          AND status='ACTIVE' AND lower(role) IN ('docente','estudiante') ORDER BY id LIMIT 2;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','MEMBERSHIP_NOT_ELIGIBLE'); END IF;
      UPDATE %1$I.email_flows SET state='CONSUMED',normalized_email=NULL,tenant_hint=NULL,challenge_mac=NULL,
        challenge_key_id=NULL,proof_ticket_hash=NULL,proof_key_id=NULL,proof_expires_at=NULL,consumed_at=p_now,updated_at=p_now
        WHERE flow_id=p_flow_id;
      RETURN jsonb_build_object('status','CLAIMED','tenantId',user_row.tenant_id,'userId',user_row.id,'role',user_row.role,
        'proofChannel',f.channel,'pocPolicyVersion',policy_result->'pocPolicyVersion');
    END
    $body$
  $fn$,auth_schema,control_schema,app_schema);
  EXECUTE format('ALTER FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.expire_email_flows(p_now bigint,p_batch integer DEFAULT 100)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE expired_count integer:=0; deleted_count integer:=0;
    BEGIN
      IF p_now IS NULL OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 500 THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT','expired',0,'deleted',0);
      END IF;
      WITH stale AS (
        SELECT flow_id FROM %1$I.email_flows WHERE state IN ('PENDING','VERIFIED') AND
          (expires_at<=p_now OR (state='VERIFIED' AND proof_expires_at<=p_now))
        ORDER BY expires_at LIMIT p_batch FOR UPDATE SKIP LOCKED
      ) UPDATE %1$I.email_flows f SET state='EXPIRED',challenge_mac=NULL,challenge_key_id=NULL,
        proof_ticket_hash=NULL,proof_key_id=NULL,proof_expires_at=NULL,updated_at=p_now
        FROM stale WHERE f.flow_id=stale.flow_id;
      GET DIAGNOSTICS expired_count=ROW_COUNT;
      WITH stale AS (
        SELECT flow_id FROM %1$I.email_flows WHERE state IN ('CONSUMED','EXPIRED','REVOKED') AND pii_purge_after<=p_now
        ORDER BY pii_purge_after LIMIT p_batch FOR UPDATE SKIP LOCKED
      ) DELETE FROM %1$I.email_flows f USING stale WHERE f.flow_id=stale.flow_id;
      GET DIAGNOSTICS deleted_count=ROW_COUNT;
      RETURN jsonb_build_object('status','OK','expired',expired_count,'deleted',deleted_count);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.expire_email_flows(bigint,integer) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format('REVOKE ALL ON FUNCTION %I.create_email_flow(text,text,text,text,text,text,text,text,bigint,bigint) FROM PUBLIC,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.verify_email_flow(text,text,text,text,text,text,text,bigint) FROM PUBLIC,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.list_verified_memberships(text,text,text,text,bigint) FROM PUBLIC,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) FROM PUBLIC,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.expire_email_flows(bigint,integer) FROM PUBLIC,app_rw,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.create_email_flow(text,text,text,text,text,text,text,text,bigint,bigint) TO app_rw',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.verify_email_flow(text,text,text,text,text,text,text,bigint) TO app_rw',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_verified_memberships(text,text,text,text,bigint) TO app_rw',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) TO app_rw',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.expire_email_flows(bigint,integer) TO auth_mail_executor',auth_schema);

  EXECUTE format('COMMENT ON TABLE %I.email_flows IS %L',auth_schema,'PA10a: estado mínimo y transitorio previo al tenant; no otorga membresía ni sesión.');
  EXECUTE format('COMMENT ON TABLE %I.email_deliveries IS %L',auth_schema,'PA10a: payload de autenticación cifrado con AAD; nunca se guarda en notifications/outbox genérico.');
  EXECUTE format('COMMENT ON FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) IS %L',auth_schema,'PA10a: consume prueba y revalida membership; el caller debe compartir transacción con la creación de sesión.');
END $$;
