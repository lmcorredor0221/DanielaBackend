import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PromptCompiler} from '../../../packages/agents/src/authoring/prompt-compiler.ts';
import {PEDAGOGICAL_DESIGN_RULES} from '../../../packages/agents/src/authoring/design-rules.ts';
import {ensurePedagogicalQuality} from '../src/application/authoring/pedagogical-quality.service.ts';
import {normalizeAuthoringStageOutput,normalizeActivityPlanForValidation,validateActivityPlan,buildAuthoringGenerationContract,authoringPlanFragmentContext,globalQuestionDesignFromConfig,buildQuestionItemWorklist} from '../src/application/authoring/generation.service.ts';
import {authoringPlanScopeIssues,authoringQuestionItemIssues,buildAuthoringQuestionItemContract,AuthoringGenerationSchema,type AuthoringGenerationContract} from '@plataforma/contracts';
import {ensureIncrementalPedagogicalQuality} from '../src/application/authoring/incremental-quality.service.ts';

const trace=JSON.parse(readFileSync('test/fixtures/authoring/plan-scope.json','utf8'));
const original=normalizeActivityPlanForValidation({...normalizeAuthoringStageOutput(trace.checkpoints.stage_DESIGN_workshop.output,'design','DESIGN'),pedagogicalDesignVersion:2,caseLedgerVersion:1});
const one=structuredClone(original);one.caseAnchor='';one.phasePlan=[{...one.phasePlan[0],itemCount:1,activities:[one.phasePlan[0].activities[1]]}];
const contract:AuthoringGenerationContract={version:1,scope:'ITEM',baseRevision:25,lockedFields:['rubricCriteria'],target:{phaseIndex:0,itemAction:'ADD',itemIndex:1},output:{kind:'ITEM_FRAGMENT',phaseCount:1,itemCount:1},coverage:'FRAGMENT'};

test('C09-P1 DESIGN explicitly requests only the fragment and serializes locked fields',()=>{
 const prompt=PromptCompiler.compileAuthoringStagePrompt({stage:'DESIGN',context:trace.snapshot.context,currentConfig:trace.snapshot.draft.config,instruction:'Añade una pregunta.',lockedFields:['rubricCriteria'],generationContract:contract} as any);
 assert.ok(prompt.userPrompt.includes(JSON.stringify(contract)),'Missing shared scope contract in DESIGN');
 assert.match(prompt.userPrompt,/fragmento/i);
 assert.doesNotMatch(prompt.userPrompt,/Incluye cada elemento curricular seleccionado por el docente al menos una vez en el mapa/);
 assert.doesNotMatch(prompt.userPrompt,/Elige entre 1 y 8 fases/);
 const example=JSON.parse(prompt.userPrompt.match(/Devuelve (\{"design":.*\})/s)![1].split('\n\n')[0]);
 assert.equal(example.design.phasePlan[0].itemCount,1);
 assert.equal(example.design.phasePlan[0].activities.length,1);
 assert.equal(example.design.title,undefined,'Fragment example must not advertise editable global fields');
});

test('C09-P3 DESIGN permits a shared evidence unit only for distinct mapped achievements',()=>{
 const prompt=PromptCompiler.compileAuthoringStagePrompt({stage:'DESIGN',context:trace.snapshot.context,currentConfig:trace.snapshot.draft.config,
  instruction:'Diseña una actividad con resultado y explicación evaluados por separado.',generationContract:undefined} as any);
 const compiledPrompt=`${prompt.systemPrompt}\n${prompt.userPrompt}`;
 assert.doesNotMatch(PEDAGOGICAL_DESIGN_RULES,/IDs asignados a componentes independientes deben ser exclusivos/i);
 assert.doesNotMatch(compiledPrompt,/evidenceIds.{0,100}(?:exclusivos|no reutilizarse entre componentes)/i);
 assert.match(compiledPrompt,/mismo evidenceId.{0,180}logro distinto/i);
 assert.match(compiledPrompt,/doble crédito/i);
});

