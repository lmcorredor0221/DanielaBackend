import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEvaluationServiceSource } from './source-evaluation-loader.mjs';
import { EvaluatorNormalizer } from '../src/evaluator/evaluator-normalizer.ts';
import { RubricEngine } from '../../domain/src/assessment/rubric-engine.ts';
import { QuoteVerifier } from '../../domain/src/assessment/quote-verifier.ts';
import { EvaluationPolicy } from '../../domain/src/assessment/evaluation-policy.ts';
import { MathEvaluatorEngine } from '../../domain/src/assessment/math-evaluator.ts';
import crypto from 'node:crypto';

const { EvaluationService } = await loadEvaluationServiceSource();
const base = {
  workshopTitle: 'Matemáticas', phaseName: 'Aplicación', question: 'Explica el cálculo y justifica el resultado',
  expectedSolution: '4', rubricCriteria: [{ id: 'c1', name: 'Cálculo', description: 'Justifica el cálculo', weight: 100 }],
  assignmentEvalMode: 'Automática', tenantAutoAllowed: true, minConfidence: 85,
  evidenceContext: { hintsUsed: 0, attempts: 1, isIndependent: true }
};
async function evaluate(studentResponse: string, overrides: Record<string, unknown> = {}) {
  const service = new EvaluationService({ complete: async () => ({ text: JSON.stringify({
    extractedClaims: [{ claimId: 'claim1', verbatimQuote: studentResponse, conceptualMeaning: 'Cálculo' }],
    criteriaAlignment: [{ criterionId: 'c1', status: 'MET', rationale: 'El modelo afirma que es correcto', verbatimQuote: studentResponse, confidence: 99 }]
  }) }) });
  return service.evaluate({ ...base, studentResponse, ...overrides });
}

test('incorrect mathematics overrides a confident LLM and never proposes a grade', async () => {
  const result = await evaluate('El resultado es 2+2=5.', { mathVerification: { kind: 'NUMERIC', expectedExpression: '4' } });
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('MATH_INCONSISTENT'));
  assert.equal(result.confidence, 0);
  assert.equal(result.proposal, undefined);
});

test('explicit NONE disables deterministic fallback inference while legacy standalone calls retain it', async () => {
  const disabled = await evaluate('El resultado es 2+2=5.', { mathVerificationMode: 'NONE' });
  assert.equal(disabled.auditTrail.mathVerification, undefined);
  assert.equal(disabled.decision, 'AUTO_PUBLISHED');
  const legacy = await evaluate('El resultado es 2+2=5.');
  assert.equal(legacy.auditTrail.mathVerification?.status, 'INCONSISTENT');
  assert.equal(legacy.decision, 'ESCALATED_TO_TEACHER');
});

test('invalid or unsupported references escalate before semantic judging or provider use', async () => {
  let calls = 0;
  const service = new EvaluationService({ complete: async () => { calls++; throw new Error('Provider must not be called'); } });
  const result = await service.evaluate({ ...base, studentResponse: '4', mathVerificationReviewReason: 'MATH_REFERENCE_INVALID' });
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('MATH_UNVERIFIABLE'));
  assert.equal(result.auditTrail.mathVerificationReviewReason, 'MATH_REFERENCE_INVALID');
  assert.equal(calls, 0);
});

test('unsupported mathematics requires review rather than silently skipping verification', async () => {
  const result = await evaluate('sin(x)^2 + cos(x)^2', { mathVerification: { kind: 'EXPRESSION', expectedExpression: '1' } });
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('MATH_UNVERIFIABLE'));
  assert.equal(result.auditTrail.mathVerification.status, 'UNVERIFIABLE');
  assert.equal(result.proposal, undefined);
});

