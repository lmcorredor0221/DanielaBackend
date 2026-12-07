-- IA03b1 hardening: leave the dedicated maintenance executor unusable until a
-- privileged operator explicitly provisions its login credential out of band.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_ai_maintenance_executor') THEN
    RAISE EXCEPTION 'IA03b1 executor role is missing; apply 0096 first';
  END IF;
  ALTER ROLE platform_ai_maintenance_executor NOLOGIN PASSWORD NULL;
END $$;
