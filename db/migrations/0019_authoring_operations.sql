-- 0019_authoring_operations.sql
-- CT11: Persistencia durable de operaciones de generación selectiva, candidatos e idempotencia

CREATE TABLE IF NOT EXISTS authoring_operations (
  id VARCHAR(64) NOT NULL,
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id),
  teacher_id VARCHAR(64) NOT NULL,
  draft_id VARCHAR(64) NOT NULL,
  base_revision INTEGER NOT NULL,
  scope VARCHAR(32) NOT NULL,
  target_phase_index INTEGER,
  locked_fields JSONB NOT NULL DEFAULT '[]',
  request_hash VARCHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  model VARCHAR(64),
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  cached_tokens INTEGER DEFAULT 0,
  cost_usd NUMERIC(10, 6) DEFAULT 0,
  duration_ms INTEGER DEFAULT 0,
  repaired BOOLEAN DEFAULT FALSE,
  candidate JSONB,
  diff JSONB,
  error_message TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_authoring_ops_user FOREIGN KEY (tenant_id, teacher_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_authoring_ops_draft FOREIGN KEY (tenant_id, draft_id) REFERENCES workshop_drafts(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_authoring_operations_tenant_draft ON authoring_operations(tenant_id, draft_id, base_revision);
CREATE UNIQUE INDEX IF NOT EXISTS uq_authoring_operation_idempotency ON authoring_operations(tenant_id, draft_id, base_revision, request_hash);

ALTER TABLE authoring_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE authoring_operations FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema()
      AND tablename = 'authoring_operations'
      AND policyname = 'tenant_isolation'
  ) THEN
    CREATE POLICY tenant_isolation ON authoring_operations
      USING (tenant_id = current_setting('app.tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON authoring_operations TO app_rw;
