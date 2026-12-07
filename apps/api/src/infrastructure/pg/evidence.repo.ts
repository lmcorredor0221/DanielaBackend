import type pg from 'pg';
import {
  EvidenceRecord,
  type EvidenceRepository
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgEvidenceRepository implements EvidenceRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): EvidenceRecord {
    return new EvidenceRecord(
      row.id,
      row.tenant_id,
      row.session_id,
      row.student_id,
      row.assignment_id,
      row.competency_id,
      row.activity_phase,
      row.student_response,
      row.observed_error ?? undefined,
      row.help_received,
      row.tutor_intervention,
      row.outcome_after_intervention,
      row.attempts_count,
      Boolean(row.is_independent),
      Number(row.created_at)
    );
  }

  async findById(tenantId: string, id: string): Promise<EvidenceRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM evidence_records WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.fromRow(res.rows[0]);
    });
  }

  async save(evidence: EvidenceRecord): Promise<void> {
    await withTenant(this.pool, evidence.tenantId, async (client) => {
      await client.query(
        `INSERT INTO evidence_records (
          id, tenant_id, session_id, student_id, assignment_id, competency_id,
          activity_phase, student_response, observed_error, help_received,
          tutor_intervention, outcome_after_intervention, attempts_count,
          is_independent, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (id) DO UPDATE SET
          activity_phase = EXCLUDED.activity_phase,
          student_response = EXCLUDED.student_response,
          observed_error = EXCLUDED.observed_error,
          help_received = EXCLUDED.help_received,
          tutor_intervention = EXCLUDED.tutor_intervention,
          outcome_after_intervention = EXCLUDED.outcome_after_intervention,
          attempts_count = EXCLUDED.attempts_count,
          is_independent = EXCLUDED.is_independent;`,
        [
          evidence.id,
          evidence.tenantId,
          evidence.sessionId,
          evidence.studentId,
          evidence.assignmentId,
          evidence.competencyId,
          evidence.activityPhase,
          evidence.studentResponse,
          evidence.observedError ?? null,
          evidence.helpReceived,
          evidence.tutorIntervention,
          evidence.outcomeAfterIntervention,
          evidence.attemptsCount,
          evidence.isIndependent,
          evidence.createdAt
        ]
      );
    });
  }

  async listBySession(tenantId: string, sessionId: string): Promise<EvidenceRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM evidence_records WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at ASC;',
        [tenantId, sessionId]
      );
      return res.rows.map((r) => this.fromRow(r));
    });
  }

  async listByStudentAndAssignment(
    tenantId: string,
    studentId: string,
    assignmentId: string
  ): Promise<EvidenceRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM evidence_records WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3 ORDER BY created_at ASC;',
        [tenantId, studentId, assignmentId]
      );
      return res.rows.map((r) => this.fromRow(r));
    });
  }
}
