import test from 'node:test';
import assert from 'node:assert/strict';
import { canTransitionLicensePeriod, isLicensePeriodActiveAt, validateLicenseAmendment, validateLicenseCapacity, validateLicensePeriodWindow } from '../src/licensing/license-period.js';

test('license windows are semi-open and periods stay independent', () => {
  const first = { status: 'CONFIRMED' as const, startAt: 100, endAt: 200 };
  const second = { status: 'CONFIRMED' as const, startAt: 200, endAt: 300 };
  validateLicensePeriodWindow(first.startAt, first.endAt);
  assert.equal(isLicensePeriodActiveAt(first, 199), true);
  assert.equal(isLicensePeriodActiveAt(first, 200), false);
  assert.equal(isLicensePeriodActiveAt(second, 200), true);
  assert.equal(canTransitionLicensePeriod('DRAFT', 'CONFIRMED'), true);
  assert.equal(canTransitionLicensePeriod('CLOSED', 'CONFIRMED'), false);
});

test('invalid window/capacity and reductions below activations fail explicitly', () => {
  assert.throws(() => validateLicensePeriodWindow(20, 20), /LICENSE_PERIOD_INVALID_WINDOW/);
  assert.throws(() => validateLicenseCapacity(0), /LICENSE_PERIOD_INVALID_CAPACITY/);
  assert.throws(() => validateLicenseAmendment({ currentVersion: 1, expectedVersion: 1, currentCapacity: 20, capacity: 9, activeLicenses: 10 }),
    /LICENSE_PERIOD_CAPACITY_BELOW_USAGE/);
  assert.throws(() => validateLicenseAmendment({ currentVersion: 2, expectedVersion: 1, currentCapacity: 20, capacity: 30, activeLicenses: 10 }),
    /LICENSE_PERIOD_VERSION_CONFLICT/);
  assert.equal(canTransitionLicensePeriod('CONFIRMED', 'CLOSED'), true);
});
