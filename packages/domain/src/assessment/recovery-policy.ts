import { ValidationError } from '../errors.js';

export type RecoveryRoundingMode = 'HALF_UP' | 'HALF_EVEN' | 'DOWN';

export interface RecoveryPolicyCaps {
  /** Si la recuperación de puntos está habilitada institucionalmente */
  enabled: boolean;
  /** Exigir acierto sin ayudas (highestDeliveredLevel === 0) para acreditar puntos */
  requireIndependentAchievement?: boolean;
  /** Rendimiento mínimo requerido en el subítem/raíz en basis points (0..10000) */
  minAchievementRatioBps?: number;
  /** Fecha límite de elegibilidad (ms epoch) */
  expiresAt?: number;
  /** Máximo de puntos del taller recuperables por ítem raíz */
  maxExactPointsPerItem?: number;
  /** Máximo de puntos del taller recuperables en todo el taller origen */
  maxExactPointsPerSource?: number;
  /** Máximo incremento exacto en nota de asignatura (escala 0..5) por curso */
  maxCourseExactDelta?: number;
  /** Máximo incremento exacto en nota de asignatura (escala 0..5) en el periodo */
  maxPeriodExactDelta?: number;
  /** Máximo incremento publicado (post-redondeo) en nota del taller (escala 0..5) */
  maxSourcePublishedDelta?: number;
  /** Máximo incremento publicado (post-redondeo) en nota de asignatura (escala 0..5) por curso */
  maxCoursePublishedDelta?: number;
  /** Máximo incremento publicado (post-redondeo) en nota de asignatura (escala 0..5) en el periodo */
  maxPeriodPublishedDelta?: number;
  /** Techo máximo de nota del taller tras recuperación (escala 0..5, ej. 4.5 o 5.0) */
  workshopGradeCeiling?: number;
}

export interface RecoverySubItemResultInput {
  remediationItemId: string;
  status: string;
  points: number | null;
  maxPoints: number;
  highestDeliveredLevel: number;
}

export interface RecoveryBlueprintRootInput {
  sourceItemId: string;
  eligibleLostPoints: number;
  recoveryRateBps: number;
  subItems: Array<{
    remediationItemId: string;
    weightBps: number;
  }>;
}

export interface RecoveryBudgetState {
  periodExactUsed: number;
  periodPublishedUsed: number;
  courseExactUsed: number;
  coursePublishedUsed: number;
  sourceExactUsed: number;
  sourcePublishedUsed: number;
  itemExactUsedByRoot: Record<string, number>;
  /** Puntos exactos ya acreditados previamente para cada raíz en oportunidades anteriores */
  priorActiveItemPointsByRoot: Record<string, number>;
}

export interface ComputeRecoveryInput {
  roots: RecoveryBlueprintRootInput[];
  subItemResults: RecoverySubItemResultInput[];
  sourceTotalMaxPoints: number;
  sourceBaseExactPoints: number;
  sourceWeightPercent: number;
  sourceIsGraded: boolean;
  scaleMax?: number;
  decimals?: number;
  rounding?: RecoveryRoundingMode;
  caps: RecoveryPolicyCaps;
  budgets: RecoveryBudgetState;
  evaluatedAt?: number;
}

export interface RootRecoveryEvaluation {
  sourceItemId: string;
  status:
    | 'ELIGIBLE'
    | 'PENDING_EVIDENCE'
    | 'INELIGIBLE_ASSISTED'
    | 'INELIGIBLE_BELOW_MIN_ACHIEVEMENT'
    | 'NO_GAIN_OVER_PRIOR';
  performanceRatio: number; // r_j in [0, 1]
  eligibleLostPoints: number; // D_j
  recoveryRateBps: number; // a_j in bps
  rawCandidatePoints: number; // D_j * a_j * r_j
  priorCreditedPoints: number;
  incrementalCandidatePoints: number; // max(0, rawCandidatePoints - priorCreditedPoints)
  appliedExactPoints: number;
  appliedCourseExactDelta: number;
}

