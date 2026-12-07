-- Persist the academic offering on tutor conversations and assignments.
-- Historical rows are scoped only when profile and section evidence agree.

ALTER TABLE subject_tutor_profiles
  ADD CONSTRAINT subject_tutor_profiles_offering_scope_mt_ha06b_uq
    UNIQUE (tenant_id, subject_id, id, offering_scope_key);

ALTER TABLE subject_tutor_assignments
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD COLUMN profile_scope_key VARCHAR(80),
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED;

-- A historical assignment is resolvable only when profile and section identify
-- the same offering. A missing or contradictory section is kept unresolved.
UPDATE subject_tutor_assignments a
   SET offering_id = p.offering_id,
       scope_resolution = 'RESOLVED',
       profile_scope_key = p.offering_scope_key
  FROM subject_tutor_profiles p,
       class_sections cs
 WHERE p.tenant_id = a.tenant_id AND p.subject_id = a.subject_id AND p.id = a.profile_id
   AND cs.tenant_id = a.tenant_id AND cs.id = a.section_id AND cs.subject_id = a.subject_id
   AND p.scope_resolution = 'RESOLVED' AND p.offering_id IS NOT NULL
   AND cs.scope_resolution = 'RESOLVED' AND cs.offering_id = p.offering_id;

UPDATE subject_tutor_assignments a
   SET scope_resolution = 'UNRESOLVED',
       profile_scope_key = p.offering_scope_key
  FROM subject_tutor_profiles p
 WHERE p.tenant_id = a.tenant_id AND p.subject_id = a.subject_id AND p.id = a.profile_id
   AND a.scope_resolution <> 'RESOLVED'
   AND (
     p.offering_id IS NOT NULL OR p.scope_resolution='UNRESOLVED'
     OR EXISTS (SELECT 1 FROM class_sections cs WHERE cs.tenant_id=a.tenant_id AND cs.id=a.section_id
       AND (cs.offering_id IS NOT NULL OR cs.scope_resolution='UNRESOLVED'))
   );

UPDATE subject_tutor_assignments a
   SET profile_scope_key = p.offering_scope_key
  FROM subject_tutor_profiles p
 WHERE p.tenant_id=a.tenant_id AND p.subject_id=a.subject_id AND p.id=a.profile_id
   AND a.profile_scope_key IS NULL;

ALTER TABLE subject_tutor_assignments
  ALTER COLUMN profile_scope_key SET NOT NULL;

-- Profile identity remains pinned even if contradictory evidence requires the
-- assignment's active academic scope to remain UNRESOLVED.
ALTER TABLE subject_tutor_assignments
  ADD CONSTRAINT subject_tutor_assignments_scope_mt_ha06b_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT subject_tutor_assignments_offering_nonempty_mt_ha06b_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT subject_tutor_assignments_offering_mt_ha06b_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT,
  ADD CONSTRAINT subject_tutor_assignments_profile_scope_mt_ha06b_fk
    FOREIGN KEY (tenant_id, subject_id, profile_id, profile_scope_key)
    REFERENCES subject_tutor_profiles (tenant_id, subject_id, id, offering_scope_key) ON DELETE RESTRICT,
  ADD CONSTRAINT subject_tutor_assignments_section_scope_mt_ha06b_fk
    FOREIGN KEY (tenant_id, section_id, offering_id, subject_id)
    REFERENCES class_sections (tenant_id, id, offering_id, subject_id) ON DELETE RESTRICT;

ALTER TABLE subject_tutor_conversations
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN scope_resolution VARCHAR(24) NOT NULL DEFAULT 'LEGACY_TEMPLATE',
  ADD COLUMN profile_scope_key VARCHAR(80),
  ADD COLUMN offering_scope_key VARCHAR(80) GENERATED ALWAYS AS (
    CASE WHEN offering_id IS NULL THEN 'NULL:' || scope_resolution ELSE 'OFFER:' || offering_id END
  ) STORED;

UPDATE subject_tutor_conversations c
   SET offering_id = p.offering_id,
       scope_resolution = 'RESOLVED',
       profile_scope_key = p.offering_scope_key
  FROM subject_tutor_profiles p
 WHERE p.tenant_id = c.tenant_id AND p.subject_id = c.subject_id AND p.id = c.profile_id
   AND p.scope_resolution = 'RESOLVED' AND p.offering_id IS NOT NULL
   AND (c.assignment_id IS NULL OR EXISTS (
     SELECT 1 FROM subject_tutor_assignments a WHERE a.tenant_id=c.tenant_id AND a.subject_id=c.subject_id
       AND a.profile_id=c.profile_id AND a.student_id=c.user_id AND a.id=c.assignment_id
       AND a.scope_resolution='RESOLVED' AND a.offering_id=p.offering_id
   ));

