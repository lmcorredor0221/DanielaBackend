/**
 * Contratos de Evaluación, Rúbricas y Calificaciones (Slice 6 · §7.3, §8 y §28.2)
 */

export type EvaluationMode = 'Automática' | 'Manual' | 'Híbrida';

export type EvaluationStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'PROPOSAL_READY'
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'MODIFIED'
  | 'PUBLISHED'
  | 'REQUIRES_MORE_EVIDENCE'
  | 'FAILED'
  | 'FAILED_TECHNICAL'
  | 'REOPENED';

export interface EvidenceRecordDto {
  id: string;
  tenantId: string;
  sessionId: string;
  studentId: string;
  assignmentId: string;
  /** Legacy single-reference projection; null when evidence has multiple curricular attributions. */
  competencyId: string | null;
  activityPhase: string;
  studentResponse: string;
  observedError?: string;
  helpReceived: string;
  tutorIntervention: string;
  outcomeAfterIntervention: string;
  attemptsCount: number;
  isIndependent: boolean;
  createdAt: number;
}

export interface FinalEvaluationDto {
  id: string;
  tenantId: string;
  assignmentId: string;
  studentId: string;
  sessionId: string;
  evalMode: EvaluationMode;
  status: EvaluationStatus;
  aiProposedLevel: number | null;
  aiConfidence: number;
  aiSuggestedScore: number | null; // Ej. 4.8 / 5.0
  aiRationale: string;
  confirmedLevel: number | null;
  finalScore: number | null;
  teacherNote?: string;
  reviewedById?: string | null;
  reviewedAt?: number | null;
  createdAt: number;
}

export interface GradeDto {
  id: string;
  tenantId: string;
  assignmentId: string;
  studentId: string;
  sectionId: string;
  score: number; // 0.0 a 5.0
  scale: string;
  isPublished: boolean;
  publishedAt: number;
}

/* ------------------------------------------------------------------ */
/* Pipeline Híbrido Verificable: Normalización Semántica y Auditoría  */
/* ------------------------------------------------------------------ */

export type CriterionAlignmentStatus = 'MET' | 'PARTIAL' | 'MISSING' | 'MISCONCEPTION';

export interface ExtractedClaimDto {
  claimId: string;
  verbatimQuote: string;
  conceptualMeaning: string;
  isGroundedInText: boolean; // Validado determinísticamente
}

export interface MathStepAuditDto {
  stepIndex: number;
  rawExpression: string;
  normalizedExpression: string;
  isEquivalentToPrevious: boolean;
  detectedErrorDescription?: string;
}

export interface MathProcedureAuditDto {
  isPureMath: boolean;
  totalSteps: number;
  finalAnswerMatches: boolean;
  procedureValidUntilStep: number;
  isCalculus?: boolean;
  missingConstantOfIntegration?: boolean;
  steps: MathStepAuditDto[];
}

export interface NormalizedStudentEvidenceDto {
  studentResponseRaw: string;
  extractedClaims: ExtractedClaimDto[];
  mathProcedure?: MathProcedureAuditDto;
  criteriaAlignment: Array<{
    criterionId: string;
    criterionName: string;
    status: CriterionAlignmentStatus;
    rationale: string;
    verbatimQuote: string;
    confidence: number;
  }>;
  detectedMisconceptions: Array<{
    code: string;
    quote: string;
    pedagogicalFeedback: string;
  }>;
}

export interface FullEvaluationAuditTrailDto {
  evaluationId: string;
  timestamp: number;
  studentId: string;
  workshopId: string;
  phaseIndex: number;
  rawResponse: string;
  ragContext: {
    sourceIds: string[];
    retrievedChunks: Array<{ id: string; title: string; score: number }>;
  };
  semanticNormalization: NormalizedStudentEvidenceDto;
  deterministicVerification: {
    quotesAllValid: boolean;
    mathAudit?: MathProcedureAuditDto;
    discrepanciesFound: string[];
  };
  rubricResult: {
    score: number; // 0.0 a 5.0
    scale: '0.0 - 5.0';
    weightsApplied: Record<string, number>;
    rigorLevel: 'FORMATIVE' | 'STANDARD' | 'RIGOROUS';
  };
  decision: 'AUTO_PUBLISHED' | 'CLARIFICATION_REQUESTED' | 'ESCALATED_TO_TEACHER';
  decisionReason: string;
}

export interface UnresolvedGapDto {
  phaseIndex: number;
  phaseName: string;
  conceptKey: string;
  studentFinalAttempt: string;
  hintsUsedCount: number;
  detectedMisconceptions?: string[];
  recommendedRemedialAction: string;
}

export interface WorkshopCompletionDiagnosticDto {
  workshopId: string;
  workshopTitle: string;
  studentId: string;
  completedAt: number;
  totalHintsUsed: number;
  proportionalScoreSuggested: number;
  unresolvedGaps: UnresolvedGapDto[];
  teacherReviewRequired: boolean;
  status: 'FULL_MASTERY' | 'COMPLETED_WITH_HINTS' | 'NEEDS_REINFORCEMENT';
}
