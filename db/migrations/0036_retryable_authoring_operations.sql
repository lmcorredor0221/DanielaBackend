-- Preserve successful/active deduplication while allowing a new audited attempt after FAILED.
DROP INDEX IF EXISTS uq_authoring_operation_idempotency;
CREATE UNIQUE INDEX uq_authoring_operation_idempotency
  ON authoring_operations(tenant_id,draft_id,base_revision,request_hash)
  WHERE status IN ('PENDING','COMPLETED');
