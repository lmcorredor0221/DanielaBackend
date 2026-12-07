-- A durable teacher discard remains auditable but must not block a fresh
-- generation intent with the same normalized request at the same revision.
-- Replays with the original idempotency key remain bound to their old row.
DROP INDEX IF EXISTS uq_authoring_operation_idempotency;

CREATE UNIQUE INDEX uq_authoring_operation_idempotency
  ON authoring_operations(tenant_id, draft_id, base_revision, request_hash)
  WHERE status = 'PENDING'
     OR (status = 'COMPLETED'
         AND progress->'candidateDisposition'->>'decision' IS DISTINCT FROM 'DISCARDED');
