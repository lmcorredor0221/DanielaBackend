import { ValidationError } from '../errors.js';
import type {
  CohortCalibrationParameters,
  CohortGradeImpactDto,
  CohortHistogramBinDto,
  CohortNormalPointDto,
  CohortStatisticsDto
} from '@plataforma/contracts';

const UNIT_SCALE = 10_000n;
const ALGORITHM_VERSION = 'COHORT_STATS_V1_POPULATION_MOMENT_SKEWNESS' as const;

export interface CohortGradeInput {
  gradeId: string;
  studentId: string;
  sessionId: string;
  beforeRevisionId: string;
  score: number | string;
}

export interface CohortSimulationInput {
  grades: readonly CohortGradeInput[];
  parameters: CohortCalibrationParameters;
  scaleMax?: number;
  decimals: number;
}

export interface CohortSimulationResult {
  status: 'READY' | 'NO_CHANGES' | 'TARGET_UNREACHABLE';
  mode: CohortCalibrationParameters['mode'];
  requestedTargetMean?: number;
  achievedMean: number | null;
  before: CohortStatisticsDto;
  after: CohortStatisticsDto;
  impacts: CohortGradeImpactDto[];
}

function toUnits(value: number | string, label: string): bigint {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new ValidationError(`${label} debe ser un decimal válido.`);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new ValidationError(`${label} debe ser un número finito.`);
  }
  const text = String(value).trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(text);
  if (!match) throw new ValidationError(`${label} debe tener como máximo cuatro decimales y no ser negativo.`);
  return BigInt(match[1]) * UNIT_SCALE + BigInt((match[2] || '').padEnd(4, '0'));
}

