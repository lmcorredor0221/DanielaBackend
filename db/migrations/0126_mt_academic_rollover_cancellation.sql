-- HA08c: represent stopped items separately from completed/skipped work.
ALTER TABLE academic_rollover_items
  DROP CONSTRAINT academic_rollover_item_status_ck;

ALTER TABLE academic_rollover_items
  ADD CONSTRAINT academic_rollover_item_status_ck
    CHECK (status IN ('PLANNED','QUEUED','RUNNING','COMPLETED','FAILED','SKIPPED','CANCELLED'));

ALTER TABLE academic_rollover_operations
  DROP CONSTRAINT academic_rollover_last_command_type_ck;

ALTER TABLE academic_rollover_operations
  ADD CONSTRAINT academic_rollover_last_command_type_ck
    CHECK (last_command_type IS NULL OR last_command_type IN ('EXECUTE','RETRY','CANCEL'));

COMMENT ON COLUMN academic_rollover_operations.cancel_requested_at IS
  'HA08c: cancellation intent; an in-flight item may commit, then the worker cancels unprocessed items and settles the receipt.';
