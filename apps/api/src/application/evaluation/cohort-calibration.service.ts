import crypto from 'node:crypto';
import type pg from 'pg';
import type { CohortCalibrationParameters } from '@plataforma/contracts';
import { simulateCohortCalibration, type SecurityPrincipal } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { CohortAnalyticsService } from '../analytics/cohort-analytics.service.js';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';
import { assertCohortReadableInTransaction } from './cohort-access.js';
import { composePublishedGrade, PUBLISHED_GRADE_COMPOSITION_VERSION, resolveNonCalibrationPublishedScore } from './published-grade-composition.js';
import { PgAuditRepository } from '../../infrastructure/pg/audit.repo.js';
import { PgCohortCalibrationRepository } from '../../infrastructure/pg/cohort-calibration.repo.js';

const ALGORITHM_VERSION = 'COHORT_CALIBRATION_V1';
const HARD_OPERATION_LIMIT = 1000;
const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(message), { status, code }); };
const json = (value: unknown): any => typeof value === 'string' ? JSON.parse(value) : (value || {});

export interface CohortCalibrationPreviewInput {
  assignmentId: string;
  parameters: CohortCalibrationParameters;
}

export interface CohortCalibrationApplyInput extends CohortCalibrationPreviewInput {
  expectedSnapshotHash: string;
  policyRevision: number;
  reason: string;
  requestKey: string;
}

function requireTeacher(principal: SecurityPrincipal): void {
  if (principal.isSuperAdmin === true || !['docente', 'teacher'].includes(String(principal.role).toLowerCase())) {
    fail(403, 'FORBIDDEN', 'Solo el docente asignado puede simular o aplicar un ajuste de cohorte.');
  }
}

function requireEnabledMode(policy: any, parameters: CohortCalibrationParameters): void {
  if (!policy.calibrationEnabled) fail(409, 'CALIBRATION_DISABLED', 'La calibración está deshabilitada para esta institución.');
  if (!policy.allowedModes.includes(parameters.mode)) fail(409, 'CALIBRATION_MODE_DISABLED', 'El método no está habilitado por la política institucional.');
}

function compareDecimal(left: string | number, right: string | number): boolean {
  const units = (value: string | number) => {
    const match = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(String(value).trim());
    if (!match) return null;
    return BigInt(match[1]) * 10_000n + BigInt((match[2] || '').padEnd(4, '0'));
  };
  const a = units(left);
  const b = units(right);
  return a !== null && b !== null && a === b;
}

function normalizeRequest(input: CohortCalibrationApplyInput, sectionId: string) {
  return {
    sectionId,
    assignmentId: input.assignmentId,
    parameters: input.parameters,
    expectedSnapshotHash: input.expectedSnapshotHash,
    policyRevision: input.policyRevision,
    reason: input.reason.trim()
  };
}

function hashRequest(input: CohortCalibrationApplyInput, sectionId: string): string {
  return crypto.createHash('sha256').update(JSON.stringify(normalizeRequest(input, sectionId))).digest('hex');
}

function receipt(header: any, items: any[], replayed: boolean) {
  return {
    status: 'APPLIED' as const,
    replayed,
    calibration: {
      id: header.id,
      sectionId: header.section_id,
      assignmentId: header.assignment_id,
      periodId: header.period_id,
      actorId: header.actor_id,
      mode: header.mode,
      parameters: json(header.parameters),
      reason: header.reason,
      policySnapshot: json(header.policy_snapshot),
      snapshotHash: header.cohort_snapshot_hash,
      algorithmVersion: header.algorithm_version,
      requestKey: header.request_key,
      requestHash: header.request_hash,
      createdAt: Number(header.created_at)
    },
    affectedCount: items.length,
    items: items.map(item => ({
      gradeId: item.grade_id,
      studentId: item.student_id,
      sessionId: item.session_id,
      beforeRevisionId: item.before_revision_id,
      afterRevisionId: item.after_revision_id,
      beforeScore: String(item.before_score),
      afterScore: String(item.after_score),
      appliedDelta: String(item.applied_delta)
    }))
  };
}

