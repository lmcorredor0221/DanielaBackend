import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { assertDisposableDatabase } from './db.js';
import { withTenant } from '../../dist/db/tenant-context.js';
import { encrypt } from '../../dist/security/crypto.js';

const CONFIG_FIELDS = Object.freeze({
  activeProvider: 'active_provider',
  deepseekModel: 'deepseek_model',
  openaiModel: 'openai_model',
  geminiModel: 'gemini_model',
  temperature: 'temperature',
  maxOutputTokens: 'max_output_tokens',
  forcePromptCache: 'force_prompt_cache',
  monthlyTokenLimit: 'monthly_token_limit',
  monthlyBudgetUsd: 'monthly_budget_usd',
  dailyTokensPerUser: 'daily_tokens_per_user',
  tokensPerMinute: 'tokens_per_minute',
  alertThresholdPct: 'alert_threshold_pct',
  purposeQuotaLimits: 'purpose_quota_limits'
});

const SECRET_FIELDS = Object.freeze({
  deepseekApiKey: 'deepseek_api_key_enc',
  openaiApiKey: 'openai_api_key_enc',
  geminiApiKey: 'gemini_api_key_enc'
});

/**
 * Test-only fixture writer. It deliberately bypasses the retired tenant writer
 * and persists only encrypted credentials into the disposable database passed
 * by the test. A tenant id and the fixture-owned pool are mandatory.
 */
export async function seedTenantAiConfig(pool, tenantId, config = {}, options = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('Se requiere el pool del fixture de prueba.');
  if (typeof tenantId !== 'string' || !tenantId.trim() || tenantId === 'default_tenant') {
    throw new TypeError('Se requiere un tenantId explícito del fixture.');
  }

  const testUrl = options.testUrl || process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  assertDisposableDatabase(testUrl);
  const expectedDatabase = decodeURIComponent(new URL(testUrl).pathname.replace(/^\//, '')).toLowerCase();
  const connection = await pool.query('SELECT current_database() AS database;');
  assert.equal(String(connection.rows?.[0]?.database || '').toLowerCase(), expectedDatabase,
    'El pool debe pertenecer a la misma base desechable declarada por el fixture.');

  const now = Date.now();
  const id = `cfg_${crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 24)}`;
  const valuesByColumn = {
    id,
    tenant_id: tenantId,
    active_provider: config.activeProvider ?? 'deepseek',
    deepseek_model: config.deepseekModel ?? 'deepseek-chat',
    deepseek_api_key_enc: null,
    openai_model: config.openaiModel ?? 'gpt-4o-mini',
    openai_api_key_enc: null,
    gemini_model: config.geminiModel ?? 'gemini-1.5-flash',
    gemini_api_key_enc: null,
    temperature: config.temperature ?? 0.3,
    max_output_tokens: config.maxOutputTokens ?? 400,
    force_prompt_cache: config.forcePromptCache ?? true,
    monthly_token_limit: config.monthlyTokenLimit ?? 5000000,
    monthly_budget_usd: config.monthlyBudgetUsd ?? 100,
    daily_tokens_per_user: config.dailyTokensPerUser ?? 100000,
    tokens_per_minute: config.tokensPerMinute ?? 50000,
    alert_threshold_pct: config.alertThresholdPct ?? 80,
    purpose_quota_limits: JSON.stringify(config.purposeQuotaLimits ?? {}),
    key_version: 1,
    updated_at: now,
    updated_by: options.updatedBy ?? null
  };

  const changedColumns = new Set();
  for (const [field, column] of Object.entries(CONFIG_FIELDS)) {
    if (Object.hasOwn(config, field) && config[field] !== undefined) changedColumns.add(column);
  }
  for (const [field, column] of Object.entries(SECRET_FIELDS)) {
    const secret = config[field];
    // Match the old fixture call semantics: blank or masked values preserve an
    // existing fixture key. New rows still start with a NULL encrypted key.
    if (typeof secret === 'string' && secret.trim() && !secret.includes('••••')) {
      valuesByColumn[column] = encrypt(secret.trim());
      changedColumns.add(column);
      changedColumns.add('key_version');
    }
  }

  const columns = Object.keys(valuesByColumn);
  const params = columns.map(column => valuesByColumn[column]);
  const placeholders = columns.map((column, index) =>
    column === 'purpose_quota_limits' ? `$${index + 1}::jsonb` : `$${index + 1}`
  );
  const updates = [...changedColumns].map(column => `${column} = EXCLUDED.${column}`);
  updates.push('config_version = tenant_ai_configs.config_version + 1');
  updates.push('updated_at = EXCLUDED.updated_at');
  if (options.updatedBy !== undefined) updates.push('updated_by = EXCLUDED.updated_by');
  updates.push('updated_by_platform_id = NULL');

  const sql = `
    INSERT INTO tenant_ai_configs (${columns.join(', ')})
    VALUES (${placeholders.join(', ')})
    ON CONFLICT (tenant_id) DO UPDATE SET ${updates.join(', ')}
    RETURNING config_version, updated_at;
  `;
  // Fixture setup uses the migration/owner identity only after validating the
  // disposable target above. The institutional runtime role intentionally has
  // SELECT-only access after IA02c and must never regain credential DML.
  const result = await withTenant(pool, tenantId, client => client.query(sql, params), { setRole: false });
  // Defer service/runtime imports until the test has selected its scoped URL.
  // Importing these modules at file load would initialize their shared pool
  // against public before withTestDb installs the disposable search_path.
  const [{ aiService }, { AiRuntime }] = await Promise.all([
    import('../../dist/services/ai.service.js'),
    import('../../dist/services/ai-runtime.js')
  ]);
  aiService.inMemoryConfigs.delete(tenantId);
  AiRuntime.clearCache();
  return result.rows[0];
}
