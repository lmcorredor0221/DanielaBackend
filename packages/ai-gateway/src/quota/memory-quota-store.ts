import {
  type TenantQuotaConfig,
  type TenantQuotaUsage,
  type QuotaReservationResult,
  type QuotaStore,
  type QuotaPurpose,
  getPeriodYm,
  getDateBogota,
  hasCompletePurposeAllocation
} from './quota-types.js';

export class MemoryQuotaStore implements QuotaStore {
  private configs: Map<string, TenantQuotaConfig> = new Map();
  private usages: Map<string, TenantQuotaUsage> = new Map();
  private userDailyUsages: Map<string, number> = new Map();
  private minuteUsages: Map<string, number> = new Map();
  private purposeMonthlyUsages = new Map<string,{tokens:number;cost:number}>();
  private purposeDailyUsages = new Map<string,number>();
  private reservations = new Map<string, {periodYm:string;dateKey:string|null;minuteKey:string;purpose:QuotaPurpose;purposeMonthKey:string;purposeDayKey:string|null;usesGlobalUserDay:boolean;estimatedTokens:number;estimatedCostUsd:number;status:'RESERVED'|'COMMITTED'|'UNKNOWN'|'RELEASED'}>();

  constructor() {
    const defaultTenant = process.env.DEFAULT_TENANT_ID || 'inst_andina';
    ['inst_andina', 'inst_test', defaultTenant].forEach((tid) => {
      this.registerTenant({
        tenantId: tid,
        monthlyTokenLimit: 10000000,
        monthlyBudgetUsd: 100.0,
        alertThresholdPercentage: 80,
        dailyTokensPerUser: 100000,
        tokensPerMinute: 100000
      });
    });
  }

  registerTenant(config: TenantQuotaConfig): void {
    this.configs.set(config.tenantId, {
      ...config,
      monthlyBudgetUsd: config.monthlyBudgetUsd !== undefined ? config.monthlyBudgetUsd : 100.0,
      dailyTokensPerUser: config.dailyTokensPerUser || 100000,
      tokensPerMinute: config.tokensPerMinute || 50000
    });
  }

  async getConfig(tenantId: string): Promise<TenantQuotaConfig | null> {
    return this.configs.get(tenantId) || null;
  }

  async getUsage(tenantId: string, periodYm: string): Promise<TenantQuotaUsage | null> {
    const key = `${tenantId}:${periodYm}`;
    return this.usages.get(key) || null;
  }