function formatUnits(units: bigint): string {
  const whole = units / UNIT_SCALE;
  const fraction = String(units % UNIT_SCALE).padStart(4, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function validateScale(scaleMax: number, decimals?: number): bigint {
  if (!Number.isFinite(scaleMax) || scaleMax <= 0 || scaleMax > 100) {
    throw new ValidationError('La escala máxima debe estar entre 0 y 100.');
  }
  if (decimals !== undefined && (!Number.isInteger(decimals) || decimals < 0 || decimals > 4)) {
    throw new ValidationError('La precisión debe ser un entero entre cero y cuatro.');
  }
  return toUnits(scaleMax, 'La escala máxima');
}

function scoreUnits(scores: readonly (number | string)[], scaleMax: number): bigint[] {
  const maximum = validateScale(scaleMax);
  return scores.map((score, index) => {
    const units = toUnits(score, `La nota ${index + 1}`);
    if (units > maximum) throw new ValidationError(`La nota ${index + 1} supera la escala máxima.`);
    return units;
  });
}

function statisticsFromNumbers(values: readonly number[]): CohortStatisticsDto {
  if (values.length === 0) {
    return { n: 0, mean: null, standardDeviation: null, median: null, min: null, max: null, skewness: null, algorithmVersion: ALGORITHM_VERSION };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const secondMoment = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  const standardDeviation = Math.sqrt(secondMoment);
  const thirdMoment = values.reduce((sum, value) => sum + (value - mean) ** 3, 0) / values.length;
  const skewness = values.length >= 3 && secondMoment > 0 ? thirdMoment / secondMoment ** 1.5 : null;
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    n: values.length,
    mean,
    standardDeviation,
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    skewness: skewness !== null && Number.isFinite(skewness) ? skewness : null,
    algorithmVersion: ALGORITHM_VERSION
  };
}

export function computeCohortStatistics(scores: readonly (number | string)[], scaleMax = 5): CohortStatisticsDto {
  const values = scoreUnits(scores, scaleMax).map(value => Number(value) / Number(UNIT_SCALE));
  return statisticsFromNumbers(values);
}

export function buildHistogram(
  scores: readonly (number | string)[],
  scaleMax = 5,
  bins = 10
): CohortHistogramBinDto[] {
  const maximum = validateScale(scaleMax);
  if (!Number.isInteger(bins) || bins < 1 || bins > 100) throw new ValidationError('El histograma requiere entre uno y cien intervalos.');
  const counts = Array.from({ length: bins }, () => 0);
  const units = scoreUnits(scores, scaleMax);
  for (const value of units) {
    const index = value === maximum ? bins - 1 : Number((value * BigInt(bins)) / maximum);
    counts[Math.min(bins - 1, index)]++;
  }
  const width = scaleMax / bins;
  return counts.map((count, index) => ({
    start: index * width,
    end: (index + 1) * width,
    count,
    density: units.length ? count / (units.length * width) : 0
  }));
}

export function normalReference(
  statistics: Pick<CohortStatisticsDto, 'n' | 'mean' | 'standardDeviation'>,
  scaleMax = 5,
  pointCount = 101
): CohortNormalPointDto[] {
  validateScale(scaleMax);
  if (!Number.isInteger(pointCount) || pointCount < 2 || pointCount > 1001) {
    throw new ValidationError('La curva de referencia requiere entre dos y mil un puntos.');
  }
  const mean = statistics.mean;
  const deviation = statistics.standardDeviation;
  if (!statistics.n || mean === null || deviation === null || deviation <= 0) return [];
  return Array.from({ length: pointCount }, (_, index) => {
    const x = scaleMax * index / (pointCount - 1);
    const z = (x - mean) / deviation;
    return { x, density: Math.exp(-0.5 * z * z) / (deviation * Math.sqrt(2 * Math.PI)) };
  });
}

function roundHalfUp(units: bigint, decimals: number): bigint {
  const factor = 10n ** BigInt(4 - decimals);
  const quotient = units / factor;
  const remainder = units % factor;
  return (quotient + (remainder * 2n >= factor ? 1n : 0n)) * factor;
}

function applyUniformDelta(values: readonly bigint[], delta: bigint, maximum: bigint, decimals: number): bigint[] {
  return values.map(value => {
    const rounded = roundHalfUp(value + delta > maximum ? maximum : value + delta, decimals);
    // Preserve a legacy stored score whose precision exceeds the current policy;
    // a new adjustment must never lower it merely to normalize its representation.
    return rounded < value ? value : rounded;
  });
}

function compareMeanToTarget(values: readonly bigint[], target: bigint): number {
  const total = values.reduce((sum, value) => sum + value, 0n);
  const targetTotal = target * BigInt(values.length);
  return total < targetTotal ? -1 : total > targetTotal ? 1 : 0;
}

export function simulateCohortCalibration(input: CohortSimulationInput): CohortSimulationResult {
  const scaleMax = input.scaleMax ?? 5;
  const maximum = validateScale(scaleMax, input.decimals);
  if (scaleMax !== 5) throw new ValidationError('La calibración oficial V1 solo admite la escala institucional 0–5.');
  if (!input.grades.length) throw new ValidationError('No hay notas publicadas para simular.');
  if (input.grades.length > 1000) throw new ValidationError('La cohorte supera el máximo operativo de 1.000 notas.');
  const gradeIds = new Set<string>();
  const studentIds = new Set<string>();
  for (const grade of input.grades) {
    if (!grade.gradeId.trim() || !grade.studentId.trim() || !grade.sessionId.trim() || !grade.beforeRevisionId.trim()) {
      throw new ValidationError('Cada nota requiere identidad, sesión y revisión oficial.');
    }
    if (gradeIds.has(grade.gradeId) || studentIds.has(grade.studentId)) {
      throw new ValidationError('La cohorte no puede repetir notas ni estudiantes.');
    }
    gradeIds.add(grade.gradeId);
    studentIds.add(grade.studentId);
  }
  const beforeUnits = scoreUnits(input.grades.map(grade => grade.score), scaleMax);
  const beforeValues = beforeUnits.map(value => Number(value) / Number(UNIT_SCALE));
  const before = statisticsFromNumbers(beforeValues);
  let afterUnits: bigint[];
  let requestedTargetMean: number | undefined;

  if (input.parameters.mode === 'POSITIVE_DELTA') {
    const delta = toUnits(input.parameters.delta, 'El incremento');
    if (delta > maximum) throw new ValidationError('El incremento supera la escala máxima.');
    afterUnits = applyUniformDelta(beforeUnits, delta, maximum, input.decimals);
  } else {
    const target = toUnits(input.parameters.targetMean, 'La media objetivo');
    if (target > maximum) throw new ValidationError('La media objetivo supera la escala máxima.');
    if (compareMeanToTarget(beforeUnits, target) > 0) {
      throw new ValidationError('La media objetivo no puede reducir la calificación vigente de la cohorte.');
    }
    requestedTargetMean = Number(target) / Number(UNIT_SCALE);
    if (compareMeanToTarget(beforeUnits, target) === 0) {
      afterUnits = [...beforeUnits];
    } else {
      let low = 0n;
      let high = maximum;
      while (low < high) {
        const middle = (low + high) / 2n;
        if (compareMeanToTarget(applyUniformDelta(beforeUnits, middle, maximum, input.decimals), target) >= 0) high = middle;
        else low = middle + 1n;
      }
      afterUnits = applyUniformDelta(beforeUnits, low, maximum, input.decimals);
    }
  }

  const afterValues = afterUnits.map(value => Number(value) / Number(UNIT_SCALE));
  const after = statisticsFromNumbers(afterValues);
  const impacts = input.grades.map((grade, index) => {
    const beforeScore = beforeUnits[index];
    const afterScore = afterUnits[index];
    if (afterScore < beforeScore || afterScore > maximum) throw new ValidationError('La simulación incumple el principio de no perjuicio.');
    return {
      gradeId: grade.gradeId,
      studentId: grade.studentId,
      sessionId: grade.sessionId,
      beforeRevisionId: grade.beforeRevisionId,
      beforeScore: formatUnits(beforeScore),
      afterScore: formatUnits(afterScore),
      appliedDelta: formatUnits(afterScore - beforeScore)
    };
  }).sort((a, b) => a.studentId.localeCompare(b.studentId));
  const changed = impacts.some(item => item.appliedDelta !== '0');
  const targetReached = input.parameters.mode !== 'TARGET_MEAN'
    || (requestedTargetMean !== undefined && compareMeanToTarget(afterUnits, toUnits(input.parameters.targetMean, 'La media objetivo')) >= 0);
  return {
    status: !changed ? 'NO_CHANGES' : !targetReached ? 'TARGET_UNREACHABLE' : 'READY',
    mode: input.parameters.mode,
    ...(requestedTargetMean === undefined ? {} : { requestedTargetMean }),
    achievedMean: after.mean,
    before,
    after,
    impacts
  };
}

