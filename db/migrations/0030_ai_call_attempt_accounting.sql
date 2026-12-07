-- NM04: preserve physical provider attempt counts and unknown usage honestly.
ALTER TABLE ai_calls
  ADD COLUMN IF NOT EXISTS attempt_count SMALLINT NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = current_schema() AND c.conname = 'chk_ai_calls_attempt_count'
  ) THEN
    ALTER TABLE ai_calls ADD CONSTRAINT chk_ai_calls_attempt_count
      CHECK (attempt_count BETWEEN 0 AND 3);
  END IF;
END $$;

ALTER TABLE ai_calls ALTER COLUMN input_tokens DROP NOT NULL;
ALTER TABLE ai_calls ALTER COLUMN output_tokens DROP NOT NULL;
ALTER TABLE ai_calls ALTER COLUMN cached_tokens DROP NOT NULL;
ALTER TABLE ai_calls ALTER COLUMN estimated_cost_usd DROP NOT NULL;
