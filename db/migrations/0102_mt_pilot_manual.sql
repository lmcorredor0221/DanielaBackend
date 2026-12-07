-- PA05: manual pilot grants reuse the tenant-scoped invitation lifecycle.
DO $$
DECLARE
  app_schema text := current_schema();
BEGIN
  IF to_regclass(format('%I.user_access_invitations', app_schema)) IS NULL THEN
    RAISE EXCEPTION 'PA05 requires user_access_invitations from ID02b';
  END IF;

  EXECUTE format('ALTER TABLE %I.user_access_invitations ADD COLUMN IF NOT EXISTS pilot_policy_version integer', app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations ADD COLUMN IF NOT EXISTS proof_channel varchar(24)', app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations DROP CONSTRAINT IF EXISTS user_access_invitations_purpose_check', app_schema);
  EXECUTE format($constraint$
    ALTER TABLE %1$I.user_access_invitations
      ADD CONSTRAINT user_access_invitations_purpose_check
      CHECK (purpose IN ('LOCAL_SETUP','OIDC_LINK','POC_LOGIN')) NOT VALID
  $constraint$, app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations VALIDATE CONSTRAINT user_access_invitations_purpose_check', app_schema);

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid=format('%I.user_access_invitations',app_schema)::regclass
      AND conname='user_access_invitation_pilot_provenance_check'
  ) THEN
    EXECUTE format($constraint$
      ALTER TABLE %1$I.user_access_invitations
        ADD CONSTRAINT user_access_invitation_pilot_provenance_check CHECK (
          (purpose='POC_LOGIN' AND pilot_policy_version IS NOT NULL AND pilot_policy_version>0 AND proof_channel='ADMIN_HANDOFF') OR
          (purpose<>'POC_LOGIN' AND pilot_policy_version IS NULL AND proof_channel IS NULL)
        ) NOT VALID
    $constraint$, app_schema);
    EXECUTE format('ALTER TABLE %I.user_access_invitations VALIDATE CONSTRAINT user_access_invitation_pilot_provenance_check', app_schema);
  END IF;
END $$;
