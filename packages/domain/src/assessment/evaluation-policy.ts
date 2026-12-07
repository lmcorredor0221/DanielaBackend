/**
 * Política determinista y versionada de decisión de evaluación (EvaluationPolicy).
 * Centraliza las reglas de publicación automática, clarificación y escalado a docente.
 */

export const EVALUATION_POLICY_VERSION = '1.1.0';

export type PolicyDecision = 'AUTO_PUBLISHED' | 'CLARIFICATION_REQUESTED' | 'ESCALATED_TO_TEACHER';

export type PolicyReason =
  | 'EXTRACTION_FAILED'
  | 'SCHEMA_INVALID'
  | 'CRITERIA_INCOMPLETE'
  | 'CRITERIA_MISSING_EVIDENCE'
  | 'UNGROUNDED_QUOTE'
  | 'OFF_TOPIC'
  | 'INJECTION_SUSPECTED'
  | 'MATH_INCONSISTENT'
  | 'EMPTY_RESPONSE'
  | 'POLICY_REQUIRES_REVIEW';

export interface EvaluationSignals {
  extraction: 'OK' | 'FAILED' | 'SCHEMA_INVALID';
  rubricCriteriaIds: string[];
  alignedCriteriaIds: string[];
  /** Explicit MISSING entries are structurally present but lack pedagogical evidence. */
  missingEvidenceCriteriaIds?: string[];
  groundedQuoteRatio: number; // 0..1
  discrepancies?: boolean | string[];
  offTopic?: boolean;
  injectionSuspected?: boolean;
  mathConsistent?: boolean | null;
  llmMinCriterionConfidence?: number; // 0..100
  tenantAutoAllowed: boolean;
  assignmentEvalMode: 'Manual' | 'Híbrida' | 'Automática';
  minConfidence: number; // 0..100
  studentResponseRaw?: string;
}

export interface PolicyDecisionResult {
  decision: PolicyDecision;
  reasons: PolicyReason[];
  confidence: number;
  policyVersion: string;
}

export class EvaluationPolicy {
  /**
   * Evalúa las señales del modelo, verificadores y configuración para emitir un veredicto formal.
   */
  static decide(signals: EvaluationSignals): PolicyDecisionResult {
    const reasons: PolicyReason[] = [];

    // 1. Detección de respuesta vacía
    if (signals.studentResponseRaw !== undefined && !String(signals.studentResponseRaw).trim()) {
      reasons.push('EMPTY_RESPONSE');
    }

    // 2. Integridad de extracción sintáctica
    if (signals.extraction === 'FAILED') {
      reasons.push('EXTRACTION_FAILED');
    } else if (signals.extraction === 'SCHEMA_INVALID') {
      reasons.push('SCHEMA_INVALID');
    }

    // 3. Structural integrity is a bijection, including explicit MISSING entries.
    const requiredCriteria = signals.rubricCriteriaIds || [];
    const requiredSet = new Set(requiredCriteria);
    const alignedIds = signals.alignedCriteriaIds || [];
    const alignedCriteria = new Set(alignedIds);
    if (!requiredCriteria.length || requiredSet.size !== requiredCriteria.length
      || requiredCriteria.some(id => !id.trim()) || alignedCriteria.size !== alignedIds.length
      || alignedIds.some(id => !requiredSet.has(id))) {
      if (!reasons.includes('SCHEMA_INVALID')) reasons.push('SCHEMA_INVALID');
    }
    const missingCriteria = requiredCriteria.filter(id => !alignedCriteria.has(id));
    if (requiredCriteria.length > 0 && missingCriteria.length > 0) {
      reasons.push('CRITERIA_INCOMPLETE');
    }
    // A complete extraction may legitimately report MISSING. Preserve this
    // pedagogical gap separately; no numeric proposal or automatic publication
    // is justified until evidence or a teacher resolves it. The legacy rubric
    // mapping remains available to explicit callers, not inferred here.
    if (signals.missingEvidenceCriteriaIds?.length) {
      reasons.push('CRITERIA_MISSING_EVIDENCE');
    }

    // 4. Verificación de citas no fundadas
    // Si ratio < 1.0 (o si hay discrepancias reportadas), se marca cita no fundada
    if (signals.groundedQuoteRatio < 1.0) {
      reasons.push('UNGROUNDED_QUOTE');
    }

    // 5. Inyección de prompt o manipulación sospechosa
    if (signals.injectionSuspected) {
      reasons.push('INJECTION_SUSPECTED');
    }

    // 6. Inconsistencia matemática
    if (signals.mathConsistent === false) {
      reasons.push('MATH_INCONSISTENT');
    }

    // 7. Fuera de tema (Off topic)
    if (signals.offTopic) {
      reasons.push('OFF_TOPIC');
    }

    // --- REGLAS DE DECISIÓN Y CÁLCULO DE CONFIANZA ---
    // Si hay offTopic pero no hay fallas críticas de seguridad ni de extracción, se solicita clarificación.
    // Si está offTopic:
    if (signals.offTopic) {
      return {
        decision: 'CLARIFICATION_REQUESTED',
        reasons,
        confidence: 0,
        policyVersion: EVALUATION_POLICY_VERSION
      };
    }

    // Si existen razones de anomalía o fallo (extracción, esquema, citas no fundadas, inyección, inconsistencia matemática, etc.)
    const anomalyReasons = reasons.filter(r => r !== 'OFF_TOPIC');
    if (anomalyReasons.length > 0) {
      return {
        decision: 'ESCALATED_TO_TEACHER',
        reasons,
        confidence: 0,
        policyVersion: EVALUATION_POLICY_VERSION
      };
    }

    // Sin anomalías: cálculo de confianza determinista
    const llmConf = typeof signals.llmMinCriterionConfidence === 'number'
      ? Math.max(0, Math.min(100, signals.llmMinCriterionConfidence))
      : 100;
    const groundingConf = Math.max(0, Math.min(100, (signals.groundedQuoteRatio ?? 1.0) * 100));
    const computedConfidence = Math.min(llmConf, groundingConf);

    // Verificación para AUTO_PUBLISHED:
    // Requiere: modo 'Automática' && tenantAutoAllowed && confianza >= minConfidence
    const isAutoMode = signals.assignmentEvalMode === 'Automática';
    const isAllowedByTenant = Boolean(signals.tenantAutoAllowed);
    const meetsConfidenceThreshold = computedConfidence >= (signals.minConfidence ?? 90);

    if (isAutoMode && isAllowedByTenant && meetsConfidenceThreshold) {
      return {
        decision: 'AUTO_PUBLISHED',
        reasons: [],
        confidence: computedConfidence,
        policyVersion: EVALUATION_POLICY_VERSION
      };
    }

    // Si todo está correcto pero el modo o la configuración exige supervisión humana:
    return {
      decision: 'ESCALATED_TO_TEACHER',
      reasons: ['POLICY_REQUIRES_REVIEW'],
      confidence: computedConfidence,
      policyVersion: EVALUATION_POLICY_VERSION
    };
  }
}
