import type pg from 'pg';

export interface LatencyPercentiles {
  p50: number;
  p95: number;
  min: number;
  max: number;
  avg: number;
  samples: number;
}

export interface AiMetricsSnapshot {
  latencyMs: LatencyPercentiles;
  errors: {
    total: number;
    rate: number;
    byCode: Record<string, number>;
  };
  costByTenant: Record<string, number>;
  totalCostUsd: number;
  escalationRate: number;
  escalationsCount: number;
  totalCalls: number;
}

export interface SystemMetricsSnapshot {
  uptimeSeconds: number;
  memoryUsageMb: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
  };
  nodeVersion: string;
}

export interface PlatformMetricsSnapshot {
  timestamp: string;
  ai: AiMetricsSnapshot;
  system: SystemMetricsSnapshot;
  database: {
    poolAcquireMs: LatencyPercentiles;
    tenantTransactionMs: LatencyPercentiles;
  };
}

export interface RecordAiCallParams {
  tenantId: string;
  latencyMs: number;
  estimatedCostUsd?: number;
  success?: boolean;
  errorCode?: string;
  isEscalation?: boolean;
}

export class MetricsCollector {
  private latencies: number[] = [];
  private failedLatencies: number[] = [];
  private totalCalls: number = 0;
  private totalErrors: number = 0;
  private errorsByCode: Record<string, number> = {};
  private costByTenant: Record<string, number> = {};
  private totalCostUsd: number = 0;
  private escalationsCount: number = 0;
  private readonly maxSamples: number = 10000;
  private readonly tenantMetrics = new Map<string, {
    latencies: number[];
    failedLatencies: number[];
    totalCalls: number;
    totalErrors: number;
    errorsByCode: Record<string, number>;
    costUsd: number;
    escalationsCount: number;
    poolAcquireMs: number[];
    tenantTransactionMs: number[];
  }>();
  private readonly maxTenantStates = 1000;
  private poolAcquireMs: number[] = [];
  private tenantTransactionMs: number[] = [];

  private tenantState(tenantId: string) {
    let state = this.tenantMetrics.get(tenantId);
    if (!state) {
      if (this.tenantMetrics.size >= this.maxTenantStates) {
        const oldestTenant = this.tenantMetrics.keys().next().value;
        if (oldestTenant) this.tenantMetrics.delete(oldestTenant);
      }
      state = { latencies: [], failedLatencies: [], totalCalls: 0, totalErrors: 0, errorsByCode: {}, costUsd: 0, escalationsCount: 0, poolAcquireMs: [], tenantTransactionMs: [] };
    }
    // Keep the most recently active tenants when the bounded in-memory cache is full.
    this.tenantMetrics.delete(tenantId);
    this.tenantMetrics.set(tenantId, state);
    return state;
  }

  recordAiCall(params: RecordAiCallParams): void {
    this.totalCalls++;

    const lat = Math.max(0, Math.round(params.latencyMs));
    this.latencies.push(lat);
    if (this.latencies.length > this.maxSamples) {
      this.latencies.shift();
    }

    const cost = Math.max(0, Number(params.estimatedCostUsd || 0));
    const tenant = params.tenantId || 'unknown';
    const tenantState = this.tenantState(tenant);
    tenantState.totalCalls++;
    tenantState.latencies.push(lat);
    if (tenantState.latencies.length > this.maxSamples) tenantState.latencies.shift();
    this.costByTenant[tenant] = Number(((this.costByTenant[tenant] || 0) + cost).toFixed(6));
    this.totalCostUsd = Number((this.totalCostUsd + cost).toFixed(6));
    tenantState.costUsd = Number((tenantState.costUsd + cost).toFixed(6));

    if (params.success === false) {
      this.totalErrors++;
      this.failedLatencies.push(lat);
      if (this.failedLatencies.length > this.maxSamples) this.failedLatencies.shift();
      const code = params.errorCode || 'UNKNOWN_ERROR';
      this.errorsByCode[code] = (this.errorsByCode[code] || 0) + 1;
      tenantState.totalErrors++;
      tenantState.failedLatencies.push(lat);
      if (tenantState.failedLatencies.length > this.maxSamples) tenantState.failedLatencies.shift();
      tenantState.errorsByCode[code] = (tenantState.errorsByCode[code] || 0) + 1;
    }

    if (params.isEscalation) {
      this.escalationsCount++;
      tenantState.escalationsCount++;
    }
  }

