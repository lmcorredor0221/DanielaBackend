import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  buildHistogram,
  computeCohortStatistics,
  normalReference,
  simulateCohortCalibration
} from '../src/assessment/cohort-statistics.js';
import { CohortCalibrationApplySchema, CohortCalibrationPreviewSchema } from '../../contracts/src/api/cohort-calibration.schema.js';
import { CohortCalibrationPolicySchema } from '../../contracts/src/cohort-calibration.js';

const grades = (scores: readonly (number | string)[]) => scores.map((score, index) => ({
  gradeId: `grade-${index}`,
  studentId: `student-${index}`,
  sessionId: `session-${index}`,
  beforeRevisionId: `revision-${index}`,
  score
}));

test('GC01 statistics produce canonical population values and 0-5 density bins', () => {
  const stats = computeCohortStatistics([1, 2, 3, 4, 5]);
  assert.equal(stats.n, 5);
  assert.equal(stats.mean, 3);
  assert.equal(stats.median, 3);
  assert.equal(stats.min, 1);
  assert.equal(stats.max, 5);
  assert.equal(stats.standardDeviation, Math.sqrt(2));
  assert.equal(stats.skewness, 0);

  const bins = buildHistogram([0, 0.5, 1, 4.9999, 5]);
  assert.equal(bins.length, 10);
  assert.equal(bins.reduce((sum, bin) => sum + bin.count, 0), 5);
  assert.equal(bins.at(-1)?.count, 2);
  assert.ok(bins.every(bin => Number.isFinite(bin.density)));
});

test('GC01 handles empty, small, constant and zero-variance cohorts without NaN', () => {
  const empty = computeCohortStatistics([]);
  assert.deepEqual({ n: empty.n, mean: empty.mean, median: empty.median, skewness: empty.skewness },
    { n: 0, mean: null, median: null, skewness: null });
  assert.equal(buildHistogram([]).reduce((sum, bin) => sum + bin.count, 0), 0);
  const one = computeCohortStatistics([2]);
  assert.equal(one.standardDeviation, 0);
  assert.equal(one.skewness, null);
  assert.deepEqual(normalReference(one), []);
  assert.equal(computeCohortStatistics([1, 2]).skewness, null);
  const constant = computeCohortStatistics([3, 3, 3]);
  assert.equal(constant.standardDeviation, 0);
  assert.equal(constant.skewness, null);
  assert.deepEqual(normalReference(constant), []);
  assert.ok(normalReference(computeCohortStatistics([1, 2, 3, 4, 5])).every(point =>
    Number.isFinite(point.x) && Number.isFinite(point.density)));
});

test('GC01 positive delta honors decimal rounding, top cap and no-harm', () => {
  const result = simulateCohortCalibration({ grades: grades([1, 2, 3, 4, 5]), parameters: { mode: 'POSITIVE_DELTA', delta: '1' }, decimals: 2 });
  assert.equal(result.status, 'READY');
  assert.equal(result.after.mean, 3.8);
  assert.deepEqual(result.impacts.map(row => row.afterScore), ['2', '3', '4', '5', '5']);
  assert.ok(result.impacts.every(row => Number(row.afterScore) >= Number(row.beforeScore) && Number(row.afterScore) <= 5));
  const capped = simulateCohortCalibration({ grades: grades(['4.995', 5]), parameters: { mode: 'POSITIVE_DELTA', delta: '0.02' }, decimals: 2 });
  assert.deepEqual(capped.impacts.map(row => row.afterScore), ['5', '5']);
  assert.equal(capped.status, 'READY');
  assert.equal(simulateCohortCalibration({ grades: grades([1, 2]), parameters: { mode: 'POSITIVE_DELTA', delta: '0' }, decimals: 1 }).status, 'NO_CHANGES');
});

