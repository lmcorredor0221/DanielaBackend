import type pg from 'pg';
import { createHash } from 'node:crypto';
import type { CohortAnalyticsDto, CohortCalibrationPolicy, CohortPolicySnapshot } from '@plataforma/contracts';
import { buildHistogram, computeCohortStatistics, normalReference, type SecurityPrincipal } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';
import { assertCohortReadableInTransaction } from '../evaluation/cohort-access.js';
import { DEFAULT_COHORT_POLICY } from '../../infrastructure/pg/cohort-policy.repo.js';
import { PgCohortCalibrationRepository } from '../../infrastructure/pg/cohort-calibration.repo.js';

const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(message), { status, code }); };
const json = (value: any) => typeof value === 'string' ? JSON.parse(value) : (value || {});

export class CohortAnalyticsService {
  private readonly academicAccess: AcademicOfferingAccessService;
  private readonly repo: PgCohortCalibrationRepository;
  constructor(private readonly pool: pg.Pool) {
    this.academicAccess = new AcademicOfferingAccessService(pool);
    this.repo = new PgCohortCalibrationRepository(pool);
  }

  async tenantCalibrationSummary(principal: SecurityPrincipal) {
    if (principal.role !== 'admin' || principal.isSuperAdmin === true) {
      return fail(403, 'FORBIDDEN', 'Solo administración institucional puede consultar este resumen agregado.');
    }
    return withTenant(this.pool, principal.tenantId, async client => {
      const tenantThreshold = await client.query(
        'SELECT min_k_anonymity FROM tenant_analytics_thresholds WHERE tenant_id=$1', [principal.tenantId]
      );
      const floor = Math.max(5, Number(tenantThreshold.rows[0]?.min_k_anonymity) || 5);
      const { rows } = await client.query(`
        WITH operations AS (
          SELECT period_id,
            COUNT(*) FILTER(WHERE kind='APPLY')::int AS applied_operations,
            COUNT(*) FILTER(WHERE kind='REVERT')::int AS reverted_operations
          FROM cohort_calibrations WHERE tenant_id=$1 GROUP BY period_id
        ), people AS (
          SELECT c.period_id,i.student_id,SUM(i.calibration_delta) AS net_delta
          FROM cohort_calibration_items i JOIN cohort_calibrations c
            ON c.tenant_id=i.tenant_id AND c.id=i.calibration_id
          WHERE i.tenant_id=$1 GROUP BY c.period_id,i.student_id
        ), participation AS (
          SELECT period_id,COUNT(*)::int AS participant_count,
            COUNT(*) FILTER(WHERE net_delta<>0)::int AS active_students
          FROM people GROUP BY period_id
        ), historical_threshold AS (
          SELECT period_id,MAX(COALESCE((policy_snapshot->'policy'->>'minCohortSize')::int,5))::int AS min_k
          FROM cohort_calibrations WHERE tenant_id=$1 GROUP BY period_id
        )
        SELECT p.name AS period_name,COALESCE(op.applied_operations,0)::int AS applied_operations,
          COALESCE(op.reverted_operations,0)::int AS reverted_operations,
          COALESCE(pt.participant_count,0)::int AS participant_count,COALESCE(pt.active_students,0)::int AS active_students,
          GREATEST($2::int,COALESCE(ht.min_k,5))::int AS min_k
        FROM academic_periods p LEFT JOIN operations op ON op.period_id=p.id
        LEFT JOIN participation pt ON pt.period_id=p.id LEFT JOIN historical_threshold ht ON ht.period_id=p.id
        WHERE p.tenant_id=$1 ORDER BY p.name,p.id`, [principal.tenantId, floor]);
      const periods = rows.map((row: any) => {
        const minK = Number(row.min_k) || floor;
        const participants = Number(row.participant_count) || 0;
        const isSuppressed = participants > 0 && participants < minK;
        return {
          periodName: String(row.period_name),
          isSuppressed,
          minK,
          participantCount: isSuppressed ? null : participants,
          activeStudents: isSuppressed ? null : Number(row.active_students) || 0,
          appliedOperations: isSuppressed ? null : Number(row.applied_operations) || 0,
          revertedOperations: isSuppressed ? null : Number(row.reverted_operations) || 0
        };
      });
      return { periods };
    });
  }

