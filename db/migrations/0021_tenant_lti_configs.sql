-- CT16: per-tenant LMS destination and credentials for official-grade delivery.
CREATE TABLE IF NOT EXISTS tenant_lti_configs (
  tenant_id VARCHAR(64) PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  line_item_url TEXT,
  assignment_line_items JSONB NOT NULL DEFAULT '{}'::jsonb,
  access_token_enc TEXT,
  student_map JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by VARCHAR(64),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users(tenant_id, id)
);

ALTER TABLE tenant_lti_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_lti_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_lti_configs;
CREATE POLICY tenant_isolation ON tenant_lti_configs
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_lti_configs TO app_rw;
