'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  collectTargets, discoverSpecs, createRunId, createRunLayout,
  writeJsonAtomic, readReporterSummary, computeInputFingerprint, runSpec
} = require('./run-e2e.cjs');
const IncrementalReporter = require('./e2e-reporter.cjs');

test('E2E runner preserves spec order, deduplicates and forwards only Playwright options', () => {
  const result = collectTargets([
    'e2e/pilot-magic-link.spec.js',
    'e2e/pilot-email-access.spec.js',
    'e2e/pilot-magic-link.spec.js',
    '--workers=1',
    '--grep',
    'PA14'
  ]);
  assert.deepEqual(result.specs, ['e2e/pilot-magic-link.spec.js', 'e2e/pilot-email-access.spec.js']);
  assert.deepEqual(result.playwrightArgs, ['--grep', 'PA14']);
  assert.equal(result.fullClosure, false);
});

test('E2E runner rejects spec paths outside the e2e directory', () => {
  assert.throws(() => collectTargets(['../outside.spec.js']), /dentro de e2e/);
});

test('E2E runner refuses implicit full discovery and requires explicit full closure', () => {
  assert.throws(() => collectTargets([]), /al menos una spec o --full-closure/);
  const selection = collectTargets(['--full-closure']);
  assert.equal(selection.fullClosure, true);
  assert.deepEqual(selection.specs, []);
  assert.throws(() => collectTargets(['--full-closure', 'e2e/pilot-magic-link.spec.js']), /no ambos/);
});

test('E2E runner prevents output outside ignored recovery directory and reporter override', () => {
  assert.throws(() => collectTargets(['e2e/pilot-magic-link.spec.js', '--output=docs']), /test-results\/recovery/);
  assert.throws(() => collectTargets(['e2e/pilot-magic-link.spec.js', '--reporter=list']), /reporter incremental/);
  assert.throws(() => collectTargets(['e2e/pilot-magic-link.spec.js', '--workers=2']), /exactamente un worker/);
});

test('default discovery returns only sorted Playwright specs under e2e/', () => {
  const specs = discoverSpecs();
  assert.ok(specs.length > 0);
  assert.deepEqual(specs, [...specs].sort());
  assert.ok(specs.every(file => file.startsWith('e2e/') && /\.spec\.(?:js|mjs|cjs|ts)$/i.test(file)));
});

test('E2E runner creates a distinct directory for every selected spec and run', () => {
  const base = path.resolve('test-results/recovery');
  const first = createRunLayout(base, 'run-a', ['e2e/a.spec.js', 'e2e/b.spec.js']);
  const second = createRunLayout(base, 'run-b', ['e2e/a.spec.js', 'e2e/b.spec.js']);
  assert.notEqual(first.runRoot, second.runRoot);
  assert.notEqual(first.specDirs['e2e/a.spec.js'], first.specDirs['e2e/b.spec.js']);
  assert.ok(Object.values(first.specDirs).every(dir => dir.startsWith(first.runRoot)));
  assert.match(createRunId(new Date('2026-12-08T00:00:00.000Z'), 42, 'abcd'), /42-abcd$/);
});

test('E2E selection fingerprint includes candidate and focal inputs', () => {
  const fingerprint = computeInputFingerprint(['e2e/pilot-magic-link.spec.js'], undefined, {
    gitValue: args => args[0] === 'rev-parse' ? 'f'.repeat(40) : null,
    gitWorkspaceDigest: (cwd, trackedPaths) => `${path.basename(cwd)}:${trackedPaths.join(',')}`
  });
  assert.match(fingerprint.value, /^[a-f0-9]{64}$/);
  assert.equal(fingerprint.algorithm, 'sha256');
  assert.ok(fingerprint.identity.fileHashes['e2e/pilot-magic-link.spec.js']);
});

