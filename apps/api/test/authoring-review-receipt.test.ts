import {AUTHORING_REVIEW_CONTRACT_VERSION} from '@plataforma/contracts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {generatedReviewMatchesSnapshot,hasTrustedPedagogicalReview,sealPedagogicalReview,refreshPedagogicalReview,pedagogicalReviewRequired,sealReviewUnitCheckpoint,hasTrustedReviewUnitCheckpoint,reviewUnitCheckpointKey,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,teacherPedagogicalReview} from '../src/application/authoring/review-quality.service.js';
import {pedagogicalContentHash} from '@plataforma/domain';

const fixture=()=>({pedagogicalDesignVersion:2,objective:'Identificar señales del caso',phases:[{
  name:'Comprender',learningGoal:'Identificar señales',difficultyBand:'LOW',supportPlan:'',items:[{id:'q1',question:'¿Qué observas?'}]
}],pedagogicalReview:{version:2,hashAlgorithmVersion:1,status:'PASS',issues:[]}});

test('review receipt is server-bound to tenant, draft and canonical pedagogical hash',()=>{
  const config=fixture();config.pedagogicalReview.contentHash=pedagogicalContentHash(config);
  const sealed=sealPedagogicalReview(config,'tenant-a','draft-a','EXPLICIT_REVIEW');
  assert.equal(hasTrustedPedagogicalReview(sealed,'tenant-a','draft-a'),true);
  assert.equal(hasTrustedPedagogicalReview(sealed,'tenant-b','draft-a'),false);
  assert.equal(hasTrustedPedagogicalReview(sealed,'tenant-a','draft-b'),false);
  const changed=structuredClone(sealed);changed.phases[0].items[0].question='¿Qué causa lo explica?';
  assert.equal(hasTrustedPedagogicalReview(changed,'tenant-a','draft-a'),false);
  const forged=structuredClone(sealed);forged.pedagogicalReview.status='PASS';forged.pedagogicalReview.issues=[];
  forged.pedagogicalReview.serverReceipt.signature='0'.repeat(64);
  assert.equal(hasTrustedPedagogicalReview(forged,'tenant-a','draft-a'),false);
});

test('teacher review signs only a structurally valid exact snapshot',()=>{
  const actor={tenantId:'tenant-a',userId:'teacher-a'};
  const value:any={objective:'Resolver expresiones.',phases:[{name:'Fase',items:[{id:'q1',question:'Deriva x².',expectedSolution:'2x'}]}]};
  const reviewed=teacherPedagogicalReview(actor,'draft-a',value);
  assert.equal(reviewed.pedagogicalReview.reviewMethod,'TEACHER');
  assert.equal(reviewed.pedagogicalReview.reviewedBy,actor.userId);
  assert.equal(reviewed.pedagogicalReview.serverReceipt.source,`TEACHER_REVIEW:${actor.userId}`);
  assert.equal(hasTrustedPedagogicalReview(reviewed,actor.tenantId,'draft-a'),true);
  assert.equal(hasTrustedPedagogicalReview(reviewed,'tenant-b','draft-a'),false);
  const changed=structuredClone(reviewed);changed.phases[0].items[0].question='Otra consigna.';
  assert.equal(hasTrustedPedagogicalReview(changed,actor.tenantId,'draft-a'),false);
  const forgedReviewer=structuredClone(reviewed);forgedReviewer.pedagogicalReview.reviewedBy='another-teacher';
  assert.equal(hasTrustedPedagogicalReview(forgedReviewer,actor.tenantId,'draft-a'),false);
  assert.throws(()=>teacherPedagogicalReview(actor,'draft-a',{phases:[{items:[{id:'q1',question:''}]}]}),{status:422});
});

test('legacy generated review is adopted only after sealing the exact current hash',()=>{
  const config=fixture();config.pedagogicalReview.contentHash=pedagogicalContentHash(config);
  assert.equal(hasTrustedPedagogicalReview(config,'tenant-a','draft-a'),false);
  const recovered=sealPedagogicalReview(config,'tenant-a','draft-a','RECOVERED_OPERATION:op-1');
  assert.equal(hasTrustedPedagogicalReview(recovered,'tenant-a','draft-a'),true);
  const wrongHash=structuredClone(config);wrongHash.pedagogicalReview.contentHash='0'.repeat(64);
  assert.equal(hasTrustedPedagogicalReview(sealPedagogicalReview(wrongHash,'tenant-a','draft-a','RECOVERED_OPERATION:op-1'),'tenant-a','draft-a'),false);
});

test('an applied server candidate can recover a legacy PASS only for the identical snapshot and revision lineage',()=>{
  const config=fixture();config.pedagogicalReview.contentHash=pedagogicalContentHash(config);
  const generatedReview=structuredClone(config.pedagogicalReview);
  assert.equal(generatedReviewMatchesSnapshot(config,generatedReview,8,2),true);
  assert.equal(generatedReviewMatchesSnapshot(config,generatedReview,1,2),false,'Una propuesta aplicada después de la revisión actual no es procedencia válida.');
  const edited=structuredClone(config);edited.phases[0].items[0].question='Pregunta editada';
  assert.equal(generatedReviewMatchesSnapshot(edited,generatedReview,8,2),false,'Una edición semántica no hereda el PASS.');
  assert.equal(hasTrustedPedagogicalReview(sealPedagogicalReview(config,'tenant-a','draft-a','RECOVERED_OPERATION:op-1'),'tenant-a','draft-a'),true);
});

