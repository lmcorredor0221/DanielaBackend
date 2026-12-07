-- Versioned recalculation rules for completed/legacy sessions.
-- Original published workshop versions and student response rows remain immutable.
CREATE TABLE session_component_assessment_revisions (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  revision_number INTEGER NOT NULL CHECK(revision_number>0),
  source_session_revision INTEGER NOT NULL CHECK(source_session_revision>0),
  applied_session_revision INTEGER NOT NULL CHECK(applied_session_revision>0),
  idempotency_key VARCHAR(128) NOT NULL,
  source_workshop_version INTEGER NOT NULL CHECK(source_workshop_version>0),
  source_evidence_hash CHAR(64) NOT NULL,
  rules_snapshot JSONB NOT NULL,
  provider_results JSONB NOT NULL,
  component_response_ledger JSONB NOT NULL,
  original_item_results JSONB NOT NULL,
  exact_grade TEXT,
  provider VARCHAR(64) NOT NULL,
  model VARCHAR(128) NOT NULL,
  created_by_id VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,session_id,revision_number),
  UNIQUE(tenant_id,session_id,applied_session_revision),
  UNIQUE(tenant_id,idempotency_key),
  FOREIGN KEY(tenant_id,session_id) REFERENCES learning_sessions(tenant_id,id),
  FOREIGN KEY(tenant_id,created_by_id) REFERENCES users(tenant_id,id)
);
ALTER TABLE session_component_assessment_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_component_assessment_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON session_component_assessment_revisions
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT ON session_component_assessment_revisions TO app_rw;
CREATE INDEX idx_component_reassessment_session ON session_component_assessment_revisions(tenant_id,session_id,applied_session_revision DESC);
