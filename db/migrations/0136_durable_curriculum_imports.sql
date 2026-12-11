CREATE TABLE IF NOT EXISTS curriculum_import_operations (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_id VARCHAR(64),
  actor_id VARCHAR(64) NOT NULL,
  file_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  status VARCHAR(24) NOT NULL CHECK(status IN ('QUEUED','RUNNING','READY_FOR_REVIEW','FAILED_RETRYABLE','FAILED_FINAL','CANCELLED','APPLIED')),
  stage VARCHAR(24) NOT NULL CHECK(stage IN ('QUEUED','READING','EXTRACTING','READY_FOR_REVIEW','FAILED','APPLIED')),
  proposal JSONB,
  markdown_text TEXT,
  model VARCHAR(128),
  usage JSONB NOT NULL DEFAULT '{}',
  coverage JSONB NOT NULL DEFAULT '{}',
  error_code VARCHAR(80),
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 10),
  lease_token VARCHAR(64),
  lease_until BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  finished_at BIGINT,
  applied_at BIGINT,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,subject_id,request_hash),
  FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,offering_id,subject_id) REFERENCES subject_offerings(tenant_id,id,subject_id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,actor_id) REFERENCES users(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,file_id) REFERENCES files(tenant_id,id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_curriculum_import_queue
  ON curriculum_import_operations(tenant_id,created_at)
  WHERE status IN ('QUEUED','FAILED_RETRYABLE');
CREATE INDEX IF NOT EXISTS idx_curriculum_import_actor
  ON curriculum_import_operations(tenant_id,actor_id,updated_at DESC);
ALTER TABLE curriculum_import_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE curriculum_import_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON curriculum_import_operations
  USING(tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON curriculum_import_operations TO app_rw;

CREATE TABLE IF NOT EXISTS curriculum_import_parts (
  tenant_id VARCHAR(64) NOT NULL,
  operation_id VARCHAR(64) NOT NULL,
  part_key VARCHAR(128) NOT NULL,
  input_hash CHAR(64) NOT NULL,
  proposal JSONB NOT NULL,
  usage JSONB NOT NULL DEFAULT '{}',
  model VARCHAR(128),
  completed_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,operation_id,part_key),
  FOREIGN KEY(tenant_id,operation_id) REFERENCES curriculum_import_operations(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE curriculum_import_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE curriculum_import_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON curriculum_import_parts
  USING(tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON curriculum_import_parts TO app_rw;
