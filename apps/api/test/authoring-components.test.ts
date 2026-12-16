import test from 'node:test';
import assert from 'node:assert/strict';
import {authoringComponentInventory,materializeAuthoringObligations,resolveAuthoringComponentRequirements,AuthoringComponentRequirementsSchema,
  authoringQuestionItemIssues,buildAuthoringQuestionItemContract} from '@plataforma/contracts';
import {authoringIntegrityFindings,pedagogicalContentHash} from '@plataforma/domain';
import {PromptCompiler} from '@plataforma/agents';

const activity=(changes:any={})=>({activityId:'act_1',purpose:'Aplicar un criterio',componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:1,
  resource:{required:false,type:'ANY',role:'GENERAL_RULE'},...changes}});
const item=()=>({id:'q1',activityId:'act_1',scenario:'Datos concretos.',question:'¿Qué resultado obtienes?',expectedSolution:'Resultado privado.',
  learningPurpose:'Aplicar',cognitiveOperation:'Aplicar',expectedEvidence:'Resultado',explanation:'Explicación privada.',hints:['Compara los datos.'],
  assessmentSpec:{requirements:[{id:'req_1'}]}});
const table=()=>({type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['Caso A'],columns:['Medición'],values:[['4']]});
const inventory=(a:any,i:any=item(),stage:any='QUESTION_ITEM',phase:any={})=>authoringComponentInventory({activity:a,item:i,phase,stage,path:'phases[0].items[0]'});

test('P11-02 PLAN obligations persist without treating planned material as present',()=>{
  const source={phasePlan:[{activities:[{activityId:'act_1'},{activityId:'act_2'}]}]};
  const planned=materializeAuthoringObligations(source,[{path:'phasePlan[0].activities[0].preparation.support',planPreparation:{kind:'FUTURE_MATERIALIZATION',supportKind:'RESOURCE'}}],1);
  assert.equal(source.phasePlan[0].activities[0].componentRequirements,undefined);
  const [first,second]=planned.phasePlan[0].activities;
  assert.equal(first.componentRequirements.resource.required,true);assert.equal(second.componentRequirements.resource.required,false);
  assert.equal(inventory(first,{},'DESIGN').find(r=>r.component==='RESOURCE')?.state,'PLANNED');
  assert.equal(inventory(first).find(r=>r.component==='RESOURCE')?.state,'MISSING');
  assert.equal(inventory(second).find(r=>r.component==='RESOURCE')?.state,'NOT_REQUIRED');
  assert.equal(inventory(first).find(r=>r.component==='ASSESSMENT')?.state,'PLANNED');
});

for(const [field,component] of [['question','QUESTION'],['scenario','SCENARIO'],['expectedSolution','REFERENCE'],['hints','HINTS'],['assessmentSpec','ASSESSMENT']])
  test(`P11-02 missing ${component} has a stable target and does not advance validation`,()=>{
    const value:any=item();delete value[field];const rows=inventory(activity(),value,'ITEM_ASSESSMENT');
    const row=rows.find(r=>r.component===component)!;
    assert.equal(row.code,`AUTHORING_COMPONENT_${component}_MISSING`);assert.equal(row.key,`act_1:${component}`);
    assert.ok(row.path.startsWith('phases[0].items[0].'));assert.equal(row.action,'GENERATE_MISSING');
    assert.ok(rows.every(r=>r.state!=='VALIDATED'));
  });

test('P11-02 material type, real data, visibility and shared membership are checked without subject rules',()=>{
  const a=activity({resource:{required:true,type:'TABLE',role:'TASK_DATA'}}),v:any=item();
  v.scenario='Se mostrará una tabla de datos.';
  assert.equal(inventory(a,v).find(r=>r.component==='RESOURCE')?.state,'MISSING');
  v.supportPlan={...table(),values:[]};assert.equal(inventory(a,v).find(r=>r.component==='RESOURCE')?.state,'BLOCKED');
  v.supportPlan=table();assert.equal(inventory(a,v).find(r=>r.component==='RESOURCE')?.state,'GENERATED');
  v.supportPlan={type:'TEXT',usage:'REQUIRED_INPUT',trigger:'INITIAL',content:'Datos reales.'};
  assert.equal(inventory(a,v).find(r=>r.component==='RESOURCE')?.state,'BLOCKED','No cambia el tipo pedido');
  delete v.supportPlan;const phase={supportPlan:{questionIds:['q1'],plan:table()}};
  assert.equal(inventory(a,v,'QUESTION_ITEM',phase).find(r=>r.component==='RESOURCE')?.state,'GENERATED');
  phase.supportPlan.questionIds=['q2'];assert.equal(inventory(a,v,'QUESTION_ITEM',phase).find(r=>r.component==='RESOURCE')?.state,'MISSING');
  assert.equal(AuthoringComponentRequirementsSchema.safeParse({...a.componentRequirements,resource:{required:true,type:'GRAPH',role:'TASK_DATA'}}).success,false);
  assert.equal(AuthoringComponentRequirementsSchema.safeParse({...a.componentRequirements,resource:{required:true,type:'RESPONSE_ORGANIZER',role:'TASK_DATA'}}).success,false);
});

