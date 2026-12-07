-- PA13/R84: the restricted mail worker resolves the app schema only after
-- SET ROLE auth_mail_executor. Grant namespace lookup without table access.
DO $$
DECLARE
  app_schema text := current_schema();
BEGIN
  IF app_schema IS NULL OR to_regnamespace(app_schema) IS NULL THEN
    RAISE EXCEPTION 'PA13 requires an application schema for the auth mail worker';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_mail_executor') THEN
    RAISE EXCEPTION 'PA13 requires auth_mail_executor capability role';
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO auth_mail_executor', app_schema);
END $$;
