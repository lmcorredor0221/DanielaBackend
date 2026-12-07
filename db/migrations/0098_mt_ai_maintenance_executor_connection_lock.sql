-- IA03b1: preserve the executor's login contract while preventing sessions by default.
-- PostgreSQL role attributes are cluster-global; later schema-scoped tests rerun
-- migrations, so the executor must remain LOGIN-compatible with immutable 0096.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_ai_maintenance_executor') THEN
    RAISE EXCEPTION 'IA03b1 executor role is missing; apply 0096 first';
  END IF;
  ALTER ROLE platform_ai_maintenance_executor LOGIN NOINHERIT CONNECTION LIMIT 0 PASSWORD NULL;
END $$;
