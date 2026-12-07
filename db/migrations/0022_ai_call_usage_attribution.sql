-- TT11 L2: atribución por workflow/etapa y snapshot de tarifa por llamada.
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS request_id VARCHAR(128);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS correlation_id VARCHAR(128);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS task_type VARCHAR(64);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS workflow_id VARCHAR(64);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS workflow_type VARCHAR(32);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS usage_stage VARCHAR(40);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS usage_source VARCHAR(24) NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS call_status VARCHAR(24) NOT NULL DEFAULT 'COMPLETED';
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS price_catalog_id VARCHAR(64);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS price_effective_from BIGINT;
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS input_cost_per_m NUMERIC(18, 8);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS output_cost_per_m NUMERIC(18, 8);
ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS cached_input_cost_per_m NUMERIC(18, 8);

CREATE INDEX IF NOT EXISTS idx_ai_calls_workflow_stage
  ON ai_calls (tenant_id, workflow_id, usage_stage, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_calls_request_id
  ON ai_calls (tenant_id, request_id);

-- Valores históricos quedan como UNKNOWN hasta contar con evidencia verificable.
ALTER TABLE authoring_operations ADD COLUMN IF NOT EXISTS usage_status VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE authoring_operations ADD COLUMN IF NOT EXISTS usage_source VARCHAR(24) NOT NULL DEFAULT 'UNKNOWN';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = current_schema() AND c.conname = 'chk_authoring_usage_status'
  ) THEN
    ALTER TABLE authoring_operations ADD CONSTRAINT chk_authoring_usage_status
      CHECK (usage_status IN ('KNOWN', 'PARTIAL', 'UNKNOWN', 'NONE'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = current_schema() AND c.conname = 'chk_authoring_usage_source'
  ) THEN
    ALTER TABLE authoring_operations ADD CONSTRAINT chk_authoring_usage_source
      CHECK (usage_source IN ('PROVIDER_REPORTED', 'FIXTURE', 'ESTIMATED', 'MIXED', 'UNKNOWN', 'NONE', 'LOCAL'));
  END IF;
END $$;
