import type pg from 'pg';
import {
  LearningSession,
  ConcurrencyConflictError,
  type SessionRepository
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgSessionRepository implements SessionRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): LearningSession {
    return new LearningSession(
      row.id,
      row.tenant_id,
      row.student_id,
      row.assignment_id,
      row.workshop_version_number,
      row.current_phase_index,
      row.current_item_index,
      row.attempts_count,
      row.hints_count,
      row.total_attempts,
      row.total_hints,
      row.status,
      Number(row.started_at),
      Number(row.last_activity_at),
      typeof row.log === 'string' ? JSON.parse(row.log) : row.log,
      row.version ?? 1,
      row.scoring_policy ?? 'RUBRIC_LEGACY',
      row.policy_snapshot ?? null
    );
  }

  async findById(tenantId: string, id: string): Promise<LearningSession | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.fromRow(res.rows[0]);
    });
  }

  async save(session: LearningSession, expectedVersion?: number): Promise<void> {
    await withTenant(this.pool, session.tenantId, async (client) => {
      const ver = expectedVersion ?? session.version ?? 1;

      // 1. Intentar actualizar con chequeo optimista de versión
      const updateRes = await client.query(
        `UPDATE learning_sessions SET
          current_phase_index = $1,
          current_item_index = $2,
          attempts_count = $3,
          hints_count = $4,
          total_attempts = $5,
          total_hints = $6,
          status = $7,
          last_activity_at = $8,
          log = $9,
          version = version + 1
        WHERE tenant_id = $10 AND id = $11 AND version = $12
        RETURNING version;`,
        [
          session.currentPhaseIndex,
          session.currentItemIndex,
          session.attemptsCount,
          session.hintsCount,
          session.totalAttempts,
          session.totalHints,
          session.status,
          session.lastActivityAt,
          JSON.stringify(session.log),
          session.tenantId,
          session.id,
          ver
        ]
      );

      if (updateRes.rowCount && updateRes.rowCount > 0) {
        session.version = updateRes.rows[0].version;
        return;
      }

      // 2. Si no actualizó filas, verificar si la sesión ya existe
      const existing = await client.query(
        'SELECT version FROM learning_sessions WHERE tenant_id = $1 AND id = $2;',
        [session.tenantId, session.id]
      );

      if (existing.rows.length > 0) {
        const currentDbVersion = existing.rows[0].version;
        throw new ConcurrencyConflictError(
          `Conflicto de concurrencia en sesión ${session.id}: la versión en BD (${currentDbVersion}) no coincide con la versión esperada (${ver}).`
        );
      }

      // 3. Si no existe, insertar con versión inicial 1
      await client.query(
        `INSERT INTO learning_sessions (
          id, tenant_id, student_id, assignment_id, workshop_version_number,
          current_phase_index, current_item_index, attempts_count, hints_count,
          total_attempts, total_hints, status, started_at, last_activity_at, log, version,scoring_policy,policy_snapshot
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1,$16,$17);`,
        [
          session.id,
          session.tenantId,
          session.studentId,
          session.assignmentId,
          session.workshopVersionNumber,
          session.currentPhaseIndex,
          session.currentItemIndex,
          session.attemptsCount,
          session.hintsCount,
          session.totalAttempts,
          session.totalHints,
          session.status,
          session.startedAt,
          session.lastActivityAt,
          JSON.stringify(session.log),
          session.scoringPolicy,
          session.policySnapshot==null?null:JSON.stringify(session.policySnapshot)
        ]
      );
      session.version = 1;
    });
  }

  async listByStudent(
    tenantId: string,
    studentId: string,
    assignmentId?: string
  ): Promise<LearningSession[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      let query =
        'SELECT * FROM learning_sessions WHERE tenant_id = $1 AND student_id = $2';
      const params: any[] = [tenantId, studentId];

      if (assignmentId) {
        query += ' AND assignment_id = $3';
        params.push(assignmentId);
      }

      query += ' ORDER BY started_at DESC;';

      const res = await client.query(query, params);
      return res.rows.map((r) => this.fromRow(r));
    });
  }
}
