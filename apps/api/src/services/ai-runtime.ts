import { AiGateway, QuotaGuard, PgQuotaStore, PriceCatalog, type AiProviderResponseCapture, type AiProviderResponseHook, type ProviderAdapter, type PriceCatalogEntry } from '@plataforma/ai-gateway';
import type { AgentRequest, AgentResponse } from '@plataforma/contracts';
import { aiService, type TenantAiConfigDto } from './ai.service.js';
import { getDbPool } from '../db/pool.js';
import { PgAiCallRepository } from '../infrastructure/pg/ai-calls.js';
import { metricsCollector } from '../observability/metrics.js';
import { withTenant } from '../db/tenant-context.js';

export interface TenantRuntimeContext {
  tenantId: string;
  config: TenantAiConfigDto;
  gateway: AiGateway;
  provider: ProviderAdapter;
  priceCatalog: PriceCatalog;
  cachedAt: number;
  version: number;
  /** Monotonic DB revision; checked before each new dispatch in every process. */
  configRevision: number;
}

/** Keep staged authoring requests within one provider attempt per quota reservation. */
export function applyAiWorkflowDefaults<T extends AgentRequest>(request: T): T {
  if (request.usageContext?.workflowType !== 'AUTHORING_GENERATION' || request.constraints?.maxAttempts !== undefined) return request;
  return { ...request, constraints: { ...request.constraints, maxAttempts: 1 } } as T;
}

// Tutor callers leave the output limit to the tenant runtime. The gateway still
// requires a fully resolved AgentRequest for quota reservation and generation.
type TutorDispatchRequest = Omit<AgentRequest, 'agentType' | 'constraints'> & {
  agentType: 'TutorAgent';
  constraints: Partial<AgentRequest['constraints']> & Pick<AgentRequest['constraints'], 'language'>;
};

export class AiRuntime {
  private static cache: Map<string, TenantRuntimeContext> = new Map();
  private static ttlMs = 5 * 60 * 1000; // 5 minutos TTL por defecto
  private static sharedPriceCatalog: PriceCatalog | null = null;

  static async getPriceCatalog(): Promise<PriceCatalog> {
    if (this.sharedPriceCatalog) return this.sharedPriceCatalog;

    const catalog = new PriceCatalog();
    try {
      const pool = getDbPool();
      const res = await pool.query('SELECT * FROM ai_price_catalog WHERE active = TRUE;');
      const entries: PriceCatalogEntry[] = res.rows.map(r => ({
        id: r.id,
        provider: r.provider,
        model: r.model,
        inputCostPerM: Number(r.input_cost_per_m),
        outputCostPerM: Number(r.output_cost_per_m),
        cachedInputCostPerM: Number(r.cached_input_cost_per_m),
        active: Boolean(r.active),
        effectiveFrom: Number(r.effective_from)
      }));
      if (entries.length > 0) {
        catalog.loadEntries(entries);
      }
    } catch (err) {
      // Usar catálogo por defecto si BD no está disponible
    }
    this.sharedPriceCatalog = catalog;
    return catalog;
  }

  /**
   * Obtiene o inicializa el runtime de IA aislado para un inquilino específico.
   * La instancia de AiGateway y ProviderAdapter está ligada estrictamente a la configuración
   * del tenant (almacenada en BD y descifrada en memoria).
   */
  static async forTenant(tenantId: string, forceRefresh = false): Promise<TenantRuntimeContext> {
    const now = Date.now();
    const existing = this.cache.get(tenantId);
    const pool = getDbPool();
    // This durable check is intentionally performed even on a hot cache hit.
    // API and worker processes do not share memory, so local invalidate()/TTL
    // alone cannot safely apply platform changes before a new paid dispatch.
    const revisionResult = await withTenant(pool, tenantId, client => client.query(
      'SELECT config_version FROM tenant_ai_configs WHERE tenant_id = $1;', [tenantId]
    ));
    const durableRevision = revisionResult.rows.length ? Number(revisionResult.rows[0].config_version) : 0;
    if (!Number.isSafeInteger(durableRevision) || durableRevision < 0) throw new Error('AI_CONFIG_REVISION_INVALID');

    // Reuse only when the revision was confirmed against PostgreSQL.
    if (!forceRefresh && existing && existing.configRevision === durableRevision && (now - existing.cachedAt < this.ttlMs)) {
      return existing;
    }

    // A missing row is explicitly unconfigured. A read failure propagates and
    // never turns into defaults or a stale process-local configuration.
    const cfg = await aiService.getConfigWithSecrets(tenantId);
    if (Number(cfg.configVersion ?? 0) !== durableRevision) throw Object.assign(new Error('AI_CONFIG_CHANGED_DURING_RUNTIME_REFRESH'), { code: 'AI_CONFIG_CHANGED_DURING_RUNTIME_REFRESH' });
    const provider = aiService.createAdapter(cfg, false);
    const priceCatalog = await this.getPriceCatalog();

    // Paid AI requests must never fall back to process-local quotas: a DB outage
    // would otherwise reset limits on restart and let one student bypass them.
    const quotaGuard = new QuotaGuard(new PgQuotaStore({
      query: (sql, params) => withTenant(pool, tenantId, async client => {
        const result = await client.query(sql, params);
        return { rows: result.rows, rowCount: result.rowCount ?? undefined };
      }),
      transaction: fn => withTenant(pool,tenantId,client=>fn(client))
    }));
    const aiCallRepo = new PgAiCallRepository(pool);

    quotaGuard.registerTenant({
      tenantId,
      monthlyTokenLimit: cfg.monthlyTokenLimit,
      monthlyBudgetUsd: cfg.monthlyBudgetUsd,
      dailyTokensPerUser:cfg.dailyTokensPerUser,
      tokensPerMinute:cfg.tokensPerMinute,
      purposeLimits:cfg.purposeQuotaLimits,
      alertThresholdPercentage: cfg.alertThresholdPct
    });

    const gateway = new AiGateway(quotaGuard, provider, priceCatalog, aiCallRepo);

    const ctx: TenantRuntimeContext = {
      tenantId,
      config: cfg,
      gateway,
      provider,
      priceCatalog,
      cachedAt: now,
      // Use the durable revision as the snapshot identity. `updatedAt` is 0 for
      // unconfigured tenants, so falling back to `now` made every forced refresh
      // look like a provider change and incorrectly blocked generation recovery.
      version: durableRevision,
      configRevision: durableRevision
    };

    this.cache.set(tenantId, ctx);
    return ctx;
  }

