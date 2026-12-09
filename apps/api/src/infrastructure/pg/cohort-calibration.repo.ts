import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';

const COHORT_ANALYTICS_ROWS_SQL = `
WITH scope AS (
  SELECT cs.id AS section_id, cs.period_id, cs.subject_id, cs.teacher_id,
    cs.retired_at AS section_retired_at, cs.historical_access_revision,
    cs.grading_policy_snapshot, ap.lifecycle_status AS period_status, ap.lifecycle_revision AS period_revision,
    a.id AS assignment_id, a.status AS assignment_status, a.is_graded, a.published_version_number,
    a.weight, a.due_date, wv.config AS version_config,
    COALESCE(th.min_k_anonymity, 5) AS tenant_min_k,
    cp.id AS policy_id, cp.revision AS policy_revision, cp.policy AS stored_policy
  FROM class_sections cs
  JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
  JOIN workshop_assignments a ON a.tenant_id=cs.tenant_id AND a.section_id=cs.id
  JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
  LEFT JOIN workshop_versions wv ON wv.tenant_id=a.tenant_id AND wv.workshop_id=a.workshop_id
    AND wv.version_number=a.published_version_number
  LEFT JOIN tenant_analytics_thresholds th ON th.tenant_id=cs.tenant_id
  LEFT JOIN LATERAL (
    SELECT id, revision, policy FROM cohort_policy_versions
    WHERE tenant_id=cs.tenant_id ORDER BY revision DESC LIMIT 1
  ) cp ON TRUE
  WHERE cs.tenant_id=$1 AND cs.id=$2 AND a.id=$3
), recipient_mode AS (
  SELECT EXISTS (SELECT 1 FROM workshop_assignment_recipients r JOIN scope s ON s.assignment_id=r.assignment_id
    WHERE r.tenant_id=$1) AS has_recipients
), population AS (
  SELECT r.student_id, COALESCE(bool_or(e.status='ACTIVE'), false) AS active_enrollment, 'RECIPIENT'::text AS source
  FROM workshop_assignment_recipients r JOIN scope s ON s.assignment_id=r.assignment_id
  LEFT JOIN enrollments e ON e.tenant_id=r.tenant_id AND e.student_id=r.student_id AND e.section_id=s.section_id
  WHERE r.tenant_id=$1 GROUP BY r.student_id
  UNION ALL
  SELECT e.student_id, bool_or(e.status='ACTIVE') AS active_enrollment, 'ENROLLMENT'::text AS source
  FROM enrollments e JOIN scope s ON s.section_id=e.section_id CROSS JOIN recipient_mode rm
  WHERE e.tenant_id=$1 AND NOT rm.has_recipients GROUP BY e.student_id
), candidates AS (
  SELECT p.student_id, p.active_enrollment, p.source FROM population p
  UNION ALL
  SELECT g.student_id, false AS active_enrollment, 'GRADE_ONLY'::text AS source
  FROM grades g JOIN scope s ON s.assignment_id=g.assignment_id
  WHERE g.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM population p WHERE p.student_id=g.student_id)
), rows AS (
  SELECT s.*, c.student_id, COALESCE(c.active_enrollment,false) AS active_enrollment, c.source AS population_source,
    g.id AS grade_id, g.section_id AS grade_section_id, g.is_published, g.score AS grade_score,
    g.grade_revision, g.grade_revision_id, g.base_score, gr.revision AS revision_number, gr.session_id AS revision_session_id,
    gr.score AS revision_score, gr.published_score, gr.snapshot AS revision_snapshot,
    gs.assignment_id AS revision_assignment_id, gs.student_id AS revision_student_id, gs.version AS revision_session_version,
    latest_session.id AS latest_session_id, latest_session.version AS latest_session_version, latest_session.status AS latest_session_status,
    latest_eval.id AS latest_evaluation_id, latest_eval.session_id AS latest_evaluation_session_id,
    latest_eval.status AS latest_evaluation_status, latest_eval.review_revision, latest_eval.reviewed_session_revision
  FROM scope s
  LEFT JOIN candidates c ON TRUE
  LEFT JOIN grades g ON g.tenant_id=$1 AND g.assignment_id=s.assignment_id AND g.student_id=c.student_id
  LEFT JOIN grade_revisions gr ON gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id
    AND gr.revision=g.grade_revision
  LEFT JOIN learning_sessions gs ON gs.tenant_id=gr.tenant_id AND gs.id=gr.session_id
  LEFT JOIN LATERAL (
    SELECT ls.id, ls.version, ls.status FROM learning_sessions ls
    WHERE ls.tenant_id=$1 AND ls.assignment_id=s.assignment_id AND ls.student_id=c.student_id
    ORDER BY ls.started_at DESC, ls.id DESC LIMIT 1
  ) latest_session ON c.student_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT e.id, e.session_id, e.status, e.review_revision, e.reviewed_session_revision
    FROM final_evaluations e WHERE e.tenant_id=$1 AND e.assignment_id=s.assignment_id AND e.student_id=c.student_id
    ORDER BY e.created_at DESC, e.id DESC LIMIT 1
  ) latest_eval ON c.student_id IS NOT NULL
)
SELECT * FROM rows ORDER BY student_id NULLS FIRST`;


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
  afterRevisionId: string; beforeScore: string; afterScore: string; appliedDelta: string; calibrationDelta?: string;
}

