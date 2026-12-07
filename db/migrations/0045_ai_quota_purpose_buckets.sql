-- Purpose-level budget buckets protect open tutor usage from consuming the
-- institutional ceiling allocated to evaluation and other paid workflows.
ALTER TABLE tenant_ai_configs
  ADD COLUMN IF NOT EXISTS purpose_quota_limits JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE ai_quota_reservations
  ADD COLUMN IF NOT EXISTS quota_purpose VARCHAR(32) NOT NULL DEFAULT 'OTHER';
ALTER TABLE ai_quota_reservations
  DROP CONSTRAINT IF EXISTS chk_ai_quota_reservation_purpose;
ALTER TABLE ai_quota_reservations
  ADD CONSTRAINT chk_ai_quota_reservation_purpose
  CHECK (quota_purpose IN ('TUTOR_OPEN','WORKSHOP_EVALUATION','AUTHORING','TEACHER_TESTING','OTHER'));

CREATE TABLE IF NOT EXISTS ai_quota_purpose_usage (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  purpose VARCHAR(32) NOT NULL CHECK (purpose IN ('TUTOR_OPEN','WORKSHOP_EVALUATION','AUTHORING','TEACHER_TESTING','OTHER')),
  dimension VARCHAR(16) NOT NULL CHECK (dimension IN ('TENANT_MONTH','USER_DAY')),
  subject_key VARCHAR(128) NOT NULL,
  period_key VARCHAR(16) NOT NULL,
  total_tokens BIGINT NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  total_cost_usd NUMERIC(18,8) NOT NULL DEFAULT 0 CHECK (total_cost_usd >= 0),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id,purpose,dimension,subject_key,period_key)
);

ALTER TABLE ai_quota_purpose_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_quota_purpose_usage FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_quota_purpose_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_quota_purpose_usage;
CREATE POLICY tenant_isolation ON ai_quota_purpose_usage
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON ai_quota_purpose_usage TO app_rw;

-- Backfill only the current Bogota month/day from non-simulated call telemetry.
-- Older periods are outside the active admission window and remain in ai_calls.
WITH classified AS (
  SELECT tenant_id,user_id,
    CASE
      WHEN upper(coalesce(workflow_type,'')) IN ('SUBJECT_TUTOR','TUTOR_TURN') THEN 'TUTOR_OPEN'
      WHEN upper(coalesce(workflow_type,'')) IN ('WORKSHOP_EVALUATION','WORKSHOP_SUPPORT','COMPONENT_REASSESSMENT') THEN 'WORKSHOP_EVALUATION'
      WHEN upper(coalesce(workflow_type,'')) LIKE 'AUTHORING\_%' AND upper(coalesce(workflow_type,''))<>'AUTHORING_PREVIEW' THEN 'AUTHORING'
      WHEN upper(coalesce(workflow_type,'')) IN ('AUTHORING_PREVIEW','TUTOR_PREVIEW') THEN 'TEACHER_TESTING'
      ELSE 'OTHER'
    END AS purpose,
    coalesce(input_tokens,0)+coalesce(output_tokens,0) AS tokens,
    coalesce(estimated_cost_usd,0) AS cost_usd,
    to_char(to_timestamp(created_at/1000.0) AT TIME ZONE 'America/Bogota','YYYY-MM') AS month_key,
    to_char(to_timestamp(created_at/1000.0) AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day_key
  FROM ai_calls WHERE simulated=FALSE
), monthly AS (
  SELECT tenant_id,purpose,month_key,sum(tokens)::bigint AS tokens,sum(cost_usd)::numeric AS cost
  FROM classified
  WHERE month_key=to_char(clock_timestamp() AT TIME ZONE 'America/Bogota','YYYY-MM')
  GROUP BY tenant_id,purpose,month_key
)
INSERT INTO ai_quota_purpose_usage(tenant_id,purpose,dimension,subject_key,period_key,total_tokens,total_cost_usd,updated_at)
SELECT tenant_id,purpose,'TENANT_MONTH',tenant_id,month_key,tokens,greatest(0,cost),(extract(epoch FROM clock_timestamp())*1000)::bigint
FROM monthly ON CONFLICT DO NOTHING;

WITH classified AS (
  SELECT tenant_id,user_id,
    CASE
      WHEN upper(coalesce(workflow_type,'')) IN ('SUBJECT_TUTOR','TUTOR_TURN') THEN 'TUTOR_OPEN'
      WHEN upper(coalesce(workflow_type,'')) IN ('WORKSHOP_EVALUATION','WORKSHOP_SUPPORT','COMPONENT_REASSESSMENT') THEN 'WORKSHOP_EVALUATION'
      WHEN upper(coalesce(workflow_type,'')) LIKE 'AUTHORING\_%' AND upper(coalesce(workflow_type,''))<>'AUTHORING_PREVIEW' THEN 'AUTHORING'
      WHEN upper(coalesce(workflow_type,'')) IN ('AUTHORING_PREVIEW','TUTOR_PREVIEW') THEN 'TEACHER_TESTING'
      ELSE 'OTHER'
    END AS purpose,
    coalesce(input_tokens,0)+coalesce(output_tokens,0) AS tokens,
    to_char(to_timestamp(created_at/1000.0) AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day_key
  FROM ai_calls WHERE simulated=FALSE AND user_id IS NOT NULL
), daily AS (
  SELECT tenant_id,user_id,purpose,day_key,sum(tokens)::bigint AS tokens
  FROM classified
  WHERE day_key=to_char(clock_timestamp() AT TIME ZONE 'America/Bogota','YYYY-MM-DD')
  GROUP BY tenant_id,user_id,purpose,day_key
)
INSERT INTO ai_quota_purpose_usage(tenant_id,purpose,dimension,subject_key,period_key,total_tokens,total_cost_usd,updated_at)
SELECT tenant_id,purpose,'USER_DAY',user_id,day_key,tokens,0,(extract(epoch FROM clock_timestamp())*1000)::bigint
FROM daily ON CONFLICT DO NOTHING;
