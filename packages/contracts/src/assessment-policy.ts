import { z } from 'zod';

const BasisPoints = z.number().int().min(1).max(10000);
export const HelpFactorsSchema = z.tuple([z.literal(10000), BasisPoints, BasisPoints, BasisPoints])
  .refine(([a,b,c,d]) => a > b && b >= c && c >= d, 'Los factores deben cumplir 100% > f1 >= f2 >= f3 > 0.');

/** No production defaults: the institution explicitly supplies every grading decision. */
export const AssessmentPolicySchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('QUESTION_HELP_V1'),
  helpFactorsBps: HelpFactorsSchema,
  /** Absent in historical snapshots: preserve the original level-based rule. */
  helpPenaltyBasis: z.enum(['HIGHEST_LEVEL', 'DELIVERED_COUNT']).optional(),
  scaleMax: z.literal(5),
  decimals: z.number().int().min(0).max(4),
  rounding: z.literal('HALF_UP'),
  allowAutomaticEvaluation: z.boolean(),
  allowAutomaticPublication: z.boolean(),
  minConfidence: z.number().min(0).max(100),
  delegation: z.object({
    helpFactors: z.boolean(),
    helpPenaltyBasis: z.boolean().optional(),
    minFactorBps: BasisPoints,
    maxFactorBps: BasisPoints,
    minConfidence: z.boolean()
  }).strict().refine(v => v.minFactorBps <= v.maxFactorBps, 'Rango delegado inválido.'),
  recovery: z.object({
    enabled: z.boolean(),
    strategy: z.literal('RESTORE_SOURCE_POINTS_CAPPED'),
    rateBps: z.number().int().min(0).max(10000),
    maxAttempts: z.number().int().min(1).max(20),
    maxGenerations: z.number().int().min(0).max(20),
    sourceCapBps: z.number().int().min(0).max(10000),
    courseCapPoints: z.number().min(0).max(5),
    periodCapPoints: z.number().min(0).max(5)
  }).strict().optional()
}).strict().refine(v => !v.allowAutomaticPublication || v.allowAutomaticEvaluation,
  'Publicación automática requiere evaluación automática habilitada.');

export type AssessmentPolicy = z.infer<typeof AssessmentPolicySchema>;
export interface AssessmentPolicySnapshot {
  id: string;
  revision: number;
  policy: AssessmentPolicy;
}
export type ScoringPolicySnapshot = AssessmentPolicySnapshot | { kind: 'RUBRIC_LEGACY' };
export const AssessmentPolicyUpdateSchema = {
  body: z.object({ expectedRevision: z.number().int().min(0), policy: AssessmentPolicySchema }).strict()
};

export interface AssessmentPolicyOverride {
  helpFactorsBps?: [10000, number, number, number];
  helpPenaltyBasis?: 'HIGHEST_LEVEL' | 'DELIVERED_COUNT';
  minConfidence?: number;
}

export function resolveAssessmentPolicy(snapshot: AssessmentPolicySnapshot, override?: AssessmentPolicyOverride): AssessmentPolicySnapshot {
  const base = AssessmentPolicySchema.parse(snapshot.policy);
  const effective = structuredClone(base);
  if (override && Object.keys(override).some(key => !['helpFactorsBps','helpPenaltyBasis','minConfidence'].includes(key))) {
    throw new Error('La configuración de evaluación contiene ajustes no admitidos.');
  }
  if (override?.helpPenaltyBasis !== undefined) {
    if (!base.delegation.helpPenaltyBasis) throw new Error('La institución no delega la regla de penalización.');
    effective.helpPenaltyBasis = override.helpPenaltyBasis;
  }
  if (override?.helpFactorsBps !== undefined) {
    if (!base.delegation.helpFactors) throw new Error('La institución no delega los factores de ayuda.');
    const factors = HelpFactorsSchema.parse(override.helpFactorsBps);
    if (factors.slice(1).some(v => v < base.delegation.minFactorBps || v > base.delegation.maxFactorBps)) {
      throw new Error('Los factores exceden los límites institucionales.');
    }
    effective.helpFactorsBps = factors;
  }
  if (override?.minConfidence !== undefined) {
    if (!base.delegation.minConfidence || override.minConfidence < base.minConfidence) {
      throw new Error('La confianza no puede reducir la restricción institucional.');
    }
    effective.minConfidence = override.minConfidence;
  }
  return { id: snapshot.id, revision: snapshot.revision, policy: AssessmentPolicySchema.parse(effective) };
}
