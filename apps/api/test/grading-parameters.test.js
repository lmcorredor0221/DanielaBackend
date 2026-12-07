import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { seedGradingFixture } from './helpers/grading-fixture.js';
import { AssignmentWeightsService } from '../dist/application/assignment-weights.js';
import { PgAssessmentPolicyRepository } from '../dist/infrastructure/pg/assessment-policy.repo.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { AuthoringPreviewService } from '../dist/application/authoring/preview.service.js';

test('grading parameters persist by cut, reject invalid/unauthorized writes, and preview honors workshop discounts',async()=>{
 await withTestDb(async pool=>{
  const f=await seedGradingFixture(pool),actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
  await new PgAssessmentPolicyRepository(pool).append(f.tenant,f.admin,0,f.policy);
  const service=new AssignmentWeightsService(pool);
  const flat=f.assignments.map(a=>({...a,weight:25}));
  await service.save(actor,f.section,flat);
  assert.equal((await service.get(actor,f.section)).gradingScheme,null);
  assert.equal((await service.get(actor,f.section)).gradingSchemeRevision,0);
  await service.save(actor,f.section,f.assignments,f.scheme);
  assert.deepEqual((await service.get(actor,f.section)).gradingScheme,f.scheme);
  await assert.rejects(service.save({...actor,userId:'other'},f.section,f.assignments,f.scheme));
  await assert.rejects(service.save(actor,f.section,f.assignments.map(a=>({...a,weight:1})),f.scheme,1),{status:422});
  assert.deepEqual((await service.get(actor,f.section)).gradingScheme,f.scheme);
  const config={...f.config,assessmentPolicyOverride:{helpFactorsBps:[10000,9000,6000,2500]}};
  const draft=await new AuthoringDraftService(pool).create(actor,{title:'Excel grading',subjectId:f.subject,config,publication:{targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:0,isGraded:false,evalMode:'Híbrida'}});
  const runtime={respond:async()=>({reply:'Revisa los sumandos.',generatedBy:'teacher',sourceIds:[],referencedSources:[]})};
  const preview=new AuthoringPreviewService(pool,runtime);
  let state=await preview.startPreview(actor,draft.id,draft.revision);
  const turn=async(intent,studentMessage='')=>{state=await preview.executeTurn(actor,state.previewId,{intent,itemId:state.currentItem.itemId,expectedRevision:state.currentItem.revision,studentMessage});};
  await turn('SUBMIT_ANSWER','3');await turn('REQUEST_HELP');await turn('SUBMIT_ANSWER','4');
  assert.equal(state.workshopScore.subtotalPoints,18);
  assert.equal(state.workshopScore.publishedGrade,4.5);
  const snapshot=await new PgAssessmentPolicyRepository(pool).latest(f.tenant);
  assert.deepEqual(snapshot.policy.helpFactorsBps,[10000,8000,7000,5000]);
 });
});

test('empty section saves cuts independently, preserves absent policy, and serializes concurrent changes',async()=>{
 await withTestDb(async pool=>{
  const f=await seedGradingFixture(pool,undefined,{workshopCount:0}),actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
  const service=new AssignmentWeightsService(pool),cuts=f.scheme.cuts.map(c=>({...c,workshopShareBps:5000}));
  let saved=await service.saveCuts(actor,f.section,{expectedRevision:0,cuts});
  assert.equal(saved.gradingSchemeRevision,1);
  assert.equal(saved.policySnapshot,null);
  assert.equal(saved.institutionalPolicySnapshot,null);
  assert.equal(saved.configurationStatus.status,'PENDING_CONFIGURATION');
  assert.deepEqual(saved.gradingScheme.cuts,cuts);
  const persisted=(await pool.query('SELECT grading_policy_snapshot FROM class_sections WHERE id=$1',[f.section])).rows[0].grading_policy_snapshot;
  assert.equal(persisted.kind,undefined);
  assert.equal(persisted.policy,undefined);
  await new PgAssessmentPolicyRepository(pool).append(f.tenant,f.admin,0,f.policy);
  saved=await service.get(actor,f.section);
  assert.equal(saved.institutionalPolicySnapshot.revision,1);
  assert.equal(saved.policySnapshot,null);
  const concurrent=await Promise.allSettled([service.saveCuts(actor,f.section,{expectedRevision:1,cuts}),service.saveCuts(actor,f.section,{expectedRevision:1,cuts})]);
  assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(concurrent.find(r=>r.status==='rejected').reason.status,409);
  await assert.rejects(service.saveCuts({...actor,userId:'foreign'},f.section,{expectedRevision:2,cuts}),{status:404});
  await assert.rejects(service.saveCuts({...actor,tenantId:'foreign'},f.section,{expectedRevision:2,cuts}),{status:404});
  for(const invalid of [[{...cuts[0],weightBps:9000}], [{...cuts[0],weightBps:11000}], [{...cuts[0],workshopShareBps:-1},cuts[1]], [{...cuts[0],name:''},cuts[1]]])
   await assert.rejects(service.saveCuts(actor,f.section,{expectedRevision:2,cuts:invalid}),{status:422});
  assert.equal((await service.get(actor,f.section)).gradingSchemeRevision,2);
 });
});

test('future empty cut permits weights; cuts cannot erase associations or overwrite later revisions',async()=>{
 await withTestDb(async pool=>{
  const f=await seedGradingFixture(pool,undefined,{workshopCount:1}),actor={tenantId:f.tenant,userId:f.teacher,role:'docente'},service=new AssignmentWeightsService(pool);
  await service.saveCuts(actor,f.section,{expectedRevision:0,cuts:f.scheme.cuts});
  const assignments=f.assignments.map(a=>({...a,weight:100}));
  const linked={...f.scheme,assignmentCuts:{[assignments[0].assignmentId]:'c1'}};
  let saved=await service.save(actor,f.section,assignments,linked,1);
  assert.equal(saved.configurationStatus.status,'PENDING_CONFIGURATION');
  assert.deepEqual(saved.configurationStatus.pendingCutIds,['c2']);
  assert.equal(saved.gradingSchemeRevision,2);
  await assert.rejects(service.saveCuts(actor,f.section,{expectedRevision:2,cuts:[{...f.scheme.cuts[1],weightBps:10000}]}),{status:422});
  await assert.rejects(service.save(actor,f.section,assignments,linked,1),{status:409});
  await assert.rejects(service.save(actor,f.section,assignments.map(a=>({...a,weight:90})),linked,2),error=>error.status===422&&error.message.includes('Corte 1'));
  saved=await service.saveCuts(actor,f.section,{expectedRevision:2,cuts:f.scheme.cuts.map(c=>({...c,workshopShareBps:5000}))});
  assert.deepEqual(saved.gradingScheme.assignmentCuts,linked.assignmentCuts);
  assert.deepEqual(saved.assignments.map(a=>a.weight),[100]);
  const audit=await pool.query("SELECT metadata FROM audit_events WHERE entity_id=$1 AND action='UPDATE_GRADING_SCHEME' ORDER BY timestamp",[f.section]);
  assert.equal(audit.rowCount,2);
  assert.ok(audit.rows[1].metadata.before);
 });
});