UPDATE subject_tutor_conversations c
   SET scope_resolution = 'UNRESOLVED',
       profile_scope_key = p.offering_scope_key
  FROM subject_tutor_profiles p
 WHERE p.tenant_id = c.tenant_id AND p.subject_id = c.subject_id AND p.id = c.profile_id
   AND c.scope_resolution <> 'RESOLVED'
   AND (
     p.offering_id IS NOT NULL OR p.scope_resolution='UNRESOLVED'
     OR (c.assignment_id IS NOT NULL AND EXISTS (SELECT 1 FROM subject_tutor_assignments a
       WHERE a.tenant_id=c.tenant_id AND a.subject_id=c.subject_id AND a.id=c.assignment_id
         AND a.scope_resolution <> 'LEGACY_TEMPLATE'))
   );

UPDATE subject_tutor_conversations c
   SET profile_scope_key = p.offering_scope_key
  FROM subject_tutor_profiles p
 WHERE p.tenant_id=c.tenant_id AND p.subject_id=c.subject_id AND p.id=c.profile_id
   AND c.profile_scope_key IS NULL;

ALTER TABLE subject_tutor_conversations
  ALTER COLUMN profile_scope_key SET NOT NULL;

ALTER TABLE subject_tutor_conversations
  ADD CONSTRAINT subject_tutor_conversations_scope_mt_ha06b_ck
    CHECK (
      (scope_resolution = 'RESOLVED' AND offering_id IS NOT NULL)
      OR (scope_resolution IN ('LEGACY_TEMPLATE', 'UNRESOLVED') AND offering_id IS NULL)
    ),
  ADD CONSTRAINT subject_tutor_conversations_offering_nonempty_mt_ha06b_ck
    CHECK (offering_id IS NULL OR btrim(offering_id) <> ''),
  ADD CONSTRAINT subject_tutor_conversations_offering_mt_ha06b_fk
    FOREIGN KEY (tenant_id, offering_id, subject_id)
    REFERENCES subject_offerings (tenant_id, id, subject_id) ON DELETE RESTRICT,
  ADD CONSTRAINT subject_tutor_conversations_profile_scope_mt_ha06b_fk
    FOREIGN KEY (tenant_id, subject_id, profile_id, profile_scope_key)
    REFERENCES subject_tutor_profiles (tenant_id, subject_id, id, offering_scope_key) ON DELETE RESTRICT;

CREATE UNIQUE INDEX subject_tutor_assignments_scope_identity_mt_ha06b_uq
  ON subject_tutor_assignments (tenant_id, subject_id, profile_id, student_id, id, offering_scope_key, profile_scope_key);
ALTER TABLE subject_tutor_conversations
  ADD CONSTRAINT subject_tutor_conversations_assignment_scope_mt_ha06b_fk
    FOREIGN KEY (tenant_id, subject_id, profile_id, user_id, assignment_id, offering_scope_key, profile_scope_key)
    REFERENCES subject_tutor_assignments (tenant_id, subject_id, profile_id, student_id, id, offering_scope_key, profile_scope_key)
    ON DELETE RESTRICT;

DROP INDEX uq_tutor_conversation_current;
CREATE UNIQUE INDEX uq_tutor_conversation_current
  ON subject_tutor_conversations (tenant_id, subject_id, profile_id, user_id, offering_scope_key)
  WHERE is_current;

DROP INDEX uq_tutor_assignment_active_profile_student;
CREATE UNIQUE INDEX uq_tutor_assignment_active_profile_student
  ON subject_tutor_assignments (tenant_id, subject_id, profile_id, student_id, offering_scope_key)
  WHERE status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED');

CREATE INDEX idx_tutor_conversations_offering
  ON subject_tutor_conversations (tenant_id, subject_id, offering_id, user_id, updated_at DESC)
  WHERE offering_id IS NOT NULL;
CREATE INDEX idx_tutor_assignments_offering
  ON subject_tutor_assignments (tenant_id, subject_id, offering_id, profile_id, status, assigned_at DESC)
  WHERE offering_id IS NOT NULL;

-- Turn operations already expose scope_id. Backfill scoped conversation IDs;
-- null remains the LEGACY scope and reinforcement scope values are preserved.
UPDATE subject_tutor_turn_operations op
   SET scope_id = c.offering_id
  FROM subject_tutor_conversations c
 WHERE c.tenant_id=op.tenant_id AND c.subject_id=op.subject_id AND c.id=op.conversation_id
   AND c.scope_resolution='RESOLVED' AND op.scope_id IS NULL;

