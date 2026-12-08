'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const OUTCOMES = new Set(['CORRECT', 'PARTIAL', 'INCORRECT']);
const REQUIRED_FIXTURES = ['hybrid-corpus.json', 'hybrid-replay.json'];
const ID_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i;

function normalizedUtf8(bytes) {
  return Buffer.from(bytes.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8');
}

function sha256Lf(bytes) {
  return crypto.createHash('sha256').update(normalizedUtf8(bytes)).digest('hex');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function validateHybridReplay(corpus, replay, manifest, options = {}) {
  const issues = [];
  const add = (code, details = {}) => issues.push({ code, ...details });
  const fixtureDir = options.fixtureDir;
  const corpusFile = options.corpusFile || 'hybrid-corpus.json';
  const replayFile = options.replayFile || 'hybrid-replay.json';
  const corpusCases = Array.isArray(corpus?.cases) ? corpus.cases : [];
  const replayCases = Array.isArray(replay?.results) ? replay.results : [];
  const manifestRows = Array.isArray(manifest) ? manifest : [];

  if (!Array.isArray(corpus?.cases)) add('CORPUS_CASES_INVALID');
  if (!Array.isArray(replay?.results)) add('REPLAY_RESULTS_INVALID');
  if (!Array.isArray(manifest)) add('MANIFEST_INVALID');

  const manifestByName = new Map();
  for (const row of manifestRows) {
    if (!row || typeof row.fixture !== 'string') continue;
    if (manifestByName.has(row.fixture)) add('MANIFEST_DUPLICATE_FIXTURE', { fixture: row.fixture });
    else manifestByName.set(row.fixture, row);
  }

  const checkedHashes = [];
  for (const fixture of [corpusFile, replayFile]) {
    const entry = manifestByName.get(fixture);
    if (!entry) {
      add('MANIFEST_FIXTURE_MISSING', { fixture });
      continue;
    }
    if (!/^[a-f0-9]{64}$/i.test(entry.sourceSha256 || '')) {
      add('SOURCE_SHA256_INVALID', { fixture });
    }
    if (!/^[a-f0-9]{64}$/i.test(entry.fixtureSha256 || '')) {
      add('FIXTURE_SHA256_INVALID', { fixture });
      continue;
    }
    if (fixtureDir) {
      const filePath = path.resolve(fixtureDir, fixture);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        add('FIXTURE_FILE_MISSING', { fixture });
        continue;
      }
      const actualHash = sha256Lf(fs.readFileSync(filePath));
      checkedHashes.push({ fixture, algorithm: 'sha256-utf8-lf', value: actualHash });
      if (actualHash !== entry.fixtureSha256.toLowerCase()) {
        add('FIXTURE_HASH_MISMATCH', { fixture, expected: entry.fixtureSha256, actual: actualHash });
      }
    }
  }

  const idsFor = (rows, kind) => {
    const ids = [];
    const duplicates = [];
    const invalid = [];
    for (const row of rows) {
      const id = row?.id;
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
        invalid.push(typeof id === 'string' ? id : null);
        continue;
      }
      if (ids.includes(id)) duplicates.push(id);
      ids.push(id);
    }
    if (invalid.length) add(`${kind}_ID_INVALID`, { count: invalid.length });
    if (duplicates.length) add(`${kind}_ID_DUPLICATE`, { ids: [...new Set(duplicates)].sort() });
    return new Set(ids);
  };

  const corpusIds = idsFor(corpusCases, 'CORPUS');
  const replayIds = idsFor(replayCases, 'REPLAY');
  const corpusOnly = [...corpusIds].filter(id => !replayIds.has(id)).sort();
  const replayOnly = [...replayIds].filter(id => !corpusIds.has(id)).sort();
  if (corpusOnly.length) add('REPLAY_IDS_MISSING', { ids: corpusOnly });
  if (replayOnly.length) add('REPLAY_IDS_UNREGISTERED', { ids: replayOnly });

  const invalidExpected = corpusCases.filter(row => !OUTCOMES.has(row?.expected)).map(row => row?.id || null);
  if (invalidExpected.length) add('EXPECTED_OUTCOME_INVALID', { ids: invalidExpected });
  const missingAnswers = corpusCases.filter(row => typeof row?.answer !== 'string' || !row.answer.trim()).map(row => row?.id || null);
  if (missingAnswers.length) add('CORPUS_ANSWER_MISSING', { ids: missingAnswers });

  const byId = new Map(replayCases.filter(row => typeof row?.id === 'string').map(row => [row.id, row]));
  const actualMissing = [];
  const actualInvalid = [];
  const replyMissing = [];
  const replyInvalid = [];
  let registeredReplyCount = 0;

  for (const item of corpusCases) {
    const replayItem = byId.get(item?.id);
    if (!replayItem) continue;
    if (replayItem.actual === undefined || replayItem.actual === null || replayItem.actual === '') {
      actualMissing.push(item.id);
    } else if (!OUTCOMES.has(replayItem.actual)) {
      actualInvalid.push(item.id);
    }
    const requests = Array.isArray(replayItem.requests) ? replayItem.requests : [];
    let hasRegisteredReply = false;
    for (const request of requests) {
      const reply = request?.response?.output?.reply;
      if (typeof reply !== 'string' || !reply.trim()) continue;
      try {
        const parsed = JSON.parse(reply);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
        hasRegisteredReply = true;
        registeredReplyCount += 1;
      } catch {
        replyInvalid.push(item.id);
      }
    }
    if (!hasRegisteredReply) replyMissing.push(item.id);
  }

  if (actualMissing.length) add('ACTUAL_MISSING', { ids: actualMissing.sort() });
  if (actualInvalid.length) add('ACTUAL_OUTCOME_INVALID', { ids: actualInvalid.sort() });
  if (replyMissing.length) add('REGISTERED_REPLY_MISSING', { ids: replyMissing.sort() });
  if (replyInvalid.length) add('REGISTERED_REPLY_INVALID', { ids: [...new Set(replyInvalid)].sort() });

  const passedCases = corpusCases.length - new Set([...actualMissing, ...actualInvalid, ...replyMissing, ...replyInvalid]).size;
  return {
    status: issues.length ? 'BLOCKED' : 'PASS',
    issues,
    summary: {
      corpusCases: corpusCases.length,
      replayCases: replayCases.length,
      matchedIds: [...corpusIds].filter(id => replayIds.has(id)).length,
      casesWithActual: corpusCases.length - actualMissing.length - actualInvalid.length,
      casesWithRegisteredReply: corpusCases.length - replyMissing.length,
      registeredReplyCount,
      casesReady: Math.max(0, passedCases),
      checkedHashes
    }
  };
}

function validateHybridReplayFiles(fixtureDir, options = {}) {
  const corpusFile = options.corpusFile || 'hybrid-corpus.json';
  const replayFile = options.replayFile || 'hybrid-replay.json';
  const manifestFile = options.manifestFile || 'manifest.json';
  try {
    const corpus = readJson(path.join(fixtureDir, corpusFile));
    const replay = readJson(path.join(fixtureDir, replayFile));
    const manifest = readJson(path.join(fixtureDir, manifestFile));
    return validateHybridReplay(corpus, replay, manifest, { fixtureDir, corpusFile, replayFile });
  } catch (error) {
    return {
      status: 'BLOCKED',
      issues: [{ code: 'FIXTURE_PREFLIGHT_READ_FAILED', message: String(error.message || error).slice(0, 500) }],
      summary: { corpusCases: 0, replayCases: 0, matchedIds: 0, casesWithActual: 0, casesWithRegisteredReply: 0, registeredReplyCount: 0, casesReady: 0, checkedHashes: [] }
    };
  }
}

module.exports = { OUTCOMES, REQUIRED_FIXTURES, normalizedUtf8, sha256Lf, validateHybridReplay, validateHybridReplayFiles };