export interface ComputeRecoveryResult {
  status:
    | 'APPLICABLE'
    | 'PENDING_EVIDENCE'
    | 'FORMATIVO_NO_ELEGIBLE'
    | 'EXPIRED'
    | 'DISABLED'
    | 'ROUNDING_JUMP_EXCEEDS_CAP'
    | 'NO_ELIGIBLE_CREDIT';
  roots: RootRecoveryEvaluation[];
  totalCandidatePoints: number;
  totalAppliedExactPoints: number;
  /** Equivalencia exacta en asignatura: (pesoOrigen/100) * scaleMax * C / totalMaximosOrigen */
  exactCourseDelta: number;
  /** Nota exacta del taller antes de esta oportunidad */
  previousExactWorkshopGrade: number;
  /** Nota publicada del taller antes de esta oportunidad */
  previousPublishedWorkshopGrade: number;
  /** Nueva nota exacta del taller tras aplicar los créditos */
  newExactWorkshopGrade: number;
  /** Nueva nota publicada del taller tras redondeo oficial */
  newPublishedWorkshopGrade: number;
  /** Incremento oficial publicado del taller (newPublished - previousPublished) */
  publishedWorkshopDelta: number;
  /** Incremento oficial en la materia derivado del incremento publicado del taller */
  publishedCourseDelta: number;
}

const SCALE_8 = 1e8;

export function roundWithPolicy(
  value: number,
  decimals: number,
  mode: RecoveryRoundingMode = 'HALF_UP'
): number {
  const factor = Math.pow(10, decimals);
  const scaled = value * factor;
  const eps = 1e-9;
  if (mode === 'DOWN') {
    return Math.floor(scaled + eps) / factor;
  }
  if (mode === 'HALF_EVEN') {
    const floor = Math.floor(scaled + eps);
    const diff = scaled - floor;
    if (Math.abs(diff - 0.5) < 1e-7) {
      return (floor % 2 === 0 ? floor : floor + 1) / factor;
    }
    return Math.round(scaled) / factor;
  }
  // HALF_UP
  return Math.floor(scaled + 0.5 + eps) / factor;
}

