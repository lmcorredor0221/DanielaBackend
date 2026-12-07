-- HA10a: immutable admission receipts and explicit academic-period lifecycle revisions.
ALTER TABLE academic_periods
  ADD COLUMN lifecycle_revision INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN closed_from_status VARCHAR(16);

ALTER TABLE academic_periods
  ADD CONSTRAINT academic_periods_lifecycle_revision_ha10a_ck CHECK (lifecycle_revision > 0),
  ADD CONSTRAINT academic_periods_closed_from_status_ha10a_ck
    CHECK (closed_from_status IS NULL OR closed_from_status IN ('PREPARING','ACTIVE'));

ALTER TABLE subject_offerings
  ADD COLUMN period_close_previous_status VARCHAR(16),
  ADD CONSTRAINT subject_offerings_period_close_previous_status_ha10a_ck
    CHECK (period_close_previous_status IS NULL OR period_close_previous_status IN ('PREPARING','ACTIVE'));

CREATE TABLE academic_operation_acceptances (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_id VARCHAR(64) NOT NULL,
  operation_kind VARCHAR(32) NOT NULL,
  canonical_operation_key VARCHAR(256) NOT NULL,
  offering_id VARCHAR(64) NOT NULL,
  request_sha256 CHAR(64) NOT NULL,
  snapshot_sha256 CHAR(64) NOT NULL,
  offering_revision INTEGER NOT NULL,
  accepted_at BIGINT NOT NULL,
  CONSTRAINT academic_operation_acceptances_pk
    PRIMARY KEY (tenant_id, actor_id, operation_kind, canonical_operation_key),
  CONSTRAINT academic_operation_acceptances_actor_fk
    FOREIGN KEY (tenant_id, actor_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT academic_operation_acceptances_offering_fk
    FOREIGN KEY (tenant_id, offering_id) REFERENCES subject_offerings(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT academic_operation_acceptances_kind_ck
    CHECK (operation_kind IN ('WORKSHOP_TURN','TUTOR_TURN','WORKSHOP_GENERATION')),
  CONSTRAINT academic_operation_acceptances_key_ck
    CHECK (length(btrim(canonical_operation_key)) BETWEEN 1 AND 256),
  CONSTRAINT academic_operation_acceptances_request_hash_ck
    CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT academic_operation_acceptances_snapshot_hash_ck
    CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT academic_operation_acceptances_revision_ck CHECK (offering_revision > 0)
);

CREATE INDEX academic_operation_acceptances_offering_idx
  ON academic_operation_acceptances(tenant_id, offering_id, accepted_at);

ALTER TABLE academic_operation_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_operation_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON academic_operation_acceptances
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON TABLE academic_operation_acceptances TO app_rw;
REVOKE UPDATE, DELETE ON TABLE academic_operation_acceptances FROM app_rw;
