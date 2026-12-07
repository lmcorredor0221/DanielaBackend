import type pg from 'pg';
import type { RecoveryBudgetState } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export interface RecoveryCreditRecord {
  id: string;
  tenantId: string;
  sourceSessionId: string;
  sourceItemId: string;
  remediationSessionId: string;
  sourceRevision: number;
  remediationRevision: number;
  exactPoints: number;
  publishedDelta: number;
  compensatesId: string | null;
  createdAt: number;
}

export interface BudgetReservationRecord {
  tenantId: string;
  studentId: string;
  periodId: string;
  scope: 'PERIOD' | 'COURSE' | 'SOURCE' | 'ITEM';
  scopeId: string;
  exactUsed: number;
  publishedUsed: number;
  revision: number;
}

export class PgRecoveryRepository {
  constructor(private readonly pool: pg.Pool) {}

  static mapCreditRow(row: any): RecoveryCreditRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      sourceSessionId: row.source_session_id,
      sourceItemId: row.source_item_id,
      remediationSessionId: row.remediation_session_id,
      sourceRevision: Number(row.source_revision),
      remediationRevision: Number(row.remediation_revision),
      exactPoints: Number(row.exact_points),
      publishedDelta: Number(row.published_delta),
      compensatesId: row.compensates_id || null,
      createdAt: Number(row.created_at)
    };
  }

  /**
   * Adquiere locks en orden estable de mayor a menor ámbito (PERIOD -> COURSE -> SOURCE -> ITEM ordenado)
   * para impedir doble gasto entre cursos concurrentes o planes distintos y evitar deadlocks (R09).
   */
  static async lockAndLoadBudgets(
    client: pg.PoolClient,
    params: {
      tenantId: string;
      studentId: string;
      periodId: string;
      subjectId: string;
      sourceSessionId: string;
      sourceItemIds: string[];
    }
  ): Promise<{
    budgets: RecoveryBudgetState;
    orderedScopes: Array<{ scope: 'PERIOD' | 'COURSE' | 'SOURCE' | 'ITEM'; scopeId: string }>;
  }> {
    const { tenantId, studentId, periodId, subjectId, sourceSessionId, sourceItemIds } = params;

    // Lock transaccional estable a nivel (tenant, estudiante, periodo)
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `recovery_budget:${tenantId}:${studentId}:${periodId}`
    ]);

    const sortedItems = [...new Set(sourceItemIds)].sort();
    const orderedScopes: Array<{ scope: 'PERIOD' | 'COURSE' | 'SOURCE' | 'ITEM'; scopeId: string }> = [
      { scope: 'PERIOD', scopeId: periodId },
      { scope: 'COURSE', scopeId: subjectId },
      { scope: 'SOURCE', scopeId: sourceSessionId },
      ...sortedItems.map((itemId) => ({
        scope: 'ITEM' as const,
        scopeId: `${sourceSessionId}:${itemId}`
      }))
    ];

    // 1. Asegurar existencia y adquirir FOR UPDATE en estricto orden jerárquico
    const lockedRows = new Map<string, BudgetReservationRecord>();
    for (const entry of orderedScopes) {
      await client.query(
        `INSERT INTO recovery_budget_reservations (
          tenant_id, student_id, period_id, scope, scope_id, exact_used, published_used, revision
        ) VALUES ($1, $2, $3, $4, $5, 0, 0, 1)
        ON CONFLICT (tenant_id, student_id, period_id, scope, scope_id) DO NOTHING`,
        [tenantId, studentId, periodId, entry.scope, entry.scopeId]
      );

      const res = await client.query(
        `SELECT * FROM recovery_budget_reservations
         WHERE tenant_id = $1 AND student_id = $2 AND period_id = $3 AND scope = $4 AND scope_id = $5
         FOR UPDATE`,
        [tenantId, studentId, periodId, entry.scope, entry.scopeId]
      );
      const r = res.rows[0];
      lockedRows.set(`${entry.scope}:${entry.scopeId}`, {
        tenantId: r.tenant_id,
        studentId: r.student_id,
        periodId: r.period_id,
        scope: r.scope,
        scopeId: r.scope_id,
        exactUsed: Number(r.exact_used),
        publishedUsed: Number(r.published_used),
        revision: Number(r.revision)
      });
    }

    // 2. Calcular puntos activos netos ya acreditados por ítem raíz en el ledger inmutable
    const activeCreditsRes = await client.query(
      `SELECT source_item_id, COALESCE(SUM(exact_points), 0) AS net_points
       FROM recovery_credits
       WHERE tenant_id = $1 AND source_session_id = $2
       GROUP BY source_item_id`,
      [tenantId, sourceSessionId]
    );
    const priorActiveItemPointsByRoot: Record<string, number> = {};
    for (const r of activeCreditsRes.rows) {
      priorActiveItemPointsByRoot[r.source_item_id] = Math.max(0, Number(r.net_points));
    }

    const itemExactUsedByRoot: Record<string, number> = {};
    for (const itemId of sortedItems) {
      const rec = lockedRows.get(`ITEM:${sourceSessionId}:${itemId}`);
      itemExactUsedByRoot[itemId] = rec ? rec.exactUsed : 0;
    }

    const periodRec = lockedRows.get(`PERIOD:${periodId}`)!;
    const courseRec = lockedRows.get(`COURSE:${subjectId}`)!;
    const sourceRec = lockedRows.get(`SOURCE:${sourceSessionId}`)!;

    return {
      orderedScopes,
      budgets: {
        periodExactUsed: periodRec.exactUsed,
        periodPublishedUsed: periodRec.publishedUsed,
        courseExactUsed: courseRec.exactUsed,
        coursePublishedUsed: courseRec.publishedUsed,
        sourceExactUsed: sourceRec.exactUsed,
        sourcePublishedUsed: sourceRec.publishedUsed,
        itemExactUsedByRoot,
        priorActiveItemPointsByRoot
      }
    };
  }

  static async updateBudgetReservation(
    client: pg.PoolClient,
    params: {
      tenantId: string;
      studentId: string;
      periodId: string;
      scope: 'PERIOD' | 'COURSE' | 'SOURCE' | 'ITEM';
      scopeId: string;
      exactDelta: number;
      publishedDelta: number;
    }
  ): Promise<void> {
    const { tenantId, studentId, periodId, scope, scopeId, exactDelta, publishedDelta } = params;
    await client.query(
      `UPDATE recovery_budget_reservations
       SET exact_used = GREATEST(0, exact_used + $6),
           published_used = GREATEST(0, published_used + $7),
           revision = revision + 1
       WHERE tenant_id = $1 AND student_id = $2 AND period_id = $3 AND scope = $4 AND scope_id = $5`,
      [tenantId, studentId, periodId, scope, scopeId, exactDelta, publishedDelta]
    );
  }

  static async findCreditsByOpportunity(
    client: pg.PoolClient,
    params: {
      tenantId: string;
      sourceSessionId: string;
      remediationSessionId: string;
      sourceRevision: number;
      remediationRevision: number;
    }
  ): Promise<RecoveryCreditRecord[]> {
    const res = await client.query(
      `SELECT * FROM recovery_credits
       WHERE tenant_id = $1
         AND source_session_id = $2
         AND remediation_session_id = $3
         AND source_revision = $4
         AND remediation_revision = $5
         AND compensates_id IS NULL
       ORDER BY source_item_id ASC`,
      [
        params.tenantId,
        params.sourceSessionId,
        params.remediationSessionId,
        params.sourceRevision,
        params.remediationRevision
      ]
    );
    return res.rows.map(PgRecoveryRepository.mapCreditRow);
  }

  static async appendCredit(
    client: pg.PoolClient,
    credit: RecoveryCreditRecord
  ): Promise<RecoveryCreditRecord> {
    await client.query(
      `INSERT INTO recovery_credits (
        tenant_id, id, source_session_id, source_item_id, remediation_session_id,
        source_revision, remediation_revision, exact_points, published_delta, compensates_id, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        credit.tenantId,
        credit.id,
        credit.sourceSessionId,
        credit.sourceItemId,
        credit.remediationSessionId,
        credit.sourceRevision,
        credit.remediationRevision,
        credit.exactPoints,
        credit.publishedDelta,
        credit.compensatesId,
        credit.createdAt
      ]
    );
    return credit;
  }

  static async listBySourceSession(
    client: pg.PoolClient,
    tenantId: string,
    sourceSessionId: string
  ): Promise<RecoveryCreditRecord[]> {
    const res = await client.query(
      `SELECT * FROM recovery_credits
       WHERE tenant_id = $1 AND source_session_id = $2
       ORDER BY created_at ASC, id ASC`,
      [tenantId, sourceSessionId]
    );
    return res.rows.map(PgRecoveryRepository.mapCreditRow);
  }

  async listBySourceSession(
    tenantId: string,
    sourceSessionId: string
  ): Promise<RecoveryCreditRecord[]> {
    return withTenant(this.pool, tenantId, (client) =>
      PgRecoveryRepository.listBySourceSession(client, tenantId, sourceSessionId)
    );
  }
}
