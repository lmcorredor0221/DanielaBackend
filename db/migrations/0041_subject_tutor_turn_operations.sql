-- Durable idempotency and recovery for open subject-tutor turns.
CREATE TABLE IF NOT EXISTS subject_tutor_turn_operations (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  conversation_id VARCHAR(64),
  student_message TEXT NOT NULL,
  message_sha256 CHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING','COMPLETED','UNKNOWN')),
  response_json JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id,user_id,request_id),
  CONSTRAINT fk_subject_tutor_turn_conversation
    FOREIGN KEY (tenant_id,subject_id,conversation_id,user_id)
    REFERENCES subject_tutor_conversations(tenant_id,subject_id,id,user_id)
);

CREATE INDEX IF NOT EXISTS idx_subject_tutor_turn_status
  ON subject_tutor_turn_operations(tenant_id,user_id,status,updated_at);

ALTER TABLE subject_tutor_turn_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_turn_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_turn_operations;
CREATE POLICY tenant_isolation ON subject_tutor_turn_operations
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON subject_tutor_turn_operations TO app_rw;