test('correct numeric, integral and derivative responses use the configured verifier', async () => {
  for (const [response, spec] of [
    ['El resultado es 2+2=4.', { kind: 'NUMERIC', expectedExpression: '4' }],
    ['x^2/2+C', { kind: 'INTEGRAL', expectedExpression: '0.5*x^2+C', sourceExpression: 'x' }],
    ['3*x^2', { kind: 'DERIVATIVE', expectedExpression: '3*x^2', sourceExpression: 'x^3' }]
  ] as const) {
    const result = await evaluate(response, { mathVerification: spec });
    assert.equal(result.decision, 'AUTO_PUBLISHED', response);
    assert.equal(result.auditTrail.mathVerification.status, 'VERIFIED');
  }
});

test('real hints and attempts preserve assisted scoring and rigor', async () => {
  const independent = await evaluate('2+2=4');
  const assisted = await evaluate('2+2=4', { evidenceContext: { hintsUsed: 1, attempts: 2, isIndependent: false } });
  assert.equal(independent.proposal.independenceMode, 'INDEPENDENT');
  assert.equal(assisted.proposal.independenceMode, 'ASSISTED');
  assert.ok(assisted.proposal.suggestedScore < independent.proposal.suggestedScore);
  const formative = await evaluate('2+2=4', { rigorLevel: 'FORMATIVE', evidenceContext: { hintsUsed: 1, attempts: 2, isIndependent: false } });
  assert.equal(formative.proposal.suggestedScore, 4.2);
});

test('unknown or contradictory autonomy never becomes independent automatic publication', async () => {
  for (const evidenceContext of [undefined, { hintsUsed: 2, attempts: 3, isIndependent: true }]) {
    const result = await evaluate('2+2=4', { evidenceContext });
    assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
    assert.notEqual(result.proposal?.independenceMode, 'INDEPENDENT');
  }
});

test('manual and hybrid modes still receive a conservative useful proposal when context is missing', async () => {
  for (const assignmentEvalMode of ['Manual', 'Híbrida']) {
    const result = await evaluate('2+2=4', { assignmentEvalMode, evidenceContext: undefined });
    assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
    assert.equal(result.proposal.independenceMode, 'ASSISTED');
    assert.equal(result.proposal.reviewRequired, true);
    assert.equal(result.auditTrail.evidenceContextStatus, 'MISSING');
  }
});

test('a session proposal checks every mathematical item rather than only the last answer', async () => {
  const result = await evaluate('Actividad 1: 2+2=5. Actividad 2: 3+3=6.', {
    mathEvidence: [
      { studentResponse: '2+2=5', spec: { kind: 'NUMERIC', expectedExpression: '4' } },
      { studentResponse: '3+3=6', spec: { kind: 'NUMERIC', expectedExpression: '6' } }
    ]
  });
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('MATH_INCONSISTENT'));
  assert.equal(result.proposal, undefined);
  assert.deepEqual(result.auditTrail.mathEvidenceResults.map((x: any) => x.status), ['INCONSISTENT', 'VERIFIED']);
});

test('all supported mathematical items permit a proposal with the global rubric', async () => {
  const result = await evaluate('Actividad 1: 2+2=4. Actividad 2: 3+3=6.', {
    mathEvidence: [
      { studentResponse: '2+2=4', spec: { kind: 'NUMERIC', expectedExpression: '4' } },
      { studentResponse: '3+3=6', spec: { kind: 'NUMERIC', expectedExpression: '6' } }
    ]
  });
  assert.equal(result.decision, 'AUTO_PUBLISHED');
  assert.ok(result.proposal);
  assert.deepEqual(result.auditTrail.mathEvidenceResults.map((x: any) => x.status), ['VERIFIED', 'VERIFIED']);
});