  recordDatabaseTiming(tenantId: string, poolAcquireMs: number, tenantTransactionMs: number): void {
    const append = (samples: number[], value: number) => {
      samples.push(Math.max(0, Math.round(value)));
      if (samples.length > 1000) samples.shift();
    };
    append(this.poolAcquireMs, poolAcquireMs);
    append(this.tenantTransactionMs, tenantTransactionMs);
    const state = this.tenantState(tenantId || 'unknown');
    append(state.poolAcquireMs, poolAcquireMs);
    append(state.tenantTransactionMs, tenantTransactionMs);
  }

  private authoringStats = {
    generations: 0,
    repairs: 0,
    replays: 0,
    tokens: 0,
    costUsd: 0
  };

  recordAuthoringGeneration(params: {
    tenantId: string;
    scope: string;
    durationMs: number;
    costUsd?: number;
    tokens?: number;
    repaired?: boolean;
    cached?: boolean;
  }): void {
    this.authoringStats.generations++;
    if (params.repaired) this.authoringStats.repairs++;
    if (params.cached) this.authoringStats.replays++;
    if (params.tokens) this.authoringStats.tokens += params.tokens;
    if (params.costUsd) {
      this.authoringStats.costUsd = Number((this.authoringStats.costUsd + params.costUsd).toFixed(6));
    }
  }

  getAuthoringStats() {
    return { ...this.authoringStats };
  }

