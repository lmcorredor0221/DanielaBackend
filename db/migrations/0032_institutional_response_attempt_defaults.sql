-- Configurable default used when a teacher explicitly prepares a new question-help workshop version.
-- Existing workshop versions and active sessions keep their immutable responsePolicy snapshot.
ALTER TABLE academic_tenant_settings
  ADD COLUMN IF NOT EXISTS default_max_attempts_per_item INT NOT NULL DEFAULT 8;

DO $$ BEGIN
  ALTER TABLE academic_tenant_settings
    ADD CONSTRAINT academic_tenant_settings_attempts_range
    CHECK (default_max_attempts_per_item BETWEEN 2 AND 20);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
