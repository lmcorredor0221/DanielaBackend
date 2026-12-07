'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { collectTargets, discoverSpecs } = require('./run-e2e.cjs');

test('E2E runner preserves requested order, deduplicates specs and forwards Playwright options', () => {
  const result = collectTargets([
    'e2e/pilot-magic-link.spec.js',
    'e2e/pilot-email-access.spec.js',
    'e2e/pilot-magic-link.spec.js',
    '--grep',
    'PA14'
  ]);
  assert.deepEqual(result.specs, ['e2e/pilot-magic-link.spec.js', 'e2e/pilot-email-access.spec.js']);
  assert.deepEqual(result.playwrightArgs, ['--grep', 'PA14']);
});

test('E2E runner rejects spec paths outside the e2e directory', () => {
  assert.throws(() => collectTargets(['../outside.spec.js']), /dentro de e2e/);
});

test('default discovery returns only sorted Playwright specs under e2e/', () => {
  const specs = discoverSpecs();
  assert.ok(specs.length > 0);
  assert.deepEqual(specs, [...specs].sort());
  assert.ok(specs.every(file => file.startsWith('e2e/') && /\.spec\.(?:js|mjs|cjs|ts)$/i.test(file)));
});