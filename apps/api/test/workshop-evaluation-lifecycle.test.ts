import { resolveSourceImports } from './helpers/source-module.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const file = new URL('../src/application/evaluation/evidence-context.ts', import.meta.url);
const script = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  .replace(/from ['"]@plataforma\/domain['"]/g, `from '${new URL('../../../packages/domain/src/index.ts', import.meta.url).href}'`);
const { buildQuestionEvaluationSnapshot } = await import(`data:text/javascript;base64,${Buffer.from(resolveSourceImports(script, file)).toString('base64')}`);
const policy = { schemaVersion: 1, kind: 'QUESTION_HELP_V1', helpFactorsBps: [10000,8000,6000,4000], scaleMax: 5,
  decimals: 1, rounding: 'HALF_UP', allowAutomaticEvaluation: false, allowAutomaticPublication: false, minConfidence: 90,
  delegation: { helpFactors: false, minFactorBps: 1, maxFactorBps: 9999, minConfidence: false } };
export const fixture = () => ({
  session: { id: 'session', tenant_id: 'tenant', student_id: 'student', assignment_id: 'assignment', version: 8,
    workshop_version_number: 2, scoring_policy: 'QUESTION_HELP_V1', policy_snapshot: { id: 'policy', revision: 1, policy } },
  version: { workshop_id: 'workshop', version_number: 2, content_hash: 'immutable-version' },
  config: { scoringPolicy: 'QUESTION_HELP_V1', evalMode: 'Híbrida', phases: [{ items: ['a','b','c','d'].map(id => ({ id })) }] },
  items: ['a','b','c','d'].map((item_id,item_index) => ({ item_id, max_points: '10.0000', phase_index: 0, item_index,
    config: { id: item_id, question: `Pregunta ${item_id}`, curriculum: { criterionIds: ['criterion'] } } })),
  results: ['CORRECT','CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED'].map((status,i) => ({
    item_id: ['a','b','c','d'][i], workshop_id: 'workshop', version_number: 2, status, cycle_index: i===1||i===2?3:0,
    highest_delivered_level: i===1||i===2?3:0, max_points: '10.0000', points: ['10','4','0',null][i],
    revision: 1, evidence_id: `ev${i}`, verification: { confidence: 99 } })),
  evidence: ['a','b','c','d'].map((_,i) => ({ id: `ev${i}`, student_response: `Respuesta ${i}`, context: { itemId: ['a','b','c','d'][i] } })),
  helps: ['b','c'].flatMap(item_id=>[1,2,3].map(level=>({id:`help_${item_id}_${level}`,item_id,cycle_index:level,help_level:level,content:'Ayuda exacta'}))),
  responses: [{ id: 'response', item_id: 'b', cycle_index: 3, response: 'Respuesta 1', verification: { provider: 'test' } }],
  mappings: [{ item_id: 'a', competency_id: 'competency', objective_id: 'objective', concept_id: 'concept' }]
});

test('pending contributes no zero, keeps all maxima, then resolves 24/40 to 3.0 without a model', () => {
  const input = fixture();
  const before = structuredClone(input);
  const pending = buildQuestionEvaluationSnapshot(input);
  assert.deepEqual(input,before);
  assert.equal(pending.score.exactSubtotalPoints,'14');
  assert.equal(pending.score.exactTotalMaxPoints,'40');
  assert.equal(pending.score.publishedGrade,null);
  assert.equal(pending.score.items[3].exactPoints,null);
  input.results[3] = { ...input.results[3], status: 'CORRECT', points: '10', revision: 2 };
  const resolved = buildQuestionEvaluationSnapshot(input);
  assert.equal(resolved.score.exactSubtotalPoints,'24');
  assert.equal(resolved.score.publishedGradeExact,'3.0');
  assert.notEqual(resolved.snapshotHash,pending.snapshotHash);
  assert.match(resolved.snapshotHash,/^[a-f0-9]{64}$/);
});

test('hash is order independent and pins evidence, helps, policy, verification and curriculum', () => {
  const input = fixture();
  const first = buildQuestionEvaluationSnapshot(input);
  assert.equal(buildQuestionEvaluationSnapshot({ ...input, items:[...input.items].reverse(),results:[...input.results].reverse(),evidence:[...input.evidence].reverse() }).snapshotHash,first.snapshotHash);
  for (const mutate of [
    (i:any) => i.evidence[0].student_response = 'Otra respuesta',
    (i:any) => i.helps[0].content = 'Otra ayuda',
    (i:any) => i.session.policy_snapshot.policy.minConfidence = 95,
    (i:any) => i.results[0].verification.provider = 'Otro proveedor',
    (i:any) => i.mappings[0].concept_id = 'Otro concepto'
  ]) { const changed=structuredClone(input); mutate(changed); assert.notEqual(buildQuestionEvaluationSnapshot(changed).snapshotHash,first.snapshotHash); }
  input.helps[0].content='Mutación posterior';
  assert.equal(first.snapshot.helps[0].content,'Ayuda exacta');
});

test('missing rows stay pending and invalid version, points or evidence cannot be aggregated', () => {
  const input = fixture();
  assert.equal(buildQuestionEvaluationSnapshot({ ...input, results:input.results.slice(0,3) }).score.coverage.pendingItems,1);
  for (const mutate of [
    (i:any) => i.results[0].version_number=3,
    (i:any) => i.results[0].points='9',
    (i:any) => i.results[0].evidence_id='foreign',
    (i:any) => i.results[0].max_points='20',
    (i:any) => i.items.pop(),
    (i:any) => { i.results[1].highest_delivered_level=1;i.results[1].points='8'; },
    (i:any) => i.results[0].evidence_id='ev1',
    (i:any) => i.helps.pop()
  ]) { const changed=structuredClone(input); mutate(changed); assert.throws(()=>buildQuestionEvaluationSnapshot(changed)); }
});
