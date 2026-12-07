import type pg from 'pg';
import type {
  AiCallRepository,
  AiCallRecord
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgAiCallRepository implements AiCallRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): AiCallRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id ?? null,
      sessionId: row.session_id ?? null,
      agentType: row.agent_type,
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
      outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
      cachedTokens: row.cached_tokens == null ? null : Number(row.cached_tokens),
      latencyMs: row.latency_ms,
      estimatedCostUsd: row.estimated_cost_usd == null ? null : Number(row.estimated_cost_usd),
      attemptCount: row.attempt_count == null ? 1 : Number(row.attempt_count),
      simulated: Boolean(row.simulated),
      requestId: row.request_id || null,
      correlationId: row.correlation_id || null,
      taskType: row.task_type || null,
      workflowId: row.workflow_id || null,
      workflowType: row.workflow_type || null,
      stage: row.usage_stage || null,
      interactionId: row.interaction_id || null,
      licensePeriodId: row.license_period_id || null,
      usageSource: row.usage_source || 'UNKNOWN',
      callStatus: row.call_status || 'COMPLETED',
      priceCatalogId: row.price_catalog_id || null,
      priceEffectiveFrom: row.price_effective_from == null ? null : Number(row.price_effective_from),
      inputCostPerM: row.input_cost_per_m == null ? null : Number(row.input_cost_per_m),
      outputCostPerM: row.output_cost_per_m == null ? null : Number(row.output_cost_per_m),
      cachedInputCostPerM: row.cached_input_cost_per_m == null ? null : Number(row.cached_input_cost_per_m),
      createdAt: Number(row.created_at)
    };
  }

  async recordCall(call: AiCallRecord): Promise<void> {
    await withTenant(this.pool, call.tenantId, async (client) => {
      await client.query(
        `INSERT INTO ai_calls (
          id, tenant_id, user_id, session_id, agent_type, provider, model,
          input_tokens, output_tokens, cached_tokens, latency_ms,
          estimated_cost_usd, simulated, created_at, request_id, correlation_id, task_type,
          workflow_id, workflow_type, usage_stage, interaction_id, license_period_id, usage_source, call_status, price_catalog_id,
          price_effective_from, input_cost_per_m, output_cost_per_m, cached_input_cost_per_m, attempt_count
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                  $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30)
        ON CONFLICT (tenant_id, id) DO NOTHING;`,
        [
          call.id,
          call.tenantId,
          call.userId ?? null,
          call.sessionId ?? null,
          call.agentType,
          call.provider,
          call.model,
          call.inputTokens,
          call.outputTokens,
          call.cachedTokens,
          call.latencyMs,
          call.estimatedCostUsd,
          call.simulated ?? false,
          call.createdAt,
          call.requestId ?? null,
          call.correlationId ?? null,
          call.taskType ?? null,
          call.workflowId ?? null,
          call.workflowType ?? null,
          call.stage ?? null,
          call.interactionId ?? null,
          call.licensePeriodId ?? null,
          call.usageSource ?? 'UNKNOWN',
          call.callStatus ?? 'COMPLETED',
          call.priceCatalogId ?? null,
          call.priceEffectiveFrom ?? null,
          call.inputCostPerM ?? null,
          call.outputCostPerM ?? null,
          call.cachedInputCostPerM ?? null,
          call.attemptCount ?? 1
        ]
      );
    });
  }

  async insert(call: AiCallRecord): Promise<void> {
    return this.recordCall(call);
  }

  async listRecentCalls(tenantId: string, limit: number = 50): Promise<AiCallRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM ai_calls WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2;',
        [tenantId, limit]
      );
      return res.rows.map((r) => this.fromRow(r));
    });
  }

  async getTenantUsage(
    tenantId: string,
    fromTimestamp: number,
    toTimestamp: number
  ): Promise<{
    totalCalls: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
  }> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT
          count(*)::int AS total_calls,
          coalesce(sum(input_tokens), 0)::bigint AS total_input_tokens,
          coalesce(sum(output_tokens), 0)::bigint AS total_output_tokens,
          coalesce(sum(estimated_cost_usd), 0)::numeric AS total_cost_usd
        FROM ai_calls
        WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3;`,
        [tenantId, fromTimestamp, toTimestamp]
      );

      const r = res.rows[0];
      return {
        totalCalls: Number(r.total_calls),
        totalInputTokens: Number(r.total_input_tokens),
        totalOutputTokens: Number(r.total_output_tokens),
        totalCostUsd: Number(r.total_cost_usd)
      };
    });
  }
}
