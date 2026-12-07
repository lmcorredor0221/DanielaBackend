-- HA10b: immutable assignment intervals, explicit historical grants, and
-- logical retirement so academic evidence is never removed by routine deletes.

ALTER TABLE subjects ADD COLUMN retired_at BIGINT;
ALTER TABLE class_sections ADD COLUMN retired_at BIGINT;
ALTER TABLE class_sections ADD COLUMN historical_access_revision INTEGER NOT NULL DEFAULT 0;

ALTER TABLE subjects
  ADD CONSTRAINT subjects_retired_at_ha10b_ck CHECK (retired_at IS NULL OR retired_at > 0);
ALTER TABLE class_sections
  ADD CONSTRAINT class_sections_retired_at_ha10b_ck CHECK (retired_at IS NULL OR retired_at > 0),
  ADD CONSTRAINT class_sections_historical_access_revision_ha10b_ck CHECK (historical_access_revision >= 0);

CREATE INDEX subjects_active_ha10b_idx ON subjects (tenant_id, name) WHERE retired_at IS NULL;
CREATE INDEX class_sections_active_ha10b_idx ON class_sections (tenant_id, subject_id, period_id, group_name)
  WHERE retired_at IS NULL;

CREATE TABLE section_teacher_assignments (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id VARCHAR(64) NOT NULL,
  section_id VARCHAR(64) NOT NULL,
  teacher_id VARCHAR(64) NOT NULL,
  grant_kind VARCHAR(32) NOT NULL,
  source VARCHAR(32) NOT NULL,
  valid_from BIGINT NOT NULL,
  valid_to BIGINT,
  revoked_at BIGINT,
  reason TEXT,
  created_by VARCHAR(64),
  created_at BIGINT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT section_teacher_assignments_pk PRIMARY KEY (tenant_id, id),
  CONSTRAINT section_teacher_assignments_section_fk
    FOREIGN KEY (tenant_id, section_id) REFERENCES class_sections(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT section_teacher_assignments_teacher_fk
    FOREIGN KEY (tenant_id, teacher_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT section_teacher_assignments_creator_fk
    FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT section_teacher_assignments_kind_ck
    CHECK (grant_kind IN ('CURRENT_ASSIGNMENT', 'HISTORICAL_ACCESS')),
  CONSTRAINT section_teacher_assignments_source_ck
    CHECK (source IN ('MIGRATION_CURRENT', 'SECTION_WRITE', 'ADMIN_APPROVED')),
  CONSTRAINT section_teacher_assignments_time_ck
    CHECK (valid_from > 0 AND (valid_to IS NULL OR valid_to > valid_from)
      AND (revoked_at IS NULL OR revoked_at > 0)),
  CONSTRAINT section_teacher_assignments_reason_ck
    CHECK (grant_kind <> 'HISTORICAL_ACCESS' OR (source = 'ADMIN_APPROVED' AND created_by IS NOT NULL
      AND reason IS NOT NULL AND length(btrim(reason)) BETWEEN 1 AND 1000)),
  CONSTRAINT section_teacher_assignments_current_source_ck
    CHECK (grant_kind <> 'CURRENT_ASSIGNMENT' OR source IN ('MIGRATION_CURRENT', 'SECTION_WRITE')),
  CONSTRAINT section_teacher_assignments_historical_range_ck
    CHECK (grant_kind <> 'HISTORICAL_ACCESS' OR valid_to IS NOT NULL),
  CONSTRAINT section_teacher_assignments_revision_ck CHECK (revision > 0)
);

CREATE UNIQUE INDEX section_teacher_assignments_open_current_ha10b_uq
  ON section_teacher_assignments (tenant_id, section_id)
  WHERE grant_kind = 'CURRENT_ASSIGNMENT' AND valid_to IS NULL AND revoked_at IS NULL;
CREATE INDEX section_teacher_assignments_teacher_range_ha10b_idx
  ON section_teacher_assignments (tenant_id, teacher_id, section_id, valid_from, valid_to)
  WHERE revoked_at IS NULL;

-- This records only the teacher assignment that is verifiably current at cutover.
-- It does not infer who taught the section before this migration.
WITH cutover AS (SELECT (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT AS at_ms)
INSERT INTO section_teacher_assignments
  (tenant_id, id, section_id, teacher_id, grant_kind, source, valid_from, created_at)
SELECT c.tenant_id,
       'hta_' || substr(md5(c.tenant_id || ':' || c.id || ':' || c.teacher_id), 1, 32),
       c.id, c.teacher_id, 'CURRENT_ASSIGNMENT', 'MIGRATION_CURRENT', cutover.at_ms, cutover.at_ms
FROM class_sections c CROSS JOIN cutover
WHERE c.teacher_id IS NOT NULL AND c.retired_at IS NULL;

ALTER TABLE section_teacher_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE section_teacher_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON section_teacher_assignments
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON TABLE section_teacher_assignments TO app_rw;
REVOKE DELETE ON TABLE section_teacher_assignments FROM app_rw;
