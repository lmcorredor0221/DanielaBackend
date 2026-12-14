import test from 'node:test';
import assert from 'node:assert/strict';
import {completeAuthoringComponents} from '../src/application/authoring/component-completion.service.js';
import {AuthoringExecutionBudget} from '../src/application/authoring/execution-budget.js';
import {buildAuthoringQuestionItemContract} from '@plataforma/contracts';
import {PromptCompiler} from '@plataforma/agents';

const setup=()=>{
  const activity={activityId:'activity',componentRequirements:{version:1 as const,scenario:true,initialGuidance:true,hintsCount:1,
    resource:{required:true,type:'TABLE' as const,role:'TASK_DATA' as const}}};
  const item:any={activityId:'activity',question:'Compara los datos y determina cuál satisface la condición.',scenario:'Orientación previa: identifica la condición antes de comparar. Los casos son A y B.',
    expectedSolution:'Caso A',explanation:'Cumple la condición.',hints:['Compara una propiedad por vez.'],learningPurpose:'Comparar',cognitiveOperation:'Comparar',expectedEvidence:'Caso seleccionado',
    supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['A','B'],columns:['Valor'],values:[['1'],['2']]}};
  const contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'activity',itemId:'q1'},activity.componentRequirements);
  return {activity,item,contract};
};
for(const field of ['question','scenario','expectedSolution','explanation','hints','supportPlan'])test(`P11-03 completes missing ${field} without changing the other components`,async()=>{
  const fixture=setup(),original=structuredClone(fixture.item);delete fixture.item[field];const snapshots:any[]=[];
  const result=await completeAuthoringComponents({...fixture,maxActions:2,persist:async row=>{snapshots.push(row)},run:async(contract)=>{
    assert.deepEqual(contract.fields,[field]);assert.equal(contract.action,'GENERATE_MISSING');return {[field]:original[field]};
  }});
  assert.equal(result.actions.length,1);assert.equal(snapshots.at(-1).rows.some((row:any)=>row.code),false);
  for(const key of Object.keys(original))assert.deepEqual(result.item[key],original[key]);
});
test('P11-03 no-op and regression preserve state; there is no unbounded regeneration',async()=>{
  const fixture=setup();delete fixture.item.supportPlan;let calls=0;let saved:any;
  await assert.rejects(()=>completeAuthoringComponents({...fixture,maxActions:2,persist:async row=>{saved=row},run:async()=>{calls++;return {supportPlan:null}}}),{code:'AUTHORING_COMPONENT_REPAIR_NO_PROGRESS'});
  assert.equal(calls,1);assert.equal(saved.item.supportPlan,undefined);assert.equal(saved.actions[0].accepted,false);
  await assert.rejects(()=>completeAuthoringComponents({...fixture,maxActions:2,persist:async row=>{saved=row},run:async()=>({supportPlan:{type:'TEXT',usage:'REQUIRED_INPUT',trigger:'INITIAL',content:'Representación distinta a la tabla autorizada.'}})}),{code:'AUTHORING_COMPONENT_REPAIR_REGRESSION'});
  assert.equal(saved.item.supportPlan,undefined);assert.equal(saved.actions[0].state,'REJECTED');
  await assert.rejects(()=>completeAuthoringComponents({...fixture,maxActions:0,persist:async()=>{},run:async()=>{throw new Error('No call allowed')}}),{code:'AUTHORING_COMPONENT_REPAIR_EXHAUSTED'});
});
test('P11-03 rejects broad patches and plan mutation, never trimming protected content to pass',async()=>{
  const fixture=setup();delete fixture.item.expectedSolution;let saved:any;
  await assert.rejects(()=>completeAuthoringComponents({...fixture,maxActions:2,persist:async row=>{saved=row},run:async()=>({expectedSolution:'A',question:'Otra tarea'})}),{code:'AUTHORING_COMPONENT_SCOPE_VIOLATION'});
  assert.equal(saved.actions[0].state,'REJECTED');assert.equal(saved.item.expectedSolution,undefined);
  await assert.rejects(()=>completeAuthoringComponents({...fixture,item:{...fixture.item,activityPlan:{}},maxActions:2,persist:async()=>{},run:async()=>({})}),{code:'AUTHORING_QUESTION_ITEM_CONTRACT_INVALID'});
});
test('P11-03 failed dispatch records the attempted action and retains the previous item',async()=>{
  const fixture=setup();delete fixture.item.question;let saved:any;
  await assert.rejects(()=>completeAuthoringComponents({...fixture,maxActions:2,persist:async row=>{saved=row},run:async()=>{throw Object.assign(new Error('Timeout'),{code:'AI_TIMEOUT'})}}),{code:'AI_TIMEOUT'});
  assert.equal(saved.actions[0].state,'FAILED');assert.equal(saved.actions[0].errorCode,'AI_TIMEOUT');assert.equal(saved.item.question,undefined);
});
test('P11-03 repairs an existing component, synchronizes reference aliases and invalidates derived math matchers',async()=>{
  const fixture=setup();fixture.item.hints=[''];fixture.item.supportPlan.reviewed=true;
  const result=await completeAuthoringComponents({...fixture,maxActions:2,persist:async()=>{},run:async contract=>{
    assert.equal(contract.action,'REPAIR_EXISTING');return {hints:['Compara las propiedades.']};
  }});assert.deepEqual(result.item.hints,['Compara las propiedades.']);assert.equal(result.item.supportPlan.reviewed,false,'Una salida de IA no acredita revisión docente');
  delete fixture.item.expectedSolution;fixture.item.hints=['Guía'];fixture.item.sampleAnswer='stale';fixture.item.mathVerification={kind:'NUMERIC',expectedExpression:'1'};fixture.item.expect=['1'];
  const corrected=await completeAuthoringComponents({...fixture,maxActions:2,persist:async()=>{},run:async()=>({expectedSolution:'Caso A'})});
  assert.equal(corrected.item.sampleAnswer,'Caso A');assert.equal(corrected.item.mathVerification,undefined);assert.equal(corrected.item.expect,undefined);
});
test('P11-03 shared material is inherited only by its target and is never mutated',async()=>{
  const fixture=setup(),phase={supportPlan:{questionIds:['q1'],plan:fixture.item.supportPlan}};delete fixture.item.supportPlan;
  const before=JSON.stringify(phase);const result=await completeAuthoringComponents({...fixture,phase,maxActions:2,persist:async()=>{},run:async()=>{throw new Error('No missing component')}});
  assert.equal(result.actions.length,0);assert.equal(JSON.stringify(phase),before);
});
test('P11-03 completion context includes only required dependencies, facts and rubric, not unrelated questions',()=>{
  const activity={activityId:'a',criterionIds:['c1'],caseFactIds:['f1'],prerequisiteActivityIds:['prior'],preparation:{contextActivityIds:['prior']}};
  const prior=[{id:'q0',activityPlan:{activityId:'prior'},scenario:'Dato consumido',question:'Pregunta previa',expectedSolution:'Dato derivado'},
    {id:'unrelated',activityPlan:{activityId:'other'},question:'No incluirme'}];
  const context=PromptCompiler.authoringComponentContext(activity,{objective:'Objetivo',caseFactLedger:[{id:'f1',statement:'Hecho autorizado'},{id:'f2'}]},prior,
    [{id:'c1'},{id:'c2'}],null,{sourceExcerpts:[{sourceId:'authorized'}]});
  assert.equal(context.dependencies.contentDependencies[0].expectedSolution,'Dato derivado');
  assert.deepEqual(context.rubricCriteria,[{id:'c1'}]);assert.equal(context.caseFacts.length,1);
  assert.equal(JSON.stringify(context).includes('No incluirme'),false);assert.equal(context.sourceExcerpts[0].sourceId,'authorized');
});

