-- HA06a: tutor profiles and reinforcement policies can be scoped to an edition.
-- Existing rows remain explicit legacy templates; the subject trigger stays unchanged.

ALTER TABLE subject_tutor_profiles
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE';

ALTER TABLE subject_tutor_profiles
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT subject_tutor_profiles_scope_mt_ha06a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT subject_tutor_profiles_offering_nonempty_mt_ha06a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT subject_tutor_profiles_offering_mt_ha06a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

DROP INDEX uq_subject_tutor_default;
CREATE UNIQUE INDEX uq_subject_tutor_default_legacy_template
  ON subject_tutor_profiles (tenant_id, subject_id)
  WHERE is_default AND offering_id IS NULL AND scope_resolution = 'LEGACY_TEMPLATE';
CREATE UNIQUE INDEX uq_subject_tutor_default_offering
  ON subject_tutor_profiles (tenant_id, subject_id, offering_id)
  WHERE is_default AND offering_id IS NOT NULL AND scope_resolution = 'RESOLVED';
CREATE INDEX idx_subject_tutor_profiles_offering
  ON subject_tutor_profiles (tenant_id, offering_id, subject_id, status, name)
  WHERE offering_id IS NOT NULL;

-- The existing subject-level policy is the NULL/LEGACY_TEMPLATE template.
-- A generated scope key makes its primary key safe for nullable offering_id.
ALTER TABLE subject_tutor_reinforcement_policies
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE';

ALTER TABLE subject_tutor_reinforcement_policies
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED,
  ADD CONSTRAINT subject_tutor_reinforcement_scope_mt_ha06a_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT subject_tutor_reinforcement_offering_nonempty_mt_ha06a_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT subject_tutor_reinforcement_offering_mt_ha06a_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT;

ALTER TABLE subject_tutor_reinforcement_policies
  DROP CONSTRAINT subject_tutor_reinforcement_policies_pkey,
  ADD CONSTRAINT subject_tutor_reinforcement_policies_pkey
    PRIMARY KEY (tenant_id, subject_id, offering_scope_key);
CREATE INDEX idx_subject_tutor_reinforcement_offering
  ON subject_tutor_reinforcement_policies (tenant_id, offering_id, subject_id)
  WHERE offering_id IS NOT NULL;

-- Keep existing FORCE RLS and tenant policy. No legacy profile, version,
-- conversation, reinforcement policy, or subject singleton is rewritten.
