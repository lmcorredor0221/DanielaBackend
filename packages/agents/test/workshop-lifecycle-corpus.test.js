import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EvaluationService } from '../dist/index.js';
import {
  replayWorkshopLifecycleCorpus,
  validateWorkshopLifecycleCorpus
} from './helpers/workshop-lifecycle-corpus-runner.js';

const corpusPath = fileURLToPath(new URL('../eval-corpus/workshop-lifecycle.jsonl', import.meta.url));
const corpus = fs.readFileSync(corpusPath, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(JSON.parse);

test('TT11 L3: corpus del ciclo versionado conserva procedencia, ayudas y revisión pendiente', async t => {
  const report = await replayWorkshopLifecycleCorpus(corpus, EvaluationService);
  const { inventory, metrics, rows } = report;

  assert.equal(inventory.caseCount, 12);
  assert.equal(inventory.uniqueIds, 12);
  assert.equal(inventory.evaluationCases, 10);
  assert.equal(inventory.guardOnlyCases, 2);
  assert.deepEqual(inventory.creationModes, ['AI', 'DOCUMENT', 'MANUAL']);
  assert.equal(inventory.humanReviewedCount, 0, 'El fixture no atribuye aprobación humana inexistente.');
  assert.equal(inventory.pendingReviewCount, 12);
  assert.deepEqual(inventory.deliveredHelpLevels, [1, 2, 3]);
  assert.equal(inventory.blockedHelpCases, 1);
  assert.equal(inventory.sourceBoundaryCases, 5);
  assert.equal(inventory.snapshotHashes.length, 12);
  assert.ok(inventory.snapshotHashes.every(snapshot => /^[a-f0-9]{64}$/.test(snapshot.hash)));

  assert.equal(metrics.evaluated, 10);
  assert.equal(metrics.proposals, 6);
  assert.equal(metrics.abstentions, 4);
  assert.equal(metrics.verifiedMath, 7);
  assert.equal(metrics.inconsistentMath, 1);
  assert.equal(metrics.unverifiableMath, 2);
  assert.equal(metrics.missingContext, 1);
  assert.equal(metrics.conflictingContext, 1);
  assert.equal(metrics.automaticPublications, 0, 'El endpoint real conserva revisión docente obligatoria.');
  assert.equal(metrics.humanReviewed, 0);

  const byId = new Map(rows.map(row => [row.id, row]));
  const independent = byId.get('tt11_l3_eval_01_numeric_independent').score;
  for (const id of [
    'tt11_l3_eval_08_help_level_1',
    'tt11_l3_eval_09_help_level_2',
    'tt11_l3_eval_10_help_level_3'
  ]) {
    assert.ok(byId.get(id).score < independent, `${id} debe conservar penalización por ayuda`);
    assert.equal(byId.get(id).independenceMode, 'ASSISTED');
  }

  const corpusHash = await import('node:crypto').then(({ default: crypto }) =>
    crypto.createHash('sha256').update(fs.readFileSync(corpusPath)).digest('hex'));
  t.diagnostic(JSON.stringify({
    corpusPath: 'packages/agents/eval-corpus/workshop-lifecycle.jsonl',
    corpusSha256: corpusHash,
    inventory,
    metrics,
    byCreationMode: report.byCreationMode,
    rows
  }));
});

test('TT11 L3: schema rechaza fuentes fuera de alcance, ayudas no acreditadas y review inventada', () => {
  const valid = corpus[0];
  assert.throws(() => validateWorkshopLifecycleCorpus([valid, valid]), /Duplicate lifecycle case id/);
  assert.throws(() => validateWorkshopLifecycleCorpus([{
    ...valid,
    sourceAdmission: { ...valid.sourceAdmission, retrievedSourceIds: ['src_foreign'] }
  }]), /retrieved source is not authorized/);
  assert.throws(() => validateWorkshopLifecycleCorpus([{
    ...valid,
    studentEvidence: { ...valid.studentEvidence, hintsUsed: 1 }
  }]), /hintsUsed must equal delivered help events/);
  assert.throws(() => validateWorkshopLifecycleCorpus([{
    ...valid,
    review: { status: 'PENDING_REVIEW', reviewerId: 'teacher_fixture', reviewedAt: '2026-11-17T00:00:00Z' }
  }]), /pending cases cannot claim human review metadata/);
  assert.throws(() => validateWorkshopLifecycleCorpus([{
    ...valid,
    review: { status: 'APPROVED', reviewerId: 'teacher_fixture', reviewedAt: '2026-11-17T00:00:00Z' }
  }]), /approved case needs reviewedHash/);
});