const limits={calls:10,tokens:1000,costUsd:1,repairsPerUnit:2,repairsGlobal:3,formatPerUnit:1,reportsPerUnit:1,assessmentPerUnit:1};
const usage={inputTokens:2,outputTokens:3,estimatedCostUsd:0.001};
test('P11-03 separate item limits, global ceiling, durable restore and no duplicate dispatch',async()=>{
  let saved:any;const persist=async(state:any)=>{saved=structuredClone(state)};
  let budget=new AuthoringExecutionBudget({op:'a'},limits,undefined,persist);
  await budget.reserve('1','ITEM:1','REPAIR',10,0.01);await budget.settle('1',usage);
  budget=new AuthoringExecutionBudget({op:'a'},limits,saved,persist);
  await assert.rejects(()=>budget.reserve('1','ITEM:1','REPAIR',10,0.01),{code:'AUTHORING_DISPATCH_UNCERTAIN'});
  await budget.reserve('2','ITEM:1','REPAIR',10,0.01);
  await assert.rejects(()=>budget.reserve('3','ITEM:1','REPAIR',10,0.01),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});
  await budget.reserve('3','ITEM:2','REPAIR',10,0.01);
  await assert.rejects(()=>budget.reserve('4','RELATIONS','REPAIR',10,0.01),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});
  assert.equal(saved.entries.length,3);assert.throws(()=>new AuthoringExecutionBudget({op:'other'},limits,saved,persist),{code:'AUTHORING_ACTION_BUDGET_CHECKPOINT_INVALID'});
});
test('P11-03 reservation precedes dispatch and lost claim does not mutate usable budget',async()=>{
  const budget=new AuthoringExecutionBudget({},limits,undefined,async()=>{throw Object.assign(new Error('Lost claim'),{code:'AUTHORING_CANCELLED'})});
  await assert.rejects(()=>budget.reserve('1','DESIGN','REPAIR',10,0.01),{code:'AUTHORING_CANCELLED'});assert.equal(budget.snapshot().entries.length,0);
});
test('P11-03 malformed limits cannot bypass the operation or component ceilings',async()=>{
  assert.throws(()=>new AuthoringExecutionBudget({}, {...limits,calls:NaN},undefined,async()=>{}),{code:'AUTHORING_ACTION_BUDGET_INVALID'});
  await assert.rejects(()=>completeAuthoringComponents({...setup(),maxActions:NaN,persist:async()=>{},run:async()=>({})}),{code:'AUTHORING_ACTION_BUDGET_INVALID'});
});
test('P11-03 assessment corrections have a separate counter within the same question ceiling',async()=>{
  const budget=new AuthoringExecutionBudget({},limits,undefined,async()=>{});
  await budget.reserve('evaluation','ITEM:1','ASSESSMENT',10,0.01);
  await assert.rejects(()=>budget.reserve('evaluation2','ITEM:1','ASSESSMENT',10,0.01),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});
  await budget.reserve('content','ITEM:1','REPAIR',10,0.01);
  await assert.rejects(()=>budget.reserve('content2','ITEM:1','REPAIR',10,0.01),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});
});
for(const bound of ['calls','tokens','costUsd'])test(`P11-03 global ${bound} ceiling fails closed`,async()=>{
  const budget=new AuthoringExecutionBudget({}, {...limits,[bound]:0},undefined,async()=>{});
  await assert.rejects(()=>budget.reserve('1','DESIGN','INITIAL',10,0.01),{code:'AUTHORING_OPERATION_BUDGET_EXHAUSTED'});
});
test('P11-03 format and invalid-report retries do not consume the content allowance but remain bounded',async()=>{
  const budget=new AuthoringExecutionBudget({},limits,undefined,async()=>{});
  for(const kind of ['FORMAT','REPORT'] as const){await budget.reserve(kind,'ITEM:1',kind,10,0.01);
    await assert.rejects(()=>budget.reserve(kind+'2','ITEM:1',kind,10,0.01),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});}
  await budget.reserve('content','ITEM:1','REPAIR',10,0.01);assert.equal(budget.snapshot().entries.length,3);
});

