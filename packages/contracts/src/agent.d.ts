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
    agentType: AgentType;
    taskType: string;
    policyVersion: string;
    contextReferences: string[];
    input: TInput;
    constraints: {
        language: 'es' | 'en';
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
    };
    usage: ModelUsageDto;
    error?: string;
}
export interface TutorTurnResult {
    agent: 'TutorAgent';
    tutorMessage: string;
    interventionType: 'socratic_question' | 'gradual_hint' | 'scaffold_explain' | 'confirm_independent' | 'confirm_assisted' | 'redirect_scope';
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
export interface CriterionEvaluationResult {
    criterionId: string;
    criterionName: string;
    weight: number;
    level: number;
    independenceMode: 'INDEPENDENT' | 'ASSISTED';
    rationale: string;
    evidenceQuotes: string[];
    score: number;
}
export interface EvaluationProposal {
    agent: 'EvaluatorAgent';
    evalMode: 'Automática' | 'Manual' | 'Híbrida';
    independenceMode: 'INDEPENDENT' | 'ASSISTED';
    level: number;
    confidence: number;
    criterionResults: CriterionEvaluationResult[];
    suggestedScore: number;
    scale: string;
    rationale: string;
    suggestedFeedback: string;
    reviewRequired: boolean;
}
//# sourceMappingURL=agent.d.ts.map
