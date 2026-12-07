import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveEvidenceContext, resolveSessionEvidenceContext } from '../src/application/evaluation/evidence-context.ts';

const config = { phases: [{ name: 'Fracciones', items: [
  { question: 'Suma 1/2 y 1/3', expectedSolution: '5/6', mathVerification: { kind: 'NUMERIC', expectedExpression: '5/6' } },
  { question: 'Resta 1/2 y 1/3', expectedSolution: '1/6' }
] }] };
const evidence = { id: 'ev_exact', activity_phase: 'Fracciones', student_response: '5/6', is_independent: true, attempts_count: 1, help_received: 'Sin ayudas', context: { phaseIndex: 0, itemIndex: 0, workshopVersionNumber: 2 } };
test('exact item and solution come from immutable config, not snapshot override', () => {
  const result = resolveEvidenceContext(config, 2, { ...evidence, context: { ...evidence.context, question: 'Falsa', expectedSolution: '99' } });
  assert.equal(result.expectedSolution, '5/6'); assert.equal(result.question, 'Suma 1/2 y 1/3');
  assert.equal(result.reference.itemIndex, 0); assert.equal(result.mathVerification.kind, 'NUMERIC');
});
test('ambiguous legacy evidence and version mismatch are rejected', () => {
  assert.throws(() => resolveEvidenceContext(config, 2, { ...evidence, context: {} }), /exacto/);
  assert.throws(() => resolveEvidenceContext(config, 3, evidence), /versión/);
});
test('helped evidence cannot declare independent achievement', () => {
  const result = resolveEvidenceContext(config, 2, { ...evidence, context: { ...evidence.context, hintsUsed: 2, attempts: 3 } });
  assert.deepEqual(result.evidenceContext, { hintsUsed: 2, attempts: 3, isIndependent: false });
});
test('an explanation is not fabricated into a mathematical reference', () => {
  const result = resolveEvidenceContext({ phases: [{ name: 'Única', items: [{ question: 'Justifica', explanation: 'Respuesta estándar' }] }] }, 1, { ...evidence, context: {}, activity_phase: 'Única' });
  assert.equal(result.expectedSolution, ''); assert.equal(result.mathVerification, undefined);
});

test('explicit NONE suppresses reference selection in individual and whole-session evidence', () => {
  const disabledConfig = structuredClone(config);
  disabledConfig.phases[0].items[0].mathVerificationPolicy = { version: 1, verificationMode: 'NONE', normalizationMode: 'RULES_ONLY' };
  const individual = resolveEvidenceContext(disabledConfig, 2, evidence);
  assert.equal(individual.mathVerification, undefined);
  assert.equal(individual.mathVerificationMode, 'NONE');
  const second = { ...evidence, id: 'ev_second', student_response: '1/6', context: { ...evidence.context, itemIndex: 1 } };
  const bundle = resolveSessionEvidenceContext(disabledConfig, 2, [evidence, second]);
  assert.deepEqual(bundle.mathEvidence.map(item => item.spec.expectedExpression), ['1/6']);
  assert.equal(bundle.mathVerificationMode, 'DETERMINISTIC');
  assert.equal(bundle.mathVerificationReviewReason, undefined);
});

test('unsupported reference is routed to review rather than silently omitted', () => {
  const unsupported = { phases: [{ name: 'Raíces', items: [{ question: 'Evalúa sqrt(2)',
    mathVerificationPolicy: { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' },
    mathVerification: { kind: 'EXPRESSION', expectedExpression: 'sqrt(2)' } }] }] };
  const result = resolveEvidenceContext(unsupported, 1, { ...evidence, context: { phaseIndex: 0, itemIndex: 0, workshopVersionNumber: 1 } });
  assert.equal(result.mathVerification, undefined);
  assert.equal(result.mathVerificationReviewReason, 'MATH_REFERENCE_UNSUPPORTED');
});

test('whole workshop requires every item and retains each math reference', () => {
  assert.throws(() => resolveSessionEvidenceContext(config, 2, [evidence]), /Falta evidencia/);
  const second = { ...evidence, id: 'ev_second', student_response: '1/6', context: { ...evidence.context, itemIndex: 1, hintsUsed: 1, attempts: 2 } };
  const bundle = resolveSessionEvidenceContext(config, 2, [second, evidence]);
  assert.equal(bundle.studentResponse, '5/6\n\n1/6');
  assert.deepEqual(bundle.reference.evidenceIds, ['ev_exact','ev_second']);
  assert.deepEqual(bundle.mathEvidence.map(i => i.spec.expectedExpression), ['5/6','1/6']);
  assert.deepEqual(bundle.evidenceContext, { hintsUsed: 1, attempts: 2, isIndependent: false });
});

test('retry uses latest evidence per item and never another item as replacement', () => {
  const old = { ...evidence, id: 'old', student_response: '2/5', created_at: 1 };
  const latest = { ...evidence, created_at: 2 };
  const second = { ...evidence, id: 'second', student_response: '1/6', context: { ...evidence.context, itemIndex: 1 } };
  const bundle = resolveSessionEvidenceContext(config, 2, [old,latest,second]);
  assert.equal(bundle.studentResponse, '5/6\n\n1/6');
});