test('C09-P3 plan repair preserves allowed shared evidence and explicit scoring requirements',async()=>{
 let validationCount=0;
 let capturedGuidance='';
 const repaired=structuredClone(one);
 repaired.phasePlan[0].activities[0].purpose+=' con logros explícitos.';
 await ensurePedagogicalQuality({mode:'PLAN',value:one,context:{},maxRepairs:1,
  validate:()=>validationCount++===0?['La actividad no alinea sus evidencias.']:[],
  run:async(stage:string,_unit:string,prompt:any)=>{
   if(stage==='PEDAGOGICAL_REPAIR'){
    const input=JSON.parse(prompt.userPrompt);
    capturedGuidance=input.repairGuidance.join('\n');
    return repaired;
   }
   return {status:'PASS',issues:[]};
  }} as any);
 assert.doesNotMatch(capturedGuidance,/no compartas evidenceIds entre componentes independientes/i);
 assert.match(capturedGuidance,/mismo evidenceId.{0,180}logro distinto/i);
 assert.match(capturedGuidance,/doble crédito/i);
 assert.match(capturedGuidance,/demandas REQUIRED/i);
});

test('C09-P1 replay repairs 2/1/1 to a single activity before requesting design review',async()=>{
 const calls:string[]=[];
 const validate=(value:any)=>[...validateActivityPlan(value,trace.snapshot.draft.config.rubricCriteria,trace.snapshot.draft.config,trace.snapshot.context,{priorIds:[]}).issues,
   ...(value.phasePlan.length!==1||value.phasePlan[0].itemCount!==1?['El alcance ITEM admite exactamente una actividad.']:[])];
 const result=await ensurePedagogicalQuality({mode:'PLAN',value:original,context:{instruction:'Añade una pregunta.'},scope:'ITEM',lockedFields:['rubricCriteria'],generationContract:contract,validate,
   run:async(stage:string,_unit:string,prompt:any)=>{
     calls.push(stage);const input=JSON.parse(prompt.userPrompt);
     assert.deepEqual(input.generationContract,contract,'Repair/review must see the same scope contract');
     if(stage==='PEDAGOGICAL_REPAIR'){
       assert.doesNotMatch(input.task,/diseño completo corregido/);
       assert.ok(input.structuralFindings.some((f:any)=>f.code==='AUTHORING_PLAN_PHASE_COUNT'&&f.path==='phasePlan'&&f.expected===1&&f.actual===3));
       assert.doesNotMatch(input.repairGuidance.join('\n'),/Conserva número de fases\/actividades|La cobertura debe incluir todos/);
       return structuredClone(one);
     }
     return {status:'PASS',issues:[]};
   }} as any);
 assert.deepEqual(calls,['PEDAGOGICAL_REPAIR','DESIGN_REVIEW']);
 assert.equal(result.value.phasePlan.length,1);assert.equal(result.value.phasePlan[0].activities.length,1);
});

test('C09-P1 derives stable middle-phase ADD/REPLACE targets and separates prior dependencies from reserved IDs',()=>{
 const cfg={phases:[{id:'p0',items:[{id:'q0',activityPlan:{activityId:'before'}}]},
   {id:'p1',items:[{id:'q1',activityPlan:{activityId:'target'}},{id:'q2',activityPlan:{activityId:'future'}}]},
   {id:'p2',items:[{id:'q3',activityPlan:{activityId:'later'}}]}]};
 const add=buildAuthoringGenerationContract(cfg,'ITEM',{targetPhaseIndex:1,itemAction:'ADD'},8,['rubricCriteria']);
 assert.deepEqual(add.target,{phaseIndex:1,phaseId:'p1',itemAction:'ADD',itemIndex:2});
 assert.deepEqual(authoringPlanFragmentContext(cfg,add)?.priorIds,['before','target','future']);
 const replace=buildAuthoringGenerationContract(cfg,'ITEM',{targetPhaseIndex:1,itemAction:'REPLACE',targetItemId:'q1'},8,['rubricCriteria']);
 assert.deepEqual(replace.target,{phaseIndex:1,phaseId:'p1',itemAction:'REPLACE',itemIndex:0,itemId:'q1'});
 const partial=authoringPlanFragmentContext(cfg,replace)!;
 assert.deepEqual(partial.priorIds,['before']);assert.deepEqual(partial.reservedIds,['before','future','later']);
 const candidate=structuredClone(one);candidate.phasePlan[0].activities[0].activityId='future';
 assert.ok(validateActivityPlan(candidate,trace.snapshot.draft.config.rubricCriteria,trace.snapshot.draft.config,trace.snapshot.context,partial).issues.some(s=>s.includes('ID de actividad ausente o repetido')));
});

