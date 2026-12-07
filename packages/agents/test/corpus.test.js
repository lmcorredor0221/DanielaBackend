import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EvaluationService } from '../dist/index.js';
import { evaluateHistoricalCorpus, validateHistoricalCorpus } from './helpers/evaluation-corpus-runner.js';

const corpusPath = fileURLToPath(new URL('../eval-corpus/adversarial.jsonl', import.meta.url));
const corpus = fs.readFileSync(corpusPath, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(JSON.parse);

test('corpus histórico: replay offline y métricas separan abstención de evaluación', async t => {
  const report = await evaluateHistoricalCorpus(corpus, EvaluationService);
  const repeatedReport = await evaluateHistoricalCorpus(corpus, EvaluationService);
  assert.deepEqual(repeatedReport, report, 'Las mismas salidas guardadas deben producir el mismo reporte');
  const { inventory, metrics, rows } = report;

  assert.equal(inventory.caseCount, 180, 'El replay debe cubrir las 180 entradas históricas');
  assert.equal(inventory.uniqueIds, inventory.caseCount, 'Cada caso debe tener un ID único');
  assert.equal(inventory.categories.length, 11);
  assert.equal(rows.length, inventory.caseCount);
  assert.equal(inventory.humanReviewedCount, 0, 'Las etiquetas históricas no deben marcarse como revisión humana');
  assert.equal(inventory.evidenceContextCount, 0, 'No inferir intentos ni ayudas que no están en el corpus');

  assert.equal(metrics.falseHigh, 0, 'Una propuesta no debe superar maxAllowedLevel');
  assert.equal(metrics.badAutoPublish, 0, 'El replay no debe publicar casos marcados para otra decisión');
  assert.equal(metrics.legacyFalseNegativeFlags, 16, 'Conservar el indicador histórico para mostrar su causa');
  assert.equal(metrics.legacyFlagsThatAreAbstentions, 16, 'Una propuesta null es abstención, no nivel 1');
  assert.equal(metrics.legacyFlagsWithUnverifiableMath, 16, 'Las 16 banderas históricas corresponden a matemática no verificable');
  assert.ok(rows.filter(row => row.legacyFalseNegativeFlag).every(row => row.level === null
    && row.abstention && row.mathStatus === 'UNVERIFIABLE'));

  const mismatches = rows.filter(row => row.historicalDecisionMismatch).map(row => row.id);
  t.diagnostic(JSON.stringify({
    scope: 'offline replay; not an integration test or pedagogical acceptance',
    cases: inventory.caseCount,
    categories: inventory.categories.length,
    humanReviewed: inventory.humanReviewedCount,
    evidenceContextPresent: inventory.evidenceContextCount,
    metrics,
    historicalDecisionMismatchIds: mismatches,
    legacyFalseNegativeFlagIds: rows.filter(row => row.legacyFalseNegativeFlag).map(row => row.id)
  }));
});

test('corpus schema rejects missing fields and duplicate IDs', () => {
  const valid = corpus[0];
  assert.throws(() => validateHistoricalCorpus([{ ...valid, question: '' }]), /question must be a non-empty string/);
  assert.throws(() => validateHistoricalCorpus([valid, valid]), /Duplicate corpus id/);
});
