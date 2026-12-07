-- Exact DeepSeek Flash price used by the configured demo model.
-- Source: https://api-docs.deepseek.com/quick_start/pricing/ (checked 2026-11-23).
-- Store peak rates as a conservative ceiling because the catalog is not time-of-day aware.
-- USD per million tokens; effective time is the provider's 2026-09-10 04:00 UTC rate update.
INSERT INTO ai_price_catalog (
  id, provider, model, input_cost_per_m, output_cost_per_m,
  cached_input_cost_per_m, active, effective_from
) VALUES (
  'prc_deepseek_flash_20260910_peak', 'deepseek', 'deepseek-flash',
  0.3000, 1.2000, 0.0060, TRUE, 1789012800000
)
ON CONFLICT (id) DO UPDATE SET
  provider=EXCLUDED.provider,
  model=EXCLUDED.model,
  input_cost_per_m=EXCLUDED.input_cost_per_m,
  output_cost_per_m=EXCLUDED.output_cost_per_m,
  cached_input_cost_per_m=EXCLUDED.cached_input_cost_per_m,
  active=TRUE,
  effective_from=EXCLUDED.effective_from;