  /**
   * Versión sincrónica de consulta usando el estado en memoria si ya fue precargado.
   */
  static forTenantSync(tenantId: string): TenantRuntimeContext {
    const existing = this.cache.get(tenantId);
    if (existing) {
      return existing;
    }
    const cfg = (aiService as any).inMemoryConfigs?.get(tenantId) || {
      tenantId,
      activeProvider: 'deepseek',
      deepseekApiKey: '',
      deepseekModel: 'deepseek-chat',
      openaiApiKey: '',
      openaiModel: 'gpt-4o-mini',
      geminiApiKey: '',
      geminiModel: 'gemini-1.5-flash',
      temperature: 0.2,
      maxOutputTokens: 1500,
      forcePromptCache: true,
      monthlyTokenLimit: 10000000,
      monthlyBudgetUsd:100,
      dailyTokensPerUser:100000,
      tokensPerMinute:50000,
      purposeQuotaLimits:{},
      alertThresholdPct: 80,
      updatedAt: Date.now()
    };
    const provider = aiService.createAdapter(cfg, false);
    // Kept for synchronous legacy callers, but it still uses the durable quota
    // store; inability to obtain PostgreSQL is a closed failure, not a fresh
    // in-memory allowance.
    const pool = getDbPool();
    const quotaGuard = new QuotaGuard(new PgQuotaStore({
      query: (sql, params) => withTenant(pool, tenantId, async client => {
        const result = await client.query(sql, params);
        return { rows: result.rows, rowCount: result.rowCount ?? undefined };
      }),
      transaction: fn => withTenant(pool,tenantId,client=>fn(client))
    }));
    quotaGuard.registerTenant({
      tenantId,
      monthlyTokenLimit: cfg.monthlyTokenLimit,
      monthlyBudgetUsd: cfg.monthlyBudgetUsd,
      dailyTokensPerUser:cfg.dailyTokensPerUser,
      tokensPerMinute:cfg.tokensPerMinute,
      purposeLimits:cfg.purposeQuotaLimits,
      alertThresholdPercentage: cfg.alertThresholdPct
    });
    const priceCatalog = this.sharedPriceCatalog || new PriceCatalog();

    const aiCallRepo = new PgAiCallRepository(pool);

    const gateway = new AiGateway(quotaGuard, provider, priceCatalog, aiCallRepo);
    const now = Date.now();
    const ctx: TenantRuntimeContext = {
      tenantId,
      config: cfg,
      gateway,
      provider,
      priceCatalog,
      cachedAt: now,
      version: cfg.updatedAt || now,
      configRevision: Number(cfg.configVersion ?? 0)
    };
    this.cache.set(tenantId, ctx);
    return ctx;
  }

  /**
   * Invalida la caché del runtime de un tenant (al guardar o actualizar configuración).
   */
  static invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  /**
   * Limpia toda la caché de runtimes (usado principalmente en suites de prueba).
   */
  static clearCache(): void {
    this.cache.clear();
    this.sharedPriceCatalog = null;
  }

  /**
   * Despacha una solicitud de agente mediante el gateway aislado del tenant correspondiente.
   */
  static async dispatch(request: AgentRequest | TutorDispatchRequest,onProviderResponse?:AiProviderResponseHook): Promise<AgentResponse> {
    const t0 = Date.now();
    try {
      const runtime = await this.forTenant(request.tenantId);
      const effectiveRequest: AgentRequest = request.agentType === 'TutorAgent'
        ? { ...request, constraints: { ...request.constraints, maxOutputTokens: runtime.config.maxOutputTokens } }
        : applyAiWorkflowDefaults(request);
      const res = await runtime.gateway.dispatch(effectiveRequest,undefined,onProviderResponse);
      const latencyMs = res.usage?.latencyMs || (Date.now() - t0);
      const cost = res.usage?.estimatedCostUsd || 0;
      const isEscalation =
        (res.output as any)?.action === 'escalate_teacher' ||
        (res.output as any)?.decision === 'ESCALATED_TO_TEACHER';

      metricsCollector.recordAiCall({
        tenantId: request.tenantId,
        latencyMs,
        estimatedCostUsd: cost,
        success: res.status === 'COMPLETED',
        isEscalation
      });

      return res;
    } catch (err: any) {
      metricsCollector.recordAiCall({
        tenantId: request.tenantId,
        latencyMs: Date.now() - t0,
        success: err?.providerResponseReceived===true,
        errorCode: err?.code || 'AI_DISPATCH_ERROR'
      });
      throw err;
    }
  }

  /** Reconciles a previously captured response through the tenant's gateway. */
  static async reconcileCapturedResponse(request:AgentRequest,capture:AiProviderResponseCapture):Promise<void>{
    const effectiveRequest=applyAiWorkflowDefaults(request);
    const runtime=await this.forTenant(effectiveRequest.tenantId);
    await runtime.gateway.reconcileCapturedResponse(effectiveRequest,capture);
  }
}
