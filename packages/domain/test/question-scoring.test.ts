import test from 'node:test';
import assert from 'node:assert/strict';
import type { AssessmentPolicy, ItemProgressStatus } from '@plataforma/contracts';
import { scoreQuestion, scoreWorkshop, allocateSubitemMaxima, type QuestionOutcome } from '../src/assessment/question-scoring.ts';
import { requireQuestionHelpPolicy } from '../src/assessment/assessment-policy.ts';
import { RubricEngine } from '../src/assessment/rubric-engine.ts';

const policy: AssessmentPolicy = {
  schemaVersion: 1, kind: 'QUESTION_HELP_V1', helpFactorsBps: [10000, 8000, 6000, 4000], scaleMax: 5,
  decimals: 1, rounding: 'HALF_UP', allowAutomaticEvaluation: true, allowAutomaticPublication: true,
  minConfidence: 90, delegation: { helpFactors: false, minFactorBps: 1, maxFactorBps: 9999, minConfidence: false }
};
const outcome = (itemId: string, highestDeliveredLevel: 0 | 1 | 2 | 3 = 0, status: ItemProgressStatus = 'CORRECT', cycleIndex: 0 | 1 | 2 | 3 = highestDeliveredLevel): QuestionOutcome => ({ itemId, highestDeliveredLevel, status, cycleIndex });
const exactUnits = (value: string) => {
  const [integer, fraction = ''] = value.split('.');
  return BigInt(integer) * 100000000n + BigInt(fraction.padEnd(8, '0'));
};

test('fixture M=10 yields exactly 10/8/6/4/0; pending remains null', () => {
  for (const [level, points] of [[0, '10'], [1, '8'], [2, '6'], [3, '4']] as const) {
    const result = scoreQuestion({ ...outcome('item', level), maxPoints: 10 }, policy);
    assert.equal(result.exactPoints, points);
    assert.equal(result.points, Number(points));
  }
  assert.equal(scoreQuestion({ ...outcome('item', 3, 'INCORRECT_EXHAUSTED'), maxPoints: 10 }, policy).points, 0);
  for (const status of ['AWAITING_INITIAL_RESPONSE', 'HELP_REQUESTED', 'AWAITING_ASSISTED_RESPONSE', 'REVIEW_REQUIRED'] as const) {
    const result = scoreQuestion({ ...outcome('item', 0, status), maxPoints: 10 }, policy);
    assert.equal(result.points, null);
    assert.equal(result.exactPoints, null);
  }
});

test('the highest delivered help level determines the factor independently of the cycle count', () => {
  assert.equal(scoreQuestion({ ...outcome('item', 3, 'CORRECT', 1), maxPoints: 10 }, policy).points, 4);
  assert.equal(scoreQuestion({ ...outcome('item', 1, 'CORRECT', 3), maxPoints: 10 }, policy).points, 8);
  assert.throws(() => scoreQuestion({ ...outcome('item', 3, 'INCORRECT_EXHAUSTED', 2), maxPoints: 10 }, policy));
  assert.throws(() => scoreQuestion({ ...outcome('item', 0, 'INCORRECT_EXHAUSTED', 3), maxPoints: 10 }, policy));
  assert.throws(() => scoreQuestion({ ...outcome('item', 2, 'CORRECT', 0), maxPoints: 10 }, policy));
});

test('all points and maxima contribute once: 22/40 gives exact 2.75 and publishes 2.8', () => {
  const result = scoreWorkshop({ policy, items: ['a', 'b', 'c', 'd'].map(itemId => ({ itemId, maxPoints: 10 })),
    results: [outcome('a'), outcome('b', 1), outcome('c', 3), outcome('d', 3, 'INCORRECT_EXHAUSTED')] });
  assert.equal(result.exactSubtotalPoints, '22');
  assert.equal(result.exactTotalMaxPoints, '40');
  assert.deepEqual(result.exactGrade, { numerator: '11', denominator: '4' });
  assert.equal(result.publishedGrade, 2.8);
  assert.equal(result.publishedGradeExact, '2.8');
  assert.deepEqual(result.coverage, { totalItems: 4, scoredItems: 4, pendingItems: 0, missingItems: 0 });
  assert.equal(result.complete, true);
});

test('pending or omitted results retain the entire denominator and cannot publish', () => {
  for (const results of [[outcome('a')], [outcome('a'), outcome('b', 3, 'REVIEW_REQUIRED')]]) {
    const result = scoreWorkshop({ policy, items: [{ itemId: 'a', maxPoints: 10 }, { itemId: 'b', maxPoints: 10 }], results });
    assert.equal(result.exactTotalMaxPoints, '20');
    assert.equal(result.exactSubtotalPoints, '10');
    assert.equal(result.coverage.scoredItems, 1);
    assert.equal(result.coverage.pendingItems, 1);
    assert.equal(result.complete, false);
    assert.equal(result.exactGrade, null);
    assert.equal(result.publishedGrade, null);
    assert.equal(result.publishedGradeExact, null);
  }
});