test('P11-02 count follows configuration, including no hints; metadata cannot forge approval',()=>{
  const a=activity({scenario:false,hintsCount:0}),v:any={...item(),hints:[],scenario:undefined};delete v.assessmentSpec;
  const contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'act_1',itemId:'q1'},a.componentRequirements);
  assert.deepEqual(authoringQuestionItemIssues(v,contract),[]);
  v.hints=['Unrequested'];assert.ok(authoringQuestionItemIssues(v,contract).some(r=>r.code==='AUTHORING_QUESTION_ITEM_HINTS_INVALID'));
  assert.equal(inventory(a,v,'WORKSHOP_REVIEW').find(r=>r.component==='HINTS')?.state,'BLOCKED');
  assert.equal(resolveAuthoringComponentRequirements({},2).hintsCount,2);
  assert.equal(AuthoringComponentRequirementsSchema.safeParse({...a.componentRequirements,state:'VALIDATED'}).success,false);
  assert.ok(inventory(activity(),{...item(),state:'VALIDATED'}).every(r=>r.state!=='VALIDATED'));
});

test('R9 reconoce la orientación inicial localizada sin aceptar encabezados vacíos ni menciones en el caso',()=>{
  const a=activity({initialGuidance:true});
  const state=(scenario:string)=>inventory(a,{...item(),scenario}).find(r=>r.component==='GUIDANCE')?.state;
  for(const label of ['Orientación previa','Orientation','Initial guidance','Orientation préalable','Orientação prévia']){
    assert.equal(state(label+' : Compare A and B.'),'GENERATED',label);
    assert.equal(state(label+':   '),'MISSING',label);
    assert.equal(state('Caso de estudio. '+label+': compare.'),'MISSING',label);
  }
});

test('P11-02 initial guidance is public, required only when planned and remains semantically unvalidated',()=>{
  const a=activity({initialGuidance:true}),v=item();
  assert.equal(inventory(a,v).find(r=>r.component==='GUIDANCE')?.state,'MISSING');
  v.scenario='Orientación previa:   ';assert.equal(inventory(a,v).find(r=>r.component==='GUIDANCE')?.state,'MISSING');
  v.scenario='Orientación previa: compara las propiedades antes de aplicar el criterio. Datos concretos.';
  assert.equal(inventory(a,v).find(r=>r.component==='GUIDANCE')?.state,'GENERATED');
  const planned=materializeAuthoringObligations({phasePlan:[{activities:[activity()]}]},[{path:'phasePlan[0].activities[0].preparation.support',planPreparation:{kind:'FUTURE_MATERIALIZATION',supportKind:'ANALOGOUS_EXAMPLE'}}]);
  assert.equal(planned.phasePlan[0].activities[0].componentRequirements.initialGuidance,true);
});

test('P11-02 acceptance rejects unmet obligations and their change invalidates content hashes',()=>{
  const a=activity({resource:{required:true,type:'TABLE',role:'TASK_DATA'}});
  const config={phases:[{items:[{...item(),activityPlan:a}]}]};
  assert.ok(authoringIntegrityFindings(config).some(r=>r.code==='AUTHORING_COMPONENT_RESOURCE_MISSING'));
  const before=pedagogicalContentHash(config);config.phases[0].items[0].activityPlan.componentRequirements.resource.required=false;
  assert.notEqual(pedagogicalContentHash(config),before);assert.equal(authoringIntegrityFindings(config).length,0);
});

test('P11-02 individual prompt requests the required components and configured hint count',()=>{
  const a=activity(),contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'act_1'},a.componentRequirements);
  const prompt=PromptCompiler.compileAuthoringStagePrompt({stage:'QUESTION_ITEM',context:{},currentConfig:{},instruction:'',lockedFields:[],
    materializationContract:contract,activityPlan:a,design:{phasePlan:[{activities:[a]}]}} as any).userPrompt;
  assert.match(prompt,/"hintsCount":1/);assert.match(prompt,/Una promesa de material futuro no es un recurso/);
  assert.equal((prompt.match(/"hintsCount":1/g)||[]).length,1,'Las obligaciones locales se envían una sola vez');
  assert.match(prompt,/"hints":\["Pista 1 que orienta gradualmente sin resolver\."\]/);
});