test('Graph completion recovers missing B without overwriting A or the question',async()=>{
  const {activity,item}=setup();
  const requirements={...activity.componentRequirements,resource:{required:false,type:'ANY' as const,role:'GENERAL_RULE' as const}};
  const contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'activity',itemId:'q1'},requirements);
  const axis={min:-4,max:4,step:1};
  const a={id:'A',family:'LOG',parameters:{base:2},altText:'Curva creciente',x:axis,y:axis};
  const b={...a,id:'B',family:'SINE',parameters:{a:1,omega:1,phi:0,k:0},altText:'Curva periódica'};
  item.question='Compara las gráficas A y B.';
  item.supportPlan={type:'FUNCTION_GRAPH',usage:'REQUIRED_INPUT',trigger:'INITIAL',graph:{version:1,panels:[a]}};
  const result=await completeAuthoringComponents({activity:{...activity,componentRequirements:requirements},item,contract,maxActions:1,persist:async()=>{},run:async action=>{
    assert.equal(action.obligations.resource.type,'FUNCTION_GRAPH');
    assert.equal(action.requiredGraphPanels,2);
    return {supportPlan:{...item.supportPlan,graph:{version:1,panels:[{...a,parameters:{base:3}},b]}}};
  }});
  assert.deepEqual(result.item.supportPlan.graph.panels,[a,b]);
  assert.equal(result.item.question,item.question);
});
