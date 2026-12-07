-- Reversible post-cutover admission suspension. Keep offering_mode=ACTIVE so
-- scoped readers and historical receipts remain available after a rollback.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='enrollments'::regclass
      AND tgname='enrollments_mode_guard_ha05c0'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Required HA05c0 enrollment guard is missing; no cutover suspension was installed.';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION enforce_enrollment_mode_ha05c0()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  current_mode text;
  current_receipt jsonb;
BEGIN
  -- Keep the same lock order as HA05c0 and the application: settings row first,
  -- then the per-student advisory lock. This serializes suspension and writes.
  SELECT offering_mode, readiness_receipt
    INTO current_mode, current_receipt
    FROM academic_tenant_settings
   WHERE tenant_id = NEW.tenant_id
   FOR SHARE;
  current_mode := COALESCE(current_mode, 'LEGACY');
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id || ':' || NEW.student_id, 0));

  IF current_mode = 'ACTIVE'
     AND current_receipt #>> '{suspension,status}' = 'SUSPENDED' THEN
    RAISE EXCEPTION 'Academic admissions writes are suspended for this tenant.'
      USING ERRCODE = '23514', CONSTRAINT = 'enrollments_cutover_suspended_ha09c';
  END IF;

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

-- HA05c0 watched only identity-column updates. A reversible suspension must
-- also fence section/status changes, so guard every update to enrollments.
DROP TRIGGER enrollments_mode_guard_ha05c0 ON enrollments;
CREATE TRIGGER enrollments_mode_guard_ha05c0
  BEFORE INSERT OR UPDATE ON enrollments
  FOR EACH ROW
  EXECUTE FUNCTION enforce_enrollment_mode_ha05c0();