test('zero is a scored result without legacy floor and different maxima are not averaged as equal items', () => {
  const items = [{ itemId: 'a', maxPoints: 1 }, { itemId: 'b', maxPoints: 9 }];
  const zero = scoreWorkshop({ policy, items, results: items.map(item => outcome(item.itemId, 3, 'INCORRECT_EXHAUSTED')) });
  assert.equal(zero.publishedGrade, 0);
  assert.equal(zero.publishedGradeExact, '0.0');
  assert.equal(zero.complete, true);
  const uneven = scoreWorkshop({ policy, items, results: [outcome('a'), outcome('b', 3, 'INCORRECT_EXHAUSTED')] });
  assert.equal(uneven.publishedGrade, 0.5);
});

test('four-decimal maxima and basis-point factors retain eight-decimal item precision', () => {
  const precise: AssessmentPolicy = { ...policy, helpFactorsBps: [10000, 9999, 5000, 1], decimals: 4 };
  const tiny = scoreQuestion({ ...outcome('tiny', 1), maxPoints: '0.0001' }, precise);
  assert.equal(tiny.exactPoints, '0.00009999');
  assert.equal(tiny.exactMaxPoints, '0.0001');
  const large = scoreQuestion({ ...outcome('large', 1), maxPoints: '999999999999.9999' }, precise);
  assert.equal(large.exactPoints, '999899999999.99990001');
  const total = scoreWorkshop({ policy: precise, items: [{ itemId: 'a', maxPoints: '0.0001' }, { itemId: 'b', maxPoints: '0.0001' }], results: [outcome('a', 1), outcome('b', 3)] });
  assert.equal(total.exactSubtotalPoints, '0.0001');
  assert.equal(total.publishedGrade, 2.5);
});

test('HALF_UP is applied once globally, never to each item', () => {
  const fine: AssessmentPolicy = { ...policy, helpFactorsBps: [10000, 5100, 4000, 3000] };
  const items = ['a', 'b', 'c'].map(itemId => ({ itemId, maxPoints: 1 }));
  const result = scoreWorkshop({ policy: fine, items, results: items.map(item => outcome(item.itemId, 1)) });
  assert.deepEqual(result.items.map(item => item.exactPoints), ['0.51', '0.51', '0.51']);
  assert.deepEqual(result.exactGrade, { numerator: '51', denominator: '20' });
  assert.equal(result.publishedGrade, 2.6);
  for (const decimals of [0, 1, 2, 3, 4]) {
    const perfect = scoreWorkshop({ policy: { ...policy, decimals }, items, results: items.map(item => outcome(item.itemId)) });
    assert.equal(perfect.publishedGrade, 5);
  }
});

test('subitem weights convert once into explicit maxima and are not applied again', () => {
  const items = allocateSubitemMaxima({ maxPoints: 10, subitems: [{ itemId: 'a', weightBps: 2500 }, { itemId: 'b', weightBps: 7500 }] });
  assert.deepEqual(items, [{ itemId: 'a', maxPoints: '2.5' }, { itemId: 'b', maxPoints: '7.5' }]);
  const result = scoreWorkshop({ policy, items, results: [outcome('a'), outcome('b', 1)] });
  assert.equal(result.exactTotalMaxPoints, '10');
  assert.equal(result.exactSubtotalPoints, '8.5');
  assert.equal(result.publishedGrade, 4.3);
  assert.throws(() => allocateSubitemMaxima({ maxPoints: '0.0001', subitems: [{ itemId: 'a', weightBps: 5000 }, { itemId: 'b', weightBps: 5000 }] }));
  assert.throws(() => allocateSubitemMaxima({ maxPoints: 10, subitems: [{ itemId: 'a', weightBps: 9999 }] }));
  assert.throws(() => allocateSubitemMaxima({ maxPoints: 10, subitems: [{ itemId: 'a', weightBps: 0 }, { itemId: 'b', weightBps: 10000 }] }));
});

