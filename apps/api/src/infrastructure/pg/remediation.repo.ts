import crypto from 'node:crypto';
import type pg from 'pg';
import type { RemediationGap, RemediationPlanDto } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';

export interface RemediationPlanRecord extends RemediationPlanDto {
  pendingItems: RemediationGap[];
  achievedItems: RemediationGap[];
  policySnapshot: Record<string, any>;
  tutorHistory: Array<{ role: string; text: string; timestamp: number }>;
  createdAt: number;
}

export interface RemediationPlanCursor { createdAt: string; id: string }
export interface RemediationPlanPage {
  plans: RemediationPlanRecord[];
  page: { limit: number; nextCursor: RemediationPlanCursor | null; hasMore: boolean };
}

export class PgRemediationRepository {
  constructor(private readonly pool: pg.Pool) {}

  static fromRow(row: any): RemediationPlanRecord {
    const rawGaps = typeof row.gaps === 'string' ? JSON.parse(row.gaps) : row.gaps || [];
    const rawSnap = typeof row.policy_snapshot === 'string' ? JSON.parse(row.policy_snapshot) : row.policy_snapshot || {};
    return {
      id: row.id,
      tenantId: row.tenant_id,
      studentId: row.student_id,
      subjectId: row.subject_id,
      sourceSessionId: row.source_session_id,
      sourceRevision: Number(row.source_revision),
      status: row.status,
      gaps: Array.isArray(rawGaps) ? rawGaps : [],
      pendingItems: Array.isArray(rawSnap.pendingItems) ? rawSnap.pendingItems : [],
      achievedItems: Array.isArray(rawSnap.achievedItems) ? rawSnap.achievedItems : [],
      policySnapshot: rawSnap,
      tutorHistory: Array.isArray(rawSnap.tutorHistory) ? rawSnap.tutorHistory : [],
      createdAt: Number(row.created_at)
    };
  }

  static async upsertInTransaction(
    client: pg.PoolClient,
    params: {
      tenantId: string;
      studentId: string;
      subjectId: string;
      sourceSessionId: string;
      sourceRevision: number;
      status: RemediationPlanDto['status'];
      confirmedGaps: RemediationGap[];
      pendingItems: RemediationGap[];
      achievedItems: RemediationGap[];
      policySnapshot: Record<string, any>;
      now?: number;
    }
  ): Promise<RemediationPlanRecord> {
    const now = params.now ?? Date.now();
    const deterministicId = `rem_${crypto
      .createHash('sha256')
      .update(`${params.tenantId}:${params.sourceSessionId}:${params.sourceRevision}`)
      .digest('hex')
      .slice(0, 24)}`;

    // Marcar planes anteriores de la misma sesión con menor revisión como SUPERSEDED
    await client.query(
      `UPDATE remediation_plans
       SET status = 'SUPERSEDED'
       WHERE tenant_id = $1 AND source_session_id = $2 AND source_revision < $3 AND status <> 'SUPERSEDED'`,
      [params.tenantId, params.sourceSessionId, params.sourceRevision]
    );

    // Preservar historial del tutor si ya existía en una revisión previa de la misma sesión
    const priorRes = await client.query(
      `SELECT policy_snapshot FROM remediation_plans
       WHERE tenant_id = $1 AND source_session_id = $2
       ORDER BY source_revision DESC LIMIT 1`,
      [params.tenantId, params.sourceSessionId]
    );
    const priorSnap = priorRes.rows[0]?.policy_snapshot || {};
    const existingTutorHistory = Array.isArray(priorSnap.tutorHistory) ? priorSnap.tutorHistory : [];

    const enrichedSnapshot = {
      ...params.policySnapshot,
      pendingItems: params.pendingItems,
      achievedItems: params.achievedItems,
      tutorHistory: params.policySnapshot.tutorHistory || existingTutorHistory
    };

    const res = await client.query(
      `INSERT INTO remediation_plans (
        tenant_id, id, student_id, subject_id, source_session_id,
        source_revision, status, gaps, policy_snapshot, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (tenant_id, source_session_id, source_revision) DO UPDATE SET
        status = CASE WHEN remediation_plans.policy_snapshot ? 'reconciliation'
          THEN remediation_plans.status ELSE EXCLUDED.status END,
        gaps = EXCLUDED.gaps,
        policy_snapshot = remediation_plans.policy_snapshot || EXCLUDED.policy_snapshot
      RETURNING *`,
      [
        params.tenantId,
        deterministicId,
        params.studentId,
        params.subjectId,
        params.sourceSessionId,
        params.sourceRevision,
        params.status,
        JSON.stringify(params.confirmedGaps),
        JSON.stringify(enrichedSnapshot),
        now
      ]
    );

    return PgRemediationRepository.fromRow(res.rows[0]);
  }

