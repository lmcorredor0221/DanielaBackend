-- Editable tutor configuration is isolated from the immutable version used by students.
CREATE TABLE IF NOT EXISTS subject_tutor_profile_drafts (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_id VARCHAR(64) NOT NULL,
  profile_id VARCHAR(64) NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  base_version_number INTEGER NOT NULL CHECK (base_version_number > 0),
  config JSONB NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(64),
  updated_by VARCHAR(64),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, subject_id, profile_id),
  CONSTRAINT fk_subject_tutor_draft_profile
    FOREIGN KEY (tenant_id, subject_id, profile_id)
    REFERENCES subject_tutor_profiles(tenant_id, subject_id, id) ON DELETE CASCADE,
  CONSTRAINT fk_subject_tutor_draft_creator
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES users(tenant_id, id) ON DELETE SET NULL (created_by),
  CONSTRAINT fk_subject_tutor_draft_updater
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES users(tenant_id, id) ON DELETE SET NULL (updated_by)
);
CREATE INDEX IF NOT EXISTS idx_subject_tutor_drafts_updated
  ON subject_tutor_profile_drafts(tenant_id, subject_id, updated_at DESC);

ALTER TABLE subject_tutor_profile_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_profile_drafts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_profile_drafts;
CREATE POLICY tenant_isolation ON subject_tutor_profile_drafts
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON subject_tutor_profile_drafts TO app_rw;

CREATE TABLE IF NOT EXISTS subject_tutor_profile_operations (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  profile_id VARCHAR(64) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  result_json JSONB,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id,user_id,request_id),
  CONSTRAINT fk_subject_tutor_operation_profile
    FOREIGN KEY (tenant_id,subject_id,profile_id)
    REFERENCES subject_tutor_profiles(tenant_id,subject_id,id) ON DELETE CASCADE,
  CONSTRAINT fk_subject_tutor_operation_user
    FOREIGN KEY (tenant_id,user_id)
    REFERENCES users(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE subject_tutor_profile_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_profile_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_profile_operations;
CREATE POLICY tenant_isolation ON subject_tutor_profile_operations
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON subject_tutor_profile_operations TO app_rw;