function delay(ms: number) { return new Promise(resolve => setTimeout(resolve, ms)); }

export class CohortCalibrationService {
  private readonly analytics: CohortAnalyticsService;
  private readonly academicAccess: AcademicOfferingAccessService;
  private readonly repo: PgCohortCalibrationRepository;
  private readonly audit: PgAuditRepository;

  constructor(private readonly pool: pg.Pool) {
    this.analytics = new CohortAnalyticsService(pool);
    this.academicAccess = new AcademicOfferingAccessService(pool);
    this.repo = new PgCohortCalibrationRepository(pool);
    this.audit = new PgAuditRepository(pool);
  }

  async preview(principal: SecurityPrincipal, sectionId: string, input: CohortCalibrationPreviewInput) {
    requireTeacher(principal);
    return withTenant(this.pool, principal.tenantId, async client => {
      const prepared = await this.analytics.sectionWithGradesWithinTransaction(client, principal, sectionId, input.assignmentId);
      const dto = prepared.dto;
      requireEnabledMode(dto.policy.policy, input.parameters);
      const grades = this.requireUsablePopulation(dto, prepared.calibrationGrades);
      const simulation = simulateCohortCalibration({
        grades: grades.map(grade => ({
          gradeId: grade.gradeId,
          studentId: grade.studentId,
          sessionId: grade.sessionId,
          beforeRevisionId: grade.beforeRevisionId,
          score: grade.score
        })),
        parameters: input.parameters,
        scaleMax: dto.scaleMax,
        decimals: dto.decimals
      });
      return {
        ...simulation,
        sectionId,
        assignmentId: input.assignmentId,
        periodId: dto.periodId,
        snapshotHash: dto.snapshotHash,
        policyRevision: dto.policy.revision,
        scaleMax: dto.scaleMax,
        decimals: dto.decimals
      };
    });
  }

