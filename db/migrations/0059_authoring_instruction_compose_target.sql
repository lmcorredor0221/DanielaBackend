-- Bind composer recovery to the generation scope and destination.
-- Existing artifacts remain readable; NULL metadata means the destination is unverified.
ALTER TABLE authoring_model_response_artifacts
  ADD COLUMN IF NOT EXISTS compose_scope VARCHAR(16),
  ADD COLUMN IF NOT EXISTS compose_target JSONB,
  ADD COLUMN IF NOT EXISTS prompt_version VARCHAR(32);

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_authoring_model_response_compose_scope'
      AND conrelid = 'authoring_model_response_artifacts'::regclass
  ) THEN
    ALTER TABLE authoring_model_response_artifacts
      ADD CONSTRAINT chk_authoring_model_response_compose_scope
      CHECK (compose_scope IS NULL OR compose_scope IN ('FULL','PHASES','HINTS','RUBRIC','ITEM'));
  END IF;
END
$migration$;