  async findById(tenantId: string, id: string): Promise<RemediationPlanRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM remediation_plans WHERE tenant_id = $1 AND id = $2',
        [tenantId, id]
      );
      if (!res.rowCount) return null;
      return PgRemediationRepository.fromRow(res.rows[0]);
    });
  }

  async listByStudent(tenantId: string, studentId: string, subjectId?: string, sectionId?: string, includeTutorHistory?: boolean): Promise<RemediationPlanRecord[]>;
  async listByStudent(tenantId: string, studentId: string, subjectId: string | undefined, sectionId: string | undefined, includeTutorHistory: boolean, paging: { limit: number; cursor?: RemediationPlanCursor }): Promise<RemediationPlanPage>;
  async listByStudent(tenantId: string, studentId: string, subjectId?: string, sectionId?: string, includeTutorHistory = true, paging?: { limit: number; cursor?: RemediationPlanCursor }): Promise<RemediationPlanRecord[] | RemediationPlanPage> {
    return withTenant(this.pool, tenantId, async (client) => {
      const projection = includeTutorHistory
        ? 'rp.*'
        : "rp.id, rp.tenant_id, rp.student_id, rp.subject_id, rp.source_session_id, rp.source_revision, rp.status, rp.gaps, (rp.policy_snapshot - 'tutorHistory') AS policy_snapshot, rp.created_at";
      const params: unknown[] = [tenantId, studentId, subjectId || null, sectionId || null];
      let pagingFilter = '';
      if (paging?.cursor) {
        params.push(paging.cursor.createdAt, paging.cursor.id);
        pagingFilter = `AND (rp.created_at,rp.id)<($${params.length - 1}::bigint,$${params.length}::varchar)`;
      }
      if (paging) params.push(paging.limit + 1);
      const res = await client.query(
        `SELECT ${projection} FROM remediation_plans rp
         WHERE rp.tenant_id=$1 AND rp.student_id=$2 AND rp.status <> 'SUPERSEDED'
           AND ($3::varchar IS NULL OR rp.subject_id=$3)
           AND ($4::varchar IS NULL OR EXISTS(
             SELECT 1 FROM learning_sessions ls
             JOIN workshop_assignments a ON a.tenant_id=ls.tenant_id AND a.id=ls.assignment_id
             WHERE ls.tenant_id=rp.tenant_id AND ls.id=rp.source_session_id
               AND ls.student_id=rp.student_id AND a.section_id=$4
           ))
           ${pagingFilter}
         ORDER BY rp.created_at DESC,rp.id DESC ${paging ? `LIMIT $${params.length}` : ''}`,
        params
      );
      const hasMore = Boolean(paging && res.rows.length > paging.limit);
      const rows = paging ? res.rows.slice(0, paging.limit) : res.rows;
      const plans = rows.map((r) => PgRemediationRepository.fromRow(r));
      if (!paging) return plans;
      const last = plans[plans.length - 1];
      return { plans, page: { limit: paging.limit, hasMore, nextCursor: hasMore && last ? { createdAt: String(last.createdAt), id: last.id } : null } };
    });
  }

  async appendTutorHistory(
    tenantId: string,
    planId: string,
    messages: Array<{ role: string; text: string; timestamp: number }>
  ): Promise<RemediationPlanRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const currentRes = await client.query(
        'SELECT * FROM remediation_plans WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, planId]
      );
      if (!currentRes.rowCount) return null;
      const record = PgRemediationRepository.fromRow(currentRes.rows[0]);
      const updatedHistory = [...record.tutorHistory, ...messages];
      const updatedSnap = {
        ...record.policySnapshot,
        pendingItems: record.pendingItems,
        achievedItems: record.achievedItems,
        tutorHistory: updatedHistory
      };
      const updatedRes = await client.query(
        `UPDATE remediation_plans SET policy_snapshot = $3 WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [tenantId, planId, JSON.stringify(updatedSnap)]
      );
      return PgRemediationRepository.fromRow(updatedRes.rows[0]);
    });
  }
}