  async reserveQuota(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    now?: number;
  }): Promise<QuotaReservationResult> {
    const now = params.now || Date.now();
    const cfg = this.configs.get(params.tenantId);
    const purpose=params.purpose||'OTHER',purposeLimit=cfg?.purposeLimits?.[purpose];
    const separatePurposeBudgets=Boolean(cfg&&hasCompletePurposeAllocation(cfg));

    // Fail-closed: si el tenant no tiene registro de configuración, se bloquea la solicitud
    if (!cfg) {
      return {
        allowed: false,
        error: `Inquilino no registrado o sin configuración de cuota de IA asignada: ${params.tenantId} (fail-closed).`,
        currentUsage: { totalTokens: 0, totalCostUsd: 0, usagePercentage: 100 }
      };
    }
    if(cfg.monthlyBudgetUsd<=0)return {allowed:false,error:'El presupuesto mensual de IA está deshabilitado; no se admiten nuevas solicitudes pagadas.',currentUsage:{totalTokens:0,totalCostUsd:0,usagePercentage:100}};

    const reservationKey=params.reservationId?`${params.tenantId}:${params.reservationId}`:null;
    const prior=reservationKey?this.reservations.get(reservationKey):null;
    if(prior)return {allowed:false,error:'La operación ya fue reservada o procesada. Recupere su resultado en vez de volver a generar.',currentUsage:{totalTokens:0,totalCostUsd:0,usagePercentage:0}};

    // 1. Verificación de tasa por minuto
    if (cfg.tokensPerMinute && cfg.tokensPerMinute > 0) {
      const minuteSlot = Math.floor(now / 60000);
      const minKey = `${params.tenantId}:${minuteSlot}`;
      const usedMin = this.minuteUsages.get(minKey) || 0;
      if (usedMin + params.estimatedTokens > cfg.tokensPerMinute) {
        return {
          allowed: false,
          error: `Límite de generación por minuto excedido (${usedMin} / ${cfg.tokensPerMinute} tokens).`,
          currentUsage: { totalTokens: usedMin, totalCostUsd: 0, usagePercentage: 100 }
        };
      }
    }

    // 2. Verificación de cuota diaria por usuario
    if (!separatePurposeBudgets && cfg.dailyTokensPerUser && cfg.dailyTokensPerUser > 0 && params.userId) {
      const dateStr = getDateBogota(now);
      const userKey = `${params.tenantId}:${params.userId}:${dateStr}`;
      const usedUser = this.userDailyUsages.get(userKey) || 0;
      if (usedUser + params.estimatedTokens > cfg.dailyTokensPerUser) {
        return {
          allowed: false,
          error: `Límite diario de IA excedido para el usuario ${params.userId} (${usedUser + params.estimatedTokens} / ${cfg.dailyTokensPerUser} tokens).`,
          currentUsage: { totalTokens: usedUser, totalCostUsd: 0, usagePercentage: 100 }
        };
      }
    }

    // 3. Verificación de cuota mensual y presupuesto USD (zona America/Bogota)
    const periodYm = getPeriodYm(now);
    const usageKey = `${params.tenantId}:${periodYm}`;
    const usage = this.usages.get(usageKey) || {
      periodYm,
      totalCalls: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      lastUpdatedAt: now
    };

    const dateKey=params.userId?`${params.tenantId}:${params.userId}:${getDateBogota(now)}`:null;
    const usedDaily=dateKey?this.userDailyUsages.get(dateKey)||0:0;
    if(!separatePurposeBudgets&&cfg.dailyTokensPerUser&&cfg.dailyTokensPerUser>0&&params.userId&&usedDaily+params.estimatedTokens>cfg.dailyTokensPerUser)
      return {allowed:false,error:`Límite diario de IA excedido para este estudiante (${usedDaily} / ${cfg.dailyTokensPerUser} tokens).`,currentUsage:{totalTokens:usedDaily,totalCostUsd:0,usagePercentage:100}};
    const minuteKey=`${params.tenantId}:${Math.floor(now/60000)}`;
    const usedMinute=this.minuteUsages.get(minuteKey)||0;
    if(cfg.tokensPerMinute&&cfg.tokensPerMinute>0&&usedMinute+params.estimatedTokens>cfg.tokensPerMinute)
      return {allowed:false,error:`Límite de generación por minuto excedido (${usedMinute} / ${cfg.tokensPerMinute} tokens).`,currentUsage:{totalTokens:usedMinute,totalCostUsd:0,usagePercentage:100}};

    const nextTokens = usage.totalTokens + params.estimatedTokens;
    const estCost = params.estimatedCostUsd || 0;
    const nextCost = usage.totalCostUsd + estCost;
    const purposeMonthKey=`${params.tenantId}:${purpose}:${periodYm}`;
    const purposeMonth=this.purposeMonthlyUsages.get(purposeMonthKey)||{tokens:0,cost:0};
    const purposeDayKey=params.userId?`${params.tenantId}:${purpose}:${params.userId}:${getDateBogota(now)}`:null;
    const purposeDay=purposeDayKey?this.purposeDailyUsages.get(purposeDayKey)||0:0;
    if(purposeLimit?.monthlyTokenLimit&&purposeMonth.tokens+params.estimatedTokens>purposeLimit.monthlyTokenLimit)
      return {allowed:false,error:`Se alcanzó el límite mensual de ${purposeLabel(purpose)} (${purposeMonth.tokens} / ${purposeLimit.monthlyTokenLimit} tokens).`,currentUsage:{totalTokens:purposeMonth.tokens,totalCostUsd:purposeMonth.cost,usagePercentage:100}};
    if(purposeLimit?.monthlyBudgetUsd&&purposeMonth.cost+estCost>purposeLimit.monthlyBudgetUsd)
      return {allowed:false,error:`Se alcanzó el presupuesto mensual de ${purposeLabel(purpose)} (USD $${purposeMonth.cost.toFixed(2)} / $${purposeLimit.monthlyBudgetUsd.toFixed(2)}).`,currentUsage:{totalTokens:purposeMonth.tokens,totalCostUsd:purposeMonth.cost,usagePercentage:100}};
    if(purposeLimit?.dailyTokensPerUser&&params.userId&&purposeDay+params.estimatedTokens>purposeLimit.dailyTokensPerUser)
      return {allowed:false,error:`Se alcanzó el límite diario de ${purposeLabel(purpose)} para este estudiante (${purposeDay} / ${purposeLimit.dailyTokensPerUser} tokens).`,currentUsage:{totalTokens:purposeDay,totalCostUsd:purposeMonth.cost,usagePercentage:100}};

    if (nextTokens > cfg.monthlyTokenLimit) {
      return {
        allowed: false,
        error: `Límite mensual de tokens de IA excedido para la institución ${params.tenantId} (${usage.totalTokens} / ${cfg.monthlyTokenLimit} tokens en ${periodYm}).`,
        currentUsage: {
          totalTokens: usage.totalTokens,
          totalCostUsd: usage.totalCostUsd,
          usagePercentage: (usage.totalTokens / cfg.monthlyTokenLimit) * 100
        }
      };
    }

    if (nextCost > cfg.monthlyBudgetUsd) {
      return {
        allowed: false,
        error: `Presupuesto mensual de IA excedido para la institución ${params.tenantId} (USD $${usage.totalCostUsd.toFixed(2)} / $${cfg.monthlyBudgetUsd.toFixed(2)} en ${periodYm}).`,
        currentUsage: {
          totalTokens: usage.totalTokens,
          totalCostUsd: usage.totalCostUsd,
          usagePercentage: (usage.totalCostUsd / cfg.monthlyBudgetUsd) * 100
        }
      };
    }

    // Reserva atómica en memoria
    usage.totalTokens = nextTokens;
    usage.totalCostUsd = Number(nextCost.toFixed(6));
    usage.totalCalls += 1;
    usage.lastUpdatedAt = now;
    this.usages.set(usageKey, usage);
    this.purposeMonthlyUsages.set(purposeMonthKey,{tokens:purposeMonth.tokens+params.estimatedTokens,cost:Number((purposeMonth.cost+estCost).toFixed(8))});
    if(purposeDayKey)this.purposeDailyUsages.set(purposeDayKey,purposeDay+params.estimatedTokens);
    if(reservationKey)this.reservations.set(reservationKey,{periodYm,dateKey,minuteKey,purpose,purposeMonthKey,purposeDayKey,usesGlobalUserDay:!separatePurposeBudgets,estimatedTokens:params.estimatedTokens,estimatedCostUsd:estCost,status:'RESERVED'});

    // Actualizar slots por minuto y por usuario
    if (cfg.tokensPerMinute) {
      const minuteSlot = Math.floor(now / 60000);
      const minKey = `${params.tenantId}:${minuteSlot}`;
      this.minuteUsages.set(minKey, (this.minuteUsages.get(minKey) || 0) + params.estimatedTokens);
    }
    if (!separatePurposeBudgets && cfg.dailyTokensPerUser && params.userId) {
      const dateStr = getDateBogota(now);
      const userKey = `${params.tenantId}:${params.userId}:${dateStr}`;
      this.userDailyUsages.set(userKey, (this.userDailyUsages.get(userKey) || 0) + params.estimatedTokens);
    }

    const tokenRatio = (usage.totalTokens / cfg.monthlyTokenLimit) * 100;
    const costRatio = cfg.monthlyBudgetUsd > 0 ? (usage.totalCostUsd / cfg.monthlyBudgetUsd) * 100 : 0;
    const maxRatio = Math.max(tokenRatio, costRatio);

    const warning =
      maxRatio >= cfg.alertThresholdPercentage
        ? `Consumo de IA al ${maxRatio.toFixed(1)}% de la cuota mensual en ${periodYm}.`
        : undefined;

    return {
      allowed: true,
      warning,
      currentUsage: {
        totalTokens: usage.totalTokens,
        totalCostUsd: usage.totalCostUsd,
        usagePercentage: maxRatio
      }
    };
  }

  async commitUsage(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens?: number;
    estimatedCostUsd?: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    costUsd: number;
    usageUnknown?: boolean;
    now?: number;
  }): Promise<void> {
    const now = params.now || Date.now();
    const reservation=params.reservationId?this.reservations.get(`${params.tenantId}:${params.reservationId}`):null;
    if(reservation){
      if(reservation.status!=='RESERVED')return;
      const usage=this.usages.get(`${params.tenantId}:${reservation.periodYm}`);
      const actual=params.inputTokens+params.outputTokens,delta=actual-reservation.estimatedTokens;
      if(usage){usage.totalTokens=Math.max(0,usage.totalTokens+delta);usage.totalCostUsd=Math.max(0,Number((usage.totalCostUsd+(params.costUsd||0)-reservation.estimatedCostUsd).toFixed(6)));usage.lastUpdatedAt=now}
      if(reservation.usesGlobalUserDay&&reservation.dateKey){const value=this.userDailyUsages.get(reservation.dateKey)||0;this.userDailyUsages.set(reservation.dateKey,Math.max(0,value+delta))}
      const minute=this.minuteUsages.get(reservation.minuteKey)||0;this.minuteUsages.set(reservation.minuteKey,Math.max(0,minute+delta));
      const purposeMonth=this.purposeMonthlyUsages.get(reservation.purposeMonthKey);
      if(purposeMonth){purposeMonth.tokens=Math.max(0,purposeMonth.tokens+delta);purposeMonth.cost=Math.max(0,Number((purposeMonth.cost+(params.costUsd||0)-reservation.estimatedCostUsd).toFixed(8)))}
      if(reservation.purposeDayKey){const daily=this.purposeDailyUsages.get(reservation.purposeDayKey)||0;this.purposeDailyUsages.set(reservation.purposeDayKey,Math.max(0,daily+delta))}
      reservation.status=params.usageUnknown?'UNKNOWN':'COMMITTED';return;
    }
    const periodYm = getPeriodYm(now);
    const usageKey = `${params.tenantId}:${periodYm}`;
    const usage = this.usages.get(usageKey) || {
      periodYm,
      totalCalls: 1,
      totalTokens: 0,
      totalCostUsd: 0,
      lastUpdatedAt: now
    };

    const estTokens = params.estimatedTokens || 0;
    const estCost = params.estimatedCostUsd || 0;
    const deltaInput = params.inputTokens - estTokens;
    const deltaCost = (params.costUsd || 0) - estCost;

    // Reconciliación: ajustar delta de entrada sobre reserva previa, sumar salida y ajustar delta de costo (sin doble conteo)
    usage.totalTokens = Math.max(0, usage.totalTokens + deltaInput + params.outputTokens);
    usage.totalCostUsd = Math.max(0, Number((usage.totalCostUsd + deltaCost).toFixed(6)));
    usage.lastUpdatedAt = now;
    this.usages.set(usageKey, usage);
  }

  async releaseQuota(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens: number;
    estimatedCostUsd?: number;
    now?: number;
  }): Promise<void> {
    const now = params.now || Date.now();
    const reservation=params.reservationId?this.reservations.get(`${params.tenantId}:${params.reservationId}`):null;
    if(reservation){
      if(reservation.status!=='RESERVED')return;
      const usage=this.usages.get(`${params.tenantId}:${reservation.periodYm}`);
      if(usage){usage.totalCalls=Math.max(0,usage.totalCalls-1);usage.totalTokens=Math.max(0,usage.totalTokens-reservation.estimatedTokens);usage.totalCostUsd=Math.max(0,Number((usage.totalCostUsd-reservation.estimatedCostUsd).toFixed(6)));usage.lastUpdatedAt=now}
      if(reservation.usesGlobalUserDay&&reservation.dateKey){const value=this.userDailyUsages.get(reservation.dateKey)||0;this.userDailyUsages.set(reservation.dateKey,Math.max(0,value-reservation.estimatedTokens))}
      const minute=this.minuteUsages.get(reservation.minuteKey)||0;this.minuteUsages.set(reservation.minuteKey,Math.max(0,minute-reservation.estimatedTokens));
      const purposeMonth=this.purposeMonthlyUsages.get(reservation.purposeMonthKey);
      if(purposeMonth){purposeMonth.tokens=Math.max(0,purposeMonth.tokens-reservation.estimatedTokens);purposeMonth.cost=Math.max(0,Number((purposeMonth.cost-reservation.estimatedCostUsd).toFixed(8)))}
      if(reservation.purposeDayKey){const daily=this.purposeDailyUsages.get(reservation.purposeDayKey)||0;this.purposeDailyUsages.set(reservation.purposeDayKey,Math.max(0,daily-reservation.estimatedTokens))}
      reservation.status='RELEASED';return;
    }
    const periodYm = getPeriodYm(now);
    const usageKey = `${params.tenantId}:${periodYm}`;
    const usage = this.usages.get(usageKey);
    if (usage) {
      usage.totalCalls = Math.max(0, usage.totalCalls - 1);
      usage.totalTokens = Math.max(0, usage.totalTokens - params.estimatedTokens);
      usage.totalCostUsd = Math.max(0, Number((usage.totalCostUsd - (params.estimatedCostUsd || 0)).toFixed(6)));
      usage.lastUpdatedAt = now;
    }

    const cfg = this.configs.get(params.tenantId);
    if (cfg?.tokensPerMinute) {
      const minuteSlot = Math.floor(now / 60000);
      const minKey = `${params.tenantId}:${minuteSlot}`;
      const cur = this.minuteUsages.get(minKey) || 0;
      this.minuteUsages.set(minKey, Math.max(0, cur - params.estimatedTokens));
    }
    if (cfg?.dailyTokensPerUser && params.userId) {
      const dateStr = getDateBogota(now);
      const userKey = `${params.tenantId}:${params.userId}:${dateStr}`;
      const cur = this.userDailyUsages.get(userKey) || 0;
      this.userDailyUsages.set(userKey, Math.max(0, cur - params.estimatedTokens));
    }
  }
}

function purposeLabel(purpose:QuotaPurpose):string{
  return ({TUTOR_OPEN:'tutor abierto',WORKSHOP_EVALUATION:'evaluación de talleres',AUTHORING:'autoría',TEACHER_TESTING:'pruebas docentes',OTHER:'otros flujos'})[purpose];
}
