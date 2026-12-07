import pg from 'pg';
import { getDbPool } from '../db/pool.js';
import {
  AiGateway,
  QuotaGuard,
  DeepSeekProviderAdapter,
  OpenAiProviderAdapter,
  GeminiProviderAdapter,
  MockProviderAdapter,
  type ProviderAdapter
} from '@plataforma/ai-gateway';
import type { AgentRequest, AgentResponse } from '@plataforma/contracts';
import { createTenantAiCredentialCodec } from '../security/tenant-ai-credential-codec.js';
import { config } from '../config.js';
import { AiRuntime } from './ai-runtime.js';
import { withTenant } from '../db/tenant-context.js';

export class MissingAiKeyError extends Error {
  public readonly code = 'MISSING_AI_KEY';
  constructor(message: string) {
    super(message);
    this.name = 'MissingAiKeyError';
  }
}

export interface TenantAiConfigDto {
  tenantId: string;
  /** Durable revision shared by institutional API and platform control processes. */
  configVersion?: number;
  configured?: boolean;
  activeProvider: 'deepseek' | 'openai' | 'gemini' | 'mock';
  deepseekApiKey?: string;
  deepseekModel: string;
  openaiApiKey?: string;
  openaiModel: string;
  geminiApiKey?: string;
  geminiModel: string;
  temperature: number;
  maxOutputTokens: number;
  forcePromptCache: boolean;
  monthlyTokenLimit: number;
  monthlyBudgetUsd: number;
  dailyTokensPerUser: number;
  tokensPerMinute: number;
  purposeQuotaLimits: import('@plataforma/ai-gateway').TenantQuotaConfig['purposeLimits'];
  alertThresholdPct: number;
  updatedAt?: number;
}

export interface PublicTenantAiConfigDto {
  tenantId: string;
  activeProvider: 'deepseek' | 'openai' | 'gemini' | 'mock';
  deepseekModel: string;
  openaiModel: string;
  geminiModel: string;
  temperature: number;
  maxOutputTokens: number;
  forcePromptCache: boolean;
  monthlyTokenLimit: number;
  monthlyBudgetUsd: number;
  dailyTokensPerUser: number;
  tokensPerMinute: number;
  purposeQuotaLimits: import('@plataforma/ai-gateway').TenantQuotaConfig['purposeLimits'];
  alertThresholdPct: number;
  updatedAt?: number;
  hasKey: {
    deepseek: boolean;
    openai: boolean;
    gemini: boolean;
  };
}

class MissingKeyAdapter implements ProviderAdapter {
  constructor(public readonly providerName: string) {}
  get defaultModel(): string {
    return 'none';
  }
  async complete(): Promise<never> {
    throw new MissingAiKeyError(`Falta la clave API de ${this.providerName} para el inquilino en entorno de producción.`);
  }
}

class AiService {
  private quotaGuard: QuotaGuard;
  private pool: pg.Pool | null = null;
  public inMemoryConfigs: Map<string, TenantAiConfigDto> = new Map();

  constructor() {
    this.quotaGuard = new QuotaGuard();
    // Intentar inicializar pool de PostgreSQL
    this.getPool();
  }

  createAdapter(cfg: TenantAiConfigDto, strict = true): ProviderAdapter {
    const isProd = config.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';

    if (cfg.configured === false && cfg.activeProvider !== 'mock') {
      if (strict) throw new MissingAiKeyError('La institución aún no tiene configuración de IA guardada.');
      return new MissingKeyAdapter(cfg.activeProvider);
    }

    switch (cfg.activeProvider) {
      case 'deepseek':
        if (!cfg.deepseekApiKey) {
          if (strict) throw new MissingAiKeyError('Falta la clave API de DeepSeek para la institución.');
          return new MissingKeyAdapter('DeepSeek');
        }
        return new DeepSeekProviderAdapter(cfg.deepseekApiKey || '', cfg.deepseekModel);
      case 'openai':
        if (!cfg.openaiApiKey) {
          if (strict) throw new MissingAiKeyError('Falta la clave API de OpenAI para la institución.');
          return new MissingKeyAdapter('OpenAI');
        }
        return new OpenAiProviderAdapter(cfg.openaiApiKey || '', cfg.openaiModel);
      case 'gemini':
        if (!cfg.geminiApiKey) {
          if (strict) throw new MissingAiKeyError('Falta la clave API de Gemini para la institución.');
          return new MissingKeyAdapter('Gemini');
        }
        return new GeminiProviderAdapter(cfg.geminiApiKey || '', cfg.geminiModel);
      case 'mock':
        if (isProd) {
          throw new MissingAiKeyError('El proveedor Mock está estrictamente prohibido en entorno de producción.');
        }
        return new MockProviderAdapter();
      default:
        throw new Error(`Proveedor de IA desconocido: ${cfg.activeProvider}`);
    }
  }

