import crypto from 'node:crypto';
import type pg from 'pg';
import {
  computeApplicableRecoveryCredit,
  roundWithPolicy,
  ValidationError,
  type RecoveryPolicyCaps
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { PgItemResultRepository } from '../../infrastructure/pg/item-result.repo.js';
import {
  PgRecoveryRepository,
  type RecoveryCreditRecord
} from '../../infrastructure/pg/recovery.repo.js';
import { PgCohortCalibrationRepository } from '../../infrastructure/pg/cohort-calibration.repo.js';
import { composePublishedGrade } from './published-grade-composition.js';

export interface ApplyRecoveryCommand {
  tenantId: string;
  remediationSessionId: string;
  actorId: string;
  capsOverride?: Partial<RecoveryPolicyCaps>;
}

export interface RevertRecoveryCreditCommand {
  tenantId: string;
  creditId: string;
  actorId: string;
  reason: string;
}

function conflictError(message: string, code: string) {
  return Object.assign(new Error(message), { status: 409, code });
}

export async function applyRecoveryInTransaction(
  client: pg.PoolClient,
  command: ApplyRecoveryCommand
) {
  const { tenantId, remediationSessionId, actorId, capsOverride } = command;

  // 1. Cargar sesión de refuerzo y verificar si pertenece a un plan con recovery_blueprint
  const remSesRes = await client.query(
    `SELECT s.*, a.section_id, a.workshop_id, r.remediation_plan_id, r.recovery_blueprint
     FROM learning_sessions s
     JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
     LEFT JOIN workshop_assignment_recipients r
       ON r.tenant_id = a.tenant_id AND r.assignment_id = a.id AND r.student_id = s.student_id
     WHERE s.tenant_id = $1 AND s.id = $2
     FOR UPDATE OF s`,
    [tenantId, remediationSessionId]
  );
  const remSession = remSesRes.rows[0];
  if (!remSession) {
    throw Object.assign(new Error('Sesión de refuerzo no encontrada.'), {
      status: 404,
      code: 'NOT_FOUND'
    });
  }

  if (!remSession.remediation_plan_id || !remSession.recovery_blueprint) {
    return {
      applied: false,
      replayed: false,
      status: 'NOT_A_REMEDIATION_SESSION' as const,
      credits: []
    };
  }

  // 2. Verificar que la evaluación del taller de refuerzo esté confirmada y PUBLICADA
  const remEvalRes = await client.query(
    `SELECT * FROM final_evaluations WHERE tenant_id = $1 AND session_id = $2`,
    [tenantId, remediationSessionId]
  );
  const remEval = remEvalRes.rows[0];
  if (!remEval || remEval.status !== 'PUBLISHED') {
    throw conflictError(
      'Los créditos de recuperación requieren evidencia confirmada y evaluación publicada en el taller de refuerzo.',
      'REMEDIATION_EVIDENCE_NOT_CONFIRMED'
    );
  }

  // 3. Cargar plan de refuerzo y sesión/asignación/sección origen
  const planRes = await client.query(
    `SELECT * FROM remediation_plans WHERE tenant_id = $1 AND id = $2`,
    [tenantId, remSession.remediation_plan_id]
  );
  const plan = planRes.rows[0];
  if (!plan) {
    throw conflictError('El plan de refuerzo asociado no existe.', 'REMEDIATION_PLAN_MISSING');
  }
  if (plan.status === 'SUPERSEDED') {
    throw conflictError(
      'El plan de refuerzo quedó superado por una revisión posterior de la evaluación origen.',
      'STALE_REMEDIATION_PLAN'
    );
  }

  const srcSesRes = await client.query(
    `SELECT s.*, a.id AS source_assignment_id, a.weight AS source_weight, a.is_graded AS source_is_graded,a.recovery_rule,
            a.section_id, c.period_id, c.subject_id
     FROM learning_sessions s
     JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
     JOIN class_sections c ON c.tenant_id = a.tenant_id AND c.id = a.section_id
     WHERE s.tenant_id = $1 AND s.id = $2
     FOR UPDATE OF s`,
    [tenantId, plan.source_session_id]
  );
  const srcSession = srcSesRes.rows[0];
  if (!srcSession) {
    throw conflictError('Sesión origen no encontrada.', 'SOURCE_SESSION_MISSING');
  }

  if (Number(plan.source_revision) !== Number(srcSession.version)) {
    throw conflictError(
      'La evaluación origen cambió de revisión; debe reconciliarse antes de aplicar este refuerzo.',
      'STALE_REMEDIATION_ORIGIN_REVISION'
    );
  }

  // An origin can have only one academic recovery strategy, including explicit retries.
  const mode=srcSession.recovery_rule?.settings?.recoveryMode||'legacy';
  if((mode!=='legacy'&&mode!=='observe')||plan.policy_snapshot?.remediationWorkshop?.practiceItemIds?.length){
    return {applied:false,replayed:false,status:'DISABLED' as const,credits:[]};
  }
  const blueprint =
    typeof remSession.recovery_blueprint === 'string'
      ? JSON.parse(remSession.recovery_blueprint)
      : remSession.recovery_blueprint;
  const roots = Array.isArray(blueprint?.roots) ? blueprint.roots : [];
  const sourceItemIds = roots.map((r: any) => String(r.sourceItemId));

  // 4. Comprobar replay idempotente para esta oportunidad exacta
  const existingCredits = await PgRecoveryRepository.findCreditsByOpportunity(client, {
    tenantId,
    sourceSessionId: srcSession.id,
    remediationSessionId: remSession.id,
    sourceRevision: Number(srcSession.version),
    remediationRevision: Number(remSession.version)
  });

  if (existingCredits.length > 0) {
    const srcGrade = (
      await client.query(
        'SELECT * FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3',
        [tenantId, srcSession.student_id, srcSession.source_assignment_id]
      )
    ).rows[0];
    return {
      applied: true,
      replayed: true,
      status: 'APPLICABLE' as const,
      credits: existingCredits,
      baseScore: srcGrade?.base_score == null ? null : Number(srcGrade.base_score),
      effectivePublishedScore: srcGrade?.score == null ? null : Number(srcGrade.score),
      gradeRevision: srcGrade?.grade_revision == null ? null : Number(srcGrade.grade_revision)
    };
  }

  // 5. Adquirir locks jerárquicos de presupuesto (PERIOD -> COURSE -> SOURCE -> ITEM ordenado)
  const { budgets } = await PgRecoveryRepository.lockAndLoadBudgets(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    subjectId: srcSession.subject_id,
    sourceSessionId: srcSession.id,
    sourceItemIds
  });

  // Lock sobre la nota oficial de la asignación origen
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `grade:${tenantId}:${srcSession.source_assignment_id}:${srcSession.student_id}`
  ]);
  const srcGrade = (
    await client.query(
      'SELECT * FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3 FOR UPDATE',
      [tenantId, srcSession.student_id, srcSession.source_assignment_id]
    )
  ).rows[0];
  const activeCalibrationIncrements = srcGrade?.id
    ? await PgCohortCalibrationRepository.activeIncrementsForGradeWithinTransaction(client, tenantId, srcGrade.id)
    : [];

  if (!srcGrade || !srcGrade.is_published) {
    throw conflictError(
      'La nota base de la evaluación origen debe estar publicada antes de acreditar puntos de recuperación.',
      'SOURCE_GRADE_NOT_PUBLISHED'
    );
  }

  // 6. Cargar resultados por ítem de la sesión origen y de la sesión de refuerzo
  const srcItems = await PgItemResultRepository.list(client, tenantId, srcSession.id);
  const remItems = await PgItemResultRepository.list(client, tenantId, remSession.id);

  // Verificar que ningún subítem de refuerzo tenga estado pendiente (REVIEW_REQUIRED / no terminal)
  if (remItems.some((item) => !['CORRECT', 'INCORRECT_EXHAUSTED','CLOSED_ASSESSED'].includes(item.status))) {
    throw conflictError(
      'El taller de refuerzo tiene ítems pendientes de confirmación; no se publican créditos.',
      'REMEDIATION_EVIDENCE_NOT_CONFIRMED'
    );
  }

  const sourceTotalMaxPoints = srcItems.reduce((acc, r) => acc + Number(r.max_points), 0);
  const sourceBaseExactPoints = srcItems.reduce((acc, r) => acc + Number(r.points || 0), 0);

  const policySnap =
    typeof srcSession.policy_snapshot === 'string'
      ? JSON.parse(srcSession.policy_snapshot)
      : srcSession.policy_snapshot || {};
  const scaleMax = Number(policySnap?.policy?.scaleMax ?? 5);
  const decimals = Number(policySnap?.policy?.decimals ?? 1);
  const rounding = policySnap?.policy?.rounding || 'HALF_UP';
  const storedRecoveryCaps = policySnap?.policy?.recovery || {};

  const caps: RecoveryPolicyCaps = {
    enabled: true,
    ...storedRecoveryCaps,
    ...(capsOverride || {})
  };

  const calculation = computeApplicableRecoveryCredit({
    roots,
    subItemResults: remItems.map((r) => ({
      remediationItemId: r.item_id,
      status: r.status,
      points: r.points === null ? null : Number(r.points),
      maxPoints: Number(r.max_points),
      highestDeliveredLevel: Number(r.highest_delivered_level)
    })),
    sourceTotalMaxPoints,
    sourceBaseExactPoints,
    sourceWeightPercent: Number(srcSession.source_weight),
    sourceIsGraded: Boolean(srcSession.source_is_graded),
    scaleMax,
    decimals,
    rounding,
    caps,
    budgets
  });

  if (calculation.status !== 'APPLICABLE' || calculation.totalAppliedExactPoints <= 0) {
    return {
      applied: false,
      replayed: false,
      status: calculation.status,
      calculation,
      credits: [],
      baseScore: Number(srcGrade.base_score ?? srcGrade.score),
      effectivePublishedScore: Number(srcGrade.score),
      gradeRevision: Number(srcGrade.grade_revision)
    };
  }

  const composition = composePublishedGrade({
    nonCalibrationPublishedScore: String(calculation.newPublishedWorkshopGrade),
    nonCalibrationSourceRevision: `recovery:${remSession.id}:v${Number(remSession.version)}:source:${srcSession.id}:v${Number(srcSession.version)}`,
    activeCalibrationIncrements,
    scaleMax,
    decimals
  });

  // 7. Insertar movimientos en el ledger inmutable recovery_credits y actualizar presupuestos reservados
  const now = Date.now();
  const insertedCredits: RecoveryCreditRecord[] = [];
  const appliedRoots = calculation.roots.filter((r) => r.appliedExactPoints > 0);

  for (let i = 0; i < appliedRoots.length; i++) {
    const r = appliedRoots[i];
    // Distribuir el incremento publicado en el último o proporcionalmente con 4 decimales
    const itemPubDelta =
      i === appliedRoots.length - 1
        ? Number(
            (
              calculation.publishedCourseDelta -
              insertedCredits.reduce((s, c) => s + c.publishedDelta, 0)
            ).toFixed(4)
          )
        : Number(
            (
              calculation.publishedCourseDelta *
              (r.appliedExactPoints / calculation.totalAppliedExactPoints)
            ).toFixed(4)
          );

    const creditRecord = await PgRecoveryRepository.appendCredit(client, {
      id: `rcred_${crypto.randomUUID()}`,
      tenantId,
      sourceSessionId: srcSession.id,
      sourceItemId: r.sourceItemId,
      remediationSessionId: remSession.id,
      sourceRevision: Number(srcSession.version),
      remediationRevision: Number(remSession.version),
      exactPoints: r.appliedExactPoints,
      publishedDelta: Math.max(0, itemPubDelta),
      compensatesId: null,
      createdAt: now
    });
    insertedCredits.push(creditRecord);

    await PgRecoveryRepository.updateBudgetReservation(client, {
      tenantId,
      studentId: srcSession.student_id,
      periodId: srcSession.period_id,
      scope: 'ITEM',
      scopeId: `${srcSession.id}:${r.sourceItemId}`,
      exactDelta: r.appliedExactPoints,
      publishedDelta: Math.max(0, itemPubDelta)
    });
  }

  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'SOURCE',
    scopeId: srcSession.id,
    exactDelta: calculation.totalAppliedExactPoints,
    publishedDelta: calculation.publishedWorkshopDelta
  });

  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'COURSE',
    scopeId: srcSession.subject_id,
    exactDelta: calculation.exactCourseDelta,
    publishedDelta: calculation.publishedCourseDelta
  });

  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'PERIOD',
    scopeId: srcSession.period_id,
    exactDelta: calculation.exactCourseDelta,
    publishedDelta: calculation.publishedCourseDelta
  });

  // 8. Crear nueva revisión en grade_revisions y actualizar grades preservando base_score
  const maxRevRes = await client.query(
    'SELECT COALESCE(MAX(revision), 0) AS max_rev FROM grade_revisions WHERE tenant_id = $1 AND session_id = $2',
    [tenantId, srcSession.id]
  );
  const nextGradeRevision =
    Math.max(Number(srcGrade.grade_revision || 0), Number(maxRevRes.rows[0].max_rev)) + 1;
  const revisionId = `grev_${crypto.randomUUID()}`;

  const revisionSnapshot = {
    scoringPolicy: 'QUESTION_HELP_V1',
    kind: 'RECOVERY_CREDIT_APPLIED',
    remediationSessionId: remSession.id,
    remediationPlanId: plan.id,
    sourceRevision: Number(srcSession.version),
    remediationRevision: Number(remSession.version),
    baseScore: Number(srcGrade.base_score ?? srcGrade.score),
    exactEffectiveScore: calculation.newExactWorkshopGrade,
    publishedScore: composition.effectivePublishedScore,
    exactCourseDelta: calculation.exactCourseDelta,
    publishedCourseDelta: calculation.publishedCourseDelta,
    credits: insertedCredits,
    ...composition
  };

  await client.query(
    `INSERT INTO grade_revisions (
      tenant_id, id, session_id, revision, score, published_score, snapshot, reason, actor_id, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      tenantId,
      revisionId,
      srcSession.id,
      nextGradeRevision,
      calculation.newExactWorkshopGrade,
      composition.effectivePublishedScore,
      JSON.stringify(revisionSnapshot),
      'Aplicación de crédito de recuperación académica verificada.',
      actorId,
      now
    ]
  );

  // Actualizar grades.score manteniendo intactos base_score y base_revision_id
  await client.query(
    `UPDATE grades
     SET score = $4,
         grade_revision_id = $5,
         grade_revision = $6,
         published_at = $7
     WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3`,
    [
      tenantId,
      srcSession.student_id,
      srcSession.source_assignment_id,
      composition.effectivePublishedScore,
      revisionId,
      nextGradeRevision,
      now
    ]
  );

  // Encolar eventos en outbox_events (lti_sync y notify) por la nueva revisión oficial
  for (const eventType of ['lti_sync', 'notify']) {
    const outId = `out_rec_${crypto
      .createHash('sha256')
      .update(`${tenantId}:${revisionId}:${eventType}`)
      .digest('hex')
      .slice(0, 40)}`;
    const payload = {
      sessionId: srcSession.id,
      gradeId: srcGrade.id,
      gradeRevision: nextGradeRevision,
      gradeRevisionId: revisionId,
      assignmentId: srcSession.source_assignment_id,
      studentId: srcSession.student_id,
      baseScore: Number(srcGrade.base_score ?? srcGrade.score),
      score: Number(composition.effectivePublishedScore),
      scoreExact: composition.effectivePublishedScore,
      nonCalibrationScoreExact: String(calculation.newExactWorkshopGrade),
      publishedAt: now,
      ...(eventType === 'notify'
        ? {
            recipient: srcSession.student_id,
            title: 'Crédito de recuperación aplicado',
            message: 'Tu calificación fue actualizada tras el taller de refuerzo.',
            category: 'retro'
          }
        : {})
    };
    await client.query(
      `INSERT INTO outbox_events (id, tenant_id, event_type, payload, status, created_at)
       VALUES ($1, $2, $3, $4, 'PENDING', $5)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [outId, tenantId, eventType, JSON.stringify(payload), now]
    );
  }

  return {
    applied: true,
    replayed: false,
    status: 'APPLICABLE' as const,
    calculation,
    credits: insertedCredits,
    baseScore: Number(srcGrade.base_score ?? srcGrade.score),
    effectivePublishedScore: Number(composition.effectivePublishedScore),
    gradeRevision: nextGradeRevision
  };
}

