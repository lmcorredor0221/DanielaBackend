-- Replace the singular competency parent and Cartesian workshop tuple with
-- explicit, tenant and curriculum-scope constrained relations.
-- Data removal is an operational, manifest-scoped step performed before this
-- migration; this file never truncates or backfills pedagogical records.

-- The old tuple is intentionally retired. R-01 must remove only its affected
-- rows and dependents before this DDL is applied.
DROP TABLE IF EXISTS workshop_item_curriculum;

ALTER TABLE achievement_criteria RENAME TO curriculum_criteria;
ALTER TABLE curriculum_criteria DROP COLUMN min_independent_achievements;

ALTER TABLE concepts DROP COLUMN competency_id;
ALTER TABLE learning_objectives DROP COLUMN competency_id;
ALTER TABLE curriculum_criteria DROP COLUMN competency_id;

-- Every entity can now be referenced without an implicit parent while retaining
-- exact tenant, subject, and offering-scope FK targets.
CREATE UNIQUE INDEX IF NOT EXISTS competencies_scope_identity_0139_uq
  ON competencies (tenant_id, subject_id, offering_scope_key, id);
CREATE UNIQUE INDEX IF NOT EXISTS concepts_scope_identity_0139_uq
  ON concepts (tenant_id, subject_id, offering_scope_key, id);
CREATE UNIQUE INDEX IF NOT EXISTS objectives_scope_identity_0139_uq
  ON learning_objectives (tenant_id, subject_id, offering_scope_key, id);
CREATE UNIQUE INDEX IF NOT EXISTS curriculum_criteria_scope_identity_0139_uq
  ON curriculum_criteria (tenant_id, subject_id, offering_scope_key, id);

CREATE TABLE curriculum_revisions (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_by_id VARCHAR(64),
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key),
  FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, updated_by_id) REFERENCES users(tenant_id, id)
);

CREATE TABLE pedagogical_policy_versions (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64),
  offering_scope_key VARCHAR(80),
  revision INTEGER NOT NULL CHECK (revision > 0),
  policy JSONB NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
  status VARCHAR(16) NOT NULL CHECK (status IN ('DRAFT', 'PUBLISHED', 'RETIRED')),
  created_by_id VARCHAR(64),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, subject_id, offering_scope_key, revision),
  FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK ((subject_id IS NULL AND offering_scope_key IS NULL) OR (subject_id IS NOT NULL AND offering_scope_key IS NOT NULL))
);

CREATE INDEX pedagogical_policy_latest_0139_ix
  ON pedagogical_policy_versions(tenant_id, subject_id, offering_scope_key, revision DESC)
  WHERE status='PUBLISHED';

-- A published version keeps the exact curricular definitions, relationships,
-- and effective policy used at the time of publication.
ALTER TABLE workshop_versions
  ADD COLUMN curriculum_revision INTEGER NOT NULL DEFAULT 0 CHECK (curriculum_revision >= 0),
  ADD COLUMN curriculum_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(curriculum_snapshot)='object'),
  ADD COLUMN pedagogical_policy_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(pedagogical_policy_snapshot)='object');

-- Six independently editable, typed relationships. Inferred links retain their
-- evidence and cannot be treated as approved merely because an AI suggested them.
CREATE TABLE competency_concepts (
  tenant_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  competency_id VARCHAR(64) NOT NULL,
  concept_id VARCHAR(64) NOT NULL,
  origin VARCHAR(12) NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  evidence TEXT,
  confidence NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key, competency_id, concept_id),
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id) REFERENCES competencies(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, concept_id) REFERENCES concepts(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK (origin <> 'INFERRED' OR evidence IS NOT NULL)
);

CREATE TABLE objective_competencies (
  tenant_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  competency_id VARCHAR(64) NOT NULL,
  origin VARCHAR(12) NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  evidence TEXT,
  confidence NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key, objective_id, competency_id),
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, objective_id) REFERENCES learning_objectives(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id) REFERENCES competencies(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK (origin <> 'INFERRED' OR evidence IS NOT NULL)
);

CREATE TABLE objective_concepts (
  tenant_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  concept_id VARCHAR(64) NOT NULL,
  origin VARCHAR(12) NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  evidence TEXT,
  confidence NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key, objective_id, concept_id),
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, objective_id) REFERENCES learning_objectives(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, concept_id) REFERENCES concepts(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK (origin <> 'INFERRED' OR evidence IS NOT NULL)
);

CREATE TABLE criterion_competencies (
  tenant_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  criterion_id VARCHAR(64) NOT NULL,
  competency_id VARCHAR(64) NOT NULL,
  origin VARCHAR(12) NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  evidence TEXT,
  confidence NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key, criterion_id, competency_id),
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, criterion_id) REFERENCES curriculum_criteria(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id) REFERENCES competencies(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK (origin <> 'INFERRED' OR evidence IS NOT NULL)
);

