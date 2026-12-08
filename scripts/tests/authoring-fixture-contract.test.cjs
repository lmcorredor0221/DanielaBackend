'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sha256Lf, validateHybridReplay, validateHybridReplayFiles } = require('../../test/fixtures/authoring/validate.cjs');
const { preflightDisposableRun, ROOT } = require('../exec/run-disposable-tests.cjs');
const { preflightSelectedSpecs, assertRequiredDatabaseSchemas, verifyDisposablePublicSchema } = require('../exec/run-e2e.cjs');

function validDocuments() {
  const corpus = { version: 1, cases: [{ id: 'q1-correct', question: 'Resuelve', answer: '2', expected: 'CORRECT' }] };
  const replay = { results: [{ id: 'q1-correct', actual: 'CORRECT', requests: [{ response: { output: { reply: JSON.stringify({ relevance: 'RELEVANT' }) } } }] }] };
  return { corpus, replay };
}

function manifestFor(corpus, replay) {
  return [
    { fixture: 'hybrid-corpus.json', sourceSha256: 'a'.repeat(64), fixtureSha256: sha256Lf(Buffer.from(JSON.stringify(corpus) + '\n')) },
    { fixture: 'hybrid-replay.json', sourceSha256: 'b'.repeat(64), fixtureSha256: sha256Lf(Buffer.from(JSON.stringify(replay) + '\n')) }
  ];
}

