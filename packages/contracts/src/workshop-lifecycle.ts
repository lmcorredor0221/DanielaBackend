import type { AssessmentPolicyOverride, ScoringPolicySnapshot } from './assessment-policy.js';

export type WorkshopCreationMode = 'MANUAL' | 'AI' | 'DOCUMENT';
export type TutorProfile = 'SUBJECT_TUTOR' | 'WORKSHOP_SUPPORT' | 'REMEDIATION_TUTOR';
export type WorkshopTurnIntent = 'SUBMIT_ANSWER' | 'REQUEST_HELP' | 'REQUEST_REVIEW_AND_CONTINUE' | 'CLARIFY_STATEMENT' | 'ACKNOWLEDGE';
export type ItemProgressStatus = 'AWAITING_INITIAL_RESPONSE' | 'HELP_REQUESTED' | 'AWAITING_ASSISTED_RESPONSE' | 'AWAITING_REVISION' | 'CORRECT' | 'INCORRECT_EXHAUSTED' | 'REVIEW_REQUIRED' | 'CLOSED_ASSESSED';
export interface CurriculumMapping {
  competencyIds: string[];
  learningObjectiveIds: string[];
  conceptIds: string[];
  criterionIds: string[];
  achievementCriterionIds?: string[];
}
export interface ContentProvenance {
  origin: WorkshopCreationMode;
  sourceIds: string[];
  operationId?: string;
  editedById?: string;
}
export interface WorkshopApproval {
  draftRevision: number;
  contentHash: string;
  approvedById: string;
  approvedAt: number;
}
export interface WorkshopLifecycleConfig {
  schemaVersion?: 1 | 2;
  creationMode?: WorkshopCreationMode;
  academicContext?: { subjectId: string; gradeLevel: string };
  scoringPolicy?: 'RUBRIC_LEGACY' | 'QUESTION_HELP_V1';
  assessmentPolicyOverride?: AssessmentPolicyOverride;
  assessmentPolicySnapshot?: ScoringPolicySnapshot;
  provenance?: ContentProvenance;
  approval?: WorkshopApproval;
}
export interface HelpDelivery {
  id: string;
  itemId: string;
  cycleIndex: 1 | 2 | 3;
  level: 1 | 2 | 3;
  type: 'HINT' | 'SOCRATIC' | 'EXPLANATION' | 'TEACHER';
  actorId: string;
  content: string;
  deliveredAt: number;
}
export interface ItemResult extends CurriculumMapping {
  itemId: string;
  status: ItemProgressStatus;
  cycleIndex: 0 | 1 | 2 | 3;
  highestDeliveredLevel: 0 | 1 | 2 | 3;
  revision: number;
  maxPoints: number;
  points: number | null;
  evidenceId: string | null;
}
export type EvaluationTechnicalResult =
  | { kind: 'SUCCESS'; evaluationId: string }
  | { kind: 'PEDAGOGICAL_REVIEW'; reason: string }
  | { kind: 'TRANSIENT_FAILURE'; code: string; retryable: true }
  | { kind: 'PERMANENT_FAILURE'; code: string; retryable: false };
export interface GenerationOperationDto {
  id: string;
  draftId: string;
  baseRevision: number;
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNCERTAIN';
  creationMode: 'AI' | 'DOCUMENT';
  contextHash: string;
  selectedItemIds: string[];
  warnings: string[];
}