test('a hash-bound prior item result is reused instead of verifying the student response twice',async()=>{
  const spec={kind:'NUMERIC' as const,expectedExpression:'5/6'};
  const original='un medio más un tercio';const verificationResponse='1/2+1/3';
  const digest=(value:string)=>crypto.createHash('sha256').update(value).digest('hex');
  const precomputed={verificationResponse,originalResponseHash:digest(original),verificationResponseHash:digest(verificationResponse),
    specHash:digest(`{"expectedExpression":"5/6","kind":"NUMERIC"}`),result:MathEvaluatorEngine.verifyResponse(verificationResponse,spec)};
  const realVerify=MathEvaluatorEngine.verifyResponse;let repeatedStudentChecks=0;
  MathEvaluatorEngine.verifyResponse=function(response:any,reference:any){if(response===original)repeatedStudentChecks++;return realVerify.call(this,response,reference);};
  try {
    const result=await evaluate(`1: ${original}`,{mathVerificationMode:'DETERMINISTIC',mathEvidence:[{studentResponse:original,spec,precomputed}]});
    assert.equal(result.auditTrail.mathEvidenceResults[0].status,'VERIFIED');
    assert.equal(repeatedStudentChecks,0);
  } finally {MathEvaluatorEngine.verifyResponse=realVerify;}
});

test('an unsupported item blocks a session proposal and an inconsistent item takes precedence', async () => {
  const mathEvidence = [
    { studentResponse: 'sin(x)^2+cos(x)^2', spec: { kind: 'EXPRESSION', expectedExpression: '1' } }
  ];
  const unknown = await evaluate('Actividad 1: sin(x)^2+cos(x)^2.', { mathEvidence });
  assert.ok(unknown.reasons.includes('MATH_UNVERIFIABLE'));
  assert.equal(unknown.proposal, undefined);
  const inconsistent = await evaluate('Actividad 1: sin(x)^2+cos(x)^2. Actividad 2: 2+2=5.', {
    mathEvidence: [...mathEvidence, { studentResponse: '2+2=5', spec: { kind: 'NUMERIC', expectedExpression: '4' } }]
  });
  assert.ok(inconsistent.reasons.includes('MATH_INCONSISTENT'));
  assert.equal(inconsistent.auditTrail.mathAuditConsistent, false);
  assert.equal(inconsistent.proposal, undefined);
});

test('the complete evidence is preserved through the 24000-character limit', () => {
  for (const length of [4001, 24000]) {
    const suffix = 'ULTIMA_EVIDENCIA_COMPLETA';
    const text = 'a'.repeat(length - suffix.length) + suffix;
    assert.equal(text.length, length);
    const prompt = EvaluatorNormalizer.buildForensicExtractionPrompt({
      ...base, studentResponse: text, rubricCriteria: [], ragContextChunks: [], fence: 'BOUNDARY'
    });
    assert.ok(prompt.includes(JSON.stringify(text)));
    assert.ok(!prompt.includes('TRUNCADO_POR_LIMITE'));
  }
});

test('oversized evidence requires review without calling the provider or truncating', async () => {
  let calls = 0;
  const service = new EvaluationService({ complete: async () => { calls++; throw new Error('Should not call'); } });
  const result = await service.evaluate({ ...base, studentResponse: 'Cálculo ' + 'a'.repeat(24000) });
  assert.equal(calls, 0);
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('EVIDENCE_TOO_LONG'));
  assert.equal(result.proposal, undefined);
  assert.equal(result.confidence, 0);
  assert.throws(() => EvaluatorNormalizer.buildForensicExtractionPrompt({
    ...base, studentResponse: 'a'.repeat(24001), rubricCriteria: [], ragContextChunks: []
  }), /EVIDENCE_TOO_LONG/);
});

const alignment = (criterionId = 'c1', status = 'PARTIAL', quote = '2+2=4') => ({
  criterionId, status, verbatimQuote: quote, rationale: 'Evidencia del criterio', confidence: 99
});
async function evaluateExtraction(criteriaAlignment: any[], extra: Record<string, unknown> = {}, input: Record<string, unknown> = {}) {
  const service = new EvaluationService({ complete: async () => ({ text: JSON.stringify({ criteriaAlignment, ...extra }) }) });
  return service.evaluate({ ...base, studentResponse: '2+2=4', ...input });
}

