/**
 * Contratos de Comunicación de Agentes Especializados de IA
 */

export type AgentType = 'AuthoringAgent' | 'TutorAgent' | 'EvaluatorAgent' | 'LearningInsightAgent' | 'PlatformAdminAgent';

export interface ModelUsageDto {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
}

export interface AgentRequest<TInput = Record<string, unknown>> {
  requestId: string;
  correlationId: string;
  tenantId: string;
  userId?: string;
  sessionId?: string;
  agentType: AgentType;
  taskType: string;
  usageContext?: {
    workflowId?: string;
    workflowType?: string;
    stage?: string;
    /** Opaque ID of a previously accepted student interaction, when applicable. */
    interactionId?: string;
    /** Contractual period resolved at interaction acceptance; absent if no period applied. */
    licensePeriodId?: string;
    usageSource?: 'PROVIDER_REPORTED' | 'FIXTURE' | 'ESTIMATED';
  };
  policyVersion: string;
  contextReferences: string[];
  input: TInput;
  constraints: {
    language: 'es' | 'en' | 'fr' | 'pt';
    maxOutputTokens: number;
    promptCacheEligible?: boolean;
    piiRedacted?: boolean;
    [key: string]: unknown;
  };
}

export interface AgentResponse<TOutput = Record<string, unknown>> {
  requestId: string;
  correlationId: string;
  agentType: AgentType;
  status: 'COMPLETED' | 'FAILED' | 'RETRY_REQUIRED';
  output: TOutput;
  observations: string[];
  confidence?: number;
  evidenceReferences?: string[];
  modelMetadata: {
    provider: string;
    model: string;
    promptVersion: string;
    finishReason?:string;
    effectiveMaxOutputTokens?:number;
    usageSource?: 'PROVIDER_REPORTED' | 'FIXTURE' | 'ESTIMATED';
  };
  usage: ModelUsageDto;
  error?: string;
}

/* Salida especializada de TutorAgent */
export interface TutorTurnResult {
  agent: 'TutorAgent';
  tutorMessage: string;
  interventionType:
    | 'socratic_question'
    | 'gradual_hint'
    | 'scaffold_explain'
    | 'confirm_independent'
    | 'confirm_assisted'
    | 'redirect_scope';
  nextAction: 'wait_student_reply' | 'advance_phase' | 'escalate_teacher';
  observations: string[];
  evidenceCandidate?: {
    competencyId: string;
    activityPhase: string;
    studentMessage: string;
    errorObserved?: string;
    hintsUsed: number;
    attempts: number;
    isIndependent: boolean;
  };
}

/* Salida especializada de EvaluatorAgent */
export interface CriterionEvaluationResult {
  criterionId: string;
  criterionName: string;
  weight: number;
  level: number; // 0..3
  independenceMode: 'INDEPENDENT' | 'ASSISTED';
  rationale: string;
  evidenceQuotes: string[];
  score: number; // calculado por RubricEngine en escala institucional (ej. 0.0-5.0)
}

export interface EvaluationProposal {
  agent: 'EvaluatorAgent';
  evalMode: 'Automática' | 'Manual' | 'Híbrida';
  independenceMode: 'INDEPENDENT' | 'ASSISTED';
  level: number;
  confidence: number;
  criterionResults: CriterionEvaluationResult[];
  suggestedScore: number; // Ej. 4.8 / 5.0
  scale: string; // '0.0 - 5.0'
  rationale: string;
  suggestedFeedback: string;
  reviewRequired: boolean;
}
