import type { AssessmentPolicy, ItemProgressStatus } from '@plataforma/contracts';
import { ValidationError } from '../errors.js';
import { validateQuestionHelpPolicy } from './assessment-policy.js';

export type PointAmount = number | string;
export interface QuestionDefinition { itemId: string; maxPoints: PointAmount }
export interface QuestionOutcome {
  itemId: string;
  status: ItemProgressStatus;
  highestDeliveredLevel: 0 | 1 | 2 | 3;
  cycleIndex: 0 | 1 | 2 | 3;
  /** Server-recomputed component total; accepted only when the V1 item-score contract marks it. */
  assessedPoints?: PointAmount;
  componentScoringVersion?:1;
}
export interface QuestionScoringInput extends QuestionDefinition, QuestionOutcome {}
export interface QuestionScore extends QuestionOutcome {
  maxPoints: number;
  exactMaxPoints: string;
  /** Number projections are for presentation; persist exactPoints as NUMERIC(32,16). */
  points: number | null;
  exactPoints: string | null;
}
export interface WorkshopScore {
  items: QuestionScore[];
  subtotalPoints: number;
  exactSubtotalPoints: string;
  totalMaxPoints: number;
  exactTotalMaxPoints: string;
  coverage: { totalItems: number; scoredItems: number; pendingItems: number; missingItems: number };
  complete: boolean;
  /** Reduced rational grade. No intermediate decimal rounding is performed. */
  exactGrade: { numerator: string; denominator: string } | null;
  publishedGrade: number | null;
  publishedGradeExact: string | null;
}

const MAX_POINT_UNITS = 10n ** 16n - 1n; // PostgreSQL NUMERIC(16,4).
const FACTOR_SCALE = 10000n;
const POINT_SCALE = 10n ** 16n;
const statuses: readonly ItemProgressStatus[] = ['AWAITING_INITIAL_RESPONSE', 'HELP_REQUESTED', 'AWAITING_REVISION',
  'AWAITING_ASSISTED_RESPONSE', 'CORRECT', 'INCORRECT_EXHAUSTED', 'REVIEW_REQUIRED', 'CLOSED_ASSESSED'];

function maximumUnits(value: PointAmount): bigint {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new ValidationError('Máximo no finito.');
  if (typeof value !== 'number' && typeof value !== 'string') throw new ValidationError('Máximo inválido.');
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(String(value));
  if (!match) throw new ValidationError('El máximo requiere un decimal exacto con hasta cuatro decimales.');
  const units = BigInt(match[1]) * 10000n + BigInt((match[2] || '').padEnd(4, '0'));
  if (units <= 0n || units > MAX_POINT_UNITS) throw new ValidationError('El máximo debe ser positivo y caber en NUMERIC(16,4).');
  return units;
}

function decimal(units: bigint, places: number, fixed = false): string {
  if (!places) return units.toString();
  const digits = units.toString().padStart(places + 1, '0');
  const integer = digits.slice(0, -places);
  const fractional = fixed ? digits.slice(-places) : digits.slice(-places).replace(/0+$/, '');
  return fractional ? `${integer}.${fractional}` : integer;
}

function validateIds(ids: string[], label: string): void {
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
    throw new ValidationError(`${label}: los IDs deben ser únicos y no vacíos.`);
  }
}

function score(input: QuestionScoringInput, policy: AssessmentPolicy): { result: QuestionScore; maximum: bigint; points: bigint | null } {
  validateIds([input.itemId], 'Ítem');
  const maximum = maximumUnits(input.maxPoints);
  if (!statuses.includes(input.status) || !Number.isInteger(input.highestDeliveredLevel)
    || input.highestDeliveredLevel < 0 || input.highestDeliveredLevel > 3
    || !Number.isInteger(input.cycleIndex) || input.cycleIndex < 0 || input.cycleIndex > 3) {
    throw new ValidationError('Estado, nivel o ciclo de ayuda inválido.');
  }
  let points: bigint | null = null;
  if(input.status==='CLOSED_ASSESSED'){
    if(input.componentScoringVersion!==1||input.assessedPoints===undefined)throw new ValidationError('Un cierre por componentes requiere un total recalculado por el servidor.');
    const match=/^(0|[1-9]\d*)(?:\.(\d{1,16}))?$/.exec(String(input.assessedPoints));
    if(!match)throw new ValidationError('El puntaje por componentes requiere hasta 16 decimales exactos.');
    points=BigInt(match[1])*POINT_SCALE+BigInt((match[2]||'').padEnd(16,'0'));
    if(points>maximum*1000000000000n)throw new ValidationError('El puntaje excede el máximo publicado del ítem.');
  } else if(input.componentScoringVersion===1&&input.assessedPoints!==undefined&&input.status==='CORRECT'){
    const match=/^(0|[1-9]\d*)(?:\.(\d{1,16}))?$/.exec(String(input.assessedPoints));
    if(!match)throw new ValidationError('El puntaje por componentes requiere hasta 16 decimales exactos.');
    points=BigInt(match[1])*POINT_SCALE+BigInt((match[2]||'').padEnd(16,'0'));
    if(points>maximum*1000000000000n)throw new ValidationError('El puntaje excede el máximo publicado del ítem.');
  } else if(input.componentScoringVersion===1&&input.status==='CORRECT'){
    throw new ValidationError('El resultado por componentes no incluye el total recalculado.');
  } else if(input.status==='CORRECT') {
    if ((input.highestDeliveredLevel === 0) !== (input.cycleIndex === 0)) {
      throw new ValidationError('La respuesta correcta debe conservar el ciclo y el nivel de ayuda realmente entregados.');
    }
    // Level and delivered count are independent; the frozen policy selects the axis.
    const index = policy.helpPenaltyBasis === 'DELIVERED_COUNT' ? input.cycleIndex : input.highestDeliveredLevel;
    points = maximum * BigInt(policy.helpFactorsBps[index]) * 100000000n;
  } else if (input.status === 'INCORRECT_EXHAUSTED') {
    if (input.cycleIndex !== 3 || input.highestDeliveredLevel === 0) {
      throw new ValidationError('Agotamiento incorrecto requiere tres ciclos y ayuda entregada.');
    }
    points = 0n;
  }
  const exactPoints = points === null ? null : decimal(points, 16);
  const exactMaxPoints = decimal(maximum, 4);
  return { maximum, points, result: {
    itemId: input.itemId, status: input.status, highestDeliveredLevel: input.highestDeliveredLevel, cycleIndex: input.cycleIndex,
    maxPoints: Number(exactMaxPoints), exactMaxPoints,
    points: exactPoints === null ? null : Number(exactPoints), exactPoints
  } };
}