test('atomic runner receipt is readable and summary detects absent final reporter event', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daniela-e2e-receipt-'));
  try {
    const receiptPath = path.join(dir, 'selection.json');
    writeJsonAtomic(receiptPath, { status: 'RUNNING', targets: ['e2e/example.spec.js'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(receiptPath, 'utf8')), {
      status: 'RUNNING', targets: ['e2e/example.spec.js']
    });
    const absent = readReporterSummary(path.join(dir, 'cases.jsonl'));
    assert.equal(absent.runFinished, false);
    assert.equal(absent.completed, 0);
    const interruptedPath = path.join(dir, 'interrupted.jsonl');
    fs.writeFileSync(interruptedPath, '{"type":"case_started"}\n{"type":"case_finished"', 'utf8');
    const interrupted = readReporterSummary(interruptedPath);
    assert.equal(interrupted.started, 1);
    assert.equal(interrupted.completed, 0);
    assert.equal(interrupted.malformedTail, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental reporter flushes start/end events and marks an interrupted case recoverable', () => {
  const base = path.resolve('test-results/recovery');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'reporter-test-'));
  const previous = {
    output: process.env.DANIELA_E2E_OUTPUT_DIR,
    log: process.env.DANIELA_E2E_CASE_LOG,
    runId: process.env.DANIELA_E2E_RUN_ID,
    spec: process.env.DANIELA_E2E_SPEC
  };
  try {
    const log = path.join(dir, 'cases.jsonl');
    process.env.DANIELA_E2E_OUTPUT_DIR = dir;
    process.env.DANIELA_E2E_CASE_LOG = log;
    process.env.DANIELA_E2E_RUN_ID = 'unit-run';
    process.env.DANIELA_E2E_SPEC = 'e2e/unit.spec.js';
    const reporter = new IncrementalReporter();
    const mockTest = {
      location: { file: path.resolve('e2e/unit.spec.js'), line: 7 },
      titlePath: () => ['chromium', 'unit case'],
      expectedStatus: 'passed',
      results: []
    };
    reporter.onBegin({ workers: 1 }, { allTests: () => [mockTest] });
    reporter.onTestBegin(mockTest);
    const partial = readReporterSummary(log);
    assert.equal(partial.started, 1);
    assert.equal(partial.completed, 0);
    assert.equal(partial.runFinished, false);
    reporter.onTestEnd(mockTest, {
      status: 'passed', retry: 0, duration: 4, errors: []
    });
    reporter.onEnd({ status: 'passed' });
    const complete = readReporterSummary(log);
    assert.equal(complete.runFinished, true);
    assert.equal(complete.tests, 1);
    assert.equal(complete.completed, 1);
    assert.equal(complete.failed, 0);
  } finally {
    for (const [key, value] of Object.entries({
      DANIELA_E2E_OUTPUT_DIR: previous.output,
      DANIELA_E2E_CASE_LOG: previous.log,
      DANIELA_E2E_RUN_ID: previous.runId,
      DANIELA_E2E_SPEC: previous.spec
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental reporter redacts credentials and counts failed cases', () => {
  const base = path.resolve('test-results/recovery');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'reporter-failure-test-'));
  const previous = {
    output: process.env.DANIELA_E2E_OUTPUT_DIR,
    log: process.env.DANIELA_E2E_CASE_LOG,
    runId: process.env.DANIELA_E2E_RUN_ID,
    spec: process.env.DANIELA_E2E_SPEC
  };
  try {
    const log = path.join(dir, 'cases.jsonl');
    process.env.DANIELA_E2E_OUTPUT_DIR = dir;
    process.env.DANIELA_E2E_CASE_LOG = log;
    process.env.DANIELA_E2E_RUN_ID = 'failure-run';
    process.env.DANIELA_E2E_SPEC = 'e2e/unit.spec.js';
    const reporter = new IncrementalReporter();
    const mockTest = {
      location: { file: path.resolve('e2e/unit.spec.js'), line: 11 },
      titlePath: () => ['chromium', 'failure case'],
      expectedStatus: 'passed',
      results: []
    };
    reporter.onBegin({ workers: 1 }, { allTests: () => [mockTest] });
    reporter.onTestBegin(mockTest);
    reporter.onTestEnd(mockTest, {
      status: 'failed', retry: 0, duration: 5,
      errors: [{ message: 'password=topsecret user@example.com sk-abcdefghijklmnop1234' }]
    });
    reporter.onEnd({ status: 'failed' });
    const lines = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const result = lines.find(event => event.type === 'case_finished');
    const summary = lines.find(event => event.type === 'run_finished');
    assert.equal(summary.failedTests, 1);
    assert.match(result.errors[0], /password=\[REDACTED\]/);
    assert.match(result.errors[0], /\[EMAIL\]/);
    assert.doesNotMatch(result.errors[0], /topsecret|sk-abcdefghijklmnop1234/);
  } finally {
    for (const [key, value] of Object.entries({
      DANIELA_E2E_OUTPUT_DIR: previous.output,
      DANIELA_E2E_CASE_LOG: previous.log,
      DANIELA_E2E_RUN_ID: previous.runId,
      DANIELA_E2E_SPEC: previous.spec
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E runner preserves partial case log and exits failed after a timed-out child', () => {
  const base = path.resolve('test-results/recovery');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'timeout-test-'));
  const specDir = path.join(dir, 'spec-output');
  try {
    const result = runSpec('e2e/fake-timeout.spec.js', [], {}, specDir, (_executable, _args, options) => {
      fs.writeFileSync(options.env.DANIELA_E2E_CASE_LOG, JSON.stringify({
        type: 'case_started', caseId: 'synthetic-timeout-case'
      }) + '\n', 'utf8');
      return { error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGTERM', pid: 12345 };
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.childPid, 12345, 'the runner records the exact child PID it started');
    assert.equal(result.timedOut, true);
    assert.equal(result.started, 1);
    assert.equal(result.completed, 0);
    assert.equal(result.runFinished, false);
    assert.equal(result.malformedTail, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