  private getPool(): pg.Pool | null {
    try {
      return getDbPool();
    } catch {
      return null;
    }
  }

  getGateway(tenantId?: string): AiGateway {
    return AiRuntime.forTenantSync(tenantId || process.env.DEFAULT_TENANT_ID || 'default_tenant').gateway;
  }

  getProvider(tenantId?: string): ProviderAdapter {
    return AiRuntime.forTenantSync(tenantId || process.env.DEFAULT_TENANT_ID || 'default_tenant').provider;
  }

  async getConfigWithSecrets(tenantId: string): Promise<TenantAiConfigDto> {
    let cfg: TenantAiConfigDto | undefined;
    const pool = this.getPool();

    if (pool) {
      // A database error is not equivalent to a missing row. Propagate it so
      // runtime callers cannot silently reuse process-local configuration.
      const res = await withTenant(pool, tenantId, client => client.query('SELECT * FROM tenant_ai_configs WHERE tenant_id = $1;', [tenantId]));
      if (res.rows.length > 0) {
        const r = res.rows[0];

          // AAD separa cada tenant, proveedor y columna. El runtime sólo acepta
          // envelopes cifrados; las columnas legacy se retiran en IA03b3.
          const credentialCodec = createTenantAiCredentialCodec({
            keyring: config.tenantAiKeyring,
            legacyAppKek: config.APP_KEK
          });
          const decryptKey = (provider: 'deepseek' | 'openai' | 'gemini', field: string,
            enc?: string | null) => {
            if (typeof enc === 'string' && enc.trim()) {
              return credentialCodec.decrypt(enc, { tenantId, provider, field });
            }
            return '';
          };

          cfg = {
            tenantId: r.tenant_id,
            configVersion: Number(r.config_version ?? 1),
            configured: true,
            activeProvider: r.active_provider,
            deepseekApiKey: decryptKey('deepseek', 'deepseek_api_key_enc', r.deepseek_api_key_enc),
            deepseekModel: r.deepseek_model,
            openaiApiKey: decryptKey('openai', 'openai_api_key_enc', r.openai_api_key_enc),
            openaiModel: r.openai_model,
            geminiApiKey: decryptKey('gemini', 'gemini_api_key_enc', r.gemini_api_key_enc),
            geminiModel: r.gemini_model,
            temperature: Number(r.temperature),
            maxOutputTokens: r.max_output_tokens,
            forcePromptCache: r.force_prompt_cache,
            monthlyTokenLimit: Number(r.monthly_token_limit),
            monthlyBudgetUsd:Number(r.monthly_budget_usd),
            dailyTokensPerUser:Number(r.daily_tokens_per_user),
            tokensPerMinute:Number(r.tokens_per_minute),
            purposeQuotaLimits: typeof r.purpose_quota_limits==='string' ? JSON.parse(r.purpose_quota_limits||'{}') : (r.purpose_quota_limits||{}),
            alertThresholdPct: r.alert_threshold_pct,
            updatedAt: Number(r.updated_at)
          };
          this.inMemoryConfigs.set(tenantId, cfg);
      } else {
        // A durable DELETE/reprovision must not resurrect a prior in-memory row.
        cfg = this.defaultConfig(tenantId);
      }
    } else {
      cfg = this.inMemoryConfigs.get(tenantId);
    }

    if (!cfg) {
      cfg = this.defaultConfig(tenantId);
      this.inMemoryConfigs.set(tenantId, cfg);
    }

    return cfg;
  }