test('duplicate PARTIAL criteria never inflate a service proposal', async () => {
  const result = await evaluateExtraction([alignment(), alignment()]);
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('SCHEMA_INVALID'));
  assert.equal(result.proposal, undefined);
});

test('unknown, omitted and duplicate rubric IDs are structural extraction failures', async () => {
  for (const [entries, input] of [
    [[alignment('unknown')], {}],
    [[], {}],
    [[alignment()], { rubricCriteria: [{ ...base.rubricCriteria[0], weight: 50 }, { ...base.rubricCriteria[0], weight: 50 }] }]
  ] as const) {
    const result = await evaluateExtraction([...entries], {}, input);
    assert.ok(result.reasons.includes('SCHEMA_INVALID'));
    assert.equal(result.proposal, undefined);
  }
});

test('the direct rubric engine rejects duplicated, unknown or absent criterion results', () => {
  const raw = { criterionId: 'c1', level: 2, alignmentStatus: 'PARTIAL' as const, independenceMode: 'INDEPENDENT' as const, rationale: '', evidenceQuotes: ['2+2=4'] };
  for (const rawCriterionResults of [[raw, raw], [{ ...raw, criterionId: 'unknown' }], []]) {
    assert.throws(() => RubricEngine.compute({ criteriaConfigs: base.rubricCriteria, rawCriterionResults }));
  }
  assert.throws(() => RubricEngine.compute({
    criteriaConfigs: [{ ...base.rubricCriteria[0], weight: 50 }, { ...base.rubricCriteria[0], weight: 50 }], rawCriterionResults: [raw]
  }));
  assert.equal(RubricEngine.compute({ criteriaConfigs: base.rubricCriteria, rawCriterionResults: [raw] }).suggestedScore, 3.7);
});

test('policy rejects a non-bijective criterion set even when called directly', () => {
  for (const alignedCriteriaIds of [['c1', 'c1'], ['c1', 'unknown'], []]) {
    const result = EvaluationPolicy.decide({ extraction: 'OK', rubricCriteriaIds: ['c1'], alignedCriteriaIds,
      groundedQuoteRatio: 1, tenantAutoAllowed: true, assignmentEvalMode: 'Automática', minConfidence: 85 });
    assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  }
});

test('an exact short numeric answer is grounded in mathematical context only', async () => {
  const result = await evaluate('4');
  assert.equal(result.decision, 'AUTO_PUBLISHED');
  assert.equal(result.auditTrail.mathVerification.status, 'VERIFIED');
  assert.ok(result.proposal);
  assert.equal(QuoteVerifier.verifyQuote('4', '4').isGrounded, false);
  for (const [quote, response] of [['4', '14'], ['4', 'El valor es 4'], ['a', 'a'], ['de', 'de']]) {
    assert.equal(QuoteVerifier.verifyQuote(quote, response, { allowShortNumeric: true }).isGrounded, false);
  }
  assert.equal(QuoteVerifier.verifyQuote('4', '4', { allowShortNumeric: true }).isGrounded, true);
  assert.equal(QuoteVerifier.verifyQuote('-4', '−4', { allowShortNumeric: true }).isGrounded, true);
});

test('invented numeric citations remain blocked even when the actual answer is correct', async () => {
  const result = await evaluateExtraction([alignment('c1', 'MET', '4')], {}, { studentResponse: '14', expectedSolution: '14' });
  assert.ok(result.reasons.includes('UNGROUNDED_QUOTE'));
  assert.equal(result.proposal, undefined);
});

test('a global bundle grounds short numeric quotes only in the exact recorded mathematical item', async () => {
  const bundle = (first: string) => ({
    studentResponse: `Actividad 1: ${first}. Actividad 2: 6.`,
    mathEvidence: [
      { studentResponse: first, spec: { kind: 'NUMERIC', expectedExpression: first } },
      { studentResponse: '6', spec: { kind: 'NUMERIC', expectedExpression: '6' } }
    ]
  });
  const claims = { extractedClaims: [{ claimId: 'first', verbatimQuote: '4', conceptualMeaning: 'Respuesta del primer ítem' }] };
  const valid = await evaluateExtraction([alignment('c1', 'MET', '4')], claims, bundle('4'));
  assert.equal(valid.decision, 'AUTO_PUBLISHED');
  assert.ok(valid.proposal);
  const invented = await evaluateExtraction([alignment('c1', 'MET', '4')], claims, bundle('14'));
  assert.ok(invented.reasons.includes('UNGROUNDED_QUOTE'));
  assert.equal(invented.proposal, undefined);
});

