-- IM01c: durable tenant-scoped previews. Raw CSV is never persisted.
CREATE TABLE roster_import_jobs (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  request_sha256 CHAR(64) NOT NULL,
  csv_sha256 CHAR(64) NOT NULL,
  options_sha256 CHAR(64) NOT NULL,
  offering_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(64) NOT NULL,
  offering_revision INTEGER NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PREVIEW_READY',
  total_rows INTEGER NOT NULL DEFAULT 0,
  ready_rows INTEGER NOT NULL DEFAULT 0,
  noop_rows INTEGER NOT NULL DEFAULT 0,
  conflict_rows INTEGER NOT NULL DEFAULT 0,
  user_creates INTEGER NOT NULL DEFAULT 0,
  enrollments INTEGER NOT NULL DEFAULT 0,
  teacher_assignments INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  pii_expires_at BIGINT NOT NULL,
  CONSTRAINT roster_import_jobs_request_sha256_ck CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT roster_import_jobs_csv_sha256_ck CHECK (csv_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT roster_import_jobs_options_sha256_ck CHECK (options_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT roster_import_jobs_status_ck CHECK (status IN ('PREVIEW_READY', 'EXPIRED')),
  CONSTRAINT roster_import_jobs_counts_ck CHECK (
    total_rows >= 0 AND ready_rows >= 0 AND noop_rows >= 0 AND conflict_rows >= 0
    AND user_creates >= 0 AND enrollments >= 0 AND teacher_assignments >= 0
    AND ready_rows + noop_rows + conflict_rows = total_rows
  ),
  CONSTRAINT roster_import_jobs_revision_ck CHECK (offering_revision > 0),
  CONSTRAINT roster_import_jobs_expiry_ck CHECK (expires_at > created_at AND pii_expires_at >= expires_at),
  CONSTRAINT roster_import_jobs_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT roster_import_jobs_request_uq UNIQUE (tenant_id, actor_id, request_id),
  CONSTRAINT roster_import_jobs_actor_fk FOREIGN KEY (tenant_id, actor_id)
    REFERENCES users (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT roster_import_jobs_offering_fk FOREIGN KEY (tenant_id, offering_id, subject_id, period_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id, period_id) ON DELETE CASCADE
);

CREATE INDEX roster_import_jobs_tenant_created_idx
  ON roster_import_jobs (tenant_id, created_at DESC, id DESC);
CREATE INDEX roster_import_jobs_tenant_expiry_idx
  ON roster_import_jobs (tenant_id, expires_at);
CREATE INDEX roster_import_jobs_tenant_pii_expiry_idx
  ON roster_import_jobs (tenant_id, pii_expires_at);

CREATE TABLE roster_import_rows (
  tenant_id VARCHAR(64) NOT NULL,
  job_id VARCHAR(64) NOT NULL,
  row_number INTEGER NOT NULL,
  email VARCHAR(320) NOT NULL DEFAULT '',
  person_name VARCHAR(255) NOT NULL DEFAULT '',
  outcome VARCHAR(10) NOT NULL,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  conflicts JSONB NOT NULL DEFAULT '[]'::jsonb,
  duplicate_of_row INTEGER,
  target_section_id VARCHAR(64),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, job_id, row_number),
  CONSTRAINT roster_import_rows_number_ck CHECK (row_number >= 2),
  CONSTRAINT roster_import_rows_outcome_ck CHECK (outcome IN ('READY', 'NOOP', 'CONFLICT')),
  CONSTRAINT roster_import_rows_actions_ck CHECK (jsonb_typeof(actions) = 'array'),
  CONSTRAINT roster_import_rows_conflicts_ck CHECK (jsonb_typeof(conflicts) = 'array'),
  CONSTRAINT roster_import_rows_duplicate_ck CHECK (duplicate_of_row IS NULL OR duplicate_of_row >= 2),
  CONSTRAINT roster_import_rows_job_fk FOREIGN KEY (tenant_id, job_id)
    REFERENCES roster_import_jobs (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT roster_import_rows_section_fk FOREIGN KEY (tenant_id, target_section_id)
    REFERENCES class_sections (tenant_id, id) ON DELETE SET NULL (target_section_id)
);

CREATE INDEX roster_import_rows_tenant_job_outcome_idx
  ON roster_import_rows (tenant_id, job_id, outcome, row_number);

ALTER TABLE roster_import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE roster_import_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON roster_import_jobs
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE roster_import_jobs TO app_rw;

ALTER TABLE roster_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE roster_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON roster_import_rows
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE roster_import_rows TO app_rw;

COMMENT ON TABLE roster_import_jobs IS 'IM01c technical import preview receipt; excludes raw CSV and retains aggregate hashes after PII purge.';
COMMENT ON TABLE roster_import_rows IS 'IM01c normalized preview rows; PII retained for at most seven days and removed by tenant retention.';
