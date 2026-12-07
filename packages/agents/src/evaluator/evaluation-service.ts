import {
  QuoteVerifier,
  EvaluationPolicy,
  EVALUATION_POLICY_VERSION,
  RubricEngine,
  MathEvaluatorEngine,
  type MathVerificationResult,
  type PolicyDecision,
  type PolicyReason
} from '@plataforma/domain';
import {
  EvaluatorNormalizer,
  MAX_EVALUATION_RESPONSE_CHARS,
  type EvaluatorExtractionPromptInput
} from './evaluator-normalizer.js';
import type {
  EvaluationProposal,
  NormalizedStudentEvidenceDto,
  RubricCriterionConfigDto,
  MathVerificationSpec
} from '@plataforma/contracts';
import crypto from 'node:crypto';

export interface PrecomputedMathCheck {
  verificationResponse:string;originalResponseHash:string;verificationResponseHash:string;specHash:string;result:MathVerificationResult;
}
const canonicalMathJson=(value:any):string=>Array.isArray(value)?`[${value.map(canonicalMathJson).join(',')}]`
  :value&&typeof value==='object'?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonicalMathJson(value[key])}`).join(',')}}`:JSON.stringify(value);

export interface LlmCompletionParams {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  temperature?: number;
}

export interface LlmPort {
  complete(params: LlmCompletionParams): Promise<{ text: string }>;
}

export interface ClockPort {
  now(): number;
}

export interface EvaluationServiceInput {
  workshopTitle: string;
  phaseName: string;
  question: string;
  /** Public case narrative used to interpret equivalent, contextually grounded answers. */
  scenario?: string;
  /** Earlier answers from the same learner, only for referential context; never evidence for this answer. */
  priorItemContext?: Array<{phase:number;question:string;response:string;source?:string}>;
  studentResponse: string;
  expectedSolution: string;
  mathVerification?: MathVerificationSpec;
  /** Explicit resolved policy; omitted keeps the standalone legacy inference path. */
  mathVerificationMode?: 'NONE' | 'DETERMINISTIC';
  /** Resolver found a reference/policy that must be reviewed before judging. */
  mathVerificationReviewReason?: string;
  /** Exact mathematical item references in a complete session's evidence bundle. */
  mathEvidence?: Array<{ studentResponse: string; spec: MathVerificationSpec; precomputed?:PrecomputedMathCheck }>;
  /** Internal only: accepted after all response/spec hashes match. Never populated from a learner request. */
  mathVerificationPrecomputed?:PrecomputedMathCheck;
  evidenceContext?: { hintsUsed: number; attempts: number; isIndependent: boolean };
  effortTolerancePercent?: number;
  /** Item correctness only: retain forensic audit and policy, never compute a legacy grade. */
  verificationOnly?: boolean;
  rubricCriteria: RubricCriterionConfigDto[];
  rigorLevel?: 'FORMATIVE' | 'STANDARD' | 'RIGOROUS';
  assignmentEvalMode: 'Manual' | 'Híbrida' | 'Automática';
  tenantAutoAllowed: boolean;
  minConfidence: number;
  ragContextChunks?: Array<{ id: string; sourceTitle?: string; title?: string; content: string }>;
}

export interface EvaluationServiceResult {
  decision: PolicyDecision;
  reasons: Array<PolicyReason | 'MATH_UNVERIFIABLE' | 'EVIDENCE_TOO_LONG'>;
  confidence: number;
  policyVersion: string;
  normalizedEvidence?: NormalizedStudentEvidenceDto;
  proposal?: EvaluationProposal;
  auditTrail: {
    injectionDetected: boolean;
    isOffTopic: boolean;
    groundedQuoteRatio: number;
    mathAuditConsistent: boolean | null;
    mathVerification?: MathVerificationResult;
    /** In the same order as input.mathEvidence; no item may be silently skipped. */
    mathEvidenceResults?: MathVerificationResult[];
    evidenceContextStatus?: 'VERIFIED' | 'MISSING' | 'CONFLICT';
    mathVerificationReviewReason?: string;
    durationMs: number;
  };
}

