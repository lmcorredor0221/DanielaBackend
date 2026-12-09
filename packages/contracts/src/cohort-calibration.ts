import { z } from 'zod';

export const CohortCalibrationModeSchema = z.enum(['POSITIVE_DELTA', 'TARGET_MEAN']);
export type CohortCalibrationMode = z.infer<typeof CohortCalibrationModeSchema>;

export const CohortCalibrationPolicySchema = z.object({
  schemaVersion: z.literal(1),
  calibrationEnabled: z.boolean(),
  minCohortSize: z.number().int().min(2).max(100000),
  allowedModes: z.array(CohortCalibrationModeSchema).min(1).max(2),
  allowDecreaseOnRevert: z.boolean(),
  studentHistoryVisibility: z.enum(['OWN_SUMMARY', 'OWN_DETAILED']),
  maxOperationSize: z.number().int().min(1).max(10000)
}).strict().refine(policy => new Set(policy.allowedModes).size === policy.allowedModes.length,
  'Los métodos de calibración no se pueden repetir.');
export type CohortCalibrationPolicy = z.infer<typeof CohortCalibrationPolicySchema>;

export interface CohortPolicySnapshot {
  id: string;
  revision: number;
  policy: CohortCalibrationPolicy;
}

export type CohortCalibrationParameters =
  | { mode: 'POSITIVE_DELTA'; delta: number | string }
  | { mode: 'TARGET_MEAN'; targetMean: number | string };

export interface CohortStatisticsDto {
  n: number;
  mean: number | null;
  standardDeviation: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
  skewness: number | null;
  algorithmVersion: 'COHORT_STATS_V1_POPULATION_MOMENT_SKEWNESS';
}

export interface CohortHistogramBinDto {
  start: number;
  end: number;
  count: number;
  density: number;
}

export interface CohortNormalPointDto {
  x: number;
  density: number;
}

export interface CohortGradeImpactDto {
  gradeId: string;
  studentId: string;
  sessionId: string;
  beforeRevisionId: string;
  beforeScore: string;
  afterScore: string;
  appliedDelta: string;
}

export interface CohortCalibrationSimulationDto {
  status: 'READY' | 'NO_CHANGES' | 'TARGET_UNREACHABLE';
  mode: CohortCalibrationMode;
  requestedTargetMean?: number;
  achievedMean: number | null;
  snapshotHash: string;
  policyRevision: number;
  scaleMax: 5;
  decimals: number;
  before: CohortStatisticsDto;
  after: CohortStatisticsDto;
  impacts: CohortGradeImpactDto[];
}

export interface CohortAnalyticsDto {
  sectionId: string;
  assignmentId: string;
  periodId: string;
  scaleMax: 5;
  decimals: number;
  suppression: { isSuppressed: boolean; minCohortSize: number };
  counts: {
    eligibleCount: number | null;
    officialIncludedCount: number | null;
    pendingReviewCount: number | null;
    unpublishedCount: number | null;
    notStartedCount: number | null;
    publishedWithRevisionPendingCount: number | null;
    retiredWithPublishedGradeCount: number | null;
    integrityExcludedCount: number | null;
  };
  statistics: CohortStatisticsDto | null;
  histogram: CohortHistogramBinDto[] | null;
  normalReference: CohortNormalPointDto[] | null;
  policy: CohortPolicySnapshot;
  snapshotHash: string;
}