  calculatePercentiles(samples: number[]): LatencyPercentiles {
    if (samples.length === 0) {
      return { p50: 0, p95: 0, min: 0, max: 0, avg: 0, samples: 0 };
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const n = sorted.length;
    const p50Index = Math.min(Math.floor(n * 0.5), n - 1);
    const p95Index = Math.min(Math.floor(n * 0.95), n - 1);
    const sum = sorted.reduce((acc, val) => acc + val, 0);

    return {
      p50: sorted[p50Index],
      p95: sorted[p95Index],
      min: sorted[0],
      max: sorted[n - 1],
      avg: Math.round((sum / n) * 100) / 100,
      samples: n
    };
  }

  async getSnapshot(pool?: pg.Pool | pg.PoolClient, tenantId?: string): Promise<PlatformMetricsSnapshot> {
    const scoped = tenantId ? this.tenantState(tenantId) : undefined;
    let latencies = scoped ? [...scoped.latencies] : [...this.latencies];
    let totalCalls = scoped ? scoped.totalCalls : this.totalCalls;
    let totalErrors = scoped ? scoped.totalErrors : this.totalErrors;
    const errorsByCode = scoped ? { ...scoped.errorsByCode } : { ...this.errorsByCode };
    let costByTenant = scoped ? { [tenantId!]: scoped.costUsd } : { ...this.costByTenant };
    let totalCostUsd = scoped ? scoped.costUsd : this.totalCostUsd;
    let escalationsCount = scoped ? scoped.escalationsCount : this.escalationsCount;
    const dbAcquireSamples = scoped ? [...scoped.poolAcquireMs] : [...this.poolAcquireMs];
    const dbTransactionSamples = scoped ? [...scoped.tenantTransactionMs] : [...this.tenantTransactionMs];

    // ai_calls es la fuente duradera de llamadas exitosas. Sustituir los totales
    // en memoria al hidratar desde BD evita omitir llamadas directas al gateway o
    // sumar dos veces el costo de authoring y su mismo ai_call.
    if (pool) {
      try {
        if (tenantId) {
          const [summary, samples] = await Promise.all([
            pool.query(
              `SELECT count(*)::bigint AS total_calls,
                      coalesce(sum(estimated_cost_usd), 0)::numeric AS total_cost_usd
                 FROM ai_calls WHERE tenant_id = $1;`,
              [tenantId]
            ),
            pool.query('SELECT latency_ms FROM ai_calls WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1000;', [tenantId])
          ]);
          const row = summary.rows[0] || {};
          const persistedCalls = Number(row.total_calls || 0);
          totalCostUsd = Number(Number(row.total_cost_usd || 0).toFixed(6));
          costByTenant = { [tenantId]: totalCostUsd };
          totalCalls = persistedCalls + scoped!.totalErrors;
          latencies = [...samples.rows.map((sample) => Number(sample.latency_ms || 0)), ...scoped!.failedLatencies]
            .slice(0, this.maxSamples);
        } else {
          const [summary, samples] = await Promise.all([
            pool.query(
              `SELECT tenant_id, count(*)::bigint AS total_calls,
                      coalesce(sum(estimated_cost_usd), 0)::numeric AS total_cost_usd
                 FROM ai_calls GROUP BY tenant_id;`
            ),
            pool.query('SELECT latency_ms FROM ai_calls ORDER BY created_at DESC LIMIT 1000;')
          ]);
          costByTenant = {};
          totalCostUsd = 0;
          let persistedCalls = 0;
          for (const row of summary.rows) {
            const tenant = row.tenant_id || 'unknown';
            const calls = Number(row.total_calls || 0);
            const cost = Number(row.total_cost_usd || 0);
            persistedCalls += calls;
            costByTenant[tenant] = Number(cost.toFixed(6));
            totalCostUsd += cost;
          }
          totalCostUsd = Number(totalCostUsd.toFixed(6));
          totalCalls = persistedCalls + this.totalErrors;
          latencies = [...samples.rows.map((row) => Number(row.latency_ms || 0)), ...this.failedLatencies]
            .slice(0, this.maxSamples);
        }
      } catch {
        // Degradar a sólo memoria si la consulta BD falla
      }
    }

    const errorRate = totalCalls > 0 ? Number((totalErrors / totalCalls).toFixed(4)) : 0;
    const escalationRate = totalCalls > 0 ? Number((escalationsCount / totalCalls).toFixed(4)) : 0;

    const mem = process.memoryUsage();

    return {
      timestamp: new Date().toISOString(),
      ai: {
        latencyMs: this.calculatePercentiles(latencies),
        errors: {
          total: totalErrors,
          rate: errorRate,
          byCode: errorsByCode
        },
        costByTenant,
        totalCostUsd,
        escalationRate,
        escalationsCount,
        totalCalls
      },
      system: {
        uptimeSeconds: Math.round(process.uptime()),
        memoryUsageMb: {
          rss: Math.round(mem.rss / (1024 * 1024)),
          heapTotal: Math.round(mem.heapTotal / (1024 * 1024)),
          heapUsed: Math.round(mem.heapUsed / (1024 * 1024))
        },
        nodeVersion: process.version
      },
      database: {
        poolAcquireMs: this.calculatePercentiles(dbAcquireSamples),
        tenantTransactionMs: this.calculatePercentiles(dbTransactionSamples)
      }
    };
  }

  reset(): void {
    this.latencies = [];
    this.failedLatencies = [];
    this.totalCalls = 0;
    this.totalErrors = 0;
    this.errorsByCode = {};
    this.costByTenant = {};
    this.totalCostUsd = 0;
    this.escalationsCount = 0;
    this.tenantMetrics.clear();
    this.poolAcquireMs = [];
    this.tenantTransactionMs = [];
  }
}

export const metricsCollector = new MetricsCollector();
