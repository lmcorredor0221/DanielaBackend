-- Curricular references are templates or belong to one subject offering.
-- Existing rows stay untouched and resolve to the legacy template scope.

ALTER TABLE competencies
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD COLUMN retired_at BIGINT;
ALTER TABLE competencies
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT competencies_scope_resolution_mt_ha04a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT competencies_offering_nonempty_mt_ha04a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT competencies_retired_at_mt_ha04a_ck
    CHECK (retired_at IS NULL OR retired_at > 0),
  ADD CONSTRAINT competencies_offering_mt_ha04a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

ALTER TABLE concepts
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD COLUMN retired_at BIGINT;
ALTER TABLE concepts
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT concepts_scope_resolution_mt_ha04a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT concepts_offering_nonempty_mt_ha04a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT concepts_retired_at_mt_ha04a_ck
    CHECK (retired_at IS NULL OR retired_at > 0),
  ADD CONSTRAINT concepts_offering_mt_ha04a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

ALTER TABLE learning_objectives
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD COLUMN retired_at BIGINT;
ALTER TABLE learning_objectives
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT learning_objectives_scope_resolution_mt_ha04a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT learning_objectives_offering_nonempty_mt_ha04a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT learning_objectives_retired_at_mt_ha04a_ck
    CHECK (retired_at IS NULL OR retired_at > 0),
  ADD CONSTRAINT learning_objectives_offering_mt_ha04a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

ALTER TABLE achievement_criteria
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD COLUMN retired_at BIGINT;
ALTER TABLE achievement_criteria
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT achievement_criteria_scope_resolution_mt_ha04a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT achievement_criteria_offering_nonempty_mt_ha04a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT achievement_criteria_retired_at_mt_ha04a_ck
    CHECK (retired_at IS NULL OR retired_at > 0),
  ADD CONSTRAINT achievement_criteria_offering_mt_ha04a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX competencies_offering_parent_mt_ha04a_uq
  ON competencies (tenant_id, subject_id, offering_scope_key, id);
CREATE UNIQUE INDEX concepts_offering_parent_mt_ha04a_uq
  ON concepts (tenant_id, subject_id, offering_scope_key, competency_id, id);
CREATE UNIQUE INDEX objectives_offering_parent_mt_ha04a_uq
  ON learning_objectives (tenant_id, subject_id, offering_scope_key, competency_id, id);
CREATE UNIQUE INDEX criteria_offering_parent_mt_ha04a_uq
  ON achievement_criteria (tenant_id, subject_id, offering_scope_key, competency_id, id);

-- Keep parent relations in the same tenant, subject, and exact scope, including NULL legacy.
ALTER TABLE concepts DROP CONSTRAINT concepts_competency_id_fkey;
ALTER TABLE learning_objectives DROP CONSTRAINT learning_objectives_competency_id_fkey;
ALTER TABLE achievement_criteria DROP CONSTRAINT achievement_criteria_competency_id_fkey;
ALTER TABLE concepts
  ADD CONSTRAINT concepts_competency_scope_mt_ha04a_fk
    FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id)
    REFERENCES competencies (tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT;
ALTER TABLE learning_objectives
  ADD CONSTRAINT objectives_competency_scope_mt_ha04a_fk
    FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id)
    REFERENCES competencies (tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT;
ALTER TABLE achievement_criteria
  ADD CONSTRAINT criteria_competency_scope_mt_ha04a_fk
    FOREIGN KEY (tenant_id, subject_id, offering_scope_key, competency_id)
    REFERENCES competencies (tenant_id, subject_id, offering_scope_key, id) ON DELETE RESTRICT;

ALTER TABLE competencies DROP CONSTRAINT uq_competency_tenant_name;
CREATE UNIQUE INDEX competencies_legacy_name_mt_ha04a_uq
  ON competencies (tenant_id, subject_id, name)
  WHERE offering_id IS NULL AND scope_resolution = 'LEGACY_TEMPLATE' AND retired_at IS NULL;
CREATE UNIQUE INDEX competencies_offering_name_mt_ha04a_uq
  ON competencies (tenant_id, subject_id, offering_id, name)
  WHERE offering_id IS NOT NULL AND scope_resolution = 'RESOLVED' AND retired_at IS NULL;
