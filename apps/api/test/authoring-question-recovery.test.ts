import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as recovery from '../src/application/authoring/question-recovery.js';
import {AuthoringGenerationResumeSchema} from '@plataforma/contracts';
import {projectAuthoringOperation} from '../src/application/authoring/operation-diagnostics.js';
import {sealReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../src/application/authoring/review-quality.service.js';

const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,operationId:'op',tenantId:'t',draftId:'d',baseRevision:1,requestHash:'r'};
const value:any={unit:'phase_1_item_2',target:{phaseIndex:0,itemIndex:1,itemId:'q2',activityId:'a2'},path:'phases[0].items[1]',
 item:{activityId:'a2',question:'Compara los valores.',scenario:'f(x) = 2x.',expectedSolution:'f(1) = 2.',explanation:'Sustituir y comparar.',hints:['Observa.','Sustituye.','Compara.'],
 supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',columns:['x','f(x)'],rows:['A'],values:[['1','3']]}},
 activity:{activityId:'a2',purpose:'Comparar datos',cognitiveOperation:'Comparar',evidenceUnits:[{id:'e1',description:'Valores comparados'}],componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:3,resource:{required:true,type:'TABLE',role:'TASK_DATA'}}},
 contract:{version:1,target:{phaseIndex:0,itemIndex:1,itemId:'q2',activityId:'a2'},components:{scenario:true,initialGuidance:false,hintsCount:3,resource:{required:true,type:'TABLE',role:'TASK_DATA'}}},phase:{}};
test('R3 recovery only edits the active item and keeps invalid edits as pending evidence',()=>{
 const initial=(recovery as any).questionRecoverySnapshot(value,'AUTHORING_RESOURCE_NUMERIC_INCONSISTENT',[]),before=JSON.stringify(value);
 const bad=(recovery as any).prepareQuestionCorrection(initial,{scenario:'f(x) = 2x.'});
 assert.equal(bad.canContinue,false);assert.ok(bad.issues.some((i:any)=>i.code==='AUTHORING_RESOURCE_NUMERIC_INCONSISTENT'));
 const plan=structuredClone(value.item.supportPlan);plan.values[0][1]='2';
 const good=(recovery as any).prepareQuestionCorrection(initial,{supportPlan:plan});
 assert.equal(good.canContinue,true,JSON.stringify(good.issues));assert.equal(good.value.item.activityId,'a2');assert.equal(good.value.item.supportPlan.reviewed,false);
 assert.equal(JSON.stringify(value),before);assert.notEqual(good.artifactHash,initial.artifactHash);
 assert.throws(()=>(recovery as any).prepareQuestionCorrection(initial,{id:'foreign'}),/campo|alcance/i);
});
test('R3 projection verifies signature/hash and separates a partial question from unstarted ones',()=>{
 const snapshot=(recovery as any).questionRecoverySnapshot(value,'AUTHORING_RESOURCE_NUMERIC_INCONSISTENT',[]);
 const checkpoint=sealReviewUnitCheckpoint({...binding,...snapshot});
 const operation:any={id:'op',tenantId:'t',draftId:'d',baseRevision:1,requestHash:'r',status:'FAILED',progress:{verifiedItems:1,draftedItems:1,totalItems:3,errorCode:snapshot.errorCode}};
 const cp:any={questionRecovery:structuredClone(checkpoint),executionBudget:sealReviewUnitCheckpoint({...binding,budget:{version:1,limits:{calls:20,tokens:1000,costUsd:1,repairsPerUnit:2,repairsGlobal:4,formatPerUnit:1,reportsPerUnit:3,assessmentPerUnit:1},entries:[]}})};
 let p=projectAuthoringOperation(operation,cp).progress;assert.equal(p.questionRecovery.canCorrect,true);assert.equal(p.draftedItems,2);assert.equal(p.resumeAvailable,false);
 cp.questionRecovery.value.item.question='alterada';assert.equal(projectAuthoringOperation(operation,cp).progress.questionRecovery,undefined);
 cp.questionRecovery=checkpoint;cp.executionBudget=sealReviewUnitCheckpoint({...cp.executionBudget,budget:{...cp.executionBudget.budget,entries:[{kind:'INITIAL',group:'q',state:'RESERVED',tokens:2,costUsd:0}]}});
 assert.equal(projectAuthoringOperation(operation,cp).progress.questionRecovery.canCorrect,false);
 cp.executionBudget=sealReviewUnitCheckpoint({...cp.executionBudget,budget:{...cp.executionBudget.budget,entries:[],limits:{...cp.executionBudget.budget.limits,calls:0}}});
 assert.equal(projectAuthoringOperation(operation,cp).progress.questionRecovery.canCorrect,false);
 cp.questionRecovery=sealReviewUnitCheckpoint({...checkpoint,tenantId:'otro'});
 assert.equal(projectAuthoringOperation(operation,cp).progress.questionRecovery,undefined);
});
test('R3 HTTP correction excludes metadata and requires reason, content and exact snapshot',()=>{
 const body={expectedRevision:1,recovery:{action:'CORRECT_QUESTION',artifactHash:'a'.repeat(64),reason:'Corrección docente',fields:{question:'Pregunta'}}};
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse(body).success,true);
 for(const fields of [{id:'q1'},{assessmentSpec:{}},{phases:[]},{supportPlan:{type:'TABLE',numericAcceptance:{decimalPlaces:2}}}])
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse({...body,recovery:{...body.recovery,fields}}).success,false);
});