  async apply(principal: SecurityPrincipal, sectionId: string, input: CohortCalibrationApplyInput) {
    requireTeacher(principal);
    const requestHash = hashRequest(input, sectionId);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await withTenant(this.pool, principal.tenantId, async client => {
          await assertCohortReadableInTransaction(client, this.academicAccess, principal, sectionId);

          // Check the receipt before rejecting a stale preview: a committed request may have lost its response.
          const existing = await this.repo.findByRequestKeyWithinTransaction(client, principal.tenantId, principal.userId, input.requestKey);
          if (existing) {
            if (existing.request_hash !== requestHash || existing.section_id !== sectionId || existing.assignment_id !== input.assignmentId) {
              return fail(409, 'IDEMPOTENCY_CONFLICT', 'La clave de solicitud ya se utilizó con otro contenido.');
            }
            return receipt(existing, await this.repo.itemsWithinTransaction(client, principal.tenantId, existing.id), true);
          }

          const tenant = await client.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE', [principal.tenantId]);
          if (!tenant.rows[0]) return fail(404, 'NOT_FOUND', 'Institución no encontrada.');
          const scope = await this.repo.lockAssignmentScopeWithinTransaction(client, principal.tenantId, sectionId, input.assignmentId);
          if (!scope) return fail(404, 'NOT_FOUND', 'Asignación de la sección no encontrada.');
          await this.academicAccess.assertGradeWritePeriodOpenInTransaction(client, principal.tenantId, sectionId);

          const prepared = await this.analytics.sectionWithGradesWithinTransaction(client, principal, sectionId, input.assignmentId);
          const dto = prepared.dto;
          const policy = dto.policy.policy;
          requireEnabledMode(policy, input.parameters);
          if (dto.policy.revision !== input.policyRevision) {
            return fail(409, 'POLICY_REVISION_CONFLICT', 'La política de calibración cambió; vuelve a simular.');
          }
          if (dto.snapshotHash !== input.expectedSnapshotHash) {
            return fail(409, 'COHORT_CHANGED', 'La cohorte, sus notas o su política cambiaron; vuelve a simular antes de aplicar.');
          }
          const grades = this.requireUsablePopulation(dto, prepared.calibrationGrades);
          const operationLimit = Math.min(HARD_OPERATION_LIMIT, policy.maxOperationSize);
          if (grades.length > operationLimit) {
            return fail(413, 'COHORT_TOO_LARGE', 'La cohorte supera el límite atómico de 1.000 notas; no se truncó ni dividió el lote.');
          }

          const lockedGrades = await this.repo.lockGradeRowsWithinTransaction(client, principal.tenantId, input.assignmentId, grades);
          if (lockedGrades.length !== grades.length || lockedGrades.some(row => {
            const expected = grades.find(grade => grade.gradeId === row.id);
            return !expected || expected.studentId !== row.student_id || !compareDecimal(expected.projectionScore, row.score)
              || Number(row.grade_revision) !== expected.gradeRevision || row.grade_revision_id !== expected.beforeRevisionId;
          })) {
            return fail(409, 'COHORT_CHANGED', 'Una nota cambió mientras se preparaba el lote; vuelve a simular.');
          }

          // Re-read the analytical snapshot under the locks; SERIALIZABLE detects any concurrent phantom/write.
          const lockedSnapshot = await this.analytics.sectionWithGradesWithinTransaction(client, principal, sectionId, input.assignmentId);
          if (lockedSnapshot.dto.snapshotHash !== dto.snapshotHash) {
            return fail(409, 'COHORT_CHANGED', 'La población cambió mientras se preparaba el lote; vuelve a simular.');
          }
          const simulation = simulateCohortCalibration({
            grades: lockedSnapshot.calibrationGrades.map(grade => ({
              gradeId: grade.gradeId,
              studentId: grade.studentId,
              sessionId: grade.sessionId,
              beforeRevisionId: grade.beforeRevisionId,
              score: grade.score
            })),
            parameters: input.parameters,
            scaleMax: dto.scaleMax,
            decimals: dto.decimals
          });
          if (simulation.status === 'NO_CHANGES') return fail(409, 'NO_CHANGES', 'El método seleccionado no cambia ninguna nota.');
          if (!simulation.impacts.some(item => item.appliedDelta !== '0')) return fail(409, 'NO_CHANGES', 'El método seleccionado no cambia ninguna nota.');
          if (simulation.impacts.length !== grades.length) return fail(409, 'COHORT_INTEGRITY_ERROR', 'El conjunto de notas cambió durante la simulación.');

          const calibrationId = `cal_${crypto.randomUUID()}`;
          const activeByGrade = await PgCohortCalibrationRepository.activeIncrementsForGradesWithinTransaction(
            client, principal.tenantId, grades.map(grade => grade.gradeId)
          );
          const createdAt = Date.now();
          await this.repo.appendWithinTransaction(client, {
            tenantId: principal.tenantId,
            id: calibrationId,
            kind: 'APPLY',
            revertsId: null,
            sectionId,
            assignmentId: input.assignmentId,
            periodId: scope.period_id,
            actorId: principal.userId,
            mode: input.parameters.mode,
            parameters: { request: input.parameters, preview: { before: simulation.before, after: simulation.after, status: simulation.status, achievedMean: simulation.achievedMean } },
            reason: input.reason.trim(),
            policySnapshot: { id: dto.policy.id, revision: dto.policy.revision, policy: dto.policy.policy },
            cohortSnapshotHash: dto.snapshotHash,
            algorithmVersion: ALGORITHM_VERSION,
            requestKey: input.requestKey,
            requestHash,
            createdAt
          });

          const impactByGrade = new Map(simulation.impacts.map(item => [item.gradeId, item]));
          for (const grade of grades) {
            const impact = impactByGrade.get(grade.gradeId)!;
            if (impact.appliedDelta === '0') continue;
            if (!compareDecimal(grade.score, grade.projectionScore)) {
              return fail(409, 'COHORT_INTEGRITY_ERROR', 'La proyección oficial y la revisión vigente no coinciden.');
            }
            const priorSnapshot = json(grade.revisionSnapshot);
            const nonCalibrationScore = resolveNonCalibrationPublishedScore(priorSnapshot, grade.score);
            const active = activeByGrade.get(grade.gradeId) || [];
            const currentComposition = composePublishedGrade({
              nonCalibrationPublishedScore: nonCalibrationScore,
              nonCalibrationSourceRevision: priorSnapshot.compositionVersion === PUBLISHED_GRADE_COMPOSITION_VERSION
                ? priorSnapshot.nonCalibrationSourceRevision
                : `legacy-grade:${grade.gradeId}:revision:${grade.gradeRevision}`,
              activeCalibrationIncrements: active,
              scaleMax: dto.scaleMax,
              decimals: dto.decimals
            });
            if (!compareDecimal(currentComposition.effectivePublishedScore, grade.score)) {
              return fail(409, 'COMPOSITION_RECONCILIATION_REQUIRED', 'La nota oficial no coincide con su ledger de calibración; se requiere reconciliación antes de aplicar.');
            }
            const nextIncrements = [...active, { calibrationId, appliedDelta: impact.appliedDelta }];
            const composition = composePublishedGrade({
              nonCalibrationPublishedScore: nonCalibrationScore,
              nonCalibrationSourceRevision: currentComposition.nonCalibrationSourceRevision,
              activeCalibrationIncrements: nextIncrements,
              scaleMax: dto.scaleMax,
              decimals: dto.decimals
            });
            if (!compareDecimal(composition.effectivePublishedScore, impact.afterScore)) {
              return fail(409, 'COMPOSITION_RECONCILIATION_REQUIRED', 'El incremento no concuerda con la composición oficial de la nota.');
            }

            const revision = grade.gradeRevision + 1;
            const revisionId = `grev_${crypto.randomUUID()}`;
            const revisionSnapshot = {
              kind: 'COHORT_CALIBRATION_APPLIED',
              calibrationId,
              exactEffectiveScore: grade.revisionScore,
              publishedScore: composition.effectivePublishedScore,
              ...composition
            };
            await client.query(`INSERT INTO grade_revisions(
              tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at
            ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
              principal.tenantId, revisionId, grade.sessionId, revision, grade.revisionScore,
              composition.effectivePublishedScore, JSON.stringify(revisionSnapshot), `Calibración de cohorte ${calibrationId}`,
              principal.userId, createdAt
            ]);
            await client.query(`UPDATE grades SET score=$4,grade_revision_id=$5,grade_revision=$6,published_at=$7
              WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3`, [
              principal.tenantId, input.assignmentId, grade.studentId, composition.effectivePublishedScore, revisionId, revision, createdAt
            ]);
            await this.repo.appendItemWithinTransaction(client, {
              tenantId: principal.tenantId,
              calibrationId,
              calibrationKind: 'APPLY',
              gradeId: grade.gradeId,
              studentId: grade.studentId,
              sessionId: grade.sessionId,
              beforeRevisionId: grade.beforeRevisionId,
              afterRevisionId: revisionId,
              beforeScore: impact.beforeScore,
              afterScore: impact.afterScore,
              appliedDelta: impact.appliedDelta
            });
            await this.enqueueOfficialGradeEvents(client, {
              tenantId: principal.tenantId,
              calibrationId,
              revisionId,
              revision,
              gradeId: grade.gradeId,
              assignmentId: input.assignmentId,
              studentId: grade.studentId,
              sessionId: grade.sessionId,
              beforeScore: composition.nonCalibrationPublishedScore,
              score: composition.effectivePublishedScore,
              createdAt
            });
          }

          await this.audit.appendWithinTransaction(client, {
            id: `aud_${crypto.randomUUID()}`,
            tenantId: principal.tenantId,
            actorId: principal.userId,
            actorRole: 'docente',
            action: 'COHORT_CALIBRATION_APPLIED',
            entity: 'cohort_calibration',
            entityId: calibrationId,
            correlationId: calibrationId,
            timestamp: createdAt,
            metadata: {
              sectionId,
              assignmentId: input.assignmentId,
              policyRevision: dto.policy.revision,
              snapshotHash: dto.snapshotHash,
              requestHash,
              affectedCount: simulation.impacts.filter(item => item.appliedDelta !== '0').length,
              algorithmVersion: ALGORITHM_VERSION
            }
          });
          const header = (await client.query('SELECT * FROM cohort_calibrations WHERE tenant_id=$1 AND id=$2', [principal.tenantId, calibrationId])).rows[0];
          return receipt(header, await this.repo.itemsWithinTransaction(client, principal.tenantId, calibrationId), false);
        }, { isolationLevel: 'SERIALIZABLE' });
      } catch (error: any) {
        if (!['40001', '40P01'].includes(error?.code)) throw error;
        if (attempt === 2) return fail(409, 'COHORT_CONCURRENCY_RETRY_EXHAUSTED', 'La cohorte cambió por operaciones concurrentes; vuelve a consultar y simular.');
        await delay(10 * (attempt + 1));
      }
    }
    return fail(409, 'COHORT_CONCURRENCY_RETRY_EXHAUSTED', 'La cohorte cambió por operaciones concurrentes; vuelve a consultar y simular.');
  }

  private requireUsablePopulation(dto: any, grades: any[]) {
    if (dto.suppression.isSuppressed || dto.counts.officialIncludedCount === null) {
      return fail(409, 'INSUFFICIENT_COHORT', 'La cohorte no alcanza el umbral institucional para simular o aplicar cambios.');
    }
    if (grades.length !== dto.counts.officialIncludedCount) {
      return fail(409, 'COHORT_INTEGRITY_ERROR', 'La cohorte contiene notas oficiales inconsistentes; no se aplicaron cambios.');
    }
    if (grades.some(grade => !compareDecimal(grade.score, grade.projectionScore))) {
      return fail(409, 'COHORT_INTEGRITY_ERROR', 'La proyección oficial difiere de la revisión publicada; no se aplicaron cambios.');
    }
    const operationLimit = Math.min(HARD_OPERATION_LIMIT, dto.policy.policy.maxOperationSize);
    if (grades.length > operationLimit) {
      return fail(413, 'COHORT_TOO_LARGE', 'La cohorte supera el límite atómico de 1.000 notas; no se truncó ni dividió el lote.');
    }
    return grades;
  }

  private async enqueueOfficialGradeEvents(client: pg.PoolClient, input: {
    tenantId: string; calibrationId: string; revisionId: string; revision: number; gradeId: string;
    assignmentId: string; studentId: string; sessionId: string; beforeScore: string; score: string; createdAt: number;
  }) {
    for (const eventType of ['lti_sync', 'notify']) {
      const id = `out_cal_${crypto.createHash('sha256').update(`${input.tenantId}:${input.revisionId}:${eventType}`).digest('hex').slice(0, 40)}`;
      const payload = {
        sessionId: input.sessionId,
        gradeId: input.gradeId,
        gradeRevision: input.revision,
        gradeRevisionId: input.revisionId,
        assignmentId: input.assignmentId,
        studentId: input.studentId,
        baseScore: Number(input.beforeScore),
        score: Number(input.score),
        scoreExact: input.score,
        nonCalibrationScoreExact: input.beforeScore,
        publishedAt: input.createdAt,
        ...(eventType === 'notify' ? {
          recipient: input.studentId,
          title: 'Calificación ajustada por cohorte',
          message: 'La nota oficial del taller fue actualizada por una decisión de cohorte del docente.',
          category: 'retro'
        } : {})
      };
      await client.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
        VALUES($1,$2,$3,$4,'PENDING',$5) ON CONFLICT(tenant_id,id) DO NOTHING`,
      [id, input.tenantId, eventType, JSON.stringify(payload), input.createdAt]);
    }
  }
}