/** Tenant-scoped primitives for the append-only calibration ledger. */
export class PgCohortCalibrationRepository {
  constructor(private readonly pool: pg.Pool) {}

  async lockAssignmentScopeWithinTransaction(client: pg.PoolClient, tenantId: string, sectionId: string, assignmentId: string) {
    const { rows } = await client.query(`
      SELECT cs.id AS section_id, cs.period_id, cs.subject_id, cs.grading_policy_snapshot,
        ap.lifecycle_status AS period_status,
        ap.lifecycle_revision AS period_revision, cs.historical_access_revision,
        a.id AS assignment_id, a.status AS assignment_status, a.is_graded, a.published_version_number,
        wv.config AS version_config
      FROM class_sections cs
      JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
      JOIN workshop_assignments a ON a.tenant_id=cs.tenant_id AND a.section_id=cs.id
      JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
      LEFT JOIN workshop_versions wv ON wv.tenant_id=a.tenant_id AND wv.workshop_id=a.workshop_id
        AND wv.version_number=a.published_version_number
      WHERE cs.tenant_id=$1 AND cs.id=$2 AND a.id=$3
      FOR UPDATE OF cs, ap, a`, [tenantId, sectionId, assignmentId]);
    return rows[0] ?? null;
  }

  async lockGradeRowsWithinTransaction(client: pg.PoolClient, tenantId: string, assignmentId: string, grades: readonly { gradeId: string; studentId: string }[]) {
    const ordered = [...grades].sort((a, b) => a.studentId.localeCompare(b.studentId));
    for (const grade of ordered) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `grade:${tenantId}:${assignmentId}:${grade.studentId}`
      ]);
    }
    if (!ordered.length) return [];
    const ids = ordered.map(grade => grade.gradeId);
    const { rows } = await client.query(
      'SELECT id,student_id,score,grade_revision,grade_revision_id FROM grades WHERE tenant_id=$1 AND assignment_id=$2 AND id=ANY($3::varchar[]) ORDER BY student_id FOR UPDATE',
      [tenantId, assignmentId, ids]
    );
    if (rows.length !== ids.length) {
      throw Object.assign(new Error('La población oficial cambió durante la simulación.'), { status: 409, code: 'COHORT_CHANGED' });
    }
    return rows;
  }

  async findByRequestKeyWithinTransaction(client: pg.PoolClient, tenantId: string, actorId: string, requestKey: string) {
    const { rows } = await client.query(
      'SELECT * FROM cohort_calibrations WHERE tenant_id=$1 AND actor_id=$2 AND request_key=$3',
      [tenantId, actorId, requestKey]
    );
    return rows[0] ?? null;
  }

  async findByIdWithinTransaction(client: pg.PoolClient, tenantId: string, calibrationId: string) {
    const { rows } = await client.query(
      'SELECT * FROM cohort_calibrations WHERE tenant_id=$1 AND id=$2',
      [tenantId, calibrationId]
    );
    return rows[0] ?? null;
  }

  async findRevertWithinTransaction(client: pg.PoolClient, tenantId: string, calibrationId: string) {
    const { rows } = await client.query(
      "SELECT * FROM cohort_calibrations WHERE tenant_id=$1 AND reverts_id=$2 AND kind='REVERT'",
      [tenantId, calibrationId]
    );
    return rows[0] ?? null;
  }

  async revertTargetsWithinTransaction(client: pg.PoolClient, tenantId: string, calibrationId: string) {
    const { rows } = await client.query(`
      SELECT i.grade_id AS "gradeId",i.student_id AS "studentId",i.session_id AS "sessionId",
        i.before_revision_id AS "calibrationBeforeRevisionId",i.after_revision_id AS "calibrationAfterRevisionId",
        i.before_score AS "calibrationBeforeScore",i.after_score AS "calibrationAfterScore",
        i.applied_delta AS "originalScoreDelta",g.assignment_id AS "assignmentId",g.section_id AS "sectionId",
        g.score AS "projectionScore",g.grade_revision AS "gradeRevision",g.grade_revision_id AS "gradeRevisionId",
        gr.score AS "revisionScore",gr.published_score AS "publishedScore",gr.snapshot AS "revisionSnapshot",
        gr.session_id AS "revisionSessionId",gr.revision AS "revisionNumber"
      FROM cohort_calibration_items i
      JOIN cohort_calibrations c ON c.tenant_id=i.tenant_id AND c.id=i.calibration_id AND c.kind='APPLY'
      JOIN grades g ON g.tenant_id=i.tenant_id AND g.id=i.grade_id
      LEFT JOIN grade_revisions gr ON gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id
        AND gr.revision=g.grade_revision
      WHERE i.tenant_id=$1 AND i.calibration_id=$2 AND i.calibration_kind='APPLY'
      ORDER BY i.student_id,i.grade_id`, [tenantId, calibrationId]);
    return rows;
  }

  async listHistoryWithinTransaction(client: pg.PoolClient, tenantId: string, sectionId: string, assignmentId: string,
    input: { cursor?: string; limit: number; requestKey?: string; actorId?: string }) {
    let cursorCreatedAt: number | null = null;
    let cursorId: string | null = null;
    if (input.cursor) {
      const cursor = await client.query(`SELECT id,created_at FROM cohort_calibrations
        WHERE tenant_id=$1 AND section_id=$2 AND assignment_id=$3 AND id=$4`,
      [tenantId, sectionId, assignmentId, input.cursor]);
      if (!cursor.rows[0]) throw Object.assign(new Error('El cursor no pertenece a esta cohorte.'), { status: 404, code: 'NOT_FOUND' });
      cursorCreatedAt = Number(cursor.rows[0].created_at);
      cursorId = cursor.rows[0].id;
    }
    const { rows } = await client.query(`
      SELECT c.*,
        COUNT(i.grade_id)::int AS affected_count,
        EXISTS(SELECT 1 FROM cohort_calibrations r WHERE r.tenant_id=c.tenant_id AND r.reverts_id=c.id AND r.kind='REVERT') AS is_reverted
      FROM cohort_calibrations c
      LEFT JOIN cohort_calibration_items i ON i.tenant_id=c.tenant_id AND i.calibration_id=c.id
      WHERE c.tenant_id=$1 AND c.section_id=$2 AND c.assignment_id=$3
        AND ($4::bigint IS NULL OR (c.created_at,c.id)<($4::bigint,$5::varchar))
        AND ($6::varchar IS NULL OR (c.actor_id=$7 AND c.request_key=$6))
      GROUP BY c.tenant_id,c.id
      ORDER BY c.created_at DESC,c.id DESC
      LIMIT $8`, [tenantId, sectionId, assignmentId, cursorCreatedAt, cursorId, input.requestKey || null,
        input.actorId || null, input.limit + 1]);
    return rows;
  }

  async itemsWithinTransaction(client: pg.PoolClient, tenantId: string, calibrationId: string) {
    const { rows } = await client.query(
      'SELECT * FROM cohort_calibration_items WHERE tenant_id=$1 AND calibration_id=$2 ORDER BY student_id,grade_id',
      [tenantId, calibrationId]
    );
    return rows;
  }

  static async activeIncrementsForGradeWithinTransaction(client: pg.PoolClient, tenantId: string, gradeId: string) {
    const { rows } = await client.query(`
      SELECT COALESCE(c.reverts_id,c.id) AS "calibrationId", SUM(i.calibration_delta)::text AS "appliedDelta"
      FROM cohort_calibration_items i
      JOIN cohort_calibrations c ON c.tenant_id=i.tenant_id AND c.id=i.calibration_id
      WHERE i.tenant_id=$1 AND i.grade_id=$2
      GROUP BY COALESCE(c.reverts_id,c.id)
      HAVING SUM(i.applied_delta)<>0
      ORDER BY COALESCE(c.reverts_id,c.id)`, [tenantId, gradeId]);
    return rows.map((row: any) => ({ calibrationId: row.calibrationId, appliedDelta: String(row.appliedDelta) }));
  }

  static async activeIncrementsForGradesWithinTransaction(client: pg.PoolClient, tenantId: string, gradeIds: readonly string[]) {
    if (!gradeIds.length) return new Map<string, Array<{ calibrationId: string; appliedDelta: string }>>();
    const { rows } = await client.query(`
      SELECT i.grade_id AS "gradeId", COALESCE(c.reverts_id,c.id) AS "calibrationId",
        SUM(i.calibration_delta)::text AS "appliedDelta"
      FROM cohort_calibration_items i
      JOIN cohort_calibrations c ON c.tenant_id=i.tenant_id AND c.id=i.calibration_id
      WHERE i.tenant_id=$1 AND i.grade_id=ANY($2::varchar[])
      GROUP BY i.grade_id,COALESCE(c.reverts_id,c.id)
      HAVING SUM(i.applied_delta)<>0
      ORDER BY i.grade_id,COALESCE(c.reverts_id,c.id)`, [tenantId, [...gradeIds]]);
    const result = new Map<string, Array<{ calibrationId: string; appliedDelta: string }>>();
    for (const row of rows) {
      const increments = result.get(row.gradeId) || [];
      increments.push({ calibrationId: row.calibrationId, appliedDelta: String(row.appliedDelta) });
      result.set(row.gradeId, increments);
    }
    return result;
  }

  activeIncrementsForGradeWithinTransaction(client: pg.PoolClient, tenantId: string, gradeId: string) {
    return PgCohortCalibrationRepository.activeIncrementsForGradeWithinTransaction(client, tenantId, gradeId);
  }

  async cohortAnalyticsRowsWithinTransaction(client: pg.PoolClient, tenantId: string, sectionId: string, assignmentId: string) {
    return client.query(COHORT_ANALYTICS_ROWS_SQL, [tenantId, sectionId, assignmentId]);
  }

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
        after_revision_id,before_score,after_score,applied_delta,calibration_delta
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [item.tenantId, item.calibrationId, item.calibrationKind, item.gradeId, item.studentId, item.sessionId,
        item.beforeRevisionId, item.afterRevisionId, item.beforeScore, item.afterScore, item.appliedDelta,
        item.calibrationDelta ?? item.appliedDelta]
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
