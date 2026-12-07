-- PA12: bounded cleanup for expired pre-tenant rate-limit buckets.
-- Hashes remain inside the capability table/function and are never returned.
DO $$
DECLARE
  app_schema text := current_schema();
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  IF length(auth_schema) > 63 THEN RAISE EXCEPTION 'PA12 auth schema name too long'; END IF;
  IF to_regnamespace(auth_schema) IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='auth_access_capability'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='auth_mail_executor'
  ) THEN
    RAISE EXCEPTION 'PA12 requires PA10a/PA10b auth access capabilities';
  END IF;
  IF to_regclass(format('%I.auth_access_attempts',auth_schema)) IS NULL THEN
    RAISE EXCEPTION 'PA12 requires auth_access_attempts';
  END IF;

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.purge_expired_auth_access_attempts(p_now bigint,p_batch integer DEFAULT 100)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE removed_count integer:=0;
    BEGIN
      IF p_now IS NULL OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 100 THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT','removed',0);
      END IF;
      WITH stale AS (
        SELECT purpose,bucket_hash FROM %1$I.auth_access_attempts
        WHERE expires_at<=p_now
        ORDER BY expires_at,purpose,bucket_hash
        LIMIT p_batch FOR UPDATE SKIP LOCKED
      )
      DELETE FROM %1$I.auth_access_attempts a USING stale s
      WHERE a.purpose=s.purpose AND a.bucket_hash=s.bucket_hash;
      GET DIAGNOSTICS removed_count=ROW_COUNT;
      RETURN jsonb_build_object('status','OK','removed',removed_count);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.purge_expired_auth_access_attempts(bigint,integer) OWNER TO auth_access_capability',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.purge_expired_auth_access_attempts(bigint,integer) FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor_login',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.purge_expired_auth_access_attempts(bigint,integer) TO auth_mail_executor',auth_schema);
  EXECUTE format('COMMENT ON FUNCTION %I.purge_expired_auth_access_attempts(bigint,integer) IS %L',auth_schema,
    'PA12: bounded cleanup of expired auth rate-limit buckets; result contains only aggregate counts.');
END $$;