  async section(principal: SecurityPrincipal, sectionId: string, assignmentId: string): Promise<CohortAnalyticsDto> {
    return withTenant(this.pool, principal.tenantId, async client =>
      (await this.sectionWithGradesWithinTransaction(client, principal, sectionId, assignmentId)).dto);
  }

  /** Internal projection for an authorized transaction that must reuse the exact analytical population. */
  async sectionWithGradesWithinTransaction(client: pg.PoolClient, principal: SecurityPrincipal, sectionId: string, assignmentId: string) {
      await assertCohortReadableInTransaction(client, this.academicAccess, principal, sectionId);
      const result = await this.repo.cohortAnalyticsRowsWithinTransaction(client, principal.tenantId, sectionId, assignmentId);
      if (!result.rows.length) return fail(404, 'NOT_FOUND', 'Asignación de la sección no encontrada.');
      const first = result.rows[0];
      if (first.assignment_status !== 'PUBLISHED' || first.is_graded !== true) {
        return fail(409, 'COHORT_ASSIGNMENT_NOT_GRADED', 'La cohorte requiere una asignación publicada y calificable.');
      }

      const savedPolicy = first.stored_policy ? json(first.stored_policy) as CohortCalibrationPolicy : DEFAULT_COHORT_POLICY;
      const threshold = Math.max(Number(first.tenant_min_k) || 5, savedPolicy.minCohortSize);
      const policy: CohortPolicySnapshot = {
        id: first.policy_id || 'default',
        revision: first.policy_revision == null ? 0 : Number(first.policy_revision),
        policy: { ...savedPolicy, minCohortSize: threshold }
      };
      const sectionPolicy = json(first.grading_policy_snapshot);
      const publishedConfig = json(first.version_config);
      const scoringPolicy = publishedConfig.assessmentPolicySnapshot?.policy || {};
      const scaleMax = Number(scoringPolicy.scaleMax ?? 5);
      const decimals = Number(sectionPolicy.policy?.decimals ?? sectionPolicy.decimals ?? scoringPolicy.decimals ?? 1);
      if (scaleMax !== 5 || !Number.isInteger(decimals) || decimals < 0 || decimals > 4) {
        return fail(409, 'INVALID_SCALE', 'La escala o precisión académica no es compatible con Cohort Calibration V1.');
      }

      const counts = {
        eligibleCount: 0, officialIncludedCount: 0, pendingReviewCount: 0, unpublishedCount: 0,
        notStartedCount: 0, publishedWithRevisionPendingCount: 0, retiredWithPublishedGradeCount: 0,
        integrityExcludedCount: 0
      };
      const scores: string[] = [];
      const calibrationGrades: Array<{
        gradeId: string;
        studentId: string;
        sessionId: string;
        beforeRevisionId: string;
        score: string;
        projectionScore: string;
        gradeRevision: number;
        baseScore: string | null;
        revisionScore: string | null;
        revisionSnapshot: unknown;
      }> = [];
      const snapshotRows: unknown[] = [];
      for (const row of result.rows) {
        if (row.student_id == null) continue;
        counts.eligibleCount++;
        const hasGrade = row.grade_id !== null;
        const published = hasGrade && row.is_published === true;
        const hasRevision = row.grade_revision_id && row.revision_number != null
          && Number(row.revision_number) === Number(row.grade_revision)
          && row.revision_session_id && row.revision_assignment_id === row.assignment_id
          && row.revision_student_id === row.student_id;
        const gradeSectionMatches = row.grade_section_id === row.section_id;
        const revisionEvaluation = json(row.revision_snapshot);
        const publishedReviewRevision = Number(revisionEvaluation.reviewRevision ?? row.review_revision ?? -1);
        const publishedSessionRevision = Number(revisionEvaluation.sourceSessionRevision ?? row.revision_session_version ?? -1);
        const latestReviewFresh = row.latest_evaluation_id != null
          && row.latest_evaluation_status === 'PUBLISHED'
          && row.latest_evaluation_session_id === row.revision_session_id
          && row.reviewed_session_revision != null
          && Number(row.reviewed_session_revision) === Number(row.latest_session_version)
          && publishedReviewRevision === Number(row.review_revision)
          && publishedSessionRevision === Number(row.latest_session_version);
        const validPublishedGrade = published && hasRevision && gradeSectionMatches;

        snapshotRows.push({
          studentId: row.student_id,
          source: row.population_source,
          activeEnrollment: row.active_enrollment,
          gradeId: row.grade_id,
          gradeSectionId: row.grade_section_id,
          isPublished: row.is_published,
          gradeScore: row.grade_score == null ? null : String(row.grade_score),
          gradeRevision: row.grade_revision,
          gradeRevisionId: row.grade_revision_id,
          revisionNumber: row.revision_number,
          revisionSessionId: row.revision_session_id,
          publishedScore: row.published_score == null ? null : String(row.published_score),
          latestSessionId: row.latest_session_id,
          latestSessionVersion: row.latest_session_version,
          latestEvaluationId: row.latest_evaluation_id,
          latestEvaluationStatus: row.latest_evaluation_status,
          reviewRevision: row.review_revision,
          reviewedSessionRevision: row.reviewed_session_revision
        });

        if (row.population_source === 'GRADE_ONLY' || (hasGrade && (!hasRevision || !gradeSectionMatches))) {
          counts.integrityExcludedCount++;
        } else if (validPublishedGrade && latestReviewFresh) {
          counts.officialIncludedCount++;
          const officialScore = String(row.published_score ?? row.grade_score);
          scores.push(officialScore);
          calibrationGrades.push({
            gradeId: String(row.grade_id),
            studentId: String(row.student_id),
            sessionId: String(row.revision_session_id),
            beforeRevisionId: String(row.grade_revision_id),
            score: officialScore,
            projectionScore: String(row.grade_score),
            gradeRevision: Number(row.grade_revision),
            baseScore: row.base_score == null ? null : String(row.base_score),
            revisionScore: row.revision_score == null ? null : String(row.revision_score),
            revisionSnapshot: row.revision_snapshot
          });
          if (!row.active_enrollment) counts.retiredWithPublishedGradeCount++;
        } else if (validPublishedGrade) {
          counts.publishedWithRevisionPendingCount++;
          if (!row.active_enrollment) counts.retiredWithPublishedGradeCount++;
        } else if (row.latest_session_id == null && !hasGrade) {
          counts.notStartedCount++;
        } else if (row.latest_evaluation_status === 'PUBLISHED') {
          counts.unpublishedCount++;
        } else {
          counts.pendingReviewCount++;
        }
      }

      const snapshotHash = createHash('sha256').update(JSON.stringify({
        tenantId: principal.tenantId, sectionId, periodId: first.period_id, periodStatus: first.period_status,
        periodRevision: Number(first.period_revision), assignmentId, assignmentStatus: first.assignment_status,
        assignmentVersion: Number(first.published_version_number), weight: String(first.weight), dueDate: Number(first.due_date),
        sectionHistoricalAccessRevision: Number(first.historical_access_revision || 0), policy,
        scaleMax, decimals, algorithmVersion: 'COHORT_STATS_V1_POPULATION_MOMENT_SKEWNESS',
        rows: snapshotRows.sort((a: any, b: any) => String(a.studentId).localeCompare(String(b.studentId)))
      })).digest('hex');
      const isSuppressed = counts.officialIncludedCount < threshold;
      const statistics = isSuppressed ? null : computeCohortStatistics(scores, scaleMax);
      const visibleCounts: CohortAnalyticsDto['counts'] = isSuppressed
        ? {
            eligibleCount: null, officialIncludedCount: null, pendingReviewCount: null, unpublishedCount: null,
            notStartedCount: null, publishedWithRevisionPendingCount: null, retiredWithPublishedGradeCount: null,
            integrityExcludedCount: null
          }
        : counts;
      const dto: CohortAnalyticsDto = {
        sectionId, assignmentId, periodId: first.period_id, scaleMax: 5, decimals,
        suppression: { isSuppressed, minCohortSize: threshold },
        counts: visibleCounts,
        statistics,
        histogram: isSuppressed || !scores.length ? null : buildHistogram(scores, scaleMax, 10),
        normalReference: isSuppressed || !statistics ? null : normalReference(statistics, scaleMax, 101),
        policy,
        snapshotHash
      };
      return { dto, calibrationGrades };
  }
}
