import {graphCase} from '@plataforma/contracts';
import crypto from 'node:crypto';
import type pg from 'pg';
import { resolveEffectiveResponsePolicy, resolveWorkshopLanguage, workshopLanguageInstruction, workshopMessage, type AgentRequest, type AgentResponse, type MathVerificationPolicy, type MathVerificationSpec, type RubricCriterionConfigDto, type WorkshopLanguage } from '@plataforma/contracts';
import { EvaluationService, resolveKnowledgeMode, buildKnowledgeGovernanceClause } from '@plataforma/agents';
import { RagService, type RagRetrieveInput, type RagRetrieveResult } from './rag.js';
import { TutorRuntimeError } from './tutor-runtime.js';
import { verifyItemAssessment } from './workshop-item-assessment.js';
import { isAmbiguousMathAudit, resolveMathVerificationForAnswer, verifyMathAnswer, type MathVerificationPorts } from './math-verification.service.js';
import type { PriorItemLearningContext } from './workshop-learning-context.js';
import type { AnswerDiagnosis, ItemAssessmentSpec } from '@plataforma/contracts';

export interface WorkshopAnswerVerificationInput {
  pool: pg.Pool;
  tenantId: string; userId: string; sessionId: string; subjectId: string;
  workshopId: string; versionNumber: number; title: string;
  config: any;
  item: { id?: string; question: string; expectedSolution?: string; mathVerification?: MathVerificationSpec; mathVerificationPolicy?: MathVerificationPolicy;
    assessmentSpec?:ItemAssessmentSpec;scenario?:string;learningPurpose?:string;cognitiveOperation?:string;expectedEvidence?:string;
    semanticVerificationRequired?: boolean; curriculum?: { criterionIds?: string[] } };
  studentMessage: string;
  hintsUsed: number;
  attempts: number;
  previousResponses?:string[];
  previousDiagnosis?:AnswerDiagnosis;
  deliveredHelps?:string[];
  deliveredHintIds?:string[];
  previousAssessments?:Array<{cycleIndex:number;verification:any}>;
  helpTargets?:Array<{cycleIndex:number;helpLevel:number;componentIds?:string[]}>;
  phaseContext?:{name:string;learningGoal?:string;difficultyBand?:string};
  priorItemContext?:PriorItemLearningContext[];
  usageContext?: AgentRequest['usageContext'];
}
export interface WorkshopAnswerVerification {
  status: 'CORRECT' | 'PARTIAL' | 'INCORRECT' | 'NEEDS_CLARIFICATION' | 'REVIEW_REQUIRED';
  diagnosis?:AnswerDiagnosis;
  reasons: string[];
  confidence: number;
  verification: Record<string, unknown>;
  feedback: string;
  generatedBy: 'deterministic' | 'llm' | 'teacher_required' | 'knowledge_guard';
}
export interface WorkshopAnswerVerifierPorts {
  retrieve?(input: RagRetrieveInput): Promise<RagRetrieveResult>;
  dispatch?(request: AgentRequest): Promise<AgentResponse>;
  onTrace?:MathVerificationPorts['onTrace'];
}

function result(status: WorkshopAnswerVerification['status'], reasons: string[], confidence: number,
  generatedBy: WorkshopAnswerVerification['generatedBy'], verification: Record<string, unknown> = {},language:WorkshopLanguage='es'): WorkshopAnswerVerification {
  return { status, reasons, confidence, generatedBy, verification,
    // Never expose expected solutions or model rationales through learner feedback.
    feedback: status === 'CORRECT' ? workshopMessage(language,'genericCorrect')
      : status === 'INCORRECT' ? workshopMessage(language,'genericIncorrect')
        : workshopMessage(language,'genericReview') };
}

function hasExplicitMathComponentRoles(spec:NonNullable<WorkshopAnswerVerificationInput['item']['assessmentSpec']>):boolean {
  return spec.version===4&&spec.componentScoring.components.length>0
    &&spec.componentScoring.components.every(component=>Boolean(component.mathRole))
    &&spec.componentScoring.components.some(component=>component.mathRole==='RESULT');
}