test('C09-02 signed unit verdicts survive a local edit but forged metadata never skips review',async()=>{
 const config:any={objective:'Resolver expresiones.',phases:[{name:'Fase',items:[{id:'q1',question:'Deriva x².',expectedSolution:'2x'},{id:'q2',question:'Suma 2+3.',expectedSolution:'5'}]}]};
 assert.equal(pedagogicalReviewRequired(config),true,'legacy también requiere revisión explícita');
 const calls:any[]=[];
 const execute=async(request:any)=>{calls.push(JSON.parse(request.input.prompt).reviewUnit);return {status:'COMPLETED',output:{reply:JSON.stringify({review:{status:'PASS',issues:[]}})}}};
 const actor={tenantId:'tenant-a',userId:'teacher'};
 const reviewed=await refreshPedagogicalReview(actor,{id:'draft-a',revision:1,config},execute);
 assert.equal(calls.length,3);assert.equal(hasTrustedPedagogicalReview(reviewed,actor.tenantId,'draft-a'),true);
 const edited=structuredClone(reviewed);edited.phases[0].items[0].question='Calcula la derivada de x².';
 assert.equal(hasTrustedPedagogicalReview(edited,actor.tenantId,'draft-a'),false);
 calls.length=0;const updated=await refreshPedagogicalReview(actor,{id:'draft-a',revision:2,config:edited},execute);
 assert.deepEqual(calls,[{kind:'ITEM',id:'q1'},{kind:'RELATIONS',id:'workshop'}]);
 assert.equal(hasTrustedPedagogicalReview(updated,actor.tenantId,'draft-a'),true);
 const forged=structuredClone(updated);forged.phases[0].items[0].question='Deriva x² nuevamente.';
 forged.pedagogicalReview.serverReceipt.signature='0'.repeat(64);calls.length=0;
 await refreshPedagogicalReview(actor,{id:'draft-a',revision:3,config:forged},execute);
 assert.equal(calls.length,3,'Una firma inválida fuerza todas las revisiones locales y global');
});
test('C09-02 material edits and old hash versions invalidate signed reviews',async()=>{
 const config:any={phases:[{items:[{id:'q1',question:'Lee la tabla adjunta.',expectedSolution:'2',supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['A'],columns:['Dato'],values:[['2']]}}]}]};
 const reviewed=await refreshPedagogicalReview({tenantId:'t',userId:'u'},{id:'d',revision:1,config},async()=>({status:'COMPLETED',output:{reply:'{"review":{"status":"PASS","issues":[]}}'}}));
 assert.equal(hasTrustedPedagogicalReview(reviewed,'t','d'),true);
 for(const mutate of [(v:any)=>v.phases[0].items[0].supportPlan.values[0][0]='3',(v:any)=>v.phases[0].items[0].supportPlanMode='NONE',
  (v:any)=>v.pedagogicalReview.hashAlgorithmVersion=1,(v:any)=>v.pedagogicalReview.manifest.units.pop()]){
  const changed=structuredClone(reviewed);mutate(changed);assert.equal(hasTrustedPedagogicalReview(changed,'t','d'),false);
 }
});

test('P10-04a unit checkpoint signature binds operation, base revision, runtime, target and normalized output',()=>{
 const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,tenantId:'tenant-a',draftId:'draft-a',operationId:'op-a',baseRevision:5,
   requestHash:'r'.repeat(64),scope:'FULL',targetPhaseIndex:null,provider:'mock',model:'fixture',runtimeConfigVersion:7,reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION};
 const checkpoint=sealReviewUnitCheckpoint({...binding,itemId:'q5',activityId:'act_q5',phaseIndex:2,itemIndex:0,checkpointState:'VERDICT',
   inputHash:'i'.repeat(64),contentHash:'c'.repeat(64),normalizedItem:{id:'q5',question:'¿Qué observas?'},issues:[],reviewState:'PASS'});
 const key=reviewUnitCheckpointKey('q5');assert.match(key,/^reviewUnit_[a-f0-9]{40}$/);
 assert.equal(hasTrustedReviewUnitCheckpoint(checkpoint,binding),true);
 assert.equal(hasTrustedReviewUnitCheckpoint(checkpoint,{...binding,baseRevision:6}),false,'otra revisión no reutiliza el recibo');
 assert.equal(hasTrustedReviewUnitCheckpoint(checkpoint,{...binding,runtimeConfigVersion:8}),false,'otra configuración del proveedor no reutiliza el recibo');
 const tampered=structuredClone(checkpoint);tampered.normalizedItem.question='Respuesta alterada';
 assert.equal(hasTrustedReviewUnitCheckpoint(tampered,binding),false,'el contenido normalizado está protegido por la firma');
});
