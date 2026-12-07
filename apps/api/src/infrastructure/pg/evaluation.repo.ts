import type pg from 'pg';
import {
  FinalEvaluation,
  type EvaluationRepository,
  type EvaluationRunRecord
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgEvaluationRepository implements EvaluationRepository {
  constructor(private readonly pool: pg.Pool) {}

  private evaluationFromRow(row: any): FinalEvaluation {
    return new FinalEvaluation(
      row.id,
      row.tenant_id,
      row.assignment_id,
      row.student_id,
      row.session_id,
      row.eval_mode,
      row.status,
      row.ai_proposed_level,
      row.ai_confidence,
      Number(row.ai_suggested_score),
      row.ai_rationale,
      row.confirmed_level !== null ? Number(row.confirmed_level) : null,
      row.final_score !== null ? Number(row.final_score) : null,
      row.teacher_note ?? undefined,
      row.reviewed_by_id ?? null,
      row.reviewed_at ? Number(row.reviewed_at) : null,
      Number(row.created_at)
    );
  }

  private runFromRow(row: any): EvaluationRunRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      assignmentId: row.assignment_id,
      studentId: row.student_id,
      sessionId: row.session_id ?? null,
      policyVersion: row.policy_version,
      decision: row.decision,
      reasons: Array.isArray(row.reasons) ? row.reasons : [],
      confidence: Number(row.confidence),
      suggestedScore: row.suggested_score !== null ? Number(row.suggested_score) : null,
      proposal: typeof row.proposal === 'string' ? JSON.parse(row.proposal) : row.proposal,
      auditTrail:
        typeof row.audit_trail === 'string' ? JSON.parse(row.audit_trail) : row.audit_trail,
      createdAt: Number(row.created_at)
    };
  }

  async saveEvaluation(evaluation: FinalEvaluation): Promise<void> {
    await withTenant(this.pool, evaluation.tenantId, async (client) => {
      await client.query(
        `INSERT INTO final_evaluations (
          id, tenant_id, assignment_id, student_id, session_id, eval_mode,
          status, ai_proposed_level, ai_confidence, ai_suggested_score,
          ai_rationale, confirmed_level, final_score, teacher_note,
          reviewed_by_id, reviewed_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        ON CONFLICT (tenant_id, session_id) DO UPDATE SET
          status = EXCLUDED.status,
          confirmed_level = EXCLUDED.confirmed_level,
          final_score = EXCLUDED.final_score,
          teacher_note = EXCLUDED.teacher_note,
          reviewed_by_id = EXCLUDED.reviewed_by_id,
          reviewed_at = EXCLUDED.reviewed_at;`,
        [
          evaluation.id,
          evaluation.tenantId,
          evaluation.assignmentId,
          evaluation.studentId,
          evaluation.sessionId,
          evaluation.evalMode,
          evaluation.status,
          evaluation.aiProposedLevel,
          evaluation.aiConfidence,
          evaluation.aiSuggestedScore,
          evaluation.aiRationale,
          evaluation.confirmedLevel,
          evaluation.finalScore,
          evaluation.teacherNote ?? null,
          evaluation.reviewedById ?? null,
          evaluation.reviewedAt ?? null,
          evaluation.createdAt
        ]
      );
    });
  }

  async findEvaluationById(tenantId: string, id: string): Promise<FinalEvaluation | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM final_evaluations WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.evaluationFromRow(res.rows[0]);
    });
  }

  async findEvaluationBySession(
    tenantId: string,
    sessionId: string
  ): Promise<FinalEvaluation | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM final_evaluations WHERE tenant_id = $1 AND session_id = $2;',
        [tenantId, sessionId]
      );
      if (res.rows.length === 0) return null;
      return this.evaluationFromRow(res.rows[0]);
    });
  }

  async listEvaluationsByAssignment(
    tenantId: string,
    assignmentId: string
  ): Promise<FinalEvaluation[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM final_evaluations WHERE tenant_id = $1 AND assignment_id = $2 ORDER BY created_at DESC;',
        [tenantId, assignmentId]
      );
      return res.rows.map((r) => this.evaluationFromRow(r));
    });
  }

  // ================= Evaluation Runs =================
  async saveEvaluationRun(run: EvaluationRunRecord): Promise<void> {
    await withTenant(this.pool, run.tenantId, async (client) => {
      await client.query(
        `INSERT INTO evaluation_runs (
          id, tenant_id, assignment_id, student_id, session_id, policy_version,
          decision, reasons, confidence, suggested_score, proposal, audit_trail, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (tenant_id, id) DO NOTHING;`,
        [
          run.id,
          run.tenantId,
          run.assignmentId,
          run.studentId,
          run.sessionId ?? null,
          run.policyVersion,
          run.decision,
          run.reasons,
          run.confidence,
          run.suggestedScore ?? null,
          run.proposal ? JSON.stringify(run.proposal) : null,
          JSON.stringify(run.auditTrail),
          run.createdAt
        ]
      );
    });
  }

  async findEvaluationRunById(
    tenantId: string,
    id: string
  ): Promise<EvaluationRunRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM evaluation_runs WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.runFromRow(res.rows[0]);
    });
  }

  async listEvaluationRunsBySession(
    tenantId: string,
    sessionId: string
  ): Promise<EvaluationRunRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM evaluation_runs WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at DESC;',
        [tenantId, sessionId]
      );
      return res.rows.map((r) => this.runFromRow(r));
    });
  }
}
