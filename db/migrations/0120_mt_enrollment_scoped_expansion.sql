-- Expand enrollment uniqueness from subject-wide to academic offering without
-- enabling scoped admissions. HA05c0 keeps legacy/PREPARING tenants compatible;
-- HA09c remains the controlled activation/readiness gate.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM enrollments
    WHERE offering_id IS NOT NULL
    GROUP BY tenant_id, student_id, offering_id, subject_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Existing enrollments collide with offering-scoped uniqueness; no rows were changed.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM enrollments
    WHERE offering_id IS NULL
    GROUP BY tenant_id, student_id, subject_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Existing legacy enrollments collide with legacy uniqueness; no rows were changed.';
  END IF;
END $$;

CREATE UNIQUE INDEX enrollments_tenant_student_offering_subject_ha05c0_uq
  ON enrollments (tenant_id, student_id, offering_id, subject_id)
  WHERE offering_id IS NOT NULL;

CREATE UNIQUE INDEX enrollments_tenant_student_subject_legacy_ha05c0_uq
  ON enrollments (tenant_id, student_id, subject_id)
  WHERE offering_id IS NULL;

CREATE OR REPLACE FUNCTION enforce_enrollment_mode_ha05c0()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  current_mode text;
BEGIN
  -- Lock settings before the per-student advisory lock. Application writes
  -- already lock the settings row before inserting, so the order must match
  -- to avoid a row-lock/advisory-lock deadlock.
  SELECT offering_mode
    INTO current_mode
    FROM academic_tenant_settings
   WHERE tenant_id = NEW.tenant_id
   FOR SHARE;
  current_mode := COALESCE(current_mode, 'LEGACY');
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id || ':' || NEW.student_id, 0));

  IF current_mode = 'ACTIVE' THEN
    IF NEW.offering_id IS NULL OR NEW.scope_resolution <> 'RESOLVED' THEN
      RAISE EXCEPTION 'An active academic tenant requires a resolved offering for enrollment.'
        USING ERRCODE = '23514', CONSTRAINT = 'enrollments_active_offering_required_ha05c0';
    END IF;
    RETURN NEW;
  END IF;

  -- Before activation, retain the former one-matriculation-per-subject rule.
  -- PREPARING may update an existing legacy row during backfill, but may not
  -- create a new scoped enrollment.
  IF TG_OP = 'INSERT' AND NEW.offering_id IS NOT NULL THEN
    RAISE EXCEPTION 'Scoped enrollment is disabled until the academic tenant is active.'
      USING ERRCODE = '23514', CONSTRAINT = 'enrollments_offering_mode_required_ha05c0';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM enrollments existing
     WHERE existing.tenant_id = NEW.tenant_id
       AND existing.student_id = NEW.student_id
       AND existing.subject_id = NEW.subject_id
       AND existing.id IS DISTINCT FROM NEW.id
  ) THEN
    RAISE EXCEPTION 'The student already has an enrollment in this subject for a non-active academic tenant.'
      USING ERRCODE = '23505', CONSTRAINT = 'enrollments_legacy_subject_guard_ha05c0';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER enrollments_mode_guard_ha05c0
  BEFORE INSERT OR UPDATE OF tenant_id, student_id, subject_id, offering_id, scope_resolution
  ON enrollments
  FOR EACH ROW
  EXECUTE FUNCTION enforce_enrollment_mode_ha05c0();

-- Replacement protections are present before removing the global key. The
-- trigger preserves old semantics until the explicit HA09c gate is accepted.
ALTER TABLE enrollments
  DROP CONSTRAINT uq_enrollment_student_subject;
