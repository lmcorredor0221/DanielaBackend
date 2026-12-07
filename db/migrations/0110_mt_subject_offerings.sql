-- Edition-scoped academic primitives. Existing records remain in legacy mode.
-- Migration number 0110 follows R101: 0105–0109 already belong to pilot access.

CREATE UNIQUE INDEX subjects_tenant_id_mt_ha01a_uq
  ON subjects (tenant_id, id);
CREATE UNIQUE INDEX academic_periods_tenant_id_mt_ha01a_uq
  ON academic_periods (tenant_id, id);
CREATE UNIQUE INDEX users_tenant_id_mt_ha01a_uq
  ON users (tenant_id, id);

ALTER TABLE academic_tenant_settings
  ADD COLUMN offering_mode VARCHAR(16) NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN offering_revision INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN readiness_receipt JSONB;

ALTER TABLE academic_tenant_settings
  ADD CONSTRAINT academic_tenant_settings_offering_mode_mt_ha01a_ck
    CHECK (offering_mode IN ('LEGACY', 'PREPARING', 'ACTIVE')),
  ADD CONSTRAINT academic_tenant_settings_offering_revision_mt_ha01a_ck
    CHECK (offering_revision >= 0),
  ADD CONSTRAINT academic_tenant_settings_readiness_mt_ha01a_ck
    CHECK (readiness_receipt IS NULL OR jsonb_typeof(readiness_receipt) = 'object');

ALTER TABLE academic_periods
  ADD COLUMN lifecycle_status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  ADD CONSTRAINT academic_periods_lifecycle_mt_ha01a_ck
    CHECK (lifecycle_status IN ('PREPARING', 'ACTIVE', 'CLOSED', 'ARCHIVED'));

CREATE TABLE subject_offerings (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(64) NOT NULL,
  source_offering_id VARCHAR(64),
  status VARCHAR(16) NOT NULL DEFAULT 'PREPARING',
  revision INTEGER NOT NULL DEFAULT 1,
  academic_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  pedagogy_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT subject_offerings_status_mt_ha01a_ck
    CHECK (status IN ('PREPARING', 'ACTIVE', 'CLOSED', 'ARCHIVED')),
  CONSTRAINT subject_offerings_revision_mt_ha01a_ck CHECK (revision > 0),
  CONSTRAINT subject_offerings_academic_snapshot_mt_ha01a_ck
    CHECK (jsonb_typeof(academic_snapshot) = 'object'),
  CONSTRAINT subject_offerings_pedagogy_snapshot_mt_ha01a_ck
    CHECK (jsonb_typeof(pedagogy_snapshot) = 'object'),
  CONSTRAINT subject_offerings_tenant_id_mt_ha01a_uq UNIQUE (tenant_id, id),
  CONSTRAINT subject_offerings_tenant_subject_period_mt_ha01a_uq
    UNIQUE (tenant_id, subject_id, period_id),
  CONSTRAINT subject_offerings_tenant_id_subject_period_mt_ha01a_uq
    UNIQUE (tenant_id, id, subject_id, period_id),
  CONSTRAINT subject_offerings_tenant_id_subject_mt_ha01a_uq
    UNIQUE (tenant_id, id, subject_id)
);

ALTER TABLE subject_offerings
  ADD CONSTRAINT subject_offerings_subject_mt_ha01a_fk
    FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects (tenant_id, id) NOT VALID,
  ADD CONSTRAINT subject_offerings_period_mt_ha01a_fk
    FOREIGN KEY (tenant_id, period_id) REFERENCES academic_periods (tenant_id, id) NOT VALID,
  ADD CONSTRAINT subject_offerings_source_mt_ha01a_fk
    FOREIGN KEY (tenant_id, source_offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) NOT VALID,
  ADD CONSTRAINT subject_offerings_creator_mt_ha01a_fk
    FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) NOT VALID;

ALTER TABLE class_sections
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD CONSTRAINT class_sections_scope_resolution_mt_ha01a_ck
    CHECK (scope_resolution IN ('LEGACY_TEMPLATE', 'RESOLVED', 'UNRESOLVED')) NOT VALID,
  ADD CONSTRAINT class_sections_resolved_offering_mt_ha01a_ck
    CHECK (scope_resolution <> 'RESOLVED' OR offering_id IS NOT NULL) NOT VALID,
  ADD CONSTRAINT class_sections_legacy_without_offering_mt_ha01a_ck
    CHECK (scope_resolution <> 'LEGACY_TEMPLATE' OR offering_id IS NULL) NOT VALID;

CREATE UNIQUE INDEX class_sections_tenant_id_offering_subject_period_mt_ha01a_uq
  ON class_sections (tenant_id, id, offering_id, subject_id, period_id);
CREATE UNIQUE INDEX class_sections_tenant_id_offering_subject_mt_ha01a_uq
  ON class_sections (tenant_id, id, offering_id, subject_id);

ALTER TABLE class_sections
  ADD CONSTRAINT class_sections_tenant_subject_mt_ha01a_fk
    FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects (tenant_id, id) NOT VALID,
  ADD CONSTRAINT class_sections_tenant_period_mt_ha01a_fk
    FOREIGN KEY (tenant_id, period_id) REFERENCES academic_periods (tenant_id, id) NOT VALID,
  ADD CONSTRAINT class_sections_offering_mt_ha01a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id, period_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id, period_id) NOT VALID;

CREATE INDEX class_sections_tenant_offering_mt_ha01a_idx
  ON class_sections (tenant_id, offering_id) WHERE offering_id IS NOT NULL;

ALTER TABLE enrollments
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD CONSTRAINT enrollments_scope_resolution_mt_ha01a_ck
    CHECK (scope_resolution IN ('LEGACY_TEMPLATE', 'RESOLVED', 'UNRESOLVED')) NOT VALID,
  ADD CONSTRAINT enrollments_resolved_offering_mt_ha01a_ck
    CHECK (scope_resolution <> 'RESOLVED' OR offering_id IS NOT NULL) NOT VALID,
  ADD CONSTRAINT enrollments_legacy_without_offering_mt_ha01a_ck
    CHECK (scope_resolution <> 'LEGACY_TEMPLATE' OR offering_id IS NULL) NOT VALID;

CREATE UNIQUE INDEX enrollments_tenant_id_offering_subject_mt_ha01a_uq
  ON enrollments (tenant_id, id, offering_id, subject_id);

ALTER TABLE enrollments
  ADD CONSTRAINT enrollments_tenant_student_mt_ha01a_fk
    FOREIGN KEY (tenant_id, student_id) REFERENCES users (tenant_id, id) NOT VALID,
  ADD CONSTRAINT enrollments_tenant_subject_mt_ha01a_fk
    FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects (tenant_id, id) NOT VALID,
  ADD CONSTRAINT enrollments_offering_mt_ha01a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) NOT VALID,
  ADD CONSTRAINT enrollments_section_offering_mt_ha01a_fk
    FOREIGN KEY (tenant_id, section_id, offering_id, subject_id)
    REFERENCES class_sections (tenant_id, id, offering_id, subject_id) NOT VALID;

CREATE INDEX enrollments_tenant_offering_mt_ha01a_idx
  ON enrollments (tenant_id, offering_id) WHERE offering_id IS NOT NULL;

ALTER TABLE subject_offerings ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_offerings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_offerings;
CREATE POLICY tenant_isolation ON subject_offerings
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE subject_offerings TO app_rw;
