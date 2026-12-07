-- Persist daily per-user and per-minute token reservations in PostgreSQL.
CREATE TABLE IF NOT EXISTS ai_quota_window_usage (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  dimension VARCHAR(24) NOT NULL CHECK (dimension IN ('USER_DAY','TENANT_MINUTE')),
  subject_key VARCHAR(128) NOT NULL,
  period_key VARCHAR(32) NOT NULL,
  total_tokens BIGINT NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, dimension, subject_key, period_key)
);

CREATE TABLE IF NOT EXISTS ai_quota_reservations (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reservation_id VARCHAR(128) NOT NULL,
  user_id VARCHAR(64),
  period_ym VARCHAR(7) NOT NULL,
  date_bogota VARCHAR(10),
  minute_slot BIGINT,
  estimated_tokens BIGINT NOT NULL CHECK (estimated_tokens >= 0),
  estimated_cost_usd NUMERIC(18,8) NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL CHECK (status IN ('RESERVED','COMMITTED','UNKNOWN','RELEASED')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, reservation_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_quota_reservations_status
  ON ai_quota_reservations (tenant_id, status, created_at);

ALTER TABLE ai_quota_window_usage ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_quota_window_usage;
CREATE POLICY tenant_isolation ON ai_quota_window_usage
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
ALTER TABLE ai_quota_reservations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_quota_reservations;
CREATE POLICY tenant_isolation ON ai_quota_reservations
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_quota_window_usage TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_quota_reservations TO app_rw;

-- Backfill only the active Bogota day and current minute from provider-reported,
-- non-simulated calls. Unknown legacy usage remains institutionally accounted.
INSERT INTO ai_quota_window_usage(tenant_id,dimension,subject_key,period_key,total_tokens,updated_at)
SELECT tenant_id,'USER_DAY',user_id,
       to_char(to_timestamp(created_at/1000.0) AT TIME ZONE 'America/Bogota','YYYY-MM-DD'),
       sum(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)),(extract(epoch FROM clock_timestamp())*1000)::bigint
FROM ai_calls
WHERE user_id IS NOT NULL AND simulated=FALSE
  AND to_char(to_timestamp(created_at/1000.0) AT TIME ZONE 'America/Bogota','YYYY-MM-DD') =
      to_char(clock_timestamp() AT TIME ZONE 'America/Bogota','YYYY-MM-DD')
GROUP BY tenant_id,user_id,to_char(to_timestamp(created_at/1000.0) AT TIME ZONE 'America/Bogota','YYYY-MM-DD')
ON CONFLICT (tenant_id,dimension,subject_key,period_key) DO NOTHING;

INSERT INTO ai_quota_window_usage(tenant_id,dimension,subject_key,period_key,total_tokens,updated_at)
SELECT tenant_id,'TENANT_MINUTE',tenant_id,
       floor(created_at/60000.0)::bigint::text,
       sum(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)),(extract(epoch FROM clock_timestamp())*1000)::bigint
FROM ai_calls
WHERE simulated=FALSE
  AND floor(created_at/60000.0)=floor(extract(epoch FROM clock_timestamp())*1000/60000)
GROUP BY tenant_id,floor(created_at/60000.0)::bigint
ON CONFLICT (tenant_id,dimension,subject_key,period_key) DO NOTHING;
