-- IM02c: durable, tenant-scoped idempotency for apply/cancel/retry HTTP actions.
-- Receipts contain hashes and non-PII job state only; deleting the job removes its receipts.
CREATE TABLE roster_import_operation_receipts (
  tenant_id VARCHAR(64) NOT NULL,
  job_id VARCHAR(64) NOT NULL,
  action VARCHAR(12) NOT NULL,
  idempotency_key_hash CHAR(64) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  status_code SMALLINT NOT NULL,
  response_body JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  CONSTRAINT roster_import_operation_receipts_action_ck
    CHECK (action IN ('APPLY', 'CANCEL', 'RETRY')),
  CONSTRAINT roster_import_operation_receipts_key_ck
    CHECK (idempotency_key_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT roster_import_operation_receipts_payload_ck
    CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT roster_import_operation_receipts_status_ck
    CHECK (status_code BETWEEN 200 AND 499),
  CONSTRAINT roster_import_operation_receipts_response_ck
    CHECK (jsonb_typeof(response_body) = 'object'),
  CONSTRAINT roster_import_operation_receipts_pk
    PRIMARY KEY (tenant_id, job_id, action, idempotency_key_hash),
  CONSTRAINT roster_import_operation_receipts_job_fk
    FOREIGN KEY (tenant_id, job_id)
    REFERENCES roster_import_jobs (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE roster_import_operation_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE roster_import_operation_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON roster_import_operation_receipts
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, DELETE ON TABLE roster_import_operation_receipts TO app_rw;

COMMENT ON TABLE roster_import_operation_receipts IS 'IM02c HTTP action replay receipts for roster imports; stores hashes and non-PII responses only.';