CREATE TABLE criterion_objectives (
  tenant_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  criterion_id VARCHAR(64) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  origin VARCHAR(12) NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  evidence TEXT,
  confidence NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key, criterion_id, objective_id),
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, criterion_id) REFERENCES curriculum_criteria(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, objective_id) REFERENCES learning_objectives(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK (origin <> 'INFERRED' OR evidence IS NOT NULL)
);

CREATE TABLE criterion_concepts (
  tenant_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  criterion_id VARCHAR(64) NOT NULL,
  concept_id VARCHAR(64) NOT NULL,
  relation_role VARCHAR(24) NOT NULL DEFAULT 'LEARNING_ASSESSMENT'
    CHECK (relation_role IN ('LEARNING_ASSESSMENT', 'CONTEXT')),
  origin VARCHAR(12) NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  evidence TEXT,
  confidence NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  approved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject_id, offering_scope_key, criterion_id, concept_id, relation_role),
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, criterion_id) REFERENCES curriculum_criteria(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, concept_id) REFERENCES concepts(tenant_id, subject_id, offering_scope_key, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by_id) REFERENCES users(tenant_id, id),
  CHECK (origin <> 'INFERRED' OR evidence IS NOT NULL)
);

-- Reverse-direction indexes keep catalog projection bounded and avoid N+1 joins.
CREATE INDEX competency_concepts_reverse_0139_ix ON competency_concepts(tenant_id, subject_id, offering_scope_key, concept_id, competency_id) WHERE status='ACTIVE';
CREATE INDEX objective_competencies_reverse_0139_ix ON objective_competencies(tenant_id, subject_id, offering_scope_key, competency_id, objective_id) WHERE status='ACTIVE';
CREATE INDEX objective_concepts_reverse_0139_ix ON objective_concepts(tenant_id, subject_id, offering_scope_key, concept_id, objective_id) WHERE status='ACTIVE';
CREATE INDEX criterion_competencies_reverse_0139_ix ON criterion_competencies(tenant_id, subject_id, offering_scope_key, competency_id, criterion_id) WHERE status='ACTIVE';
CREATE INDEX criterion_objectives_reverse_0139_ix ON criterion_objectives(tenant_id, subject_id, offering_scope_key, objective_id, criterion_id) WHERE status='ACTIVE';
CREATE INDEX criterion_concepts_reverse_0139_ix ON criterion_concepts(tenant_id, subject_id, offering_scope_key, concept_id, criterion_id) WHERE status='ACTIVE';

-- Scope is denormalized onto the published item so each FK proves that both
-- the activity and its alignment use the same exact curriculum edition.
-- A single competency_id cannot represent an item evidencing multiple targets.
-- New evidence stores typed attributions in its immutable context snapshot.
ALTER TABLE evidence_records ALTER COLUMN competency_id DROP NOT NULL;

ALTER TABLE workshop_version_items
  ADD COLUMN offering_scope_key VARCHAR(80) NOT NULL DEFAULT 'NULL:LEGACY_TEMPLATE';
ALTER TABLE workshop_version_items
  ADD CONSTRAINT workshop_items_scope_identity_0139_uq
    UNIQUE (tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key);

CREATE TABLE workshop_item_competencies (
  tenant_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  competency_id VARCHAR(64) NOT NULL,
  PRIMARY KEY (tenant_id, workshop_id, version_number, item_id, competency_id),
  FOREIGN KEY (tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) REFERENCES workshop_version_items(tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id) REFERENCES competencies(tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT
);

CREATE TABLE workshop_item_objectives (
  tenant_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  PRIMARY KEY (tenant_id, workshop_id, version_number, item_id, objective_id),
  FOREIGN KEY (tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) REFERENCES workshop_version_items(tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, objective_id) REFERENCES learning_objectives(tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT
);

CREATE TABLE workshop_item_concepts (
  tenant_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  concept_id VARCHAR(64) NOT NULL,
  PRIMARY KEY (tenant_id, workshop_id, version_number, item_id, concept_id),
  FOREIGN KEY (tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) REFERENCES workshop_version_items(tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, concept_id) REFERENCES concepts(tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT
);

CREATE TABLE workshop_item_curriculum_criteria (
  tenant_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_scope_key VARCHAR(80) NOT NULL,
  criterion_id VARCHAR(64) NOT NULL,
  PRIMARY KEY (tenant_id, workshop_id, version_number, item_id, criterion_id),
  FOREIGN KEY (tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) REFERENCES workshop_version_items(tenant_id, workshop_id, version_number, item_id, subject_id, offering_scope_key) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subject_id, offering_scope_key, criterion_id) REFERENCES curriculum_criteria(tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT
);

-- Preserve the application's tenant boundary for every new relation/table.
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'curriculum_revisions','pedagogical_policy_versions',
    'competency_concepts','objective_competencies','objective_concepts',
    'criterion_competencies','criterion_objectives','criterion_concepts',
    'workshop_item_competencies','workshop_item_objectives','workshop_item_concepts',
    'workshop_item_curriculum_criteria'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))', tbl);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_rw', tbl);
  END LOOP;
END $$;