test('invalid maxima, statuses and structural coverage fail instead of inventing points', () => {
  for (const maxPoints of [0, -1, NaN, Infinity, 0.00001, '1000000000000', '1.00001', ' 1', '1e1']) {
    assert.throws(() => scoreQuestion({ ...outcome('a'), maxPoints }, policy));
  }
  const items = [{ itemId: 'a', maxPoints: 1 }];
  assert.throws(() => scoreWorkshop({ policy, items: [], results: [] }));
  assert.throws(() => scoreWorkshop({ policy, items: [...items, ...items], results: [outcome('a')] }));
  assert.throws(() => scoreWorkshop({ policy, items, results: [outcome('a'), outcome('a')] }));
  assert.throws(() => scoreWorkshop({ policy, items, results: [outcome('unknown')] }));
  assert.throws(() => scoreQuestion({ ...outcome('a'), maxPoints: 1, status: 'UNKNOWN' as any }, policy));
  assert.throws(() => scoreQuestion({ ...outcome('a'), maxPoints: 1, highestDeliveredLevel: 4 as any }, policy));
});

test('institutional policy is explicit and legacy snapshots are never converted', () => {
  for (const bad of [{ ...policy, helpFactorsBps: undefined }, { ...policy, helpFactorsBps: [10000, 8000, 9000, 4000] }, { ...policy, helpFactorsBps: [10000, 8000, 6000, 0] }]) {
    assert.throws(() => scoreQuestion({ ...outcome('a'), maxPoints: 10 }, bad as any));
  }
  assert.throws(() => requireQuestionHelpPolicy({ kind: 'RUBRIC_LEGACY' }));
  assert.throws(() => requireQuestionHelpPolicy({ id: 'policy', revision: 0, policy }));
  assert.deepEqual(requireQuestionHelpPolicy({ id: 'policy', revision: 1, policy }), policy);
});

test('no second penalty, effort bonus, supplied points or supplied result maximum affects QUESTION_HELP_V1', () => {
  const input = { ...outcome('a', 1), maxPoints: 10, attempts: 999, effortTolerancePercent: 100, rigorLevel: 'RIGOROUS', points: 1000 };
  assert.equal(scoreQuestion(input, policy).points, 8);
  const result = scoreWorkshop({ policy, items: [{ itemId: 'a', maxPoints: 10 }], results: [input] });
  assert.equal(result.subtotalPoints, 8);
  assert.equal(result.totalMaxPoints, 10);
  const legacy = RubricEngine.compute({ criteriaConfigs: [{ id: 'c', name: 'Legacy', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c', level: 1, independenceMode: 'ASSISTED', alignmentStatus: 'MISCONCEPTION', rationale: '', evidenceQuotes: [] }] });
  assert.equal(legacy.suggestedScore, 2.1);
});

test('deterministic properties: bounded, monotone help factors, exact maxima and permutation invariance', () => {
  let seed = 20261116;
  const random = (maximum: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % maximum; };
  for (let i = 0; i < 500; i++) {
    const f1 = 1 + random(9999), f2 = 1 + random(f1), f3 = 1 + random(f2);
    const varied: AssessmentPolicy = { ...policy, helpFactorsBps: [10000, f1, f2, f3], decimals: random(5) };
    const units = 1 + random(100000000), maxPoints = (units / 10000).toFixed(4);
    const scores = ([0, 1, 2, 3] as const).map(level => scoreQuestion({ ...outcome('a', level), maxPoints }, varied));
    const amounts = scores.map(score => exactUnits(score.exactPoints!));
    assert.equal(amounts[0], BigInt(units) * 10000n);
    for (let j = 1; j < amounts.length; j++) { assert.ok(amounts[j] > 0n); assert.ok(amounts[j] <= amounts[j - 1]); }
    const items = [{ itemId: 'a', maxPoints }, { itemId: 'b', maxPoints: '0.0001' }];
    const results = [outcome('a', 3), outcome('b')];
    const forward = scoreWorkshop({ policy: varied, items, results });
    const reverse = scoreWorkshop({ policy: varied, items: [...items].reverse(), results: [...results].reverse() });
    assert.equal(forward.exactSubtotalPoints, reverse.exactSubtotalPoints);
    assert.deepEqual(forward.exactGrade, reverse.exactGrade);
    assert.equal(forward.publishedGradeExact, reverse.publishedGradeExact);
    assert.ok(forward.publishedGrade! >= 0 && forward.publishedGrade! <= 5);
  }
});

test('calculation does not mutate the frozen policy or published item definitions', () => {
  const frozen = Object.freeze({ ...policy, helpFactorsBps: Object.freeze([...policy.helpFactorsBps]) }) as unknown as AssessmentPolicy;
  const items = [{ itemId: 'a', maxPoints: 10 }], results = [outcome('a', 1)];
  const before = JSON.stringify({ frozen, items, results });
  scoreWorkshop({ policy: frozen, items, results });
  assert.equal(JSON.stringify({ frozen, items, results }), before);
});