test('C09-P1 phase fragment permits local curricular coverage while full-plan coverage remains enforced',()=>{
 const cfg=trace.snapshot.draft.config;
 const scope=buildAuthoringGenerationContract(cfg,'PHASES',{targetPhaseIndex:1},25,['rubricCriteria']);
 assert.deepEqual(scope.output,{kind:'PHASE_FRAGMENT',phaseCount:1,itemCount:1});
 const partial=authoringPlanFragmentContext(cfg,scope);
 assert.deepEqual(validateActivityPlan(one,cfg.rubricCriteria,cfg,trace.snapshot.context,partial).issues,[]);
 assert.ok(validateActivityPlan(one,cfg.rubricCriteria,cfg,trace.snapshot.context).issues.some(s=>s.includes('no está cubierto')));
 const before=JSON.stringify(original),issues=authoringPlanScopeIssues(original,scope);
 assert.ok(issues.some(i=>i.path==='phasePlan'&&i.actual===3&&i.expected===1&&i.allowedActions.length));
 assert.equal(JSON.stringify(original),before,'Reject instead of trimming a full-plan response');
});

test('C09-P1 unchanged repair still fails closed without requesting semantic review',async()=>{
 let calls=0;
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value:original,context:{},scope:'ITEM',generationContract:contract,
   run:async stage=>{assert.equal(stage,'PEDAGOGICAL_REPAIR');calls++;return structuredClone(original);}}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'});
 assert.equal(calls,1);
});

test('C09-P1 shared HTTP schema preserves target/revision guards and rejects client supplied authority',()=>{
 const valid={scope:'ITEM',itemAction:'REPLACE',targetItemId:'q',targetPhaseIndex:1,expectedRevision:2};
 assert.equal(AuthoringGenerationSchema.body.safeParse(valid).success,true);
 for(const invalid of [{...valid,expectedRevision:undefined},{...valid,targetItemId:undefined},{...valid,itemAction:'ADD'},{...valid,generationContract:contract},
   {scope:'PHASES',targetPhaseIndex:1},{scope:'FULL',targetPhaseIndex:1}])assert.equal(AuthoringGenerationSchema.body.safeParse(invalid).success,false);
 const full=buildAuthoringGenerationContract({},'FULL',{},2,[]);
 const prompt=PromptCompiler.compileAuthoringStagePrompt({stage:'DESIGN',currentConfig:{},context:{},generationContract:full});
 assert.match(prompt.userPrompt,/Elige entre 1 y 8 fases/);assert.match(prompt.userPrompt,/Incluye cada elemento curricular seleccionado/);
});

test('C09-P1 boundary evidence: incomplete legacy questions still block global review before any LLM call',async()=>{
 let calls=0;
 await assert.rejects(ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:trace.snapshot.draft.config,context:{},scope:'ITEM',
   run:async()=>{calls++;return {status:'PASS',issues:[]};}}),{code:'AUTHORING_CONTENT_INCOMPLETE'});
 assert.equal(calls,0);
});

test('P10-03b emits one server-bound QUESTION_ITEM contract per planned activity, including ten-item plans',()=>{
 for(const count of [2,10]){
  const phasePlan={itemCount:count,activities:Array.from({length:count},(_,itemIndex)=>({activityId:`act_${itemIndex+1}`}))};
  const contracts=buildQuestionItemWorklist(phasePlan,1);
  assert.equal(contracts.length,count);
  assert.deepEqual(contracts.map(row=>row.target.activityId),Array.from({length:count},(_,index)=>`act_${index+1}`));
  assert.ok(contracts.every(row=>row.output.kind==='QUESTION_ITEM'&&row.output.itemCount===1));
 }
});

