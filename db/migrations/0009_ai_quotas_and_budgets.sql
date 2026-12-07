-- 0009_ai_quotas_and_budgets.sql
-- T064: Presupuesto mensual en USD y límites de cuota por usuario/minuto

ALTER TABLE tenant_ai_configs 
ADD COLUMN IF NOT EXISTS monthly_budget_usd NUMERIC(10, 2) NOT NULL DEFAULT 100.00;

ALTER TABLE tenant_ai_configs 
ADD COLUMN IF NOT EXISTS daily_tokens_per_user BIGINT NOT NULL DEFAULT 100000;

ALTER TABLE tenant_ai_configs 
ADD COLUMN IF NOT EXISTS tokens_per_minute INTEGER NOT NULL DEFAULT 50000;
