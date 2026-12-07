-- Keep model output available to the author even when parsing or validation fails.
CREATE TABLE IF NOT EXISTS authoring_model_response_artifacts (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id),
  id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  teacher_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  draft_id VARCHAR(64),
  base_revision INTEGER,
  context_hash VARCHAR(64) NOT NULL,
  provider VARCHAR(32),
  model VARCHAR(128),
  requested_output_tokens INTEGER NOT NULL,
  output_tokens INTEGER,
  content_state VARCHAR(16) NOT NULL CHECK (content_state IN ('COMPLETE','PARTIAL','NO_CONTENT')),
  validation_state VARCHAR(24) NOT NULL CHECK (validation_state IN ('VALID','NEEDS_REVIEW','CAPACITY_MISMATCH','UNAVAILABLE','INVALID_OUTPUT')),
  finish_reason VARCHAR(32),
  content TEXT,
  prior_instruction TEXT NOT NULL DEFAULT '',
  reason_code VARCHAR(64),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_authoring_model_response_request UNIQUE (tenant_id, teacher_id, request_id),
  CONSTRAINT fk_authoring_model_response_teacher FOREIGN KEY (tenant_id, teacher_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_authoring_model_response_subject FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT chk_authoring_model_response_revision CHECK (base_revision IS NULL OR base_revision > 0)
);

ALTER TABLE authoring_model_response_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE authoring_model_response_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON authoring_model_response_artifacts
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON authoring_model_response_artifacts TO app_rw;
CREATE INDEX idx_authoring_model_response_teacher_created
  ON authoring_model_response_artifacts(tenant_id, teacher_id, created_at DESC);
