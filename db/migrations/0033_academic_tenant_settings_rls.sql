-- Expose tenant-scoped academic defaults to the application role.
-- 0031 created this table after the original RLS/grant sweep in 0003.
ALTER TABLE academic_tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_tenant_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON academic_tenant_settings;
CREATE POLICY tenant_isolation ON academic_tenant_settings
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE academic_tenant_settings TO app_rw;
