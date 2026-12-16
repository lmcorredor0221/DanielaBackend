import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {authoringComponentInventory,buildAuthoringQuestionItemContract,resolveItemSupportPlan,ItemSupportPlanSchema} from '@plataforma/contracts';
import {completeAuthoringComponents} from '../src/application/authoring/component-completion.service.js';
import {PromptCompiler} from '@plataforma/agents';
import {AuthoringExecutionBudget} from '../src/application/authoring/execution-budget.js';

const frozen=JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/authoring/question-recovery.json',import.meta.url),'utf8'));
const raw=JSON.parse(frozen.checkpoints.stage_QUESTION_ITEM_phase_2_item_1.output.reply).item;
const repeated=JSON.parse(frozen.checkpoints.stage_QUESTION_ITEM_phase_2_item_1_component_1.output.reply).components.supportPlan;
const activity={activityId:'act_2',componentRequirements:{version:1 as const,scenario:true,initialGuidance:false,hintsCount:3,resource:{required:true,type:'TABLE' as const,role:'TASK_DATA' as const}}};
const contract=buildAuthoringQuestionItemContract({phaseIndex:1,itemIndex:0,activityId:'act_2',itemId:'q2'},activity.componentRequirements);
const item=()=>({...structuredClone(raw),activityId:'act_2'});
// Separate corrective fixture: shape only. Known incorrect numbers deliberately remain for R2.
const corrected=()=>({type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:raw.supportPlan.title,content:raw.supportPlan.description,
  columns:['x','g(x)'],rows:['Medición 1','Medición 2','Medición 3','Medición 4','Medición 5'],values:structuredClone(raw.supportPlan.rows),reviewed:false});
const resource=(value:any)=>authoringComponentInventory({activity,item:value,stage:'QUESTION_ITEM',path:'phases[1].items[0]'}).find(r=>r.component==='RESOURCE')!;

test('P11-R1 frozen outputs are INVALID with field diagnostics, never MISSING or silently normalized',()=>{
  for(const supportPlan of [raw.supportPlan,repeated]){
    const before=JSON.stringify(supportPlan),row:any=resource({...item(),supportPlan});
    assert.equal(row.code,'AUTHORING_COMPONENT_RESOURCE_INVALID');assert.equal(row.action,'REPAIR_EXISTING');
    for(const suffix of ['.kind','.description','.type','.rows[0]','.values'])assert.ok(row.validationErrors.some((e:any)=>e.path.endsWith(suffix)),suffix);
    assert.equal(row.failureKind,'FORMAT');assert.equal(JSON.stringify(supportPlan),before);
  }
  assert.equal(resource({...item(),supportPlan:undefined}).code,'AUTHORING_COMPONENT_RESOURCE_MISSING');
});

test('P11-R1 schema repair preserves the question, private reference, IDs and original numeric data',async()=>{
  const source=item(),before=structuredClone(source);let action:any;let snapshot:any;
  const result=await completeAuthoringComponents({item:source,activity,contract,maxActions:2,persist:async s=>{snapshot=s},run:async a=>{action=a;return {supportPlan:{...corrected(),reviewed:true}}}});
  assert.equal(action.budgetKind,'FORMAT');assert.deepEqual(action.fields,['supportPlan']);assert.ok(action.issues[0].validationErrors.length>=5);
  for(const key of Object.keys(before).filter(k=>k!=='supportPlan'))assert.deepEqual(result.item[key],before[key],key);
  assert.deepEqual(source,before);assert.equal(result.item.supportPlan.reviewed,false);assert.equal(ItemSupportPlanSchema.safeParse(result.item.supportPlan).success,true);
  assert.deepEqual(resolveItemSupportPlan({},result.item)?.values,raw.supportPlan.rows);assert.equal(snapshot.rows.some((r:any)=>r.code),false);
});

test('P11-R1 repeated malformed shape stops after one FORMAT with concrete errors and old state',async()=>{
  let calls=0;let saved:any;const before=item();
  await assert.rejects(()=>completeAuthoringComponents({item:before,activity,contract,maxActions:2,persist:async s=>{saved=s},run:async()=>{calls++;return {supportPlan:structuredClone(repeated)}}}),{code:'AUTHORING_COMPONENT_FORMAT_INVALID'});
  assert.equal(calls,1);assert.deepEqual(saved.item,before);assert.equal(saved.actions[0].budgetKind,'FORMAT');
  assert.ok(saved.actions[0].remaining[0].validationErrors.some((e:any)=>e.path.endsWith('.kind')));
});

test('P11-R1 missing material can consume one content action then one FORMAT without another content generation',async()=>{
  const source={...item(),supportPlan:undefined};const kinds:string[]=[];
  const result=await completeAuthoringComponents({item:source,activity,contract,maxActions:1,persist:async()=>{},run:async a=>{
    kinds.push(a.budgetKind);return {supportPlan:kinds.length===1?structuredClone(repeated):corrected()};
  }});
  assert.deepEqual(kinds,['REPAIR','FORMAT']);assert.equal(resource(result.item).code,undefined);
});