test('every claim and misconception citation is audited, including blank citations', async () => {
  for (const extra of [
    { extractedClaims: [{ claimId: 'invented', verbatimQuote: '2+2=5', conceptualMeaning: 'Cálculo inventado' }] },
    { extractedClaims: [{ claimId: 'blank', verbatimQuote: '', conceptualMeaning: 'Sin cita' }] },
    { detectedMisconceptions: [{ code: 'invented', quote: '2+2=5', pedagogicalFeedback: 'Error inventado' }] }
  ]) {
    const result = await evaluateExtraction([alignment('c1', 'MET')], extra);
    assert.ok(result.reasons.includes('UNGROUNDED_QUOTE'));
    assert.equal(result.proposal, undefined);
  }
  const valid = await evaluate('2+2=4');
  assert.equal(valid.normalizedEvidence.extractedClaims[0].isGroundedInText, true);
});

test('explicit MISSING is a pedagogical gap rather than a missing extraction entry', async () => {
  const result = await evaluateExtraction([alignment('c1', 'MISSING', '')]);
  assert.equal(result.decision, 'ESCALATED_TO_TEACHER');
  assert.ok(result.reasons.includes('CRITERIA_MISSING_EVIDENCE'));
  assert.ok(!result.reasons.includes('CRITERIA_INCOMPLETE'));
  assert.ok(!result.reasons.includes('SCHEMA_INVALID'));
  assert.equal(result.proposal, undefined);
  const invented = await evaluateExtraction([alignment('c1', 'MISSING', '2+2=5')]);
  assert.ok(invented.reasons.includes('UNGROUNDED_QUOTE'));
});

test('incorrect steps and invalid references cannot be rescued by a correct final number', async () => {
  const wrongSteps = await evaluate('2+3=4');
  assert.ok(wrongSteps.reasons.includes('MATH_INCONSISTENT'));
  assert.equal(wrongSteps.proposal, undefined);
  const invalidReference = await evaluate('2*x', { mathVerification: { kind: 'DERIVATIVE', expectedExpression: '2*x', sourceExpression: 'x^3' } });
  assert.ok(invalidReference.reasons.includes('MATH_UNVERIFIABLE'));
  assert.ok(!invalidReference.reasons.includes('MATH_INCONSISTENT'));
  assert.equal(invalidReference.proposal, undefined);
});

test('configured effort tolerance and explicit zero hints reach legacy rubric scoring unchanged', async () => {
  const noBonus = await evaluateExtraction([alignment('c1', 'MISCONCEPTION')], {}, { effortTolerancePercent: 0 });
  assert.equal(noBonus.proposal.suggestedScore, 1.6);
  const withEffort = await evaluateExtraction([alignment('c1', 'MISCONCEPTION')], {}, { effortTolerancePercent: 100 });
  assert.equal(withEffort.proposal.suggestedScore, 1.9, 'One attempt and zero hints must not invent two hints');
});

test('verification-only preserves normalized audits for an item rubric subset without computing a legacy grade', async () => {
  const result = await evaluate('2+2=4', {
    verificationOnly: true, rubricCriteria: [{ ...base.rubricCriteria[0], weight: 20 }]
  });
  assert.equal(result.normalizedEvidence.criteriaAlignment[0].status, 'MET');
  assert.equal(result.auditTrail.groundedQuoteRatio, 1);
  assert.equal(result.confidence, 99);
  assert.equal(result.proposal, undefined);
});
