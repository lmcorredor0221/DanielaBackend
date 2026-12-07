import type { CurriculumMapping } from './workshop-lifecycle.js';

export type AchievementDiagnosis = 'ACHIEVED_INDEPENDENT' | 'ACHIEVED_ASSISTED' | 'NOT_ACHIEVED' | 'UNRESOLVED';
export type RemediationGapType = 'NOT_DEMONSTRATED' | 'PARTIAL' | 'AUTONOMY' | 'TECHNICAL';
export interface RemediationGap extends CurriculumMapping {
  sourceItemId: string;
  componentId?: string;
  requirementIds?: string[];
  gapType?: RemediationGapType;
  achievementBps?: number;
  weightBps?: number;
  diagnosis: AchievementDiagnosis;
  evidenceId: string | null;
  reason: string;
}
export interface RemediationPlanDto {
  id: string;
  tenantId: string;
  studentId: string;
  subjectId: string;
  sourceSessionId: string;
  sourceRevision: number;
  status: 'WAITING_REVIEW' | 'ACTIVE' | 'AWAITING_APPROVAL' | 'COMPLETED' | 'SUPERSEDED';
  gaps: RemediationGap[];
}
export interface RecoveryBlueprintEntry {
  itemId: string;
  sourceItemId: string;
  sourceSessionId: string;
  weightBps: number;
}
export interface RecoveryCreditDto {
  id: string;
  sourceSessionId: string;
  sourceItemId: string;
  remediationSessionId: string;
  sourceRevision: number;
  exactPoints: string;
  publishedDelta: string;
  compensatesId: string | null;
}