/** Correctness is supplied by the verified rubric; this function only applies M*f(h). */
export function scoreQuestion(input: QuestionScoringInput, policy: AssessmentPolicy): QuestionScore {
  return score(input, validateQuestionHelpPolicy(policy)).result;
}

export function scoreWorkshop(input: {
  items: QuestionDefinition[];
  results: QuestionOutcome[];
  policy: AssessmentPolicy;
}): WorkshopScore {
  const policy = validateQuestionHelpPolicy(input.policy);
  if (!input.items.length) throw new ValidationError('El taller requiere al menos un ítem puntuable.');
  validateIds(input.items.map(item => item.itemId), 'Rúbrica de ítems');
  validateIds(input.results.map(result => result.itemId), 'Resultados de ítems');
  const expected = new Set(input.items.map(item => item.itemId));
  if (input.results.some(result => !expected.has(result.itemId))) throw new ValidationError('Resultado de un ítem ajeno al taller.');
  const byId = new Map(input.results.map(result => [result.itemId, result]));
  const scored = input.items.map(item => score({
    ...(byId.get(item.itemId) || { itemId: item.itemId, status: 'AWAITING_INITIAL_RESPONSE' as const, cycleIndex: 0 as const, highestDeliveredLevel: 0 as const }),
    // Published maxima are authoritative; outcome payloads cannot override them.
    maxPoints: item.maxPoints
  }, policy));
  const total = scored.reduce((sum, item) => sum + item.maximum * 1000000000000n, 0n);
  const subtotal = scored.reduce((sum, item) => sum + (item.points ?? 0n), 0n);
  const pendingItems = scored.filter(item => item.points === null).length;
  let exactGrade: WorkshopScore['exactGrade'] = null;
  let publishedGradeExact: string | null = null;
  if (!pendingItems) {
    const numerator = BigInt(policy.scaleMax) * subtotal;
    const denominator = total;
    let a = numerator, b = denominator;
    while (b) { const remainder = a % b; a = b; b = remainder; }
    exactGrade = { numerator: (numerator / a).toString(), denominator: (denominator / a).toString() };
    const scaled = numerator * 10n ** BigInt(policy.decimals);
    // One HALF_UP rounding at the official workshop projection, never per item.
    const rounded = scaled / denominator + ((scaled % denominator) * 2n >= denominator ? 1n : 0n);
    publishedGradeExact = decimal(rounded, policy.decimals, true);
  }
  const exactSubtotalPoints = decimal(subtotal, 16), exactTotalMaxPoints = decimal(total, 16);
  return {
    items: scored.map(item => item.result), subtotalPoints: Number(exactSubtotalPoints), exactSubtotalPoints,
    totalMaxPoints: Number(exactTotalMaxPoints), exactTotalMaxPoints,
    coverage: { totalItems: input.items.length, scoredItems: input.items.length - pendingItems, pendingItems, missingItems: input.items.length - byId.size },
    complete: pendingItems === 0, exactGrade, publishedGradeExact,
    publishedGrade: publishedGradeExact === null ? null : Number(publishedGradeExact)
  };
}

/** Convert rubric weights once into explicit leaf maxima; grading never reweights them. */
export function allocateSubitemMaxima(input: {
  maxPoints: PointAmount;
  subitems: Array<{ itemId: string; weightBps: number }>;
}): QuestionDefinition[] {
  const maximum = maximumUnits(input.maxPoints);
  validateIds(input.subitems.map(item => item.itemId), 'Subítems');
  if (!input.subitems.length || input.subitems.some(item => !Number.isInteger(item.weightBps) || item.weightBps <= 0 || item.weightBps > 10000)
    || input.subitems.reduce((sum, item) => sum + item.weightBps, 0) !== 10000) {
    throw new ValidationError('Los pesos de subítems deben ser positivos y sumar 10000 puntos básicos.');
  }
  return input.subitems.map(item => {
    const weighted = maximum * BigInt(item.weightBps);
    if (weighted % FACTOR_SCALE !== 0n || weighted / FACTOR_SCALE <= 0n) {
      throw new ValidationError('El peso no produce un máximo exacto de hasta cuatro decimales; configure máximos representables.');
    }
    return { itemId: item.itemId, maxPoints: decimal(weighted / FACTOR_SCALE, 4) };
  });
}