for(const guide of ['Orientation: Compare the two columns.', '**Orientación inicial:** Compara las dos columnas.',
  'Initial guidance — Compare the two columns.', '**Consigne préalable** : Comparez les deux colonnes.',
  'Orientação inicial – Compare as duas colunas.'])
test('R9 revalida una orientación existente sin modificar la pregunta ni omitir los demás controles · '+guide,()=>{
 const sample=structuredClone(value);
 sample.activity.componentRequirements.initialGuidance=sample.contract.components.initialGuidance=true;
 // Cada caso comienza con una tabla inconsistente, incluso cuando el rótulo es válido.
 const scenario=guide+'\n\nf(x) = 2x.';
 sample.item.scenario=scenario;
 const saved=recovery.questionRecoverySnapshot(sample,'AUTHORING_QUESTION_CORRECTION_REQUIRED',[{code:'AUTHORING_COMPONENT_GUIDANCE_MISSING'}]);
 const invalid=recovery.prepareQuestionCorrection(saved,{scenario});
 assert.equal(invalid.canContinue,false);
 assert.ok(invalid.issues.some((i:any)=>i.code==='AUTHORING_RESOURCE_NUMERIC_INCONSISTENT'));
 sample.item.supportPlan.values[0][1]='2';
 const eligible=recovery.questionRecoverySnapshot(sample,saved.errorCode,saved.issues);
 const result=recovery.prepareQuestionCorrection(eligible,{scenario});
 assert.equal(result.canContinue,true,JSON.stringify(result.issues));
 assert.equal(result.value.item.scenario,scenario);
 assert.equal(result.value.item.question,sample.item.question);
 assert.equal(result.humanReviewed,false);
 const other=guide.includes('Compare the')?'pt':'en';
 assert.equal(recovery.prepareQuestionCorrection(eligible,{scenario},other).canContinue,false);
 assert.equal(recovery.prepareQuestionCorrection(eligible,{scenario:'Orientation:  '}).canContinue,false);
 assert.equal(recovery.prepareQuestionCorrection(eligible,{scenario:'**Orientation:** ...'}).canContinue,false);
});
test('R9 conserva la pregunta si se agota el formato de un recurso sin reiniciar límites ni aceptar otros fallos',()=>{
 const frozen=JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/authoring/question-recovery.json',import.meta.url),'utf8'));
 const cp=structuredClone(frozen.checkpoints),design=cp.designRecovery;
 cp.designRecovery=sealReviewUnitCheckpoint(design);cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 const errorCode='AUTHORING_ACTION_BUDGET_EXHAUSTED';
 const record=cp.components_phase_2_item_1_completed;
 record.errorCode=errorCode;
 record.actions=[{action:'REPAIR_FORMAT',state:'FAILED',errorCode,fields:['supportPlan']}];
 const operation={id:design.operationId,tenantId:design.tenantId,draftId:design.draftId,requestHash:design.requestHash,baseRevision:design.baseRevision,status:'FAILED',scope:'FULL',stage:'QUESTION_ITEM',
  progress:{...frozen.progress,phaseIndex:1,itemIndex:0,errorCode,issues:[]}};
 const result=projectAuthoringOperation(operation,cp).progress;
 assert.equal(result.resumeAvailable,false);
 assert.equal(result.questionRecovery?.target.itemId,record.target.itemId);
 assert.ok(result.questionRecovery.issues.some((i:any)=>i.component==='RESOURCE'));
 record.actions=[];
 assert.equal(projectAuthoringOperation(operation,cp).progress.questionRecovery,undefined);
});
test('R3 legacy reconstruction requires trusted bindings and exact original question content',()=>{
 const frozen=JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/authoring/question-recovery.json',import.meta.url),'utf8'));
 const cp=structuredClone(frozen.checkpoints),design=cp.designRecovery;
 // Separate synthetic receipts, never rewritten into the LIVE snapshot.
 cp.designRecovery=sealReviewUnitCheckpoint(design);cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 const operation={id:design.operationId,tenantId:design.tenantId,draftId:design.draftId,requestHash:design.requestHash,baseRevision:design.baseRevision,status:'FAILED',scope:'FULL',progress:frozen.progress};
 const restored=(recovery as any).reconstructLegacyQuestion(operation,cp);
 assert.equal(restored.origin,'LEGACY_PARTIAL_NOT_REVIEWED');assert.equal(restored.value.target.activityId,'act_2');assert.equal(restored.humanReviewed,false);
 assert.equal((recovery as any).reconstructLegacyQuestion({...operation,tenantId:'foreign'},cp),undefined);
 const before=JSON.stringify(cp);assert.ok(projectAuthoringOperation(operation,cp).progress.questionRecovery);assert.equal(JSON.stringify(cp),before);
 const originalBudget=cp.executionBudget;cp.executionBudget={...originalBudget,serverReceipt:{version:1,signature:'0'.repeat(64)}};
 assert.equal((recovery as any).reconstructLegacyQuestion(operation,cp),undefined);cp.executionBudget=originalBudget;
 cp.components_phase_2_item_1_completed.item.question='alterada';
 assert.equal((recovery as any).reconstructLegacyQuestion(operation,cp),undefined);
});
