import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyManualPhaseRegeneration,manualPhaseRegenerationCheckpointKeys,phaseRegenerationPrerequisiteIssues
} from '../src/application/authoring/manual-artifact-regeneration.js';
import {authoringBudgetHash} from '../src/application/authoring/execution-budget.js';

const activity=(activityId:string,product:string,prerequisiteActivityIds:string[]=[],contextActivityIds:string[]=[])=>({activityId,purpose:`Aplicar ${activityId}`,
  responseDemand:{product,procedure:'REQUIRED'},prerequisiteActivityIds,preparation:{contextActivityIds}});
const phase=(name:string,items:any[])=>({name,items});

test('la fase recuperada permite prerrequisito previo con producto definido y dependencias internas ordenadas',()=>{
  const config={phases:[
    phase('Fundamentos',[{id:'item_1',activityPlan:activity('act_1','Derivada de x^2'),question:'Deriva x^2.',expectedSolution:'2x'}]),
    phase('Aplicación',[{id:'item_2',activityPlan:activity('act_2','Evalúa la derivada en 1',['act_1'],['act_1']),question:'Calcula f′(1).',expectedSolution:'2'},
      {id:'item_3',activityPlan:activity('act_3','Calcula la recta tangente',['act_2'],['act_2']),question:'Halla la tangente.',expectedSolution:'y=2x-1'}])
  ]};
  const design={phasePlan:[{activities:[activity('act_1','Derivada de x^2')]},{activities:[
    activity('act_2','Evalúa la derivada en 1',['act_1'],['act_1']),activity('act_3','Calcula la recta tangente',['act_2'],['act_2'])]}]};
  assert.deepEqual(phaseRegenerationPrerequisiteIssues({config,design,phaseIndex:1}),[]);
});

test('bloquea la regeneración si la fase depende de un producto ausente o de una pregunta futura',()=>{
  const config={phases:[phase('Fundamentos',[{id:'item_1',activityPlan:activity('act_1','Derivada de x^2'),question:'Deriva x^2.',expectedSolution:''}]),
    phase('Aplicación',[{id:'item_2',activityPlan:activity('act_2','Evalúa',['act_missing'],['act_1']),question:'Calcula.',expectedSolution:'2'}])]};
  const design={phasePlan:[{activities:[activity('act_1','Derivada de x^2')]},{activities:[activity('act_2','Evalúa',['act_missing'],['act_1'])]}]};
  const issues=phaseRegenerationPrerequisiteIssues({config,design,phaseIndex:1});
  assert.equal(issues.length,2);
  assert.match(issues[0],/producto anterior no está definido/);
  assert.match(issues[1],/sin declararlo como prerrequisito/);
});

test('la orden de fase modifica únicamente sus preguntas y lleva motivo y referencia hash',()=>{
  const phasePlan={name:'Aplicación',activities:[activity('act_2','Evalúa',['act_1'])]};
  const directive={kind:'MANUAL_PHASE_REGENERATION',target:{phaseIndex:1,items:[{itemIndex:0,itemId:'item_2'}]},reason:'Aclara el objetivo',
    referencePhase:phasePlan,referencePhaseHash:authoringBudgetHash(phasePlan)};
  const original={systemPrompt:'Sistema',userPrompt:'Contenido de pregunta.'};
  const updated=applyManualPhaseRegeneration(original,directive,{phaseIndex:1,itemIndex:0,itemId:'item_2'},
    {question:'Pregunta previa',scenario:'Caso',expectedSolution:'2',hints:['Pista']});
  assert.equal(updated.systemPrompt,original.systemPrompt);
  assert.match(updated.userPrompt,/no regenere el taller ni modifiques otras fases/i);
  assert.match(updated.userPrompt,/Aclara el objetivo/);
  assert.match(updated.userPrompt,/Pregunta previa/);
  assert.deepEqual(applyManualPhaseRegeneration(original,directive,{phaseIndex:0,itemIndex:0,itemId:'item_1'}),original);
});

test('invalida recibos solo de las preguntas incluidas en la fase y rechaza destinos duplicados',()=>{
  const keys=manualPhaseRegenerationCheckpointKeys({phaseIndex:1,targets:[{itemIndex:0,itemId:'item_2'},{itemIndex:1,itemId:'item_3'}]});
  assert.equal(keys.length,2);assert(keys.every(key=>key.startsWith('reviewUnit_')));assert.deepEqual(keys,[...keys].sort());
  assert.throws(()=>manualPhaseRegenerationCheckpointKeys({phaseIndex:1,targets:[{itemIndex:0,itemId:'same'},{itemIndex:1,itemId:'same'}]}),
    (error:any)=>error.code==='AUTHORING_MANUAL_PHASE_TARGET_INVALID');
});
