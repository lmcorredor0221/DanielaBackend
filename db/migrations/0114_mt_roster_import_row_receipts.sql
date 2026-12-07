-- IM02a: durable, tenant-scoped idempotency receipt for each applied preview row.
-- Contains no email, name, CSV payload, or other personal data.
CREATE TABLE roster_import_row_receipts (
  tenant_id VARCHAR(64) NOT NULL,
  job_id VARCHAR(64) NOT NULL,
  row_number INTEGER NOT NULL,
  status VARCHAR(12) NOT NULL,
  result_code VARCHAR(64) NOT NULL,
  completed_at BIGINT NOT NULL,
  CONSTRAINT roster_import_row_receipts_status_ck
    CHECK (status IN ('APPLIED', 'NOOP', 'CONFLICT')),
  CONSTRAINT roster_import_row_receipts_result_code_ck
    CHECK (result_code ~ '^[A-Z0-9_]{1,64}$'),
  CONSTRAINT roster_import_row_receipts_pk
    PRIMARY KEY (tenant_id, job_id, row_number),
  CONSTRAINT roster_import_row_receipts_row_fk
    FOREIGN KEY (tenant_id, job_id, row_number)
    REFERENCES roster_import_rows (tenant_id, job_id, row_number)
    ON DELETE CASCADE
);

CREATE INDEX roster_import_row_receipts_tenant_status_idx
  ON roster_import_row_receipts (tenant_id, job_id, status, row_number);

ALTER TABLE roster_import_row_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE roster_import_row_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON roster_import_row_receipts
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE roster_import_row_receipts TO app_rw;

COMMENT ON TABLE roster_import_row_receipts IS 'IM02a idempotent per-row application receipt. No PII; cascades with the expiring preview row.';
