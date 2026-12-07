-- HA08b: durable worker lease and monotonically increasing fencing token.
-- Every resource commit must validate both values while holding the operation row lock.
ALTER TABLE academic_rollover_operations
  ADD COLUMN lease_owner VARCHAR(128),
  ADD COLUMN lease_until BIGINT,
  ADD COLUMN fencing_token BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN last_command_id VARCHAR(128),
  ADD COLUMN last_command_type VARCHAR(16);

ALTER TABLE academic_rollover_operations
  ADD CONSTRAINT academic_rollover_lease_pair_ck
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  ADD CONSTRAINT academic_rollover_fencing_token_ck CHECK (fencing_token >= 0),
  ADD CONSTRAINT academic_rollover_last_command_type_ck
    CHECK (last_command_type IS NULL OR last_command_type IN ('EXECUTE','RETRY'));

CREATE INDEX academic_rollover_active_lease_idx
  ON academic_rollover_operations (tenant_id, lease_until)
  WHERE lease_owner IS NOT NULL;

COMMENT ON COLUMN academic_rollover_operations.fencing_token IS
  'Monotonic worker generation. A worker may commit an item only while its token matches.';
