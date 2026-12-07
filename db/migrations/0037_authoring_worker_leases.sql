-- Leases and fencing protect queued authoring runs from duplicate pg-boss delivery.
ALTER TABLE authoring_operations
  ADD COLUMN IF NOT EXISTS lease_token TEXT,
  ADD COLUMN IF NOT EXISTS lease_until BIGINT,
  ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_authoring_operation_expired_lease
  ON authoring_operations(status, lease_until)
  WHERE status='PENDING';
