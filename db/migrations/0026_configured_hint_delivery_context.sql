-- Preserve the configured hint identity and effective policy for each delivered production hint.
ALTER TABLE workshop_help_deliveries
 ADD COLUMN IF NOT EXISTS pedagogy_context JSONB NOT NULL DEFAULT '{}'::jsonb;
