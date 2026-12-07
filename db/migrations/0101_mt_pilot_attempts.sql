-- PA04: durable, purpose-bound throttles for the future PoC access flow.
-- Raw identifiers and secrets are never stored. No endpoint is enabled here.
DO $$
DECLARE
  app_schema text := current_schema();
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  IF length(auth_schema) > 63 THEN RAISE EXCEPTION 'PA04 auth schema name too long'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') THEN RAISE EXCEPTION 'PA04 requires app_rw'; END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_access_capability') THEN
    CREATE ROLE auth_access_capability NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  ALTER ROLE auth_access_capability NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid=m.roleid
    JOIN pg_roles member ON member.oid=m.member
    WHERE granted.rolname='auth_access_capability'
      AND member.rolname IN ('app_rw','platform_rw','platform_provisioner')
  ) THEN RAISE EXCEPTION 'PA04 capability role must not be granted to runtime roles'; END IF;

  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION auth_access_capability', auth_schema);
  EXECUTE format('ALTER SCHEMA %I OWNER TO auth_access_capability', auth_schema);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', auth_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw', auth_schema);
  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.auth_access_attempts (
      purpose varchar(32) NOT NULL CHECK (purpose IN ('IP_PER_MINUTE','EMAIL_PER_HOUR','RESEND_PER_MINUTE','FLOW_VERIFY','GLOBAL_SENDS_PER_HOUR')),
      bucket_hash char(64) NOT NULL CHECK (bucket_hash ~ '^[a-f0-9]{64}$'),
      hit_count integer NOT NULL CHECK (hit_count > 0),
      window_started_at bigint NOT NULL,
      expires_at bigint NOT NULL,
      updated_at bigint NOT NULL,
      PRIMARY KEY (purpose,bucket_hash),
      CHECK (expires_at > window_started_at)
    )
  $ddl$, auth_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS auth_access_attempts_expiry_idx ON %I.auth_access_attempts(expires_at)', auth_schema);
  EXECUTE format('ALTER TABLE %I.auth_access_attempts OWNER TO auth_access_capability', auth_schema);
  EXECUTE format('ALTER TABLE %I.auth_access_attempts ENABLE ROW LEVEL SECURITY', auth_schema);
  EXECUTE format('ALTER TABLE %I.auth_access_attempts FORCE ROW LEVEL SECURITY', auth_schema);
  EXECUTE format('DROP POLICY IF EXISTS auth_access_capability_only ON %I.auth_access_attempts', auth_schema);
  EXECUTE format('CREATE POLICY auth_access_capability_only ON %I.auth_access_attempts TO auth_access_capability USING (true) WITH CHECK (true)', auth_schema);
  EXECUTE format('REVOKE ALL ON %I.auth_access_attempts FROM PUBLIC,app_rw,platform_rw', auth_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I.auth_access_attempts TO auth_access_capability', auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.consume_auth_access_attempt(
      p_purpose text, p_bucket_hash text, p_limit integer, p_window_ms bigint, p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
      SET search_path=pg_catalog,%1$I
    AS $body$
    DECLARE v_window bigint; v_ceiling integer; v_count integer; v_start bigint; v_expiry bigint;
    BEGIN
      CASE p_purpose
        WHEN 'IP_PER_MINUTE' THEN v_window:=60000; v_ceiling:=20;
        WHEN 'EMAIL_PER_HOUR' THEN v_window:=3600000; v_ceiling:=5;
        WHEN 'RESEND_PER_MINUTE' THEN v_window:=60000; v_ceiling:=1;
        WHEN 'FLOW_VERIFY' THEN v_window:=86400000; v_ceiling:=5;
        WHEN 'GLOBAL_SENDS_PER_HOUR' THEN v_window:=3600000; v_ceiling:=1000;
        ELSE RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AUTH_ACCESS_PURPOSE_INVALID';
      END CASE;
      IF p_bucket_hash IS NULL OR p_bucket_hash !~ '^[a-f0-9]{64}$' OR
         p_limit IS NULL OR p_limit < 1 OR p_limit > v_ceiling OR p_window_ms IS DISTINCT FROM v_window OR p_now IS NULL THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AUTH_ACCESS_ARGUMENT_INVALID';
      END IF;
      v_start:=p_now;
      v_expiry:=p_now+v_window;
      INSERT INTO %1$I.auth_access_attempts AS current_attempt
        (purpose,bucket_hash,hit_count,window_started_at,expires_at,updated_at)
      VALUES (p_purpose,p_bucket_hash,1,v_start,v_expiry,p_now)
      ON CONFLICT (purpose,bucket_hash) DO UPDATE SET
        hit_count=CASE WHEN current_attempt.expires_at<=p_now THEN 1 ELSE LEAST(current_attempt.hit_count+1,p_limit+1) END,
        window_started_at=CASE WHEN current_attempt.expires_at<=p_now THEN p_now ELSE current_attempt.window_started_at END,
        expires_at=CASE WHEN current_attempt.expires_at<=p_now THEN p_now+v_window ELSE current_attempt.expires_at END,
        updated_at=p_now
      RETURNING hit_count,window_started_at,expires_at INTO v_count,v_start,v_expiry;
      -- Bounded cleanup; never perform a global purge in request code.
      WITH expired AS (
        SELECT purpose,bucket_hash FROM %1$I.auth_access_attempts
        WHERE expires_at<=p_now ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
      ) DELETE FROM %1$I.auth_access_attempts a USING expired e
        WHERE a.purpose=e.purpose AND a.bucket_hash=e.bucket_hash;
      RETURN jsonb_build_object('allowed',v_count<=p_limit,'count',v_count,
        'remaining',GREATEST(p_limit-v_count,0),'resetAt',v_expiry);
    END
    $body$
  $fn$, auth_schema);
  EXECUTE format('ALTER FUNCTION %I.consume_auth_access_attempt(text,text,integer,bigint,bigint) OWNER TO auth_access_capability', auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.consume_auth_access_attempt(text,text,integer,bigint,bigint) FROM PUBLIC,platform_rw,platform_provisioner', auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.consume_auth_access_attempt(text,text,integer,bigint,bigint) TO app_rw', auth_schema);
END $$;
