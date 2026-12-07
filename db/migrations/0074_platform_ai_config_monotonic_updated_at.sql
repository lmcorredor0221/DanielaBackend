-- AP-09-02: runtime snapshots authoring currently bind to updated_at. Keep that
-- durable contract monotonic for both platform and institutional writers.
DO $$
DECLARE app_schema text := current_schema();
BEGIN
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %I.platform_ai_config_monotonic_updated_at()
    RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
    BEGIN
      NEW.updated_at := GREATEST(NEW.updated_at, OLD.updated_at + 1);
      RETURN NEW;
    END $body$
  $fn$, app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_ai_config_monotonic_updated_at() FROM PUBLIC,app_rw,platform_rw', app_schema);
  EXECUTE format('DROP TRIGGER IF EXISTS platform_ai_config_monotonic_updated_at ON %I.tenant_ai_configs', app_schema);
  EXECUTE format('CREATE TRIGGER platform_ai_config_monotonic_updated_at BEFORE UPDATE ON %I.tenant_ai_configs FOR EACH ROW EXECUTE FUNCTION %I.platform_ai_config_monotonic_updated_at()', app_schema, app_schema);
END $$;
