-- Preserve which daily admission mechanism was used when a reservation started.
-- This permits a safe change between a single daily student ceiling and a fully
-- allocated set of purpose-specific ceilings while the provider call is in flight.
ALTER TABLE ai_quota_reservations
  ADD COLUMN IF NOT EXISTS uses_global_user_day BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE ai_quota_purpose_usage FORCE ROW LEVEL SECURITY;