test('GC01 target mean solves uniform increase after rounding and refuses a decrease', () => {
  const result = simulateCohortCalibration({ grades: grades([1, 2, 3, 4, 5]), parameters: { mode: 'TARGET_MEAN', targetMean: '4' }, decimals: 2 });
  assert.equal(result.status, 'READY');
  assert.equal(result.achievedMean, 4.004);
  assert.ok(result.achievedMean! >= 4, 'La media publicada debe alcanzar el objetivo, aunque el redondeo cause un pequeño exceso.');
  assert.ok(result.impacts.every(row => Number(row.afterScore) >= Number(row.beforeScore)));
  assert.equal(simulateCohortCalibration({ grades: grades([1, 2, 3]), parameters: { mode: 'TARGET_MEAN', targetMean: '2' }, decimals: 2 }).status, 'NO_CHANGES');
  assert.throws(() => simulateCohortCalibration({ grades: grades([3, 4]), parameters: { mode: 'TARGET_MEAN', targetMean: '2' }, decimals: 2 }), /no puede reducir/);
  assert.throws(() => simulateCohortCalibration({ grades: grades([4]), parameters: { mode: 'POSITIVE_DELTA', delta: '1' }, decimals: 2, scaleMax: 10 }), /escala institucional 0–5/);
});

test('GC01 rejects invalid precision, duplicates, nonfinite, negative and out-of-scale values', () => {
  assert.throws(() => computeCohortStatistics([NaN]));
  assert.throws(() => computeCohortStatistics([-0.1]));
  assert.throws(() => computeCohortStatistics([5.1]));
  assert.throws(() => computeCohortStatistics(['1.00001']));
  assert.throws(() => buildHistogram([1], 5, 0));
  assert.throws(() => simulateCohortCalibration({ grades: [...grades([1]), ...grades([2])], parameters: { mode: 'POSITIVE_DELTA', delta: '1' }, decimals: 1 }));
  assert.throws(() => simulateCohortCalibration({ grades: grades([1]), parameters: { mode: 'POSITIVE_DELTA', delta: '-1' }, decimals: 1 }));
});

test('GC01 request contracts are strict and accept both calibration methods', () => {
  assert.equal(CohortCalibrationPreviewSchema.body.safeParse({ assignmentId: 'a1', parameters: { mode: 'POSITIVE_DELTA', delta: '0.2' } }).success, true);
  assert.equal(CohortCalibrationPreviewSchema.body.safeParse({ assignmentId: 'a1', parameters: { mode: 'TARGET_MEAN', targetMean: '4.2' } }).success, true);
  assert.equal(CohortCalibrationPreviewSchema.body.safeParse({ assignmentId: 'a1', parameters: { mode: 'TARGET_MEAN', delta: '1' } }).success, false);
  assert.equal(CohortCalibrationApplySchema.body.safeParse({ assignmentId: 'a', parameters: { mode: 'TARGET_MEAN', targetMean: 4 }, expectedSnapshotHash: 'a'.repeat(64), policyRevision: 1, reason: 'Ajuste revisado', requestKey: 'key-1', studentId: 'forged' }).success, false);
  const policy = { schemaVersion: 1, calibrationEnabled: false, minCohortSize: 5, allowedModes: ['POSITIVE_DELTA', 'TARGET_MEAN'], allowDecreaseOnRevert: false, studentHistoryVisibility: 'OWN_SUMMARY', maxOperationSize: 1000 };
  assert.equal(CohortCalibrationPolicySchema.safeParse(policy).success, true);
  assert.equal(CohortCalibrationPolicySchema.safeParse({ ...policy, allowedModes: ['POSITIVE_DELTA', 'POSITIVE_DELTA'] }).success, false);
});

test('GC01 property: finite published scores yield deterministic, capped no-harm simulations', () => {
  fc.assert(fc.property(
    fc.array(fc.integer({ min: 0, max: 50000 }), { minLength: 1, maxLength: 30 }),
    fc.integer({ min: 0, max: 50000 }),
    fc.integer({ min: 0, max: 4 }),
    (rawScores, rawDelta, decimals) => {
      const scoreValues = rawScores.map(value => (value / 10000).toFixed(4));
      const delta = (rawDelta / 10000).toFixed(4);
      const input = { grades: grades(scoreValues), parameters: { mode: 'POSITIVE_DELTA' as const, delta }, decimals };
      const first = simulateCohortCalibration(input);
      const second = simulateCohortCalibration(input);
      assert.deepEqual(first, second);
      assert.ok(first.impacts.every(row => Number(row.afterScore) >= Number(row.beforeScore) && Number(row.afterScore) <= 5));
      assert.equal(buildHistogram(scoreValues).reduce((sum, bin) => sum + bin.count, 0), scoreValues.length);
    }
  ), { numRuns: 150 });
});
