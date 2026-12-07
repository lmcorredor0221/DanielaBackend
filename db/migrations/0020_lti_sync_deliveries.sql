-- CT16: Entregas y acuses idempotentes de sincronización LMS (LTI 1.3 AGS)
CREATE TABLE IF NOT EXISTS lti_sync_deliveries (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  grade_id VARCHAR(64),
  grade_revision INTEGER NOT NULL CHECK(grade_revision > 0),
  grade_revision_id VARCHAR(64) NOT NULL,
  assignment_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  line_item_url TEXT,
  idempotency_key VARCHAR(160) NOT NULL,
  status VARCHAR(24) NOT NULL CHECK(status IN ('NOT_CONFIGURED', 'PENDING', 'SENT', 'ACKNOWLEDGED', 'FAILED')),
  http_status INTEGER,
  remote_ack JSONB,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code VARCHAR(64),
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  acknowledged_at BIGINT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES workshop_assignments(tenant_id, id),
  FOREIGN KEY (tenant_id, student_id) REFERENCES users(tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_lti_sync_status ON lti_sync_deliveries(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_lti_sync_assignment_student ON lti_sync_deliveries(tenant_id, assignment_id, student_id, grade_revision DESC);

ALTER TABLE lti_sync_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE lti_sync_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON lti_sync_deliveries;
CREATE POLICY tenant_isolation ON lti_sync_deliveries
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON lti_sync_deliveries TO app_rw;