test('hybrid fixture contract accepts complete IDs, actual outcomes, registered replies and LF hashes', () => {
  const { corpus, replay } = validDocuments();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daniela-hybrid-contract-'));
  try {
    fs.writeFileSync(path.join(dir, 'hybrid-corpus.json'), JSON.stringify(corpus, null, 2).replace(/\n/g, '\r\n') + '\r\n');
    fs.writeFileSync(path.join(dir, 'hybrid-replay.json'), JSON.stringify(replay, null, 2).replace(/\n/g, '\r\n') + '\r\n');
    const manifest = [
      { fixture: 'hybrid-corpus.json', sourceSha256: 'a'.repeat(64), fixtureSha256: sha256Lf(fs.readFileSync(path.join(dir, 'hybrid-corpus.json'))) },
      { fixture: 'hybrid-replay.json', sourceSha256: 'b'.repeat(64), fixtureSha256: sha256Lf(fs.readFileSync(path.join(dir, 'hybrid-replay.json'))) }
    ];
    const result = validateHybridReplay(corpus, replay, manifest, { fixtureDir: dir });
    assert.equal(result.status, 'PASS');
    assert.equal(result.summary.matchedIds, 1);
    assert.equal(result.summary.casesWithActual, 1);
    assert.equal(result.summary.registeredReplyCount, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hybrid fixture blocks missing actual instead of copying the expected label', () => {
  const { corpus, replay } = validDocuments();
  delete replay.results[0].actual;
  const result = validateHybridReplay(corpus, replay, manifestFor(corpus, replay));
  assert.equal(result.status, 'BLOCKED');
  assert.deepEqual(result.issues.filter(issue => issue.code === 'ACTUAL_MISSING').map(issue => issue.ids), [['q1-correct']]);
  assert.equal(result.summary.casesReady, 0);
});

test('hybrid fixture reports invalid or unmatched IDs, outcomes, replies and hashes by contract category', () => {
  const { corpus, replay } = validDocuments();
  corpus.cases.push({ id: 'bad id', question: 'Otra', answer: '3', expected: 'UNKNOWN' });
  corpus.cases.push({ id: 'q2-missing', question: 'Falta replay', answer: '4', expected: 'PARTIAL' });
  replay.results[0].requests[0].response.output.reply = '{malformed json';
  replay.results.push({ id: 'extra-case', actual: 'CORRECT', requests: [{ response: { output: { reply: '{bad json' } } }] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daniela-hybrid-invalid-'));
  try {
    const corpusBytes = Buffer.from(JSON.stringify(corpus) + '\n');
    const replayBytes = Buffer.from(JSON.stringify(replay) + '\n');
    fs.writeFileSync(path.join(dir, 'hybrid-corpus.json'), corpusBytes);
    fs.writeFileSync(path.join(dir, 'hybrid-replay.json'), replayBytes);
    const manifest = [
      { fixture: 'hybrid-corpus.json', sourceSha256: 'a'.repeat(64), fixtureSha256: sha256Lf(corpusBytes) },
      { fixture: 'hybrid-replay.json', sourceSha256: 'b'.repeat(64), fixtureSha256: '0'.repeat(64) }
    ];
    const result = validateHybridReplay(corpus, replay, manifest, { fixtureDir: dir });
    const codes = new Set(result.issues.map(issue => issue.code));
    for (const code of ['CORPUS_ID_INVALID', 'EXPECTED_OUTCOME_INVALID', 'REPLAY_IDS_MISSING', 'REPLAY_IDS_UNREGISTERED', 'FIXTURE_HASH_MISMATCH', 'REGISTERED_REPLY_INVALID']) {
      assert.ok(codes.has(code), `expected ${code}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('checked-in replay is contract-blocked only for the missing actual outcomes', () => {
  const fixtureDir = path.resolve(__dirname, '../../test/fixtures/authoring');
  const result = validateHybridReplayFiles(fixtureDir);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.summary.corpusCases, 28);
  assert.equal(result.summary.replayCases, 28);
  assert.equal(result.summary.matchedIds, 28);
  assert.equal(result.summary.casesWithRegisteredReply, 28);
  assert.equal(result.summary.casesWithActual, 0);
  assert.deepEqual(result.issues.map(issue => issue.code), ['ACTUAL_MISSING']);
  assert.equal(result.issues[0].ids.length, 28);
});

test('disposable runner rejects missing or out-of-root test targets before allocating its database', () => {
  const valid = preflightDisposableRun(['scripts/tests/authoring-fixture-contract.test.cjs'], ROOT);
  assert.equal(valid.status, 'PASS');
  assert.equal(valid.resolvedFiles[0], 'scripts/tests/authoring-fixture-contract.test.cjs');
  const missing = preflightDisposableRun(['scripts/tests/no-such-target.test.cjs'], ROOT);
  assert.equal(missing.status, 'BLOCKED');
  assert.equal(missing.errors[0].code, 'TARGET_MISSING_OR_OUTSIDE_ROOT');
  const e2eDirectory = preflightDisposableRun(['e2e'], ROOT);
  assert.equal(e2eDirectory.status, 'BLOCKED');
  assert.equal(e2eDirectory.errors[0].code, 'TARGET_HAS_NO_TESTS');
});

test('E2E preflight blocks only HYBRID when actual outcomes are absent and leaves other families runnable', () => {
  const fingerprint = { algorithm: 'sha256', value: 'f'.repeat(64) };
  const options = { chromiumPath: process.execPath };
  const hybrid = preflightSelectedSpecs(['e2e/hybrid-science-evaluation.spec.js'], fingerprint, ROOT, options);
  assert.equal(hybrid.status, 'BLOCKED');
  assert.equal(hybrid.families[0].family, 'HYBRID');
  assert.ok(hybrid.families[0].issues.some(issue => issue.code === 'HYBRID_FIXTURE_ACTUAL_MISSING'));
  const authoring = preflightSelectedSpecs(['e2e/authoring-ui.spec.js'], fingerprint, ROOT, options);
  assert.equal(authoring.status, 'PASS');
  assert.equal(authoring.families[0].checks.fixture.status, 'NOT_REQUIRED');
  const mixed = preflightSelectedSpecs([
    'e2e/hybrid-science-evaluation.spec.js',
    'e2e/authoring-ui.spec.js'
  ], fingerprint, ROOT, options);
  assert.equal(mixed.status, 'PARTIAL');
  assert.deepEqual(mixed.blockedFamilies, ['HYBRID']);
  assert.deepEqual(mixed.runnableSpecs, ['e2e/authoring-ui.spec.js']);
});

test('E2E database schema preflight requires public in the disposable database itself', () => {
  assert.deepEqual(assertRequiredDatabaseSchemas(['public', 'test_e2e_abc']), {
    status: 'PASS', required: ['public'], available: ['public', 'test_e2e_abc']
  });
  assert.throws(() => assertRequiredDatabaseSchemas(['test_e2e_abc']), /search_path no demuestra/);
});

test('E2E database schema preflight finds public in the runner-owned disposable database', async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'this integration check runs only through run-disposable-tests.cjs');
  const result = await verifyDisposablePublicSchema(process.env.TEST_DATABASE_URL);
  assert.equal(result.status, 'PASS');
  assert.ok(result.port > 0 && result.port !== 5432);
  assert.deepEqual(result.schemaCheck.required, ['public']);
});
