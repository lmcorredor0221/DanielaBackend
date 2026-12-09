const UNITS_PER_GRADE = 10_000n;
export const PUBLISHED_GRADE_COMPOSITION_VERSION = 'COHORT_GRADE_COMPOSITION_V1' as const;

export interface ActiveCalibrationIncrement {
  calibrationId: string;
  appliedDelta: string;
}

export interface PublishedGradeCompositionInput {
  nonCalibrationPublishedScore: number | string;
  nonCalibrationSourceRevision: string;
  activeCalibrationIncrements: readonly ActiveCalibrationIncrement[];
  scaleMax?: number | string;
  decimals: number;
}

export interface PublishedGradeComposition {
  compositionVersion: typeof PUBLISHED_GRADE_COMPOSITION_VERSION;
  nonCalibrationPublishedScore: string;
  nonCalibrationSourceRevision: string;
  activeCalibrationIncrements: ActiveCalibrationIncrement[];
  effectivePublishedScore: string;
}

function reconciliationRequired(message: string): never {
  throw Object.assign(new Error(message), { status: 409, code: 'COMPOSITION_RECONCILIATION_REQUIRED' });
}

function toUnits(value: number | string, label: string): bigint {
  const text = String(value).trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(text);
  if (!match) return reconciliationRequired(`${label} no se puede resolver con precisión decimal segura.`);
  return BigInt(match[1]) * UNITS_PER_GRADE + BigInt((match[2] || '').padEnd(4, '0'));
}

function fromUnits(value: bigint): string {
  const whole = value / UNITS_PER_GRADE;
  const fraction = String(value % UNITS_PER_GRADE).padStart(4, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function roundHalfUp(value: bigint, decimals: number): bigint {
  const factor = 10n ** BigInt(4 - decimals);
  const quotient = value / factor;
  const remainder = value % factor;
  return (quotient + (remainder * 2n >= factor ? 1n : 0n)) * factor;
}

/** Compose the current non-calibration published score with the net active ledger increments. */
export function composePublishedGrade(input: PublishedGradeCompositionInput): PublishedGradeComposition {
  if (!input.nonCalibrationSourceRevision?.trim()) {
    return reconciliationRequired('Falta identificar la revisión fuente de la nota no calibrada.');
  }
  if (!Number.isInteger(input.decimals) || input.decimals < 0 || input.decimals > 4) {
    return reconciliationRequired('La precisión de la nota no permite componer un resultado seguro.');
  }
  const source = toUnits(input.nonCalibrationPublishedScore, 'La nota no calibrada');
  const maximum = toUnits(input.scaleMax ?? 5, 'La escala máxima');
  if (source > maximum) return reconciliationRequired('La nota no calibrada supera la escala vigente.');

  const ids = new Set<string>();
  let activeDelta = 0n;
  const increments = input.activeCalibrationIncrements.map(increment => {
    const id = String(increment.calibrationId || '').trim();
    const delta = toUnits(increment.appliedDelta, 'El incremento de calibración');
    if (!id || ids.has(id) || delta <= 0n) {
      return reconciliationRequired('El ledger de calibración contiene incrementos duplicados o no positivos.');
    }
    ids.add(id);
    activeDelta += delta;
    return { calibrationId: id, appliedDelta: fromUnits(delta) };
  }).sort((a, b) => a.calibrationId.localeCompare(b.calibrationId));

  let effective = source;
  if (activeDelta > 0n) {
    const capped = source + activeDelta > maximum ? maximum : source + activeDelta;
    const rounded = roundHalfUp(capped, input.decimals);
    // Never normalize an existing legacy score downward while applying an administrative increment.
    effective = rounded < source ? source : rounded;
  }

  return {
    compositionVersion: PUBLISHED_GRADE_COMPOSITION_VERSION,
    nonCalibrationPublishedScore: fromUnits(source),
    nonCalibrationSourceRevision: input.nonCalibrationSourceRevision.trim(),
    activeCalibrationIncrements: increments,
    effectivePublishedScore: fromUnits(effective)
  };
}

/** Legacy revisions have no calibration composition: their current official score is authoritative. */
export function resolveNonCalibrationPublishedScore(snapshot: unknown, currentPublishedScore: number | string): string {
  if (!snapshot || typeof snapshot !== 'object' || !('compositionVersion' in snapshot)) {
    return fromUnits(toUnits(currentPublishedScore, 'La nota publicada vigente'));
  }
  const value = snapshot as Partial<PublishedGradeComposition>;
  if (value.compositionVersion !== PUBLISHED_GRADE_COMPOSITION_VERSION
      || typeof value.nonCalibrationPublishedScore !== 'string'
      || typeof value.nonCalibrationSourceRevision !== 'string'
      || !Array.isArray(value.activeCalibrationIncrements)) {
    return reconciliationRequired('La revisión de nota contiene una composición desconocida o incompleta.');
  }
  toUnits(value.nonCalibrationPublishedScore, 'La nota no calibrada almacenada');
  if (!value.nonCalibrationSourceRevision.trim()) {
    return reconciliationRequired('La revisión de nota no identifica su fuente no calibrada.');
  }
  return value.nonCalibrationPublishedScore;
}
