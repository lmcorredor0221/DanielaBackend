-- Teacher-only previews use a draft snapshot and never create academic sessions.
CREATE TABLE IF NOT EXISTS subject_tutor_previews (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  profile_id VARCHAR(64) NOT NULL,
  teacher_id VARCHAR(64) NOT NULL,
  draft_revision INTEGER NOT NULL CHECK (draft_revision >= 0),
  config_snapshot JSONB NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id,id),
  CONSTRAINT fk_subject_tutor_preview_profile FOREIGN KEY (tenant_id,subject_id,profile_id)
    REFERENCES subject_tutor_profiles(tenant_id,subject_id,id) ON DELETE CASCADE,
  CONSTRAINT fk_subject_tutor_preview_teacher FOREIGN KEY (tenant_id,teacher_id)
    REFERENCES users(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_subject_tutor_previews_owner
  ON subject_tutor_previews(tenant_id,teacher_id,subject_id,created_at DESC);

CREATE TABLE IF NOT EXISTS subject_tutor_preview_messages (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  preview_id VARCHAR(64) NOT NULL,
  sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
  role VARCHAR(16) NOT NULL CHECK (role IN ('student','assistant')),
  content TEXT NOT NULL,
  request_id VARCHAR(128),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,preview_id,sequence_number),
  CONSTRAINT fk_subject_tutor_preview_message FOREIGN KEY (tenant_id,preview_id)
    REFERENCES subject_tutor_previews(tenant_id,id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS subject_tutor_preview_turns (
  tenant_id VARCHAR(64) NOT NULL,
  preview_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING','COMPLETED','UNKNOWN')),
  response_json JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id,preview_id,request_id),
  CONSTRAINT fk_subject_tutor_preview_turn FOREIGN KEY (tenant_id,preview_id)
    REFERENCES subject_tutor_previews(tenant_id,id) ON DELETE CASCADE
);

ALTER TABLE subject_tutor_previews ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_previews FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_previews;
CREATE POLICY tenant_isolation ON subject_tutor_previews
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
ALTER TABLE subject_tutor_preview_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_preview_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_preview_messages;
CREATE POLICY tenant_isolation ON subject_tutor_preview_messages
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
ALTER TABLE subject_tutor_preview_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_preview_turns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_preview_turns;
CREATE POLICY tenant_isolation ON subject_tutor_preview_turns
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON subject_tutor_previews,subject_tutor_preview_messages,subject_tutor_preview_turns TO app_rw;
