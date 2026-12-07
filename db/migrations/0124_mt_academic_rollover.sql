-- HA08a: actor-scoped, idempotent academic rollover preview receipts.
-- A preview stores the technical manifest only; it creates no academic resources.
CREATE TABLE academic_rollover_operations (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  source_offering_id VARCHAR(64) NOT NULL,
  source_period_id VARCHAR(64) NOT NULL,
  target_offering_id VARCHAR(64) NOT NULL,
  target_period_id VARCHAR(64) NOT NULL,
  source_revision INTEGER NOT NULL,
  target_revision INTEGER NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  manifest_json JSONB NOT NULL,
  manifest_sha256 CHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PREVIEWED',
  revision INTEGER NOT NULL DEFAULT 1,
  counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  cancel_requested_at BIGINT,
  error_code VARCHAR(80),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  CONSTRAINT academic_rollover_actor_fk
    FOREIGN KEY (tenant_id, actor_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT academic_rollover_source_fk
    FOREIGN KEY (tenant_id, source_offering_id, subject_id, source_period_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id, period_id) ON DELETE RESTRICT,
  CONSTRAINT academic_rollover_target_fk
    FOREIGN KEY (tenant_id, target_offering_id, subject_id, target_period_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id, period_id) ON DELETE RESTRICT,
  CONSTRAINT academic_rollover_request_ck CHECK (length(btrim(request_id)) > 0),
  CONSTRAINT academic_rollover_distinct_periods_ck CHECK (
    source_offering_id <> target_offering_id AND source_period_id <> target_period_id
  ),
  CONSTRAINT academic_rollover_payload_hash_ck CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT academic_rollover_manifest_hash_ck CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT academic_rollover_manifest_object_ck CHECK (jsonb_typeof(manifest_json) = 'object'),
  CONSTRAINT academic_rollover_counts_object_ck CHECK (jsonb_typeof(counts_json) = 'object'),
  CONSTRAINT academic_rollover_status_ck CHECK (
    status IN ('PREVIEWED','QUEUED','RUNNING','PARTIAL','COMPLETED','CANCELLED','FAILED')
  ),
  CONSTRAINT academic_rollover_revision_ck CHECK (revision > 0),
  CONSTRAINT academic_rollover_offering_revisions_ck CHECK (source_revision > 0 AND target_revision > 0),
  CONSTRAINT academic_rollover_expiry_ck CHECK (expires_at > created_at),
  CONSTRAINT academic_rollover_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT academic_rollover_tenant_actor_id_uq UNIQUE (tenant_id, id, actor_id),
  CONSTRAINT academic_rollover_request_uq UNIQUE (tenant_id, actor_id, request_id)
);

CREATE INDEX academic_rollover_tenant_actor_created_idx
  ON academic_rollover_operations (tenant_id, actor_id, created_at DESC, id DESC);
CREATE INDEX academic_rollover_tenant_expiry_idx
  ON academic_rollover_operations (tenant_id, expires_at)
  WHERE status = 'PREVIEWED';

CREATE TABLE academic_rollover_items (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  operation_id VARCHAR(64) NOT NULL,
  resource_type VARCHAR(32) NOT NULL,
  source_id VARCHAR(64) NOT NULL,
  source_revision VARCHAR(128),
  source_hash CHAR(64) NOT NULL,
  version_number INTEGER,
  target_id VARCHAR(64),
  status VARCHAR(16) NOT NULL DEFAULT 'PLANNED',
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code VARCHAR(80),
  snapshot_payload JSONB,
  snapshot_hash CHAR(64),
  source_schema_version INTEGER,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT academic_rollover_item_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT academic_rollover_item_operation_fk
    FOREIGN KEY (tenant_id, operation_id, actor_id)
    REFERENCES academic_rollover_operations (tenant_id, id, actor_id) ON DELETE CASCADE,
  CONSTRAINT academic_rollover_item_resource_ck CHECK (
    resource_type IN ('COMPETENCY','CONCEPT','LEARNING_OBJECTIVE','ACHIEVEMENT_CRITERION',
      'WORKSHOP','WORKSHOP_DRAFT','TUTOR_PROFILE','KNOWLEDGE_BINDING','SECTION')
  ),
  CONSTRAINT academic_rollover_item_source_ck CHECK (length(btrim(source_id)) > 0),
  CONSTRAINT academic_rollover_item_hash_ck CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT academic_rollover_item_version_ck CHECK (version_number IS NULL OR version_number > 0),
  CONSTRAINT academic_rollover_item_status_ck CHECK (
    status IN ('PLANNED','QUEUED','RUNNING','COMPLETED','FAILED','SKIPPED')
  ),
  CONSTRAINT academic_rollover_item_attempts_ck CHECK (attempts >= 0),
  CONSTRAINT academic_rollover_item_snapshot_ck CHECK (
    (snapshot_payload IS NULL AND snapshot_hash IS NULL AND source_schema_version IS NULL)
    OR (snapshot_payload IS NOT NULL AND snapshot_hash ~ '^[0-9a-f]{64}$'
      AND source_schema_version IS NOT NULL AND source_schema_version > 0)
  ),
  CONSTRAINT academic_rollover_item_operation_resource_uq
    UNIQUE (tenant_id, operation_id, resource_type, source_id)
);

CREATE INDEX academic_rollover_items_operation_idx
  ON academic_rollover_items (tenant_id, actor_id, operation_id, resource_type, source_id);

ALTER TABLE academic_rollover_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_rollover_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY academic_rollover_actor_isolation ON academic_rollover_operations
  USING (tenant_id = current_setting('app.tenant_id', true)
    AND actor_id = current_setting('app.actor_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)
    AND actor_id = current_setting('app.actor_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE academic_rollover_operations TO app_rw;

ALTER TABLE academic_rollover_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_rollover_items FORCE ROW LEVEL SECURITY;
CREATE POLICY academic_rollover_item_actor_isolation ON academic_rollover_items
  USING (tenant_id = current_setting('app.tenant_id', true)
    AND actor_id = current_setting('app.actor_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)
    AND actor_id = current_setting('app.actor_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE academic_rollover_items TO app_rw;

COMMENT ON TABLE academic_rollover_operations IS
  'HA08a technical preview receipt. Stores hashes and manifest metadata; no inherited academic resources or student data.';
COMMENT ON TABLE academic_rollover_items IS
  'HA08a source-to-target item map. Future execution snapshots are private to their tenant and actor.';
