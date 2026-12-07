import test from 'node:test';
import assert from 'node:assert/strict';
import {recoverPreviewAudit,previewLearningContent} from '../src/application/authoring/preview-recovery.ts';
function fixture(){
 const session:any={id:'new',tenantId:'t',teacherId:'u',draftId:'d',draftRevision:11,config:{hintGenerationMode:'HYBRID'},
  policy:{schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,6000,4000],scaleMax:5,decimals:2,rounding:'HALF_UP',
    allowAutomaticEvaluation:true,allowAutomaticPublication:false,minConfidence:75,delegation:{helpFactors:true,minFactorBps:2000,maxFactorBps:9000,minConfidence:true}},
  status:'ACTIVE',version:1,totalAttempts:0,totalHints:0,currentPhaseIndex:0,currentItemIndex:0,createdAt:0,updatedAt:0,
  log:[],usage:{turnsExecuted:0,providerCalls:0,estimatedTokens:0},items:[{itemId:'q',phaseIndex:0,itemIndex:0,maxPoints:10,config:{question:'Consigna'},status:'AWAITING_INITIAL_RESPONSE',cycleIndex:0,highestDeliveredLevel:0,revision:1,responses:[],deliveredHelps:{},points:null}]};
 const make=(n:number,p:any)=>({tenant_id:'t',teacher_id:'u',draft_id:'d',draft_revision:11,item_id:'q',created_at:n,payload:{previewId:'old',verification:{details:{forensicAudit:{provider:'deepseek'}}},...p}});
 const audits=[make(1,{intent:'SUBMIT_ANSWER',answer:'Mi idea',reply:'Completa el respaldo',status:'AWAITING_REVISION',cycleIndex:0,highestDeliveredLevel:0,attempts:1}),
  make(2,{intent:'REQUEST_HELP',reply:'Una orientación',status:'AWAITING_ASSISTED_RESPONSE',cycleIndex:1,highestDeliveredLevel:1,attempts:1}),
  make(3,{intent:'SUBMIT_ANSWER',answer:'El respaldo',reply:'Correcto',status:'CORRECT',cycleIndex:1,highestDeliveredLevel:1,attempts:2})];
 return {session,audits};
}
test('legacy recovery keeps attempts, delivered help, revisions, exact points and learner wording',()=>{
 const f=fixture(),result=recoverPreviewAudit(f.session,'old',f.audits),item=result.items[0];
 assert.equal(result.id,'old');assert.equal(result.status,'COMPLETED');assert.equal(result.totalAttempts,2);assert.equal(result.totalHints,1);
 assert.equal(item.revision,5);assert.equal(item.points,'8');assert.equal(item.deliveredHelps[1],'Una orientación');
 assert.deepEqual(item.responses,['Mi idea','El respaldo']);assert.equal(result.usage.providerCalls,3);
});
test('recovery refuses a different teacher or incomplete audit instead of resetting progress',()=>{
 const f=fixture();f.audits[0].teacher_id='other';assert.throws(()=>recoverPreviewAudit(f.session,'old',f.audits),/scope mismatch/);
 const missing=fixture();missing.audits.shift();assert.throws(()=>recoverPreviewAudit(missing.session,'old',missing.audits),/Incomplete/);
});
test('assessment adoption compares questions, sources and weights while allowing only hints and acceptance rules',()=>{
 const a={knowledgeSourceIds:['source'],phases:[{items:[{id:'q',question:'Q',maxPoints:10,hints:['one'],assessmentSpec:{version:2}}]}]};
 const b=structuredClone(a);b.phases[0].items[0].hints=['two'];assert.equal(previewLearningContent(a),previewLearningContent(b));
 b.phases[0].items[0].maxPoints=20;assert.notEqual(previewLearningContent(a),previewLearningContent(b));
});
