import test from 'node:test';
import assert from 'node:assert/strict';
import { mapWorkshopToOffering, type WorkshopInheritanceMaps, type WorkshopInheritanceSource } from '../dist/application/academic/workshop-inheritance-mapper.js';

const maps: WorkshopInheritanceMaps = {
  competencies: { comp_old: 'comp_new', comp_other: 'comp_other_new' }, learningObjectives: { obj_old: 'obj_new' },
  concepts: { concept_old: 'concept_new' }, achievementCriteria: { criterion_old: 'criterion_new' },
  knowledgeSources: { source_old: 'source_new' }
};

function source(): WorkshopInheritanceSource {
  return {
    tenantId: 'tenant_a', workshopId: 'workshop_source', subjectId: 'subject_a', offeringId: 'offer_2026',
    versionNumber: 3, contentHash: 'a'.repeat(64), title: 'Taller heredado',
    config: {
      competencyIds: ['comp_old', 'comp_other'], compIds: ['comp_old', 'comp_other'], knowledgeSourceIds: ['source_old'], knowledgeSourceRoles: { source_old: 'CASE' },
      curriculumFocus: { competencyIds: ['comp_old'], learningObjectiveIds: ['obj_old'], conceptIds: ['concept_old'], achievementCriterionIds: ['criterion_old'] },
      pedagogicalReview: { status: 'PASS' }, pedagogicalWelcome: { text: 'obsolete' }, assessmentPolicySnapshot: { stale: true }, contextSnapshot: { stale: true },
      phases: [{ name: 'Fase 1', items: [
        { id: 'q1', curriculum: { competencyIds: ['comp_old'], learningObjectiveIds: ['obj_old'], conceptIds: ['concept_old'], achievementCriterionIds: ['criterion_old'] }, activityPlan: { activityId: 'act1', prerequisiteActivityIds: [], preparation: { contextActivityIds: [] } } },
        { id: 'q2', contextDependencyIds: ['q1'], activityPlan: { activityId: 'act2', prerequisiteActivityIds: ['act1'], preparation: { contextActivityIds: ['act1'] } } }
      ] }]
    },
    publication: { targetSectionIds: ['section_old'], recipientStudentIds: ['student_old'], dueDate: 123, notify: true, weight: 10 }
  };
}

test('HA05b-T01: remapea el currículo explícito y conserva el origen inmutable', () => {
  const original = source();
  const result = mapWorkshopToOffering(original, { tenantId: 'tenant_a', subjectId: 'subject_a', offeringId: 'offer_2027' }, maps);
  assert.deepEqual(original, source(), 'el mapper no debe mutar el snapshot fuente');
  assert.equal(result.subjectId, 'subject_a');
  assert.equal(result.offeringId, 'offer_2027');
  assert.equal(result.scopeResolution, 'RESOLVED');
  assert.deepEqual(result.config.competencyIds, ['comp_new', 'comp_other_new']);
  assert.deepEqual(result.config.compIds, ['comp_new', 'comp_other_new']);
  assert.deepEqual(result.config.curriculumFocus, { competencyIds: ['comp_new'], learningObjectiveIds: ['obj_new'], conceptIds: ['concept_new'], achievementCriterionIds: ['criterion_new'] });
  assert.deepEqual(result.config.phases[0].items[0].curriculum, { competencyIds: ['comp_new'], learningObjectiveIds: ['obj_new'], conceptIds: ['concept_new'], achievementCriterionIds: ['criterion_new'] });
  assert.deepEqual(result.config.knowledgeSourceIds, ['source_new']);
  assert.deepEqual(result.config.knowledgeSourceRoles, { source_new: 'CASE' });
  assert.deepEqual(result.config.phases[0].items[1].contextDependencyIds, ['q1']);
  assert.deepEqual(result.config.phases[0].items[1].activityPlan.prerequisiteActivityIds, ['act1']);
  for (const field of ['pedagogicalReview', 'pedagogicalWelcome', 'assessmentPolicySnapshot', 'contextSnapshot']) assert.equal(field in result.config, false);
  assert.deepEqual(result.publication.targetSectionIds, []);
  assert.deepEqual(result.publication.recipientStudentIds, []);
  assert.equal('dueDate' in result.publication, false);
  assert.equal('notify' in result.publication, false);
  assert.equal(result.inheritanceProvenance.source.workshopId, 'workshop_source');
  assert.equal(result.inheritanceProvenance.source.versionNumber, 3);
  assert.equal(result.inheritanceProvenance.source.contentHash, 'a'.repeat(64));
  assert.equal(result.inheritanceProvenance.target.offeringId, 'offer_2027');
});

test('HA05b-T01: no añade alias curriculares ausentes como undefined al JSON heredado', () => {
  const original=source();
  delete (original.config as any).compIds;
  const result=mapWorkshopToOffering(original,{tenantId:'tenant_a',subjectId:'subject_a',offeringId:'offer_2027'},maps);
  assert.deepEqual(result.config.competencyIds,['comp_new','comp_other_new']);
  assert.equal(Object.hasOwn(result.config,'compIds'),false);
});

test('HA05b-T01: rechaza tenant/oferta y referencias no mapeadas o colisionadas', () => {
  const original = source();
  assert.throws(() => mapWorkshopToOffering(original, { tenantId: 'tenant_b', subjectId: 'subject_a', offeringId: 'offer_2027' }, maps), { code: 'INHERITANCE_TENANT_MISMATCH' });
  assert.throws(() => mapWorkshopToOffering(original, { tenantId: 'tenant_a', subjectId: 'subject_a', offeringId: 'offer_2026' }, maps), { code: 'INHERITANCE_OFFERING_INVALID' });
  assert.throws(() => mapWorkshopToOffering(original, { tenantId: 'tenant_a', subjectId: 'subject_a', offeringId: 'offer_2027' }, { ...maps, competencies: {} }), { code: 'INHERITANCE_REFERENCE_UNMAPPED' });
  assert.throws(() => mapWorkshopToOffering(original, { tenantId: 'tenant_a', subjectId: 'subject_a', offeringId: 'offer_2027' }, { ...maps, competencies: { comp_old: 'same', comp_other: 'same' } }), { code: 'INHERITANCE_REFERENCE_COLLISION' });
  const invalidGraph = source();
  invalidGraph.config.phases[0].items[1].activityPlan.prerequisiteActivityIds = ['missing'];
  assert.throws(() => mapWorkshopToOffering(invalidGraph, { tenantId: 'tenant_a', subjectId: 'subject_a', offeringId: 'offer_2027' }, maps), { code: 'INHERITANCE_ACTIVITY_GRAPH_INVALID' });
});