function applyMathComponentGate(assessed:WorkshopAnswerVerification, mathVerification:NonNullable<Awaited<ReturnType<typeof verifyMathAnswer>>['result']>,
  mathNormalization:Awaited<ReturnType<typeof verifyMathAnswer>>['audit']|undefined, spec:NonNullable<WorkshopAnswerVerificationInput['item']['assessmentSpec']>, language:WorkshopLanguage):WorkshopAnswerVerification {
  if(spec.version!==4||!assessed.diagnosis)return {...assessed,verification:{...assessed.verification,mathVerification,mathNormalization}};
  const resultComponents=spec.componentScoring.components.filter(component=>component.mathRole==='RESULT');
  const resultIds=new Set(resultComponents.map(component=>component.id));
  const componentLevels=(assessed.diagnosis.componentLevels||[]).map(level=>{
    if(!resultIds.has(level.componentId))return level;
    const component=resultComponents.find(entry=>entry.id===level.componentId)!;
    const none=component.levels.find(entry=>entry.achievementBps===0)!;
    return {...level,levelId:none.id,achievementBps:0};
  });
  const hasIndependentEvidence=spec.componentScoring.components.some(component=>component.mathRole!=='RESULT'
    &&componentLevels.some(level=>level.componentId===component.id&&level.achievementBps>0));
  const status:AnswerDiagnosis['status']=assessed.status==='REVIEW_REQUIRED'||assessed.status==='NEEDS_CLARIFICATION'?assessed.status:
    hasIndependentEvidence?'PARTIAL':'INCORRECT';
  const feedback=status==='PARTIAL'
    ?workshopMessage(language,'mathResultPartial')
    :status==='INCORRECT'?workshopMessage(language,'genericIncorrect'):assessed.feedback;
  // Do not present a mathematically rejected result as a satisfied requirement.
  const blocked=new Set(resultComponents.flatMap(component=>component.requirementIds));
  const requirements=assessed.diagnosis.requirements.map(r=>blocked.has(r.id)&&r.status==='MET'
    ?{...r,status:'MISCONCEPTION' as const,gap:'IDEA' as const}:r);
  const diagnosis={...assessed.diagnosis,status,feedback,componentLevels,requirements,
    satisfiedRequirementIds:requirements.filter(r=>r.status==='MET').map(r=>r.id),
    misconceptionRequirementIds:requirements.filter(r=>r.status==='MISCONCEPTION').map(r=>r.id)};
  const mathComponentGate={version:1,outcome:'RESULT_COMPONENT_BLOCKED',blockedComponentIds:[...resultIds],
    retainedComponentIds:spec.componentScoring.components.filter(component=>component.mathRole!=='RESULT').map(component=>component.id)};
  return {...assessed,status,feedback,reasons:[...new Set([...mathVerification.reasons,'MATH_RESULT_COMPONENT_BLOCKED',...assessed.reasons])],diagnosis,
    verification:{...assessed.verification,mathVerification,mathNormalization,mathComponentGate,diagnosis}};
}