test('R9 la consigna de orientación de la IA usa el idioma del taller',()=>{
  for(const [language,label] of Object.entries({es:'Orientación previa',en:'Orientation',fr:'Orientation préalable',pt:'Orientação prévia'})){
    const prompt=PromptCompiler.compileAuthoringStagePrompt({stage:'QUESTION_ITEM',context:{},currentConfig:{language},
      materializationContract:contract,activityPlan:activity,design:{phasePlan:[{}, {activities:[activity]}]}} as any).userPrompt;
    assert.ok(prompt.includes('«'+label+':»'),language);
    if(language!=='es')assert.ok(!prompt.includes('«Orientación previa:»'));
    const previous=PromptCompiler.compileAuthoringStagePrompt({stage:'QUESTION_ITEM',context:{},currentConfig:{language},legacyGuidance:true,
      materializationContract:contract,activityPlan:activity,design:{phasePlan:[{}, {activities:[activity]}]}} as any).userPrompt;
    assert.equal(previous,prompt.replace('«'+label+':»','«Orientación previa:»'));
  }
});

test('P11-R1 question prompt includes schema-derived fields and a schema-checked TABLE example',()=>{
  const prompt=PromptCompiler.compileAuthoringStagePrompt({stage:'QUESTION_ITEM',context:{},currentConfig:{},instruction:'',lockedFields:[],
    materializationContract:contract,activityPlan:activity,design:{phasePlan:[{}, {activities:[activity]}]}} as any).userPrompt;
  assert.match(prompt,/Contrato supportPlan derivado/);assert.match(prompt,/"values"/);assert.match(prompt,/"rows".*"string"/);
  assert.match(prompt,/Ejemplo TABLE validado/);
});

test('P11-R1 raw diagnostics respect inheritance and public answer-field isolation',()=>{
  const source={...item(),id:'q2',supportPlan:undefined};
  const phase={supportPlan:{questionIds:['q2'],plan:raw.supportPlan}};
  assert.equal(authoringComponentInventory({activity,item:source,phase,stage:'QUESTION_ITEM'}).find(r=>r.component==='RESOURCE')?.failureKind,'FORMAT');
  assert.equal(authoringComponentInventory({activity,item:{...source,id:'q1'},phase,stage:'QUESTION_ITEM'}).find(r=>r.component==='RESOURCE')?.state,'MISSING');
  assert.equal(authoringComponentInventory({activity,item:{...source,supportPlanMode:'NONE'},phase,stage:'QUESTION_ITEM'}).find(r=>r.component==='RESOURCE')?.state,'MISSING');
  const withPrivate={...item(),supportPlan:{...corrected(),expectedSolution:'PRIVATE'}};
  assert.equal((resolveItemSupportPlan({},withPrivate) as any).expectedSolution,undefined);
  assert.ok(resource(withPrivate).validationErrors?.some(e=>e.path.endsWith('.expectedSolution')));
});

test('P11-R1 format keeps the original global ceiling and durable per-item counter',async()=>{
  const limits={calls:10,tokens:1000,costUsd:1,repairsPerUnit:2,repairsGlobal:3,formatPerUnit:1,reportsPerUnit:1,assessmentPerUnit:1};
  let saved:any;let dispatched=0;
  let budget=new AuthoringExecutionBudget({op:'resource'},limits,undefined,async s=>{saved=s});
  const run=async(action:any)=>{
    await budget.reserve('format-'+dispatched,'ITEM:q2',action.budgetKind,10,.01);dispatched++;
    await budget.settle('format-0',{inputTokens:3,outputTokens:2,estimatedCostUsd:.001});return {supportPlan:corrected()};
  };
  await completeAuthoringComponents({item:item(),activity,contract,maxActions:0,persist:async()=>{},run});
  budget=new AuthoringExecutionBudget({op:'resource'},limits,saved,async s=>{saved=s});
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:2,persist:async()=>{},run}),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});
  assert.equal(dispatched,1);assert.equal(saved.entries[0].kind,'FORMAT');
  budget=new AuthoringExecutionBudget({op:'ceiling'},{...limits,calls:0},undefined,async()=>{});
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:2,persist:async()=>{},run}),{code:'AUTHORING_OPERATION_BUDGET_EXHAUSTED'});
  assert.equal(dispatched,1);
});

test('P11-R1 format is narrow, cannot change a private answer or claim, and can be disabled',async()=>{
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:2,persist:async()=>{},run:async()=>({supportPlan:corrected(),expectedSolution:'Changed'})}),{code:'AUTHORING_COMPONENT_SCOPE_VIOLATION'});
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:2,maxFormatActions:0,persist:async()=>{},run:async()=>{throw new Error('Unexpected dispatch')}}),{code:'AUTHORING_ACTION_BUDGET_EXHAUSTED'});
  let dispatched=0;
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:2,persist:async()=>{throw Object.assign(new Error('Lost claim'),{code:'AUTHORING_CANCELLED'})},run:async()=>{dispatched++;return {}}}),{code:'AUTHORING_CANCELLED'});
  assert.equal(dispatched,0);
});
