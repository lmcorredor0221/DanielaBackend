import test from 'node:test';
import assert from 'node:assert/strict';
import {completeAuthoringComponents} from '../src/application/authoring/component-completion.service.js';
import {buildAuthoringQuestionItemContract} from '@plataforma/contracts';

const activity={activityId:'act_1',purpose:'Aplicar un criterio',criterionIds:['crit_1'],componentRequirements:{version:1,scenario:true,initialGuidance:false,
  hintsCount:2,resource:{required:false,type:'ANY',role:'GENERAL_RULE'}}};
const item=()=>({id:'item_1',activityId:'act_1',scenario:'Contexto original.',question:'¿Qué observas?',expectedSolution:'Resultado privado.',explanation:'Explicación docente.',
  hints:['Compara los datos.','Verifica la relación.'],learningPurpose:activity.purpose,cognitiveOperation:'Aplicar',expectedEvidence:'Evidencia observable.',
  });
const contract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'act_1',itemId:'item_1'},activity.componentRequirements);

test('regenera solo el componente seleccionado y conserva los demás campos',async()=>{
  const before=item(),snapshots:any[]=[];let received:any;
  const result=await completeAuthoringComponents({item:before,activity,contract,maxActions:1,requestedComponent:{component:'SCENARIO',reason:'Aclara el contexto.',sequence:1},
    persist:async snapshot=>{snapshots.push(snapshot);},
    run:async(action,current)=>{received={action,current};return {scenario:'Contexto ampliado con los datos necesarios.'};}});
  assert.equal(received.action.action,'REGENERATE_COMPONENT');assert.equal(received.action.component,'SCENARIO');
  assert.deepEqual(received.action.fields,['scenario']);assert.equal(received.action.reason,'Aclara el contexto.');
  assert.equal(result.item.scenario,'Contexto ampliado con los datos necesarios.');
  for(const key of ['question','expectedSolution','explanation','hints','assessmentSpec','activityId'])assert.deepEqual(result.item[key],before[key],`${key} permanece intacto`);
  assert.equal(result.actions.length,1);assert.equal(result.actions[0].accepted,true);assert.equal(snapshots.at(-1).sourceHash.length,64);
});

test('completa únicamente las pistas pedidas y falla cerrado si el modelo repite el mismo componente',async()=>{
  const before={...item(),hints:[]};
  const completed=await completeAuthoringComponents({item:before,activity,contract,maxActions:1,
    requestedComponent:{component:'HINTS',reason:'Añade una guía gradual.',sequence:1},persist:async()=>{},
    run:async(action)=>{assert.deepEqual(action.fields,['hints']);return {hints:['Identifica los datos.','Comprueba tu resultado.']};}});
  assert.deepEqual(completed.item.hints,['Identifica los datos.','Comprueba tu resultado.']);
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:1,
    requestedComponent:{component:'SCENARIO',reason:'Mejora el contexto.',sequence:1},persist:async()=>{},
    run:async()=>({scenario:'Contexto original.'})}),error=>error.code==='AUTHORING_COMPONENT_REPAIR_NO_PROGRESS');
});

test('regenera referencia, recurso y explicación de forma aislada',async()=>{
  const cases=[
    {component:'REFERENCE' as const,field:'expectedSolution',replacement:'x = 4',response:{expectedSolution:'x = 4'}},
    {component:'EXPLANATION' as const,field:'explanation',replacement:'Despeja x y verifica el resultado.',response:{explanation:'Despeja x y verifica el resultado.'}},
    {component:'RESOURCE' as const,field:'supportPlan',replacement:{type:'TEXT',usage:'SCAFFOLD',trigger:'ON_REQUEST',content:'Una regla general para revisar la igualdad.',reviewed:false},
      response:{supportPlan:{type:'TEXT',usage:'SCAFFOLD',trigger:'ON_REQUEST',content:'Una regla general para revisar la igualdad.',reviewed:false}}}
  ];
  for(const spec of cases){
    const requirements={version:1 as const,scenario:true,initialGuidance:false,hintsCount:2,
      resource:{required:spec.component==='RESOURCE',type:'ANY' as const,role:'GENERAL_RULE' as const}};
    const currentActivity={...activity,componentRequirements:requirements};
    const currentContract=buildAuthoringQuestionItemContract({phaseIndex:0,itemIndex:0,activityId:'act_1',itemId:'item_1'},requirements);
    const before=item();
    if(spec.component==='REFERENCE')Object.assign(before,{expectedAnswerRegexes:['^3$'],mathVerification:{kind:'NUMERIC',expectedExpression:'3'}});
    const result=await completeAuthoringComponents({item:before,activity:currentActivity,contract:currentContract,maxActions:1,
      requestedComponent:{component:spec.component,reason:'Corrige solo el componente elegido.',sequence:1},persist:async()=>{},
      run:async(action)=>{assert.deepEqual(action.fields,[spec.field]);return spec.response;}});
    assert.deepEqual(result.item[spec.field],spec.replacement,spec.component);
    for(const key of ['question','scenario','hints'])assert.deepEqual(result.item[key],before[key],`${spec.component} conserva ${key}`);
    assert.equal(result.actions.length,1);assert.equal(result.actions[0].accepted,true);
    if(spec.component==='REFERENCE'){
      assert.equal(result.item.mathVerification,undefined);
      assert.equal(result.item.expectedAnswerRegexes,undefined);
    }
    if(spec.component==='RESOURCE')assert.equal(result.item.supportPlanMode,'CUSTOM');
  }
});

test('rechaza componentes que no forman parte de los requisitos y no despacha IA',async()=>{
  let dispatched=false;
  await assert.rejects(()=>completeAuthoringComponents({item:item(),activity,contract,maxActions:1,
    requestedComponent:{component:'RESOURCE',reason:'Agrega una tabla.',sequence:1},persist:async()=>{},
    run:async()=>{dispatched=true;return {};}}),error=>error.code==='AUTHORING_COMPONENT_REGENERATION_NOT_REQUIRED');
  assert.equal(dispatched,false);
});