test('P10-03b rejects worklists with duplicate or missing activity destinations',()=>{
 assert.throws(()=>buildQuestionItemWorklist({itemCount:2,activities:[{activityId:'act_1'},{activityId:'act_1'}]},0),{code:'AUTHORING_ACTIVITY_PLAN_MISMATCH'});
 assert.throws(()=>buildQuestionItemWorklist({itemCount:2,activities:[{activityId:'act_1'}]},0),{code:'AUTHORING_ACTIVITY_PLAN_MISMATCH'});
});

test('P10-03b rejects multi-question output, plan edits, foreign activity IDs and incomplete materializations',()=>{
 const contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:1,activityId:'act_target',itemId:'q_target'});
 const valid={activityId:'act_target',scenario:'Contexto',question:'Responde el producto pedido.',expectedSolution:'Respuesta privada.',
  learningPurpose:'Aplicar el criterio.',cognitiveOperation:'Aplicar',expectedEvidence:'Producto observable.',hints:['Pista 1','Pista 2','Pista 3'],explanation:'Explicación.'};
 assert.deepEqual(authoringQuestionItemIssues(valid,contract),[]);
 assert.ok(authoringQuestionItemIssues({...valid,items:[valid]},contract).some(issue=>issue.code==='AUTHORING_QUESTION_ITEM_CARDINALITY_INVALID'));
 assert.ok(authoringQuestionItemIssues({...valid,activityPlan:{}},contract).some(issue=>issue.code==='AUTHORING_QUESTION_ITEM_PLAN_MUTATION'));
 assert.ok(authoringQuestionItemIssues({...valid,activityId:'act_foreign'},contract).some(issue=>issue.code==='AUTHORING_QUESTION_ITEM_ACTIVITY_MISMATCH'));
 assert.ok(authoringQuestionItemIssues({...valid,id:'q_foreign'},contract).some(issue=>issue.code==='AUTHORING_QUESTION_ITEM_ID_INVALID'));
 assert.ok(authoringQuestionItemIssues({...valid,hints:['solo una']},contract).some(issue=>issue.code==='AUTHORING_QUESTION_ITEM_HINTS_INVALID'));
});

test('P10-03b selective replacement composes with the existing global design without changing sibling activities',()=>{
 const first={activityId:'act_first',purpose:'Primera',criterionIds:['crit_a'],evidenceUnits:[{id:'ev_a',description:'Evidencia A'}]};
 const target={activityId:'act_target',purpose:'Destino',criterionIds:['crit_b'],evidenceUnits:[{id:'ev_b',description:'Evidencia B'}]};
 const sibling={activityId:'act_sibling',purpose:'Conservar',criterionIds:['crit_a'],evidenceUnits:[{id:'ev_c',description:'Evidencia C'}]};
 const config={title:'Taller',objective:'Objetivo global',caseAnchor:'Caso fijado',caseLedgerVersion:1,caseFactLedger:[{id:'fact_1'}],
  rubricCriteria:[{id:'crit_a',name:'A',weight:50},{id:'crit_b',name:'B',weight:50}],
  phases:[{id:'phase_1',name:'Fase 1',learningGoal:'Aprendizaje',difficultyBand:'FOUNDATION',items:[
   {id:'q_target',activityPlan:target},{id:'q_sibling',activityPlan:sibling}] }]};
 const design={phasePlan:[{name:'Fase 1',learningGoal:'Aprendizaje',difficultyBand:'FOUNDATION',itemCount:1,activities:[target]}]};
 const global=globalQuestionDesignFromConfig(config,design,'ITEM',0,'REPLACE','q_target');
 assert.equal(global.objective,'Objetivo global');assert.equal(global.caseAnchor,'Caso fijado');
 assert.equal(global.phasePlan[0].activities.length,2);
 assert.deepEqual(global.phasePlan[0].activities.map((row:any)=>row.activityId),['act_target','act_sibling']);
 assert.equal(global.phasePlan[0].activities[1].purpose,'Conservar');
 assert.deepEqual(global.rubricPlan.map((row:any)=>row.id),['crit_a','crit_b']);
});
