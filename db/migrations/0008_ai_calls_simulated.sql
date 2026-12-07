-- 0008_ai_calls_simulated.sql
-- T063: Agregar columna simulated a ai_calls y sembrar catálogo de precios de IA

ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS simulated BOOLEAN NOT NULL DEFAULT FALSE;

-- Poblar catálogo base de precios versionado
INSERT INTO ai_price_catalog (
    id, provider, model, input_cost_per_m, output_cost_per_m, cached_input_cost_per_m, active, effective_from
) VALUES
    ('prc_deepseek_chat', 'deepseek', 'deepseek-chat', 0.14, 0.28, 0.014, TRUE, 1700000000000),
    ('prc_openai_gpt4o_mini', 'openai', 'gpt-4o-mini', 0.15, 0.60, 0.075, TRUE, 1700000000000),
    ('prc_openai_gpt4o', 'openai', 'gpt-4o', 2.50, 10.00, 1.25, TRUE, 1700000000000),
    ('prc_gemini_15_flash', 'gemini', 'gemini-1.5-flash', 0.075, 0.30, 0.01875, TRUE, 1700000000000),
    ('prc_mock', 'mock', 'mock-model', 0.00, 0.00, 0.00, TRUE, 1700000000000),
    ('prc_mock_provider', 'mock-provider', 'mock-model', 0.00, 0.00, 0.00, TRUE, 1700000000000)
ON CONFLICT (id) DO NOTHING;
