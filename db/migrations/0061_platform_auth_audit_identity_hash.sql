-- AP-02: permite auditar credenciales rechazadas sin inventar un actor ni guardar el usuario plano.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  has_constraint boolean;
BEGIN
  control_schema := CASE WHEN app_schema = 'public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format('ALTER TABLE %I.audit_events ALTER COLUMN actor_id DROP NOT NULL', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events ADD COLUMN IF NOT EXISTS actor_username_hash VARCHAR(64)', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events ADD COLUMN IF NOT EXISTS actor_source VARCHAR(32) NOT NULL DEFAULT ''AUTHENTICATED_PRINCIPAL''', control_schema);
  SELECT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=control_schema AND t.relname='audit_events' AND c.conname='platform_audit_actor_or_identity_hash_check'
  ) INTO has_constraint;
  IF NOT has_constraint THEN
    EXECUTE format('ALTER TABLE %I.audit_events ADD CONSTRAINT platform_audit_actor_or_identity_hash_check CHECK ((actor_id IS NOT NULL AND actor_username_hash IS NULL) OR (actor_id IS NULL AND actor_username_hash IS NOT NULL) OR (actor_id IS NULL AND actor_username_hash IS NULL AND actor_source = ''LOCAL_OPERATOR_CLI'')) NOT VALID', control_schema);
  END IF;
  EXECUTE format('ALTER TABLE %I.audit_events VALIDATE CONSTRAINT platform_audit_actor_or_identity_hash_check', control_schema);
  EXECUTE format('COMMENT ON COLUMN %I.audit_events.actor_username_hash IS %L', control_schema,
    'SHA-256 del nombre normalizado para intentos de autenticación sin principal resoluble; nunca almacenar el identificador plano.');
END $$;
