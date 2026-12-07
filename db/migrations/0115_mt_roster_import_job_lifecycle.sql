-- IM02b: durable execution lifecycle for roster imports. Preview and row
-- receipts remain owned by migrations 0113/0114 and keep their existing RLS.
ALTER TABLE roster_import_jobs
  DROP CONSTRAINT roster_import_jobs_status_ck;

ALTER TABLE roster_import_jobs
  ADD CONSTRAINT roster_import_jobs_status_ck
  CHECK (status IN ('PREVIEW_READY', 'EXPIRED', 'QUEUED', 'RUNNING', 'PARTIAL', 'COMPLETED', 'CANCELLED', 'FAILED')),
  ADD COLUMN lease_generation BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN lease_owner VARCHAR(128),
  ADD COLUMN lease_until BIGINT,
  ADD COLUMN next_row_number INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN cancel_requested_at BIGINT,
  ADD COLUMN completed_at BIGINT,
  ADD COLUMN failure_code VARCHAR(64),
  ADD COLUMN updated_at BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT roster_import_jobs_lease_generation_ck CHECK (lease_generation >= 0),
  ADD CONSTRAINT roster_import_jobs_next_row_ck CHECK (next_row_number >= 2),
  ADD CONSTRAINT roster_import_jobs_lease_state_ck CHECK (
    (status = 'RUNNING' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'RUNNING' AND lease_owner IS NULL AND lease_until IS NULL)
  );

UPDATE roster_import_jobs SET updated_at = created_at WHERE updated_at = 0;

CREATE INDEX roster_import_jobs_work_claim_idx
  ON roster_import_jobs (tenant_id, status, lease_until, created_at, id)
  WHERE status IN ('QUEUED', 'RUNNING', 'PARTIAL');

COMMENT ON COLUMN roster_import_jobs.lease_generation IS 'Monotonic fencing token; incremented whenever a worker claims, cancels or expires the job.';
COMMENT ON COLUMN roster_import_jobs.next_row_number IS 'First preview row not yet durably receipted; receipts and this cursor advance in the same transaction.';
COMMENT ON COLUMN roster_import_jobs.failure_code IS 'Allowlisted, non-PII operational reason for a terminal job failure.';
