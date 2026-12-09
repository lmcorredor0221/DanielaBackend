import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';

export type CohortCalibrationKind = 'APPLY' | 'REVERT';

export interface CohortCalibrationRecord {
  tenantId: string; id: string; kind: CohortCalibrationKind; revertsId: string | null;
  sectionId: string; assignmentId: string; periodId: string; actorId: string;
  mode: 'POSITIVE_DELTA' | 'TARGET_MEAN'; parameters: Record<string, unknown>; reason: string;
  policySnapshot: Record<string, unknown>; cohortSnapshotHash: string; algorithmVersion: string;
  requestKey: string; requestHash: string; createdAt: number;
}

export interface CohortCalibrationItemRecord {
  tenantId: string; calibrationId: string; calibrationKind: CohortCalibrationKind;
  gradeId: string; studentId: string; sessionId: string; beforeRevisionId: string | null;
  afterRevisionId: string; beforeScore: string; afterScore: string; appliedDelta: string;
}

/** Tenant-scoped primitives for the append-only calibration ledger. */
export class PgCohortCalibrationRepository {
  constructor(private readonly pool: pg.Pool) {}

  async appendWithinTransaction(client: pg.PoolClient, record: CohortCalibrationRecord): Promise<void> {
    await client.query(
      `INSERT INTO cohort_calibrations(
        tenant_id,id,kind,reverts_id,section_id,assignment_id,period_id,actor_id,mode,parameters,reason,
        policy_snapshot,cohort_snapshot_hash,algorithm_version,request_key,request_hash,created_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [record.tenantId, record.id, record.kind, record.revertsId, record.sectionId, record.assignmentId,
        record.periodId, record.actorId, record.mode, JSON.stringify(record.parameters), record.reason,
        JSON.stringify(record.policySnapshot), record.cohortSnapshotHash, record.algorithmVersion,
        record.requestKey, record.requestHash, record.createdAt]
    );
  }

  async appendItemWithinTransaction(client: pg.PoolClient, item: CohortCalibrationItemRecord): Promise<void> {
    await client.query(
      `INSERT INTO cohort_calibration_items(
        tenant_id,calibration_id,calibration_kind,grade_id,student_id,session_id,before_revision_id,
        after_revision_id,before_score,after_score,applied_delta
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [item.tenantId, item.calibrationId, item.calibrationKind, item.gradeId, item.studentId, item.sessionId,
        item.beforeRevisionId, item.afterRevisionId, item.beforeScore, item.afterScore, item.appliedDelta]
    );
  }

  findByRequestKey(tenantId: string, actorId: string, requestKey: string) {
    return withTenant(this.pool, tenantId, async client => {
      const { rows } = await client.query(
        'SELECT * FROM cohort_calibrations WHERE tenant_id=$1 AND actor_id=$2 AND request_key=$3',
        [tenantId, actorId, requestKey]
      );
      return rows[0] ?? null;
    });
  }

  findById(tenantId: string, id: string) {
    return withTenant(this.pool, tenantId, async client => {
      const { rows } = await client.query('SELECT * FROM cohort_calibrations WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      return rows[0] ?? null;
    });
  }

  listItems(tenantId: string, calibrationId: string) {
    return withTenant(this.pool, tenantId, async client => {
      const { rows } = await client.query(
        'SELECT * FROM cohort_calibration_items WHERE tenant_id=$1 AND calibration_id=$2 ORDER BY student_id,grade_id',
        [tenantId, calibrationId]
      );
      return rows;
    });
  }
}