function round8(val: number): number {
  return Math.round(val * SCALE_8) / SCALE_8;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

/**
 * Motor determinista puro (0 llamadas LLM) para el cálculo de créditos de recuperación académica (TT09).
 * Cumple R08 y R09:
 * - Rendimiento por blueprint r_j = sum(v_jk * puntos_k / max_k)
 * - Crédito candidato C_j = D_j * a_j * r_j y mejor diferencia sobre intentos previos
 * - Equivalencia exacta en asignatura: (peso/100) * scaleMax * C / totalMaximosOrigen
 * - Respeto simultáneo de caps exactos y de incrementos oficialmente publicados tras redondeo institucional.
 */
export function computeApplicableRecoveryCredit(
  input: ComputeRecoveryInput
): ComputeRecoveryResult {
  const {
    roots,
    subItemResults,
    sourceTotalMaxPoints,
    sourceBaseExactPoints,
    sourceWeightPercent,
    sourceIsGraded,
    scaleMax = 5,
    decimals = 1,
    rounding = 'HALF_UP',
    caps,
    budgets,
    evaluatedAt = Date.now()
  } = input;

  if (sourceTotalMaxPoints <= 0) {
    throw new ValidationError('El puntaje máximo total del taller origen debe ser positivo.');
  }

  const priorTotalPoints = Object.values(budgets.priorActiveItemPointsByRoot || {}).reduce(
    (acc, v) => acc + Number(v || 0),
    0
  );
  const currentTotalPoints = Math.min(sourceTotalMaxPoints, sourceBaseExactPoints + priorTotalPoints);
  const previousExactWorkshopGrade = round8((scaleMax * currentTotalPoints) / sourceTotalMaxPoints);
  const previousPublishedWorkshopGrade = roundWithPolicy(
    previousExactWorkshopGrade,
    decimals,
    rounding
  );

  const emptyResult = (status: ComputeRecoveryResult['status'], evalRoots: RootRecoveryEvaluation[] = []): ComputeRecoveryResult => ({
    status,
    roots: evalRoots,
    totalCandidatePoints: 0,
    totalAppliedExactPoints: 0,
    exactCourseDelta: 0,
    previousExactWorkshopGrade,
    previousPublishedWorkshopGrade,
    newExactWorkshopGrade: previousExactWorkshopGrade,
    newPublishedWorkshopGrade: previousPublishedWorkshopGrade,
    publishedWorkshopDelta: 0,
    publishedCourseDelta: 0
  });

  if (!caps.enabled) {
    return emptyResult('DISABLED');
  }

  if (!sourceIsGraded || sourceWeightPercent <= 0) {
    return emptyResult('FORMATIVO_NO_ELEGIBLE');
  }

  if (caps.expiresAt !== undefined && evaluatedAt > caps.expiresAt) {
    return emptyResult('EXPIRED');
  }

  const subById = new Map<string, RecoverySubItemResultInput>();
  for (const sub of subItemResults) {
    subById.set(sub.remediationItemId, sub);
  }

  const evaluatedRoots: RootRecoveryEvaluation[] = [];
  let hasPendingRoot = false;

  for (const root of roots) {
    const priorCredited = Number(budgets.priorActiveItemPointsByRoot?.[root.sourceItemId] || 0);
    const remainingLoss = Math.max(0, round8(root.eligibleLostPoints - priorCredited));

    let rootPending = false;
    let rootIneligibleAssisted = false;
    let weightedRatioSum = 0;

    for (const mapping of root.subItems) {
      const subRes = subById.get(mapping.remediationItemId);
      if (
        !subRes ||
        !['CORRECT', 'INCORRECT_EXHAUSTED', 'CLOSED_ASSESSED'].includes(subRes.status) ||
        subRes.points === null ||
        subRes.maxPoints <= 0
      ) {
        rootPending = true;
        break;
      }

      if (caps.requireIndependentAchievement && subRes.highestDeliveredLevel > 0 && subRes.points > 0) {
        rootIneligibleAssisted = true;
      } else {
        const ratio = Math.max(0, Math.min(1, subRes.points / subRes.maxPoints));
        weightedRatioSum += (mapping.weightBps / 10000) * ratio;
      }
    }

    if (rootPending) {
      hasPendingRoot = true;
      evaluatedRoots.push({
        sourceItemId: root.sourceItemId,
        status: 'PENDING_EVIDENCE',
        performanceRatio: 0,
        eligibleLostPoints: root.eligibleLostPoints,
        recoveryRateBps: root.recoveryRateBps,
        rawCandidatePoints: 0,
        priorCreditedPoints: priorCredited,
        incrementalCandidatePoints: 0,
        appliedExactPoints: 0,
        appliedCourseExactDelta: 0
      });
      continue;
    }

    if (rootIneligibleAssisted && weightedRatioSum === 0) {
      evaluatedRoots.push({
        sourceItemId: root.sourceItemId,
        status: 'INELIGIBLE_ASSISTED',
        performanceRatio: 0,
        eligibleLostPoints: root.eligibleLostPoints,
        recoveryRateBps: root.recoveryRateBps,
        rawCandidatePoints: 0,
        priorCreditedPoints: priorCredited,
        incrementalCandidatePoints: 0,
        appliedExactPoints: 0,
        appliedCourseExactDelta: 0
      });
      continue;
    }

    const r_j = round8(Math.max(0, Math.min(1, weightedRatioSum)));
    const minRatio = (caps.minAchievementRatioBps ?? 0) / 10000;
    if (r_j < minRatio || r_j <= 0) {
      evaluatedRoots.push({
        sourceItemId: root.sourceItemId,
        status: 'INELIGIBLE_BELOW_MIN_ACHIEVEMENT',
        performanceRatio: r_j,
        eligibleLostPoints: root.eligibleLostPoints,
        recoveryRateBps: root.recoveryRateBps,
        rawCandidatePoints: 0,
        priorCreditedPoints: priorCredited,
        incrementalCandidatePoints: 0,
        appliedExactPoints: 0,
        appliedCourseExactDelta: 0
      });
      continue;
    }

    const rawCandidate = round8(root.eligibleLostPoints * (root.recoveryRateBps / 10000) * r_j);
    // Mejor diferencia por oportunidad (no suma cada intento)
    let incremental = Math.max(0, round8(rawCandidate - priorCredited));
    incremental = Math.min(incremental, remainingLoss);

    // Cap exacto por ítem
    if (caps.maxExactPointsPerItem !== undefined) {
      const itemUsed = Number(budgets.itemExactUsedByRoot?.[root.sourceItemId] || 0);
      const itemRem = Math.max(0, round8(caps.maxExactPointsPerItem - itemUsed));
      incremental = Math.min(incremental, itemRem);
    }

    evaluatedRoots.push({
      sourceItemId: root.sourceItemId,
      status: incremental > 0 ? 'ELIGIBLE' : 'NO_GAIN_OVER_PRIOR',
      performanceRatio: r_j,
      eligibleLostPoints: root.eligibleLostPoints,
      recoveryRateBps: root.recoveryRateBps,
      rawCandidatePoints: rawCandidate,
      priorCreditedPoints: priorCredited,
      incrementalCandidatePoints: incremental,
      appliedExactPoints: 0,
      appliedCourseExactDelta: 0
    });
  }

  if (hasPendingRoot) {
    return emptyResult('PENDING_EVIDENCE', evaluatedRoots);
  }

  const totalCandidatePoints = round8(
    evaluatedRoots.reduce((acc, r) => acc + r.incrementalCandidatePoints, 0)
  );
  if (totalCandidatePoints <= 0) {
    return emptyResult('NO_ELIGIBLE_CREDIT', evaluatedRoots);
  }

  // Calcular tope exacto agregado en unidades de puntos de taller
  let maxAllowedTotalPoints = totalCandidatePoints;

  // 1. Límite por puntos restantes del taller origen hasta el máximo o techo exacto
  const ceilingGrade = Math.min(scaleMax, caps.workshopGradeCeiling ?? scaleMax);
  const maxPointsUntilCeiling = Math.max(
    0,
    round8(((ceilingGrade - previousExactWorkshopGrade) * sourceTotalMaxPoints) / scaleMax)
  );
  maxAllowedTotalPoints = Math.min(maxAllowedTotalPoints, maxPointsUntilCeiling);

  // 2. Presupuesto exacto de origen
  if (caps.maxExactPointsPerSource !== undefined) {
    const remSource = Math.max(0, round8(caps.maxExactPointsPerSource - budgets.sourceExactUsed));
    maxAllowedTotalPoints = Math.min(maxAllowedTotalPoints, remSource);
  }

  // Factor de conversión: deltaCourseExact = points * courseFactorPerPoint
  const courseFactorPerPoint = (sourceWeightPercent / 100) * (scaleMax / sourceTotalMaxPoints);

  // 3. Presupuesto exacto de curso
  if (caps.maxCourseExactDelta !== undefined && courseFactorPerPoint > 0) {
    const remCourseExact = Math.max(0, round8(caps.maxCourseExactDelta - budgets.courseExactUsed));
    const maxPointsByCourseExact = round8(remCourseExact / courseFactorPerPoint);
    maxAllowedTotalPoints = Math.min(maxAllowedTotalPoints, maxPointsByCourseExact);
  }

  // 4. Presupuesto exacto de periodo
  if (caps.maxPeriodExactDelta !== undefined && courseFactorPerPoint > 0) {
    const remPeriodExact = Math.max(0, round8(caps.maxPeriodExactDelta - budgets.periodExactUsed));
    const maxPointsByPeriodExact = round8(remPeriodExact / courseFactorPerPoint);
    maxAllowedTotalPoints = Math.min(maxAllowedTotalPoints, maxPointsByPeriodExact);
  }

  if (maxAllowedTotalPoints <= 0) {
    return emptyResult('NO_ELIGIBLE_CREDIT', evaluatedRoots);
  }

  // Función que verifica si un candidato de puntos totales C cumple TODOS los límites publicados post-redondeo
  const satisfiesPublishedCaps = (candidatePoints: number) => {
    const newExactW = round8(
      previousExactWorkshopGrade + (scaleMax * candidatePoints) / sourceTotalMaxPoints
    );
    if (newExactW > ceilingGrade + 1e-9) return { ok: false, newExactW, newPubW: 0, pubWDelta: 0, pubCDelta: 0 };

    const newPubW = roundWithPolicy(newExactW, decimals, rounding);
    if (newPubW > ceilingGrade + 1e-9) return { ok: false, newExactW, newPubW, pubWDelta: 0, pubCDelta: 0 };

    const pubWDelta = round4(Math.max(0, newPubW - previousPublishedWorkshopGrade));
    // Incremento oficial intermedio en la asignatura producido por el salto en la nota publicada del taller
    const pubCDelta = round4((sourceWeightPercent / 100) * pubWDelta);
    const exactCDelta = round8(candidatePoints * courseFactorPerPoint);
    const effectiveCourseDeltaForCap = Math.max(pubCDelta, round4(exactCDelta));

    if (caps.maxSourcePublishedDelta !== undefined) {
      const remPubSource = round4(Math.max(0, caps.maxSourcePublishedDelta - budgets.sourcePublishedUsed));
      if (pubWDelta > remPubSource + 1e-9) {
        return { ok: false, newExactW, newPubW, pubWDelta, pubCDelta };
      }
    }

    if (caps.maxCoursePublishedDelta !== undefined) {
      const remPubCourse = round4(Math.max(0, caps.maxCoursePublishedDelta - budgets.coursePublishedUsed));
      if (effectiveCourseDeltaForCap > remPubCourse + 1e-9) {
        return { ok: false, newExactW, newPubW, pubWDelta, pubCDelta };
      }
    }

    if (caps.maxPeriodPublishedDelta !== undefined) {
      const remPubPeriod = round4(Math.max(0, caps.maxPeriodPublishedDelta - budgets.periodPublishedUsed));
      if (effectiveCourseDeltaForCap > remPubPeriod + 1e-9) {
        return { ok: false, newExactW, newPubW, pubWDelta, pubCDelta };
      }
    }

    return { ok: true, newExactW, newPubW, pubWDelta, pubCDelta };
  };

  let chosenPoints = maxAllowedTotalPoints;
  let check = satisfiesPublishedCaps(chosenPoints);

  if (!check.ok) {
    // Búsqueda binaria en unidades de 1e-4 puntos para encontrar el mayor crédito que no dispare un salto de redondeo sobre el cap
    let low = 0;
    let high = Math.floor(maxAllowedTotalPoints * 10000);
    let bestUnits = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const pts = mid / 10000;
      const res = satisfiesPublishedCaps(pts);
      if (res.ok) {
        bestUnits = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (bestUnits <= 0) {
      return {
        ...emptyResult('ROUNDING_JUMP_EXCEEDS_CAP', evaluatedRoots),
        totalCandidatePoints
      };
    }
    chosenPoints = round8(bestUnits / 10000);
    check = satisfiesPublishedCaps(chosenPoints);
  }

  // Distribuir chosenPoints proporcionalmente entre las raíces elegibles
  let remainingToAllocate = chosenPoints;
  const eligibleRoots = evaluatedRoots.filter((r) => r.incrementalCandidatePoints > 0);
  for (let i = 0; i < eligibleRoots.length; i++) {
    const r = eligibleRoots[i];
    const allocated =
      i === eligibleRoots.length - 1
        ? round8(remainingToAllocate)
        : round8((chosenPoints * r.incrementalCandidatePoints) / totalCandidatePoints);
    r.appliedExactPoints = allocated;
    r.appliedCourseExactDelta = round8(allocated * courseFactorPerPoint);
    remainingToAllocate = round8(remainingToAllocate - allocated);
  }

  const exactCourseDelta = round8(chosenPoints * courseFactorPerPoint);

  return {
    status: 'APPLICABLE',
    roots: evaluatedRoots,
    totalCandidatePoints,
    totalAppliedExactPoints: chosenPoints,
    exactCourseDelta,
    previousExactWorkshopGrade,
    previousPublishedWorkshopGrade,
    newExactWorkshopGrade: check.newExactW,
    newPublishedWorkshopGrade: check.newPubW,
    publishedWorkshopDelta: check.pubWDelta,
    publishedCourseDelta: check.pubCDelta
  };
}
