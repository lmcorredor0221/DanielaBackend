import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {rubricDependencyIssues,designEditingSource,applyDesignFields,designCanDispatch} from '../src/application/authoring/design-recovery.ts';
import {projectAuthoringOperation} from '../src/application/authoring/operation-diagnostics.ts';
import {authoringBudgetHash} from '../src/application/authoring/execution-budget.ts';
import {sealReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../src/application/authoring/review-quality.service.ts';
import {validateRubricPlan,validateActivityPlan,normalizeActivityPlanForValidation} from '../src/application/authoring/generation.service.ts';
import {AuthoringGenerationResumeSchema} from '@plataforma/contracts';
const trace=JSON.parse(readFileSync('test/fixtures/authoring/design-recovery.json','utf8')).operations[0];
const operation={id:'fixture-op',tenantId:'fixture-tenant',draftId:'fixture-draft',baseRevision:1,requestHash:'fixture-hash',scope:'PHASES',status:'FAILED',progress:{errorCode:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'}};
function fixture(){
 const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,baseRevision:1,requestHash:operation.requestHash};
 const design=structuredClone(trace.designRecovery.value);
 return {snapshot:{draft:structuredClone(trace.draft),options:trace.options},checkpoints:{
  designRecovery:sealReviewUnitCheckpoint({...binding,value:design,sourceHash:authoringBudgetHash(design),state:'REVIEWING'}),
  executionBudget:sealReviewUnitCheckpoint({...binding,budget:structuredClone(trace.budget)})} as any};
}
test('preflight protege PHASES/ITEM y FULL bloqueado; FULL y RUBRIC abiertos pueden completar',()=>{
 for(const scope of ['PHASES','ITEM'])assert.equal(rubricDependencyIssues({},scope).length,1);
 assert.equal(rubricDependencyIssues({},'FULL',['rubricCriteria']).length,1);
 for(const scope of ['FULL','RUBRIC','HINTS'])assert.deepEqual(rubricDependencyIssues({},scope),[]);
 const valid=[{id:'c',name:'Criterio',weight:100}];assert.deepEqual(rubricDependencyIssues({rubricCriteria:valid},'PHASES'),[]);
 for(const bad of [[],[{...valid[0],weight:0}],[{...valid[0],name:' '}],[valid[0],valid[0]]])assert.equal(rubricDependencyIssues({rubricCriteria:bad},'ITEM').length,1);
});
test('recupera los cinco criterios y las tres fases históricos sin aprobar ni generar preguntas',()=>{
 const f=fixture(),source=designEditingSource(operation,f.checkpoints,f.snapshot)!;
 assert.ok(source.canCompleteRubric);assert.equal(source.value.rubricCriteria.length,5);
 assert.deepEqual(source.value.design,trace.designRecovery.value);assert.equal(source.saved,false);
 assert.deepEqual(validateRubricPlan(source.value.rubricCriteria),[]);
 const config={...trace.draft.config,rubricCriteria:source.value.rubricCriteria};
 assert.deepEqual(validateActivityPlan(normalizeActivityPlanForValidation(source.value.design),source.value.rubricCriteria,config,trace.context).issues,[]);
});
test('firmas, alteración o preguntas materializadas impiden editar el diseño conservado',()=>{
 for(const change of [(f:any)=>{f.checkpoints.designRecovery.value.title='alterado'},(f:any)=>{f.checkpoints.executionBudget.serverReceipt='invalid'},(f:any)=>{f.checkpoints.stage_QUESTION_ITEM_phase_1_item_1={}}]){
  const f=fixture();change(f);assert.equal(designEditingSource(operation,f.checkpoints,f.snapshot),undefined);
 }
 const f=fixture();assert.equal(designEditingSource({...operation,tenantId:'otro'},f.checkpoints,f.snapshot),undefined);
});
test('edición conserva identidades, currículo y otras actividades; no modifica la fuente',()=>{
 const f=fixture(),source=designEditingSource(operation,f.checkpoints,f.snapshot)!,original=structuredClone(source.value);
 const a=source.value.design.phasePlan[0].activities[0];
 const edited=applyDesignFields(source,{rubricCriteria:source.value.rubricCriteria,activities:[{activityId:a.activityId,purpose:a.purpose,product:a.responseDemand.product,support:'Ayuda editada por docente.'}]});
 assert.deepEqual(source.value,original);assert.deepEqual(edited.design.phasePlan.slice(1),original.design.phasePlan.slice(1));
 assert.deepEqual(edited.design.phasePlan[0].activities[0].curriculum,a.curriculum);
 assert.equal(edited.design.phasePlan[0].activities[0].preparation.support,'Ayuda editada por docente.');
 assert.throws(()=>applyDesignFields(source,{rubricCriteria:[],activities:[{activityId:'ajena'}]}),{code:'AUTHORING_DESIGN_EDIT_SCOPE'});
 assert.throws(()=>applyDesignFields({...source,rubricLocked:true},{rubricCriteria:[],activities:[]}),{code:'AUTHORING_DESIGN_EDIT_SCOPE'});
});
test('presupuesto agotado no elimina edición; continuar exige edición válida guardada y presupuesto global',()=>{
 const f=fixture(),source=designEditingSource(operation,f.checkpoints,f.snapshot)!;
 assert.equal(designCanDispatch(source.budget),true);
 const project=()=>projectAuthoringOperation(operation,f.checkpoints,f.snapshot).progress as any;
 assert.equal(project().designEditing.canContinue,false);
 f.checkpoints.designEdit=sealReviewUnitCheckpoint({...f.checkpoints.designRecovery,value:source.value,artifactHash:source.artifactHash,issues:[],continued:false});
 assert.equal(project().designEditing.canContinue,true);
 f.checkpoints.executionBudget=sealReviewUnitCheckpoint({...f.checkpoints.executionBudget,budget:{...source.budget,limits:{...source.budget.limits,calls:0}}});
 assert.ok(project().designEditing);assert.equal(project().designEditing.canContinue,false);
});
test('R9 no ofrece continuar con el diseño si ya no queda un informe para esa unidad',()=>{
 const f=fixture(),source=designEditingSource(operation,f.checkpoints,f.snapshot)!;
 const budget={...source.budget,limits:{...source.budget.limits,reportsPerUnit:1},entries:[{kind:'REPORT',group:'DESIGN',state:'SETTLED'}]};
 f.checkpoints.designEdit=sealReviewUnitCheckpoint({...f.checkpoints.designRecovery,value:source.value,artifactHash:source.artifactHash,issues:[],continued:true});
 f.checkpoints.executionBudget=sealReviewUnitCheckpoint({...f.checkpoints.executionBudget,budget});
 const failed={...operation,stage:'DESIGN_REVIEW',progress:{errorCode:'AUTHORING_ACTION_BUDGET_EXHAUSTED'}};
 const p=projectAuthoringOperation(failed,f.checkpoints,f.snapshot).progress;
 assert.equal(p.designEditing.canContinue,false);
 assert.equal(p.designRecovery.canRetry,false);
 assert.equal(designCanDispatch(budget),false);
 assert.equal(designCanDispatch({...budget,entries:[{kind:'REPORT',group:'ITEM:q1',state:'SETTLED'}]}),true);
});
test('contrato separa guardar y continuar y rechaza aprobación/campos ajenos',()=>{
 const f=fixture(),source=designEditingSource(operation,f.checkpoints,f.snapshot)!;
 const recovery={action:'SAVE_DESIGN',artifactHash:source.artifactHash,reason:'Revisión sintética',fields:{rubricCriteria:source.value.rubricCriteria,activities:[]}};
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:1,recovery}).success,true);
 for(const bad of [{...recovery,approved:true},{...recovery,reason:''},{...recovery,fields:{...recovery.fields,objective:'otra'}}])
  assert.equal(AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:1,recovery:bad}).success,false);
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse({expectedRevision:1,recovery:{action:'CONTINUE_DESIGN',artifactHash:source.artifactHash,confirmDependencyCompletion:true}}).success,true);
});
