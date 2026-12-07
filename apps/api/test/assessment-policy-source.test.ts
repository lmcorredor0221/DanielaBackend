import test from 'node:test';
import assert from 'node:assert/strict';
import { AssessmentPolicySchema, resolveAssessmentPolicy } from '../../../packages/contracts/src/assessment-policy.ts';
import { normalizeWorkshopConfig, validateCanonicalWorkshop } from '../../../packages/domain/src/pedagogy/workshop-config.ts';
import { toStudentView } from '../../../packages/domain/src/pedagogy/workshop.entity.ts';

export const fixturePolicy = {
  schemaVersion: 1, kind: 'QUESTION_HELP_V1', helpFactorsBps: [10000,8000,6000,4000],
  scaleMax: 5, decimals: 1, rounding: 'HALF_UP', allowAutomaticEvaluation: false,
  allowAutomaticPublication: false, minConfidence: 80,
  delegation: { helpFactors: true, minFactorBps: 2000, maxFactorBps: 9000, minConfidence: true }
};
test('policy requires explicit factors and separate automatic publication permission', () => {
  assert.equal(AssessmentPolicySchema.safeParse(fixturePolicy).success, true);
  for (const delta of [{helpFactorsBps: undefined}, {helpFactorsBps:[10000,9000,9500,4000]},
    {helpFactorsBps:[10000,8000,6000,0]}, {allowAutomaticPublication:true}, {scaleMax:10}]) {
    assert.equal(AssessmentPolicySchema.safeParse({...fixturePolicy,...delta}).success, false);
  }
});
test('institution bounds override and snapshots do not mutate source', () => {
  const snapshot = {id:'policy_a', revision:1, policy:AssessmentPolicySchema.parse(fixturePolicy)};
  assert.throws(() => resolveAssessmentPolicy(snapshot,{helpFactorsBps:[10000,9500,6000,4000]}));
  assert.throws(() => resolveAssessmentPolicy(snapshot,{minConfidence:70}));
  const resolved = resolveAssessmentPolicy(snapshot,{minConfidence:90});
  assert.equal(resolved.policy.minConfidence,90);
  assert.equal(snapshot.policy.minConfidence,80);
});
test('aliases normalize before inheritance; conflicting explicit aliases are rejected', () => {
  const legacy = {prereq:'a', phases:[{items:[{q:'Q', expect:['A'], explain:'E'}]}]};
  const normalized = normalizeWorkshopConfig(legacy);
  assert.equal(normalized.prerequisites,'a');
  assert.equal(normalized.phases[0].items[0].question,'Q');
  assert.equal(normalized.phases[0].items[0].id,'legacy_p0_i0');
  assert.deepEqual(legacy,{prereq:'a',phases:[{items:[{q:'Q',expect:['A'],explain:'E'}]}]});
  assert.throws(() => normalizeWorkshopConfig({prereq:'a',prerequisites:'b'}),/conflicto/i);
  assert.throws(() => normalizeWorkshopConfig({phases:[{items:[{q:'A',question:'B'}]}]}),/conflicto/i);
});
test('flat legacy phase snapshots are explicitly unsupported and remain unchanged on rejection',()=>{
  const flatLegacy={title:'Legacy flat snapshot',phases:[{name:'Flat legacy phase',question:'2+2',expectedSolution:'4'}]};
  const before=structuredClone(flatLegacy);
  assert.throws(()=>normalizeWorkshopConfig(flatLegacy),/Ítems inválidos en fase 1/);
  assert.deepEqual(flatLegacy,before,'the immutable stored snapshot is never normalized in place');
});
test('V2 requires stable IDs, explicit grade, points and curricular mapping', () => {
  const config:any={schemaVersion:2,creationMode:'MANUAL',academicContext:{subjectId:'s',gradeLevel:'10'},
    rubricCriteria:[{id:'c',weight:100}],phases:[{items:[{id:'i',question:'Q',maxPoints:10,
      expectedSolution:'A',curriculum:{competencyIds:['co'],conceptIds:['cn'],learningObjectiveIds:['lo'],criterionIds:['c']}}]}]};
  assert.doesNotThrow(()=>validateCanonicalWorkshop(config));
  const duplicate=structuredClone(config);duplicate.phases[0].items.push({...duplicate.phases[0].items[0]});
  assert.throws(()=>validateCanonicalWorkshop(duplicate),/duplicado/i);
  for (const mutate of [(c:any)=>delete c.academicContext.gradeLevel,(c:any)=>c.phases[0].items[0].maxPoints=0,
    (c:any)=>c.phases[0].items[0].curriculum.criterionIds=['foreign']]) {
    const invalid=structuredClone(config);mutate(invalid);assert.throws(()=>validateCanonicalWorkshop(invalid));
  }
});
test('student DTO preserves item identity and excludes private lifecycle content',()=>{
  const view=toStudentView({id:'w',title:'T',subjectId:'s',config:{
    approval:{approvedById:'private'},assessmentPolicySnapshot:{policy:{secret:'private'}},
    phases:[{name:'P',items:[{id:'stable_item',question:'Q',expectedSolution:'private',
      provenance:{sourceIds:['private']},examples:['private'],hints:['private'],curriculum:{criterionIds:['private']}}]}]
  }},{id:'a',publishedVersionNumber:1});
  assert.equal(view.phases[0].items[0].id,'stable_item');
  assert.equal(JSON.stringify(view).includes('private'),false);
});
