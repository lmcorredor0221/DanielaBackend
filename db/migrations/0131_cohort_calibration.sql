-- GAUSS GC02: cohort calibration policy and immutable ledger.
-- Additive only: no existing grades are recalculated or backfilled.

ALTER TABLE grades
  ADD CONSTRAINT uq_grades_tenant_id UNIQUE (tenant_id, id);

CREATE TABLE cohort_policy_versions (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id VARCHAR(64) NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  policy JSONB NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
  created_by_id VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, revision),
  FOREIGN KEY (tenant_id, created_by_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE cohort_calibrations (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id VARCHAR(64) NOT NULL,
  kind VARCHAR(8) NOT NULL CHECK (kind IN ('APPLY', 'REVERT')),
  reverts_id VARCHAR(64),
  section_id VARCHAR(64) NOT NULL,
  assignment_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  mode VARCHAR(16) NOT NULL CHECK (mode IN ('POSITIVE_DELTA', 'TARGET_MEAN')),
  parameters JSONB NOT NULL CHECK (jsonb_typeof(parameters) = 'object'),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 4000),
  policy_snapshot JSONB NOT NULL CHECK (jsonb_typeof(policy_snapshot) = 'object'),
  cohort_snapshot_hash CHAR(64) NOT NULL CHECK (cohort_snapshot_hash ~ '^[a-f0-9]{64}$'),
  algorithm_version VARCHAR(96) NOT NULL,
  request_key VARCHAR(128) NOT NULL,
  request_hash CHAR(64) NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, kind),
  UNIQUE (tenant_id, actor_id, request_key),
  FOREIGN KEY (tenant_id, reverts_id) REFERENCES cohort_calibrations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, section_id) REFERENCES class_sections(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES workshop_assignments(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, period_id) REFERENCES academic_periods(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((kind = 'APPLY' AND reverts_id IS NULL) OR (kind = 'REVERT' AND reverts_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_cohort_calibration_single_revert
  ON cohort_calibrations (tenant_id, reverts_id)
  WHERE kind = 'REVERT' AND reverts_id IS NOT NULL;
CREATE INDEX idx_cohort_calibrations_scope
  ON cohort_calibrations (tenant_id, section_id, assignment_id, created_at DESC);

CREATE TABLE cohort_calibration_items (
  tenant_id VARCHAR(64) NOT NULL,
  calibration_id VARCHAR(64) NOT NULL,
  calibration_kind VARCHAR(8) NOT NULL CHECK (calibration_kind IN ('APPLY', 'REVERT')),
  grade_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  before_revision_id VARCHAR(64),
  after_revision_id VARCHAR(64) NOT NULL,
  before_score NUMERIC(8,4) NOT NULL CHECK (before_score BETWEEN 0 AND 5),
  after_score NUMERIC(8,4) NOT NULL CHECK (after_score BETWEEN 0 AND 5),
  applied_delta NUMERIC(8,4) NOT NULL,
  PRIMARY KEY (tenant_id, calibration_id, grade_id),
  FOREIGN KEY (tenant_id, calibration_id, calibration_kind)
    REFERENCES cohort_calibrations(tenant_id, id, kind) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, grade_id) REFERENCES grades(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, student_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, session_id) REFERENCES learning_sessions(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, before_revision_id) REFERENCES grade_revisions(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, after_revision_id) REFERENCES grade_revisions(tenant_id, id) ON DELETE RESTRICT,
  CHECK (applied_delta = after_score - before_score),
  CHECK ((calibration_kind = 'APPLY' AND applied_delta >= 0) OR calibration_kind = 'REVERT')
);
CREATE INDEX idx_cohort_calibration_items_student
  ON cohort_calibration_items (tenant_id, student_id, calibration_id);
CREATE INDEX idx_cohort_calibration_items_session
  ON cohort_calibration_items (tenant_id, session_id);

DO $$
DECLARE target_table TEXT;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['cohort_policy_versions', 'cohort_calibrations', 'cohort_calibration_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      target_table
    );
    EXECUTE format('GRANT SELECT, INSERT ON %I TO app_rw', target_table);
    EXECUTE format('REVOKE UPDATE, DELETE ON %I FROM app_rw', target_table);
  END LOOP;
END $$;
