-- IM02b / R164: job receipts contain no PII and must survive preview-row purges.
-- The job remains their parent so deleting a job still removes its receipts.
ALTER TABLE roster_import_row_receipts
  DROP CONSTRAINT roster_import_row_receipts_row_fk;

ALTER TABLE roster_import_row_receipts
  ADD CONSTRAINT roster_import_row_receipts_job_fk
    FOREIGN KEY (tenant_id, job_id)
    REFERENCES roster_import_jobs (tenant_id, id)
    ON DELETE CASCADE;

COMMENT ON TABLE roster_import_row_receipts IS
  'IM02a idempotency receipt without PII; survives deletion of preview rows and cascades only with its parent job.';
