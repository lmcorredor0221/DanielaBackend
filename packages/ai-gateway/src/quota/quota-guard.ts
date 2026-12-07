import {
  type TenantQuotaConfig,
  type TenantQuotaUsage,
  type QuotaReservationResult,
  type QuotaStore,
  QuotaExceededError,
  getPeriodYm,
  type QuotaPurpose
} from './quota-types.js';
import { MemoryQuotaStore } from './memory-quota-store.js';

export * from './quota-types.js';
export * from './memory-quota-store.js';
export * from './pg-quota-store.js';

export class QuotaGuard {
  private readonly memoryFallback: MemoryQuotaStore;

  constructor(private readonly store: QuotaStore = new MemoryQuotaStore()) {
    if (this.store instanceof MemoryQuotaStore) {
      this.memoryFallback = this.store;
    } else {
      this.memoryFallback = new MemoryQuotaStore();
    }
  }

  registerTenant(config: TenantQuotaConfig): void {
    if (this.store instanceof MemoryQuotaStore) {
      this.store.registerTenant(config);
    }
    this.memoryFallback.registerTenant(config);
  }

  /**
   * Verificación síncrona para compatibilidad con código existente.
   * En modo fail-closed, si el inquilino no está registrado en el almacén de memoria, lanza QuotaExceededError.
   */
  checkQuota(tenantId: string, estimatedTokens: number = 500): { allowed: boolean; warning?: string } {
    const cfg = (this.memoryFallback as any).configs?.get(tenantId);
    if (!cfg) {
      throw new QuotaExceededError(
        `Inquilino no registrado o sin cuota de IA asignada: ${tenantId} (fail-closed).`
      );
    }

    const periodYm = getPeriodYm();
    const usageKey = `${tenantId}:${periodYm}`;
    const usage = (this.memoryFallback as any).usages?.get(usageKey) || {
      periodYm,
      totalCalls: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      lastUpdatedAt: Date.now()
    };

    if (usage.totalTokens + estimatedTokens > cfg.monthlyTokenLimit) {
      throw new QuotaExceededError(
        `Límite mensual de IA excedido para la institución ${tenantId} (${usage.totalTokens} / ${cfg.monthlyTokenLimit} tokens en ${periodYm}). Contacte al administrador institucional.`
      );
    }

    const usageRatio = (usage.totalTokens / cfg.monthlyTokenLimit) * 100;
    const warning =
      usageRatio >= cfg.alertThresholdPercentage
        ? `Consumo de IA al ${usageRatio.toFixed(1)}% de la cuota mensual en ${periodYm}.`
        : undefined;

    return { allowed: true, warning };
  }

  /**
   * Verificación asíncrona respaldada por el QuotaStore configurado (Memoria o PostgreSQL).
   */
  async checkQuotaAsync(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens?: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    now?: number;
  }): Promise<QuotaReservationResult> {
    const res = await this.store.reserveQuota({
      tenantId: params.tenantId,
      userId: params.userId,
      reservationId: params.reservationId,
      estimatedTokens: params.estimatedTokens || 1000,
      estimatedCostUsd: params.estimatedCostUsd,
      purpose: params.purpose,
      now: params.now
    });

    if (!res.allowed) {
      throw new QuotaExceededError(res.error || 'Cuota de IA excedida o inquilino no autorizado.');
    }

    return res;
  }

  /**
   * Registro asíncrono del uso real tras ejecución exitosa con reconciliación de reserva.
   */
  async recordUsageAsync(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens?: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    costUsd: number;
    now?: number;
  }): Promise<void> {
    await this.store.commitUsage(params);
  }

  /**
   * Libera una reserva huérfana en caso de fallo, timeout o aborto de llamada.
   */
  async releaseReservationAsync(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    now?: number;
  }): Promise<void> {
    if (typeof (this.store as any).releaseQuota === 'function') {
      await (this.store as any).releaseQuota({
        tenantId: params.tenantId,
        userId: params.userId,
        reservationId: params.reservationId,
        estimatedTokens: params.estimatedTokens || 1000,
        estimatedCostUsd: params.estimatedCostUsd,
        purpose: params.purpose,
        now: params.now
      });
    }
  }

  /** Reconciles an unresolved provider timeout against the reservation ceiling without claiming actual usage. */
  async recordUnknownUsageAsync(params: { tenantId:string; userId?:string|null; reservationId?:string; estimatedTokens:number; estimatedCostUsd?:number; purpose?:QuotaPurpose; now?:number }):Promise<void> {
    await this.store.commitUsage({tenantId:params.tenantId,userId:params.userId,reservationId:params.reservationId,estimatedTokens:params.estimatedTokens,
      estimatedCostUsd:params.estimatedCostUsd,inputTokens:params.estimatedTokens,outputTokens:0,
      costUsd:params.estimatedCostUsd??0,usageUnknown:true,now:params.now});
  }

  /**
   * Registro síncrono legado sobre almacén en memoria.
   */
  recordUsage(tenantId: string, tokens: number, costUsd: number): void {
    this.memoryFallback.commitUsage({
      tenantId,
      inputTokens: tokens,
      outputTokens: 0,
      costUsd,
      now: Date.now()
    });
  }

  async getUsage(tenantId: string): Promise<TenantQuotaUsage | null> {
    const periodYm = getPeriodYm();
    return this.store.getUsage(tenantId, periodYm);
  }

  getStore(): QuotaStore {
    return this.store;
  }
}