  private defaultConfig(tenantId: string): TenantAiConfigDto {
    return {
      tenantId, configVersion: 0, configured: false,
      activeProvider: 'deepseek', deepseekApiKey: '', deepseekModel: 'deepseek-chat',
      openaiApiKey: '', openaiModel: 'gpt-4o-mini', geminiApiKey: '', geminiModel: 'gemini-1.5-flash',
      temperature: 0.3, maxOutputTokens: 400, forcePromptCache: true,
      monthlyTokenLimit: 5000000, monthlyBudgetUsd: 100, dailyTokensPerUser: 100000,
      tokensPerMinute: 50000, purposeQuotaLimits: {}, alertThresholdPct: 80, updatedAt: 0
    };
  }

  async getConfig(tenantId: string): Promise<PublicTenantAiConfigDto> {
    const defaults = this.defaultConfig(tenantId);
    const pool = this.getPool();
    let cfg = defaults;
    let hasKey = { deepseek: false, openai: false, gemini: false };

    if (pool) {
      // Public status is intentionally projected in SQL. Secret ciphertext is
      // reduced to a boolean and is never selected, decrypted, or cached here.
      const result = await withTenant(pool, tenantId, client => client.query(`
        SELECT tenant_id, active_provider, deepseek_model, openai_model, gemini_model,
          temperature, max_output_tokens, force_prompt_cache, monthly_token_limit,
          monthly_budget_usd, daily_tokens_per_user, tokens_per_minute,
          purpose_quota_limits, alert_threshold_pct, updated_at,
          (NULLIF(BTRIM(deepseek_api_key_enc), '') IS NOT NULL) AS has_deepseek_key,
          (NULLIF(BTRIM(openai_api_key_enc), '') IS NOT NULL) AS has_openai_key,
          (NULLIF(BTRIM(gemini_api_key_enc), '') IS NOT NULL) AS has_gemini_key
        FROM tenant_ai_configs WHERE tenant_id = $1;
      `, [tenantId]));
      const row = result.rows[0];
      if (row) {
        cfg = {
          ...defaults,
          tenantId: row.tenant_id,
          activeProvider: row.active_provider,
          deepseekModel: row.deepseek_model,
          openaiModel: row.openai_model,
          geminiModel: row.gemini_model,
          temperature: Number(row.temperature),
          maxOutputTokens: Number(row.max_output_tokens),
          forcePromptCache: Boolean(row.force_prompt_cache),
          monthlyTokenLimit: Number(row.monthly_token_limit),
          monthlyBudgetUsd: Number(row.monthly_budget_usd),
          dailyTokensPerUser: Number(row.daily_tokens_per_user),
          tokensPerMinute: Number(row.tokens_per_minute),
          purposeQuotaLimits: typeof row.purpose_quota_limits === 'string'
            ? JSON.parse(row.purpose_quota_limits || '{}')
            : (row.purpose_quota_limits || {}),
          alertThresholdPct: Number(row.alert_threshold_pct),
          updatedAt: Number(row.updated_at)
        };
        hasKey = {
          deepseek: Boolean(row.has_deepseek_key),
          openai: Boolean(row.has_openai_key),
          gemini: Boolean(row.has_gemini_key)
        };
      }
    } else {
      // Keep the no-database development fallback, but expose only booleans.
      const cached = this.inMemoryConfigs.get(tenantId);
      if (cached) {
        cfg = cached;
        hasKey = {
          deepseek: Boolean(cached.deepseekApiKey?.trim()),
          openai: Boolean(cached.openaiApiKey?.trim()),
          gemini: Boolean(cached.geminiApiKey?.trim())
        };
      }
    }

    return {
      tenantId: cfg.tenantId,
      activeProvider: cfg.activeProvider,
      deepseekModel: cfg.deepseekModel,
      openaiModel: cfg.openaiModel,
      geminiModel: cfg.geminiModel,
      temperature: cfg.temperature,
      maxOutputTokens: cfg.maxOutputTokens,
      forcePromptCache: cfg.forcePromptCache,
      monthlyTokenLimit: cfg.monthlyTokenLimit,
      monthlyBudgetUsd:cfg.monthlyBudgetUsd,
      dailyTokensPerUser:cfg.dailyTokensPerUser,
      tokensPerMinute:cfg.tokensPerMinute,
      purposeQuotaLimits:cfg.purposeQuotaLimits||{},
      alertThresholdPct: cfg.alertThresholdPct,
      updatedAt: cfg.updatedAt,
      hasKey
    };
  }

  async processAgentRequest(req: AgentRequest): Promise<AgentResponse> {
    return AiRuntime.dispatch(req);
  }
}

export const aiService = new AiService();