export async function revertRecoveryCreditInTransaction(
  client: pg.PoolClient,
  command: RevertRecoveryCreditCommand
) {
  const { tenantId, creditId, actorId, reason } = command;
  if (!reason || reason.trim().length < 5) {
    throw new ValidationError('Indica un motivo válido para revertir el crédito de recuperación.');
  }

  const origRes = await client.query(
    `SELECT * FROM recovery_credits WHERE tenant_id = $1 AND id = $2`,
    [tenantId, creditId]
  );
  const orig = origRes.rows[0];
  if (!orig) {
    throw Object.assign(new Error('Crédito de recuperación no encontrado.'), {
      status: 404,
      code: 'NOT_FOUND'
    });
  }
  if (orig.compensates_id !== null) {
    throw conflictError(
      'No se puede revertir un movimiento que ya es compensatorio.',
      'INVALID_REVERSION_TARGET'
    );
  }

  // Comprobar si ya fue revertido previamente (idempotencia / reversión única)
  const existingComp = await client.query(
    `SELECT * FROM recovery_credits WHERE tenant_id = $1 AND compensates_id = $2`,
    [tenantId, creditId]
  );
  if (existingComp.rowCount && existingComp.rows[0]) {
    const srcSes = (
      await client.query('SELECT student_id, assignment_id FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [
        tenantId,
        orig.source_session_id
      ])
    ).rows[0];
    const srcGrade = (
      await client.query('SELECT * FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3', [
        tenantId,
        srcSes.student_id,
        srcSes.assignment_id
      ])
    ).rows[0];
    return {
      reverted: true,
      replayed: true,
      compensatoryCredit: PgRecoveryRepository.mapCreditRow(existingComp.rows[0]),
      baseScore: Number(srcGrade.base_score ?? srcGrade.score),
      effectivePublishedScore: Number(srcGrade.score),
      gradeRevision: Number(srcGrade.grade_revision)
    };
  }

  const srcSesRes = await client.query(
    `SELECT s.*, a.id AS source_assignment_id, a.weight AS source_weight, c.period_id, c.subject_id
     FROM learning_sessions s
     JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
     JOIN class_sections c ON c.tenant_id = a.tenant_id AND c.id = a.section_id
     WHERE s.tenant_id = $1 AND s.id = $2
     FOR UPDATE OF s`,
    [tenantId, orig.source_session_id]
  );
  const srcSession = srcSesRes.rows[0];

  // Adquirir locks jerárquicos de presupuesto en el mismo orden estable
  await PgRecoveryRepository.lockAndLoadBudgets(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    subjectId: srcSession.subject_id,
    sourceSessionId: srcSession.id,
    sourceItemIds: [orig.source_item_id]
  });

  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `grade:${tenantId}:${srcSession.source_assignment_id}:${srcSession.student_id}`
  ]);
  const srcGrade = (
    await client.query(
      'SELECT * FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3 FOR UPDATE',
      [tenantId, srcSession.student_id, srcSession.source_assignment_id]
    )
  ).rows[0];
  const activeCalibrationIncrements = srcGrade?.id
    ? await PgCohortCalibrationRepository.activeIncrementsForGradeWithinTransaction(client, tenantId, srcGrade.id)
    : [];

  const now = Date.now();
  const exactPts = Number(orig.exact_points);
  const pubCourseDelta = Number(orig.published_delta);

  // Insertar movimiento compensatorio único (remediation_revision desplazado para respetar UNIQUE de oportunidad)
  const compCredit = await PgRecoveryRepository.appendCredit(client, {
    id: `rcred_rev_${crypto.randomUUID()}`,
    tenantId,
    sourceSessionId: orig.source_session_id,
    sourceItemId: orig.source_item_id,
    remediationSessionId: orig.remediation_session_id,
    sourceRevision: Number(orig.source_revision),
    remediationRevision: Number(orig.remediation_revision) + 1000000,
    exactPoints: -exactPts,
    publishedDelta: -pubCourseDelta,
    compensatesId: orig.id,
    createdAt: now
  });

  // Recalcular nota efectiva del taller desde base original + créditos vigentes restantes
  const srcItems = await PgItemResultRepository.list(client, tenantId, srcSession.id);
  const sourceTotalMaxPoints = srcItems.reduce((acc, r) => acc + Number(r.max_points), 0);
  const sourceBaseExactPoints = srcItems.reduce((acc, r) => acc + Number(r.points || 0), 0);

  const netCreditsRes = await client.query(
    `SELECT COALESCE(SUM(exact_points), 0) AS net_points
     FROM recovery_credits
     WHERE tenant_id = $1 AND source_session_id = $2`,
    [tenantId, srcSession.id]
  );
  const remainingActivePoints = Math.max(0, Number(netCreditsRes.rows[0].net_points));

  const policySnap =
    typeof srcSession.policy_snapshot === 'string'
      ? JSON.parse(srcSession.policy_snapshot)
      : srcSession.policy_snapshot || {};
  const scaleMax = Number(policySnap?.policy?.scaleMax ?? 5);
  const decimals = Number(policySnap?.policy?.decimals ?? 1);
  const rounding = policySnap?.policy?.rounding || 'HALF_UP';

  const previousActivePoints = remainingActivePoints + exactPts;
  const previousExactWorkshopGrade = Math.round(
    ((scaleMax * Math.min(sourceTotalMaxPoints, sourceBaseExactPoints + previousActivePoints)) / sourceTotalMaxPoints) * 1e8
  ) / 1e8;
  const previousNonCalibrationPublishedGrade = roundWithPolicy(previousExactWorkshopGrade, decimals, rounding);
  const newExactWorkshopGrade =
    Math.round(
      ((scaleMax * Math.min(sourceTotalMaxPoints, sourceBaseExactPoints + remainingActivePoints)) /
        sourceTotalMaxPoints) *
        1e8
    ) / 1e8;
  const newPublishedWorkshopGrade = roundWithPolicy(newExactWorkshopGrade, decimals, rounding);
  const pubWorkshopDiff = Math.max(0, Number((previousNonCalibrationPublishedGrade - newPublishedWorkshopGrade).toFixed(4)));
  const composition = composePublishedGrade({
    nonCalibrationPublishedScore: String(newPublishedWorkshopGrade),
    nonCalibrationSourceRevision: `recovery-revert:${orig.id}:source:${srcSession.id}:v${Number(srcSession.version)}`,
    activeCalibrationIncrements,
    scaleMax,
    decimals
  });
  const exactCourseDiff =
    Math.round(((Number(srcSession.source_weight) / 100) * scaleMax * exactPts / sourceTotalMaxPoints) * 1e8) / 1e8;

  // Liberar presupuestos reservados
  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'ITEM',
    scopeId: `${srcSession.id}:${orig.source_item_id}`,
    exactDelta: -exactPts,
    publishedDelta: -pubCourseDelta
  });
  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'SOURCE',
    scopeId: srcSession.id,
    exactDelta: -exactPts,
    publishedDelta: -pubWorkshopDiff
  });
  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'COURSE',
    scopeId: srcSession.subject_id,
    exactDelta: -exactCourseDiff,
    publishedDelta: -pubCourseDelta
  });
  await PgRecoveryRepository.updateBudgetReservation(client, {
    tenantId,
    studentId: srcSession.student_id,
    periodId: srcSession.period_id,
    scope: 'PERIOD',
    scopeId: srcSession.period_id,
    exactDelta: -exactCourseDiff,
    publishedDelta: -pubCourseDelta
  });

  // Crear revisión de nota y actualizar grades.score conservando base_score
  const maxRevRes = await client.query(
    'SELECT COALESCE(MAX(revision), 0) AS max_rev FROM grade_revisions WHERE tenant_id = $1 AND session_id = $2',
    [tenantId, srcSession.id]
  );
  const nextGradeRevision =
    Math.max(Number(srcGrade.grade_revision || 0), Number(maxRevRes.rows[0].max_rev)) + 1;
  const revisionId = `grev_${crypto.randomUUID()}`;

  await client.query(
    `INSERT INTO grade_revisions (
      tenant_id, id, session_id, revision, score, published_score, snapshot, reason, actor_id, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      tenantId,
      revisionId,
      srcSession.id,
      nextGradeRevision,
      newExactWorkshopGrade,
      composition.effectivePublishedScore,
      JSON.stringify({
        scoringPolicy: 'QUESTION_HELP_V1',
        kind: 'RECOVERY_CREDIT_REVERTED',
        revertedCreditId: orig.id,
        compensatoryCreditId: compCredit.id,
        baseScore: Number(srcGrade.base_score ?? srcGrade.score),
        exactEffectiveScore: newExactWorkshopGrade,
        publishedScore: composition.effectivePublishedScore,
        reason,
        ...composition
      }),
      `Reversión de crédito de recuperación: ${reason}`,
      actorId,
      now
    ]
  );

  await client.query(
    `UPDATE grades
     SET score = $4,
         grade_revision_id = $5,
         grade_revision = $6,
         published_at = $7
     WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3`,
    [
      tenantId,
      srcSession.student_id,
      srcSession.source_assignment_id,
      composition.effectivePublishedScore,
      revisionId,
      nextGradeRevision,
      now
    ]
  );

  // Propagar la nueva revisión oficial tras la reversión, igual que la aplicación del crédito.
  for (const eventType of ['lti_sync', 'notify']) {
    const outId = `out_rev_${crypto
      .createHash('sha256')
      .update(`${tenantId}:${revisionId}:${eventType}`)
      .digest('hex')
      .slice(0, 40)}`;
    const payload = {
      sessionId: srcSession.id,
      gradeId: srcGrade.id,
      gradeRevision: nextGradeRevision,
      gradeRevisionId: revisionId,
      assignmentId: srcSession.source_assignment_id,
      studentId: srcSession.student_id,
      baseScore: Number(srcGrade.base_score ?? srcGrade.score),
      score: Number(composition.effectivePublishedScore),
      scoreExact: composition.effectivePublishedScore,
      nonCalibrationScoreExact: String(newExactWorkshopGrade),
      publishedAt: now,
      ...(eventType === 'notify'
        ? {
            recipient: srcSession.student_id,
            title: 'Crédito de recuperación revertido',
            message: 'Tu calificación fue corregida tras la revisión del crédito de recuperación.',
            category: 'retro'
          }
        : {})
    };
    await client.query(
      `INSERT INTO outbox_events (id, tenant_id, event_type, payload, status, created_at)
       VALUES ($1, $2, $3, $4, 'PENDING', $5)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [outId, tenantId, eventType, JSON.stringify(payload), now]
    );
  }

  return {
    reverted: true,
    replayed: false,
    compensatoryCredit: compCredit,
    baseScore: Number(srcGrade.base_score ?? srcGrade.score),
    effectivePublishedScore: Number(composition.effectivePublishedScore),
    gradeRevision: nextGradeRevision
  };
}

export class ApplyRecoveryUseCase {
  constructor(private readonly pool: pg.Pool) {}

  async execute(command: ApplyRecoveryCommand) {
    return withTenant(this.pool, command.tenantId, (client) =>
      applyRecoveryInTransaction(client, command)
    );
  }
}

export class RevertRecoveryCreditUseCase {
  constructor(private readonly pool: pg.Pool) {}

  async execute(command: RevertRecoveryCreditCommand) {
    return withTenant(this.pool, command.tenantId, (client) =>
      revertRecoveryCreditInTransaction(client, command)
    );
  }
}