export class EvaluationService {
  private llmPort: LlmPort;
  private clockPort: ClockPort;

  constructor(llmPort: LlmPort, clockPort: ClockPort = { now: () => Date.now() }) {
    this.llmPort = llmPort;
    this.clockPort = clockPort;
  }

  /**
   * Orquesta la evaluación determinista y semántica de extremo a extremo.
   */
  async evaluate(input: EvaluationServiceInput): Promise<EvaluationServiceResult> {
    const startTime = this.clockPort.now();
    const rawStudent = String(input.studentResponse || '').trim();
    const rubricCriteria = input.rubricCriteria || [];
    const rubricIds = rubricCriteria.map(c => c.id);
    const context = input.evidenceContext;
    const contextValid = !!context && Number.isInteger(context.hintsUsed) && context.hintsUsed >= 0
      && Number.isInteger(context.attempts) && context.attempts >= 1 && typeof context.isIndependent === 'boolean';
    const contextConflict = contextValid && context!.isIndependent && (context!.hintsUsed > 0 || context!.attempts > 1);
    const evidenceContextStatus = !contextValid ? 'MISSING' : contextConflict ? 'CONFLICT' : 'VERIFIED';
    const independenceMode = contextValid && !contextConflict && context!.isIndependent ? 'INDEPENDENT' : 'ASSISTED';
    const autoAllowed = input.tenantAutoAllowed && evidenceContextStatus === 'VERIFIED';

    if (rawStudent.length > MAX_EVALUATION_RESPONSE_CHARS) {
      return {
        decision: 'ESCALATED_TO_TEACHER', reasons: ['EVIDENCE_TOO_LONG'], confidence: 0,
        policyVersion: EVALUATION_POLICY_VERSION,
        auditTrail: {
          injectionDetected: false, isOffTopic: false, groundedQuoteRatio: 0,
          mathAuditConsistent: null, evidenceContextStatus,
          durationMs: this.clockPort.now() - startTime
        }
      };
    }

    if (input.mathVerificationReviewReason) {
      return {
        decision: 'ESCALATED_TO_TEACHER', reasons: ['MATH_UNVERIFIABLE'], confidence: 0,
        policyVersion: EVALUATION_POLICY_VERSION,
        auditTrail: {
          injectionDetected: false, isOffTopic: false, groundedQuoteRatio: 0,
          mathAuditConsistent: null, evidenceContextStatus,
          mathVerificationReviewReason: input.mathVerificationReviewReason,
          durationMs: this.clockPort.now() - startTime
        }
      };
    }

    // 1. Detección de inyección de prompt
    const injectionDetected = EvaluatorNormalizer.detectInjection(rawStudent);

    // Lexical overlap is not a relevance test: paraphrases and short answers may
    // be valid. Let the evaluator interpret them against the case and rubric.
    const isOffTopic = false;

    // Empty answers and prompt-injection attempts are the only early exits here.
    if (!rawStudent || injectionDetected) {
      const decisionResult = EvaluationPolicy.decide({
        extraction: 'OK',
        rubricCriteriaIds: rubricIds,
        alignedCriteriaIds: [],
        groundedQuoteRatio: 0,
        injectionSuspected: injectionDetected,
        offTopic: isOffTopic,
        tenantAutoAllowed: autoAllowed,
        assignmentEvalMode: input.assignmentEvalMode,
        minConfidence: input.minConfidence,
        studentResponseRaw: rawStudent
      });

      return {
        decision: decisionResult.decision,
        reasons: decisionResult.reasons,
        confidence: 0,
        policyVersion: decisionResult.policyVersion,
        auditTrail: {
          injectionDetected,
          isOffTopic,
          groundedQuoteRatio: 0,
          mathAuditConsistent: null,
          evidenceContextStatus,
          durationMs: this.clockPort.now() - startTime
        }
      };
    }

    // 3. Generación del prompt forense seguro (T023 con fence aleatorio)
    const promptInput: EvaluatorExtractionPromptInput = {
      workshopTitle: input.workshopTitle,
      phaseName: input.phaseName,
      question: input.question,
      scenario: input.scenario||'',
      priorItemContext: input.priorItemContext||[],
      expectedSolution: input.expectedSolution,
      ragContextChunks: input.ragContextChunks || [],
      rubricCriteria: rubricCriteria.map(c => ({
        id: c.id,
        name: c.name,
        weight: c.weight,
        desc: c.description || (c as any).desc || ''
      })),
      studentResponse: rawStudent,
      rigorLevel: input.rigorLevel
    };

    const forensicPrompt = EvaluatorNormalizer.buildForensicExtractionPrompt(promptInput);

    // 4. Llamada al LLM con temperatura 0
    let llmOutputText = '';
    try {
      const llmResponse = await this.llmPort.complete({
        systemPrompt: 'Eres un transcriptor forense de evidencias pedagógicas estricto e imparcial.',
        userPrompt: forensicPrompt,
        maxTokens: 1200,
        temperature: 0.0
      });
      llmOutputText = llmResponse.text;
    } catch (llmErr) {
      // Error del proveedor => Escalado obligatorio a docente, nunca inventar nota ni simular
      const decisionResult = EvaluationPolicy.decide({
        extraction: 'FAILED',
        rubricCriteriaIds: rubricIds,
        alignedCriteriaIds: [],
        groundedQuoteRatio: 0,
        tenantAutoAllowed: autoAllowed,
        assignmentEvalMode: input.assignmentEvalMode,
        minConfidence: input.minConfidence,
        studentResponseRaw: rawStudent
      });

      return {
        decision: 'ESCALATED_TO_TEACHER',
        reasons: ['EXTRACTION_FAILED'],
        confidence: 0,
        policyVersion: decisionResult.policyVersion,
        auditTrail: {
          injectionDetected,
          isOffTopic,
          groundedQuoteRatio: 0,
          mathAuditConsistent: null,
          evidenceContextStatus,
          durationMs: this.clockPort.now() - startTime
        }
      };
    }

    // 5. Parseo con contrato Zod y validación de esquema
    const parseResult = EvaluatorNormalizer.parseExtraction(llmOutputText, rubricIds, rawStudent);
    if (!parseResult.ok) {
      const decisionResult = EvaluationPolicy.decide({
        extraction: parseResult.reason === 'NO_JSON' ? 'FAILED' : 'SCHEMA_INVALID',
        rubricCriteriaIds: rubricIds,
        alignedCriteriaIds: [],
        groundedQuoteRatio: 0,
        tenantAutoAllowed: autoAllowed,
        assignmentEvalMode: input.assignmentEvalMode,
        minConfidence: input.minConfidence,
        studentResponseRaw: rawStudent
      });

      return {
        decision: decisionResult.decision,
        reasons: decisionResult.reasons,
        confidence: 0,
        policyVersion: decisionResult.policyVersion,
        auditTrail: {
          injectionDetected,
          isOffTopic,
          groundedQuoteRatio: 0,
          mathAuditConsistent: null,
          evidenceContextStatus,
          durationMs: this.clockPort.now() - startTime
        }
      };
    }

    const normalizedEvidence = parseResult.data;

    const mathEvidence = input.mathVerificationMode === 'NONE' ? [] : (input.mathEvidence || []);
    const mathSpec = input.mathVerificationMode === 'NONE' ? undefined
      : input.mathVerification || (input.mathVerificationMode === 'DETERMINISTIC' ? undefined
        : !mathEvidence.length ? MathEvaluatorEngine.inferVerificationSpec(input.expectedSolution) : undefined);
    const quoteOptions = { allowShortNumeric: !!mathSpec };
    const auditAttributedQuote = (quote: string) => {
      const globalMatch = QuoteVerifier.verifyQuote(quote, rawStudent, quoteOptions);
      if (globalMatch.isGrounded || QuoteVerifier.meetsMinimumLength(quote)) return globalMatch;
      // A workshop bundle contains labels and several responses. A short number
      // must equal a whole recorded mathematical response, never a substring of
      // another item, the question or its expected solution. All these recorded
      // items are independently verified below before a proposal is possible.
      for (const item of mathEvidence) {
        const itemMatch = QuoteVerifier.verifyQuote(quote, item.studentResponse, { allowShortNumeric: true });
        if (itemMatch.isGrounded) return itemMatch;
      }
      return globalMatch;
    };

    // 6. Audit every attributed citation, not only those attached to scored
    // criteria. Empty declared claims/misconceptions also fail grounding.
    const quotesToAudit: string[] = [];
    for (const ca of normalizedEvidence.criteriaAlignment) {
      if (ca.status !== 'MISSING' || ca.verbatimQuote.trim()) {
        quotesToAudit.push(ca.verbatimQuote);
      }
    }
    for (const claim of normalizedEvidence.extractedClaims) {
      claim.isGroundedInText = auditAttributedQuote(claim.verbatimQuote).isGrounded;
      quotesToAudit.push(claim.verbatimQuote);
    }
    for (const misconception of normalizedEvidence.detectedMisconceptions) {
      quotesToAudit.push(misconception.quote);
    }

    let groundedQuoteRatio = 1.0;
    if (quotesToAudit.length > 0) {
      groundedQuoteRatio = quotesToAudit.map(auditAttributedQuote).filter(result => result.isGrounded).length / quotesToAudit.length;
    }

    // 7. Use the teacher's immutable specification. Legacy numeric references
    // remain supported, but an unsupported mathematical response never passes
    // merely because the former isPureMath heuristic declined to inspect it.
    let mathConsistent: boolean | null = null;
    const matchesPrecomputed=(candidate:PrecomputedMathCheck|undefined,original:string,spec:MathVerificationSpec):candidate is PrecomputedMathCheck=>{
      if(!candidate||typeof candidate.verificationResponse!=='string'||!candidate.result||!['VERIFIED','INCONSISTENT','UNVERIFIABLE'].includes(candidate.result.status))return false;
      const digest=(value:string)=>crypto.createHash('sha256').update(value).digest('hex');
      return candidate.originalResponseHash===digest(original)
        &&candidate.verificationResponseHash===digest(candidate.verificationResponse)
        &&candidate.specHash===digest(canonicalMathJson(spec))
        &&Array.isArray(candidate.result.reasons)&&Array.isArray(candidate.result.expressions);
    };
    const topPrecomputed=mathSpec&&matchesPrecomputed(input.mathVerificationPrecomputed,String(input.studentResponse||''),mathSpec)
      ?input.mathVerificationPrecomputed:undefined;
    const mathVerification = mathSpec ? topPrecomputed?.result||MathEvaluatorEngine.verifyResponse(rawStudent, mathSpec) : undefined;
    const mathEvidenceResults = mathEvidence.length
      ? mathEvidence.map(item => matchesPrecomputed(item.precomputed,item.studentResponse,item.spec)
        ?item.precomputed.result:MathEvaluatorEngine.verifyResponse(item.studentResponse, item.spec)) : undefined;
    const allMathResults = [...(mathVerification ? [mathVerification] : []), ...(mathEvidenceResults || [])];
    const hasMathInconsistency = allMathResults.some(result => result.status === 'INCONSISTENT');
    const hasUnverifiableMath = allMathResults.some(result => result.status === 'UNVERIFIABLE');
    if (allMathResults.length) mathConsistent = hasMathInconsistency ? false : hasUnverifiableMath ? null : true;

    // 8. Structural presence and pedagogical evidence are separate signals.
    const alignedCriteriaIds = normalizedEvidence.criteriaAlignment
      .map(ca => ca.criterionId);
    const missingEvidenceCriteriaIds = normalizedEvidence.criteriaAlignment
      .filter(ca => ca.status === 'MISSING').map(ca => ca.criterionId);

    const minLlmConfidence = normalizedEvidence.criteriaAlignment.length > 0
      ? Math.min(...normalizedEvidence.criteriaAlignment.map(ca => ca.confidence))
      : 80;

    const policyVerdict = EvaluationPolicy.decide({
      extraction: 'OK',
      rubricCriteriaIds: rubricIds,
      alignedCriteriaIds,
      missingEvidenceCriteriaIds,
      groundedQuoteRatio,
      offTopic: isOffTopic,
      injectionSuspected: injectionDetected,
      mathConsistent,
      llmMinCriterionConfidence: minLlmConfidence,
      tenantAutoAllowed: autoAllowed,
      assignmentEvalMode: input.assignmentEvalMode,
      minConfidence: input.minConfidence,
      studentResponseRaw: rawStudent
    });

    if (hasUnverifiableMath && !hasMathInconsistency) {
      return {
        decision: 'ESCALATED_TO_TEACHER',
        reasons: [...policyVerdict.reasons.filter(reason => reason !== 'POLICY_REQUIRES_REVIEW'), 'MATH_UNVERIFIABLE'],
        confidence: 0,
        policyVersion: policyVerdict.policyVersion,
        normalizedEvidence,
        auditTrail: {
          injectionDetected, isOffTopic, groundedQuoteRatio,
          mathAuditConsistent: null, mathVerification, mathEvidenceResults, evidenceContextStatus,
          durationMs: this.clockPort.now() - startTime
        }
      };
    }

    // 9. Cálculo de notas con RubricEngine (solo si no hay bloqueo de política o anomalía crítica)
    let proposal: EvaluationProposal | undefined;
    if (!input.verificationOnly && (policyVerdict.decision === 'AUTO_PUBLISHED' || policyVerdict.reasons.includes('POLICY_REQUIRES_REVIEW'))) {
      const rubricComputeResult = RubricEngine.compute({
        criteriaConfigs: rubricCriteria,
        rawCriterionResults: normalizedEvidence.criteriaAlignment.map(ca => ({
          criterionId: ca.criterionId,
          level: ca.status === 'MET' ? 3 : ca.status === 'PARTIAL' ? 2 : 1,
          independenceMode,
          rationale: ca.rationale,
          evidenceQuotes: ca.verbatimQuote ? [ca.verbatimQuote] : [],
          alignmentStatus: ca.status
        })),
        rigorLevel: input.rigorLevel,
        hintsUsedCount: contextValid ? context!.hintsUsed : 0,
        attemptsCount: contextValid ? context!.attempts : 0,
        effortTolerancePercent: input.effortTolerancePercent
      });

      const overallLevel = rubricComputeResult.suggestedScore >= 4.3 ? 3 : rubricComputeResult.suggestedScore >= 3.0 ? 2 : 1;
      proposal = {
        agent: 'EvaluatorAgent',
        evalMode: input.assignmentEvalMode,
        independenceMode,
        level: overallLevel,
        confidence: policyVerdict.confidence,
        criterionResults: rubricComputeResult.criterionResults,
        suggestedScore: rubricComputeResult.suggestedScore,
        scale: rubricComputeResult.scale,
        rationale: `Evaluación orquestada bajo ${policyVerdict.policyVersion}. Razón: ${policyVerdict.decision}.`
          + (evidenceContextStatus !== 'VERIFIED' ? ' Autonomía sin acreditar: propuesta conservadora; revisión docente obligatoria.' : ''),
        suggestedFeedback: overallLevel >= 3
          ? 'Excelente trabajo fundamentando la solución conforme a la rúbrica institucional.'
          : 'Refuerza los criterios señalados en las observaciones.',
        reviewRequired: policyVerdict.decision !== 'AUTO_PUBLISHED'
      };
    }

    return {
      decision: policyVerdict.decision,
      reasons: policyVerdict.reasons,
      confidence: policyVerdict.confidence,
      policyVersion: policyVerdict.policyVersion,
      normalizedEvidence,
      proposal,
      auditTrail: {
        injectionDetected,
        isOffTopic,
        groundedQuoteRatio,
        mathAuditConsistent: mathConsistent,
        mathVerification,
        mathEvidenceResults,
        evidenceContextStatus,
        durationMs: this.clockPort.now() - startTime
      }
    };
  }
}