/** Verifies one immutable item. No persistence, counters, tutor call or grade calculation. */
export async function verifyWorkshopAnswer(input: WorkshopAnswerVerificationInput, ports: WorkshopAnswerVerifierPorts = {}): Promise<WorkshopAnswerVerification> {
  const { item, config = {} } = input;
  const language=resolveWorkshopLanguage(config.language??config.lang);
  const decide=(status:WorkshopAnswerVerification['status'],reasons:string[],confidence:number,generatedBy:WorkshopAnswerVerification['generatedBy'],verification:Record<string,unknown>={})=>
    result(status,reasons,confidence,generatedBy,verification,language);
  const componentSpec=item.assessmentSpec?.version===4?item.assessmentSpec:undefined;
  const {resolution:mathResolution,traceRun} = await resolveMathVerificationForAnswer({studentResponse:input.studentMessage,
    policy:item.mathVerificationPolicy,policyInput:item.mathVerificationPolicy,specInput:item.mathVerification,expectedSolution:item.expectedSolution,
    tenantId:input.tenantId,userId:input.userId,sessionId:input.sessionId,itemId:String(item.id||'item'),workshopId:input.workshopId,
    versionNumber:input.versionNumber,attemptNumber:input.attempts,referenceInput:item.mathVerification??item.expectedSolution??null},ports);
  if (mathResolution.capability === 'UNSUPPORTED_REFERENCE' && mathResolution.spec) {
    return decide('REVIEW_REQUIRED',mathResolution.reasons,0,'teacher_required',{
      kind:'MATHEMATICAL',capability:mathResolution.capability,source:mathResolution.source
    });
  }
  if (mathResolution.requiresReview) return decide('REVIEW_REQUIRED',mathResolution.reasons,0,'teacher_required',{
    kind:'MATHEMATICAL',capability:mathResolution.capability,source:mathResolution.source
  });
  const mathSpec = mathResolution.spec;
  let mathVerification:Awaited<ReturnType<typeof verifyMathAnswer>>['result']|undefined;
  let mathNormalization:Awaited<ReturnType<typeof verifyMathAnswer>>['audit']|undefined;
  let mathVerificationResponse:string|undefined;
  if(mathSpec&&mathResolution.verificationMode==='DETERMINISTIC') {
    const checked=await verifyMathAnswer({studentResponse:input.studentMessage,resolution:mathResolution,policy:item.mathVerificationPolicy,
      tenantId:input.tenantId,userId:input.userId,sessionId:input.sessionId,itemId:String(item.id||'item'),workshopId:input.workshopId,
      versionNumber:input.versionNumber,attemptNumber:input.attempts,usageContext:input.usageContext,traceRun},ports);
    mathVerification=checked.result;mathNormalization=checked.audit;mathVerificationResponse=checked.verificationResponse;
  }
  if(mathVerification?.status==='UNVERIFIABLE'&&mathNormalization&&isAmbiguousMathAudit(mathNormalization))
    return {...decide('NEEDS_CLARIFICATION',['MATH_NOTATION_AMBIGUOUS',...mathNormalization.reasons],0,'llm',
      {kind:'MATHEMATICAL',mathVerification,mathNormalization}),
      feedback:workshopMessage(language,'mathNotationClarification')};
  const componentMathReview=Boolean(componentSpec&&config.responsePolicy?.version===2&&item.semanticVerificationRequired===true
    &&mathVerification?.status==='INCONSISTENT'&&hasExplicitMathComponentRoles(componentSpec));
  if(componentSpec&&mathVerification&&item.semanticVerificationRequired!==true)
    return decide('REVIEW_REQUIRED',['COMPONENTS_REQUIRE_SEMANTIC_VERIFICATION'],0,'teacher_required',{kind:'MATHEMATICAL',mathVerification,mathNormalization});
  if (mathVerification && (mathVerification.status !== 'VERIFIED' || item.semanticVerificationRequired !== true) && !componentMathReview) {
    const verified = mathVerification;
    return decide(verified.status === 'VERIFIED' ? 'CORRECT' : verified.status === 'INCONSISTENT' ? 'INCORRECT' : 'REVIEW_REQUIRED',
      verified.reasons, verified.status === 'UNVERIFIABLE' ? 0 : 100, 'deterministic', { kind: 'MATHEMATICAL', mathVerification:verified, mathNormalization });
  }
  const effectiveResponsePolicy=resolveEffectiveResponsePolicy(config,item);
  if(effectiveResponsePolicy) {
    const assessed=await verifyItemAssessment({...input,config:{...config,responsePolicy:effectiveResponsePolicy.policy}},ports);
    if(componentMathReview&&mathVerification&&componentSpec)
      return applyMathComponentGate(assessed,mathVerification,mathNormalization,componentSpec,language);
    return mathVerification?{...assessed,verification:{...assessed.verification,mathVerification,mathNormalization}}:assessed;
  }
  const institutionalPolicy = config.assessmentPolicySnapshot?.policy;
  if (config.evalMode === 'Manual' || (config.evalMode === 'Automática' && institutionalPolicy?.allowAutomaticEvaluation === false)) {
    return decide('REVIEW_REQUIRED', ['MANUAL_EVALUATION_REQUIRED'], 0, 'teacher_required', { kind: 'MANUAL', mathVerification,mathNormalization });
  }

  const rubric: RubricCriterionConfigDto[] = config.rubricCriteria || config.rubric?.criteria || [];
  const criterionIds = item.curriculum?.criterionIds;
  if (!Array.isArray(rubric) || !Array.isArray(criterionIds) || !criterionIds.length
    || criterionIds.some(id => typeof id !== 'string' || !id.trim()) || new Set(criterionIds).size !== criterionIds.length
    || new Set(rubric.map(criterion => criterion.id)).size !== rubric.length
    || criterionIds.some(id => !rubric.some(criterion => criterion.id === id))) {
    return decide('REVIEW_REQUIRED', ['ITEM_RUBRIC_INVALID'], 0, 'teacher_required', { kind: 'SEMANTIC', mathVerification,mathNormalization });
  }
  const criteria = criterionIds.map(id => rubric.find(criterion => criterion.id === id)!);
  const minConfidence = Math.max(config.minConfidence ?? 75, institutionalPolicy?.minConfidence ?? 0);
  if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 100) {
    return decide('REVIEW_REQUIRED', ['EVALUATION_POLICY_INVALID'], 0, 'teacher_required', { kind: 'SEMANTIC', mathVerification,mathNormalization });
  }
  const sources = Array.isArray(config.knowledgeSourceIds) ? config.knowledgeSourceIds : [];
  const mode = resolveKnowledgeMode(config.knowledgeMode, sources.length > 0);
  let rag: RagRetrieveResult | null = null;
  if (mode !== 'AI_ONLY') {
    try {
      const retrieve = ports.retrieve || ((request: RagRetrieveInput) => new RagService(input.pool).retrieve(request));
      rag = await retrieve({ tenantId: input.tenantId,sessionKey:input.sessionId,actorId:input.userId,purpose:'EVALUATION',
        workshopVersion: { workshopId: input.workshopId, versionNumber: input.versionNumber, subjectId: input.subjectId, config },
        query: `${item.question.slice(0,1200)} ${input.studentMessage.slice(0,600)}`.trim(), k: 3 });
    } catch {
      throw new TutorRuntimeError('EVALUATION_CONTEXT_UNAVAILABLE', workshopMessage(language,'evaluationContextUnavailable'), 503);
    }
  }
  if (mode === 'STRICT_DOCS' && (!rag || rag.isBlockedByStrictDocs || !rag.retrieved.length)) {
    return decide('REVIEW_REQUIRED', ['DOCUMENT_CONTEXT_MISSING'], 0, 'knowledge_guard', { kind: 'SEMANTIC', mathVerification });
  }
  const retrieved = rag?.retrieved || [];
  // Corpus text belongs only in the forensic user prompt; the system policy has IDs/titles.
  const governance = buildKnowledgeGovernanceClause(mode,retrieved.map(chunk =>
    `ID ${chunk.sourceId}: ${chunk.sourceTitle}. El texto autorizado está en el contexto documental de la evidencia.`));
  let providerFailure: TutorRuntimeError | undefined;
  let modelCalled = false;
  let forensicAudit:Record<string,unknown>|undefined;
  const service = new EvaluationService({ complete: async params => {
    try {
      modelCalled = true;
      const dispatch = ports.dispatch || (async (request: AgentRequest) => (await import('../services/ai-runtime.js')).AiRuntime.dispatch(request));
      const response = await dispatch({
        requestId: `verification_${crypto.randomUUID()}`, correlationId: `verification_${input.sessionId}_${item.id || 'item'}`,
        tenantId: input.tenantId, userId: input.userId, sessionId: input.sessionId,
        agentType: 'EvaluatorAgent', taskType: 'normalize_evidence', policyVersion: 'workshop-answer-verifier-1',
        usageContext: {...input.usageContext,stage:'semantic_evaluation'},
        contextReferences: retrieved.map(chunk => chunk.id),
        input: { systemPrompt: `${governance}\n${params.systemPrompt}\n${workshopLanguageInstruction(language)}`, prompt: params.userPrompt },
        constraints: { language, maxOutputTokens: params.maxTokens, temperature: 0, requireLiveProvider: true }
      });
      if (response.status !== 'COMPLETED' || ['mock', 'mock-provider'].includes(response.modelMetadata?.provider)) {
        throw new Error('Provider unavailable');
      }
      const metadata = response.modelMetadata;
      const usage = response.usage;
      const hash = (text:string) => crypto.createHash('sha256').update(text).digest('hex');
      forensicAudit = {
        engineVersion:'workshop-answer-verifier-1',normalizerVersion:'forensic-normalizer-1',
        model:typeof metadata?.model==='string'?metadata.model:undefined,
        provider:typeof metadata?.provider==='string'?metadata.provider:undefined,
        promptVersion:typeof metadata?.promptVersion==='string'?metadata.promptVersion:undefined,
        usage:usage ? Object.fromEntries(['inputTokens','outputTokens','cachedTokens','latencyMs','estimatedCostUsd']
          .filter(key=>Number.isFinite((usage as any)[key])&&(usage as any)[key]>=0).map(key=>[key,(usage as any)[key]])) : undefined,
        systemPromptHash:hash(`${governance}\n${params.systemPrompt}`),userPromptHash:hash(params.userPrompt),
        // Private persistence only. publicItemResult intentionally has no verification field.
        chunks:retrieved.map(chunk=>({id:chunk.id,sourceId:chunk.sourceId,sourceTitle:chunk.sourceTitle,
          title:chunk.title,content:chunk.content,contentHash:hash(chunk.content)}))
      };
      // Completed malformed content is a reviewable extraction failure, not a wrong answer.
      return { text: typeof response.output?.reply === 'string' ? response.output.reply : JSON.stringify(response.output?.reply ?? null) };
    } catch {
      providerFailure = new TutorRuntimeError('AI_UNAVAILABLE', workshopMessage(language,'evaluationTryAgain'), 503);
      throw providerFailure;
    }
  } });
  const evaluated = await service.evaluate({ workshopTitle: input.title, phaseName: `Ítem ${item.id || ''}`,
    question: item.question, scenario:graphCase(config,item,'EVALUATION'),priorItemContext:input.priorItemContext, studentResponse: input.studentMessage, expectedSolution: item.expectedSolution || '',
    mathVerification: mathSpec,
    mathVerificationPrecomputed:mathVerification&&mathNormalization?{verificationResponse:mathVerificationResponse!,originalResponseHash:mathNormalization.originalHash,
      verificationResponseHash:mathNormalization.candidateHash,specHash:mathNormalization.referenceHash,result:mathVerification}:undefined,
    mathVerificationMode: mathResolution.verificationMode,
    rubricCriteria: criteria, rigorLevel: config.rigorLevel, verificationOnly: true,
    evidenceContext: { hintsUsed: input.hintsUsed, attempts: input.attempts, isIndependent: input.hintsUsed === 0 && input.attempts === 1 },
    assignmentEvalMode: config.evalMode === 'Automática' ? 'Automática' : 'Híbrida', tenantAutoAllowed: false,
    minConfidence, ragContextChunks: retrieved });
  // EvaluationService contains provider failures for legacy grading. The turn
  // boundary needs a reversible 503 so it can avoid persisting an opportunity.
  if (providerFailure) throw providerFailure;
  const generatedBy = modelCalled ? 'llm' : 'deterministic';
  const blockingReasons = evaluated.reasons.filter(reason => reason !== 'POLICY_REQUIRES_REVIEW');
  const normalized = evaluated.normalizedEvidence;
  const verification = { kind: 'SEMANTIC', policyVersion: evaluated.policyVersion,
    decision: evaluated.decision, reasons: evaluated.reasons, confidence: evaluated.confidence,
    // Retain verified evidence without model prose that could reveal a reference answer.
    normalizedEvidence: normalized ? {
      studentResponseRaw: normalized.studentResponseRaw,
      criteriaAlignment: normalized.criteriaAlignment.map(({ criterionId, status, verbatimQuote, confidence }) => ({ criterionId, status, verbatimQuote, confidence })),
      extractedClaims: normalized.extractedClaims.map(({ claimId, verbatimQuote, isGroundedInText }) => ({ claimId, verbatimQuote, isGroundedInText })),
      detectedMisconceptions: normalized.detectedMisconceptions.map(({ code, quote }) => ({ code, quote }))
    } : undefined,
    mathVerification, mathNormalization, auditTrail: evaluated.auditTrail,forensicAudit };
  if (blockingReasons.length || !normalized || evaluated.auditTrail.groundedQuoteRatio !== 1) {
    return decide('REVIEW_REQUIRED', blockingReasons.length ? blockingReasons : ['EVIDENCE_NOT_VERIFIED'], evaluated.confidence, generatedBy, verification);
  }
  if (evaluated.confidence < minConfidence) {
    return decide('REVIEW_REQUIRED', ['LOW_CONFIDENCE'], evaluated.confidence, generatedBy, verification);
  }
  const correct = normalized.criteriaAlignment.every(criterion => criterion.status === 'MET');
  return decide(correct ? 'CORRECT' : 'INCORRECT', correct ? ['CRITERIA_MET'] : ['CRITERIA_NOT_MET'], evaluated.confidence, generatedBy, verification);
}
