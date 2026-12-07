-- Durable request snapshot and recoverable progress for authoring generation.
ALTER TABLE authoring_operations
  ADD COLUMN IF NOT EXISTS stage VARCHAR(64) NOT NULL DEFAULT 'QUEUED',
  ADD COLUMN IF NOT EXISTS progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS request_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS checkpoints JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS heartbeat_at BIGINT,
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uq_authoring_operation_request_key
  ON authoring_operations(tenant_id, teacher_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_authoring_operation_progress
  ON authoring_operations(tenant_id, status, heartbeat_at)
  WHERE status = 'PENDING';
