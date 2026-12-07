-- Keep workshop authoring resources bound to one academic offering.
-- Existing rows have no reliable period mapping and therefore remain unresolved.

ALTER TABLE workshops
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'UNRESOLVED';

ALTER TABLE workshops
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT workshops_scope_resolution_mt_ha05a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT workshops_offering_nonempty_mt_ha05a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT workshops_offering_mt_ha05a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

ALTER TABLE workshop_drafts
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'UNRESOLVED';

ALTER TABLE workshop_drafts
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT workshop_drafts_scope_resolution_mt_ha05a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT workshop_drafts_offering_nonempty_mt_ha05a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT workshop_drafts_offering_mt_ha05a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

-- New writes in legacy mode are explicitly template-scoped. Rows present at
-- migration time remain UNRESOLVED until a teacher/admin chooses their period.
ALTER TABLE workshops ALTER COLUMN scope_resolution SET DEFAULT 'LEGACY_TEMPLATE';
ALTER TABLE workshop_drafts ALTER COLUMN scope_resolution SET DEFAULT 'LEGACY_TEMPLATE';

CREATE INDEX workshops_tenant_offering_mt_ha05a_idx
  ON workshops (tenant_id, offering_id, subject_id) WHERE offering_id IS NOT NULL;
CREATE INDEX workshop_drafts_tenant_offering_mt_ha05a_idx
  ON workshop_drafts (tenant_id, offering_id, subject_id, updated_at DESC) WHERE offering_id IS NOT NULL;
CREATE INDEX workshop_drafts_legacy_scope_mt_ha05a_idx
  ON workshop_drafts (tenant_id, subject_id, updated_at DESC)
  WHERE offering_id IS NULL AND scope_resolution <> 'RESOLVED';
