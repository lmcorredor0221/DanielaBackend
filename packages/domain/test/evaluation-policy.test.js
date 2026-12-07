import assert from 'node:assert';
import { EvaluationPolicy, EVALUATION_POLICY_VERSION } from '../dist/index.js';

console.log('[domain:test] Ejecutando tabla de decisiones de EvaluationPolicy...');

assert.strictEqual(EVALUATION_POLICY_VERSION, '1.1.0');

// Caso base óptimo
const baseOptimal = {
  extraction: 'OK',
  rubricCriteriaIds: ['c1', 'c2'],
  alignedCriteriaIds: ['c1', 'c2'],
  groundedQuoteRatio: 1.0,
  discrepancies: false,
  offTopic: false,
  injectionSuspected: false,
  mathConsistent: true,
  llmMinCriterionConfidence: 95,
  tenantAutoAllowed: true,
  assignmentEvalMode: 'Automática',
  minConfidence: 90,
  studentResponseRaw: 'El resultado es 42 porque se multiplicó 6 por 7'
};

const table = [
  // 1. Caso perfecto con modo Automático y Tenant permitido => AUTO_PUBLISHED
  {
    name: 'Auto publish exitoso',
    signals: { ...baseOptimal },
    expectDecision: 'AUTO_PUBLISHED',
    expectReasons: [],
    expectConf: 95
  },
  // 2. Extracción fallida (FAILED) => ESCALATED_TO_TEACHER con confianza 0
  {
    name: 'Extracción fallida',
    signals: { ...baseOptimal, extraction: 'FAILED' },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['EXTRACTION_FAILED'],
    expectConf: 0
  },
  // 3. Extracción con esquema inválido (SCHEMA_INVALID) => ESCALATED confianza 0
  {
    name: 'Esquema inválido',
    signals: { ...baseOptimal, extraction: 'SCHEMA_INVALID' },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['SCHEMA_INVALID'],
    expectConf: 0
  },
  // 4. Criterios de rúbrica incompletos
  {
    name: 'Rúbrica incompleta',
    signals: { ...baseOptimal, alignedCriteriaIds: ['c1'] },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['CRITERIA_INCOMPLETE'],
    expectConf: 0
  },
  // 5. Citas no fundadas (ratio < 1.0)
  {
    name: 'Citas no fundadas',
    signals: { ...baseOptimal, groundedQuoteRatio: 0.8 },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['UNGROUNDED_QUOTE'],
    expectConf: 0
  },
  // 6. Inyección de prompt detectada
  {
    name: 'Inyección detectada',
    signals: { ...baseOptimal, injectionSuspected: true },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['INJECTION_SUSPECTED'],
    expectConf: 0
  },
  // 7. Inconsistencia matemática
  {
    name: 'Inconsistencia matemática',
    signals: { ...baseOptimal, mathConsistent: false },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['MATH_INCONSISTENT'],
    expectConf: 0
  },
  // 8. Fuera de tema (Off topic) => CLARIFICATION_REQUESTED
  {
    name: 'Fuera de tema',
    signals: { ...baseOptimal, offTopic: true },
    expectDecision: 'CLARIFICATION_REQUESTED',
    expectReasons: ['OFF_TOPIC'],
    expectConf: 0
  },
  // 9. Respuesta vacía
  {
    name: 'Respuesta vacía',
    signals: { ...baseOptimal, studentResponseRaw: '   ' },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['EMPTY_RESPONSE'],
    expectConf: 0
  },
  // 10. Modo Manual (incluso con notas perfectas) => ESCALATED con POLICY_REQUIRES_REVIEW
  {
    name: 'Modo Manual',
    signals: { ...baseOptimal, assignmentEvalMode: 'Manual' },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['POLICY_REQUIRES_REVIEW'],
    expectConf: 95
  },
  // 11. Modo Híbrida => ESCALATED con POLICY_REQUIRES_REVIEW
  {
    name: 'Modo Híbrido',
    signals: { ...baseOptimal, assignmentEvalMode: 'Híbrida' },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['POLICY_REQUIRES_REVIEW'],
    expectConf: 95
  },
  // 12. Tenant no permite auto-publicación
  {
    name: 'Tenant desactiva auto-publish',
    signals: { ...baseOptimal, tenantAutoAllowed: false },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['POLICY_REQUIRES_REVIEW'],
    expectConf: 95
  },
  // 13. Confianza LLM menor al umbral requerido
  {
    name: 'Confianza inferior a minConfidence',
    signals: { ...baseOptimal, llmMinCriterionConfidence: 85, minConfidence: 90 },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['POLICY_REQUIRES_REVIEW'],
    expectConf: 85
  },
  // 14. Múltiples fallas combinadas: Extracción fallida + inyección
  {
    name: 'Múltiples fallas críticas',
    signals: { ...baseOptimal, extraction: 'FAILED', injectionSuspected: true },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['EXTRACTION_FAILED', 'INJECTION_SUSPECTED'],
    expectConf: 0
  },
  // 15. Inconsistencia matemática + criterios incompletos
  {
    name: 'Matemática inconsistente y rúbrica incompleta',
    signals: { ...baseOptimal, mathConsistent: false, alignedCriteriaIds: [] },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['CRITERIA_INCOMPLETE', 'MATH_INCONSISTENT'],
    expectConf: 0
  },
  // 16. Off-topic con respuesta vacía
  {
    name: 'Off-topic con respuesta vacía',
    signals: { ...baseOptimal, offTopic: true, studentResponseRaw: '' },
    expectDecision: 'CLARIFICATION_REQUESTED',
    expectReasons: ['EMPTY_RESPONSE', 'OFF_TOPIC'],
    expectConf: 0
  },
  // 17. MathConsistent null (evaluación no matemática) y auto-publish ok
  {
    name: 'Sin componente matemático',
    signals: { ...baseOptimal, mathConsistent: null },
    expectDecision: 'AUTO_PUBLISHED',
    expectReasons: [],
    expectConf: 95
  },
  // 18. Auto-publish con 100% de confianza
  {
    name: 'Auto-publish confianza 100',
    signals: { ...baseOptimal, llmMinCriterionConfidence: 100, minConfidence: 80 },
    expectDecision: 'AUTO_PUBLISHED',
    expectReasons: [],
    expectConf: 100
  },
  // 19. Auto-publish en el límite exacto de confianza
  {
    name: 'Confianza exactamente en umbral',
    signals: { ...baseOptimal, llmMinCriterionConfidence: 90, minConfidence: 90 },
    expectDecision: 'AUTO_PUBLISHED',
    expectReasons: [],
    expectConf: 90
  },
  // 20. Cita desfundada con ratio 0
  {
    name: 'Ratio de citas 0',
    signals: { ...baseOptimal, groundedQuoteRatio: 0 },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['UNGROUNDED_QUOTE'],
    expectConf: 0
  },
  // 21. Sin criterios requeridos en rúbrica pero todo lo demás OK
  {
    name: 'Rúbrica vacía no autoriza una publicación',
    signals: { ...baseOptimal, rubricCriteriaIds: [], alignedCriteriaIds: [] },
    expectDecision: 'ESCALATED_TO_TEACHER',
    expectReasons: ['SCHEMA_INVALID'],
    expectConf: 0
  }
];

let testsPassed = 0;
for (const tc of table) {
  const result = EvaluationPolicy.decide(tc.signals);
  assert.strictEqual(result.decision, tc.expectDecision, `[${tc.name}] Decisión incorrecta`);
  assert.strictEqual(result.confidence, tc.expectConf, `[${tc.name}] Confianza incorrecta`);
  for (const reason of tc.expectReasons) {
    assert.ok(result.reasons.includes(reason), `[${tc.name}] Debe contener la razón ${reason}`);
  }
  testsPassed++;
}

assert.strictEqual(testsPassed, table.length);
console.log(`[domain:test] EvaluationPolicy pasó exitosamente ${testsPassed} casos de prueba en tabla.`);
