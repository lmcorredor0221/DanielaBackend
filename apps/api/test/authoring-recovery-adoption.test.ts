import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeRecoveredDesignIntoDraft,mergeRecoveredQuestionIntoDraft,recoveredQuestionFromCheckpoint,recoveredQuestionFromReviewUnitCheckpoint} from '../src/application/authoring/recovery-adoption.js';
import {AuthoringManualArtifactAdoptionSchema,AuthoringManualPhaseAdoptionSchema} from '../../../packages/contracts/src/api/authoring.schema.js';

const activity=(activityId:string)=>({activityId,purpose:`Propósito ${activityId}`,cognitiveOperation:'Aplicar',criterionIds:['crit-1'],
  curriculum:{competencyIds:['comp-1'],learningObjectiveIds:['obj-1'],conceptIds:['concept-1'],achievementCriterionIds:['ach-1']},
  evidenceUnits:[{id:`e-${activityId}`,description:`Evidencia ${activityId}`}],responseDemand:{product:'Resultado justificado'}});
const design=()=>({pedagogicalDesignVersion:2,caseAnchor:'Caso diseñado',caseLedgerVersion:1,caseFactLedger:[{id:'fact-1',fact:'Dato validado'}],
  objective:'Resolver y explicar',rubricPlan:[{id:'crit-1',name:'Razonamiento',weight:100}],
  phasePlan:[{name:'Fase 1',learningGoal:'Explorar',difficultyBand:'FOUNDATION',itemCount:1,activities:[activity('act-1')]},
    {name:'Fase 2',learningGoal:'Aplicar',difficultyBand:'TRANSFER',itemCount:2,activities:[activity('act-2'),activity('act-3')]}]});
const question=()=>({kind:'QUESTION',unit:'phase_2_item_1',artifactHash:'a'.repeat(64),artifact:{phaseIndex:1,itemIndex:0,itemId:'draft_p1_i0',
  item:{id:'draft_p1_i0',activityId:'act-2',question:'Resuelve y explica.',scenario:'Dato contextual.',expectedSolution:'x=2',hints:['¿Qué operación deshace el producto?'],
    curriculum:{criterionIds:['crit-1']},assessmentSpec:{requirements:[{criterionId:'crit-1'}]}}}});
const phaseArtifact=()=>({phaseIndex:1,phase:{name:'Fase 2',learningGoal:'Aplicar',difficultyBand:'TRANSFER',items:[{id:'draft_p1_i0',activityId:'act-2'},
  {id:'draft_p1_i1',activityId:'act-3'}]},phasePlan:design().phasePlan[1],itemTargets:[{phaseIndex:1,itemIndex:0,itemId:'draft_p1_i0'},
  {phaseIndex:1,itemIndex:1,itemId:'draft_p1_i1'}],prefixConfig:{phases:[{name:'Fase 1',items:[{id:'draft_p0_i0',activityPlan:activity('act-1')}]}]}});

test('incorpora el diseño firmado como fases editables vacías, sin inventar preguntas ni evaluaciones',()=>{
  const base={schemaVersion:2,creationMode:'AI'},current={...base,teacherNote:'Conservar'};
  const merged=mergeRecoveredDesignIntoDraft({currentConfig:current,baseConfig:base,design:design()});
  assert.equal(merged.changed,true);assert.equal(merged.phaseCount,2);assert.equal(merged.activityCount,3);
  assert.equal(merged.config.teacherNote,'Conservar');assert.equal(merged.config.objective,'Resolver y explicar');
  assert.equal(merged.config.rubricCriteria[0].id,'crit-1');assert.equal(merged.config.phases.length,2);
  assert.equal(merged.config.phases[1].items[1].activityId,'act-3');
  for(const phase of merged.config.phases)for(const item of phase.items){
    assert.equal(item.question,undefined);assert.equal(item.expectedSolution,undefined);assert.equal(item.assessmentSpec,undefined);
  }
});

test('la adopción histórica conserva campos ajenos y rechaza colisiones de diseño en el destino',()=>{
  const base={schemaVersion:2,creationMode:'AI'},revision3={...base,teacherNote:'Cambio posterior'};
  const merged=mergeRecoveredDesignIntoDraft({currentConfig:revision3,baseConfig:base,design:design()});
  assert.equal(merged.config.teacherNote,'Cambio posterior');
  assert.throws(()=>mergeRecoveredDesignIntoDraft({currentConfig:{...revision3,objective:'Objetivo docente distinto'},baseConfig:base,design:design()}),
    {code:'AUTHORING_RECOVERY_FIELD_CONFLICT'});
  const phaseChanged=structuredClone(merged.config);phaseChanged.phases[1].items[0].activityPlan={...activity('act-2'),purpose:'Edición docente concurrente'};
  assert.throws(()=>mergeRecoveredDesignIntoDraft({currentConfig:phaseChanged,baseConfig:base,design:design()}),
    {code:'AUTHORING_RECOVERY_ITEM_DESIGN_CONFLICT'});
});

test('preserva preguntas existentes y valida rúbrica y destinos antes de adoptar el diseño',()=>{
  const base={schemaVersion:2,creationMode:'AI',phases:[{name:'Fase 1',items:[{id:'teacher-item',question:'Pregunta del docente.'}]}]};
  const current=structuredClone(base);current.teacherNote='Ajuste concurrente';
  const merged=mergeRecoveredDesignIntoDraft({currentConfig:current,baseConfig:base,design:design()});
  assert.equal(merged.config.phases[0].items[0].question,'Pregunta del docente.');
  assert.equal(merged.config.phases[0].items[0].activityPlan.activityId,'act-1');
  const invalid=design();invalid.rubricPlan[0].weight=90;
  assert.throws(()=>mergeRecoveredDesignIntoDraft({currentConfig:{},baseConfig:{},design:invalid}),{code:'AUTHORING_RECOVERY_RUBRIC_INVALID'});
  const unstable=design();unstable.phasePlan[0].activities[0].activityId='';
  assert.throws(()=>mergeRecoveredDesignIntoDraft({currentConfig:{},baseConfig:{},design:unstable}),{code:'AUTHORING_RECOVERY_PHASE_PLAN_INVALID'});
});

test('incorpora solo la pregunta seleccionada y conserva las demás como estructura pendiente',()=>{
  const result=mergeRecoveredQuestionIntoDraft({currentConfig:{schemaVersion:2,creationMode:'AI',objective:'Resolver y explicar'},baseConfig:{schemaVersion:2,creationMode:'AI'},
    design:design(),phaseArtifact:phaseArtifact(),questionArtifact:question()});
  assert.equal(result.changed,true);assert.equal(result.config.phases.length,2);
  assert.equal(result.config.phases[0].items[0].question,undefined);
  assert.equal(result.config.phases[1].items[0].question,'Resuelve y explica.');
  assert.equal(result.config.phases[1].items[1].question,undefined);
  assert.equal(result.config.phases[1].items[1].id,'draft_p1_i1');
  assert.equal(result.config.rubricCriteria[0].id,'crit-1');
  assert.equal(result.config.pedagogicalDesignVersion,2);
});

test('permite mezcla de tres vías si el docente cambió un campo ajeno y rechaza colisión sobre el mismo ítem',()=>{
  const concurrent={schemaVersion:2,creationMode:'AI',teacherNote:'conservar'};
  const base={...concurrent};
  const merged=mergeRecoveredQuestionIntoDraft({currentConfig:concurrent,baseConfig:base,design:design(),phaseArtifact:phaseArtifact(),questionArtifact:question()});
  assert.equal(merged.config.teacherNote,'conservar');
  assert.throws(()=>mergeRecoveredQuestionIntoDraft({currentConfig:{...concurrent,objective:'Objetivo editado en paralelo'},baseConfig:base,
    design:design(),phaseArtifact:phaseArtifact(),questionArtifact:question()}),{code:'AUTHORING_RECOVERY_FIELD_CONFLICT'});
});

test('mezcla la revisión fuente 1 sobre cambios ajenos de las revisiones 2 y 3 y conserva los conflictos del destino',()=>{
  const base={schemaVersion:2,creationMode:'AI',teacherRecoveryNote:'base'};
  const revision2={...base,teacherRecoveryNote:'nota concurrente guardada en revisión 2'};
  const revision3={...revision2,titleForTeacher:'Título concurrente guardado en revisión 3'};
  const merged=mergeRecoveredQuestionIntoDraft({currentConfig:revision3,baseConfig:base,design:design(),phaseArtifact:phaseArtifact(),questionArtifact:question()});
  assert.equal(merged.config.teacherRecoveryNote,revision2.teacherRecoveryNote);
  assert.equal(merged.config.titleForTeacher,revision3.titleForTeacher);
  assert.equal(merged.config.phases[1].items[0].question,'Resuelve y explica.');
  assert.equal(merged.config.phases[1].items[1].question,undefined);
  const targetEditedAfterMerge=structuredClone(merged.config);
  targetEditedAfterMerge.phases[1].items[0].question='Edición docente concurrente del mismo destino.';
  assert.throws(()=>mergeRecoveredQuestionIntoDraft({currentConfig:targetEditedAfterMerge,baseConfig:base,design:design(),
    phaseArtifact:phaseArtifact(),questionArtifact:question()}),{code:'AUTHORING_RECOVERY_ITEM_CONFLICT'});
});

test('rechaza artefactos retirados, destino incoherente y posiciones ocupadas sin sobrescribir contenido',()=>{
  const removed=question();removed.artifact.removedFromActiveDraft=true;
  assert.throws(()=>mergeRecoveredQuestionIntoDraft({currentConfig:{},baseConfig:{},design:design(),phaseArtifact:phaseArtifact(),questionArtifact:removed}),
    {code:'AUTHORING_RECOVERY_ARTIFACT_REMOVED'});
  const mismatched=question();mismatched.artifact.item.activityId='foreign-activity';
  assert.throws(()=>mergeRecoveredQuestionIntoDraft({currentConfig:{},baseConfig:{},design:design(),phaseArtifact:phaseArtifact(),questionArtifact:mismatched}),
    {code:'AUTHORING_RECOVERY_TARGET_INVALID'});
  const occupied={schemaVersion:2,phases:[{name:'Fase 1',items:[{id:'draft_p0_i0'}]},{name:'Fase 2',items:[{id:'other',question:'Contenido del docente.'}]}]};
  assert.throws(()=>mergeRecoveredQuestionIntoDraft({currentConfig:occupied,baseConfig:{schemaVersion:2,phases:[]},design:design(),phaseArtifact:phaseArtifact(),questionArtifact:question()}),
    {code:'AUTHORING_RECOVERY_POSITION_CONFLICT'});
});

test('adopción repetida reconoce el mismo contenido sin mutarlo',()=>{
  const once=mergeRecoveredQuestionIntoDraft({currentConfig:{schemaVersion:2,creationMode:'AI'},baseConfig:{schemaVersion:2,creationMode:'AI'},
    design:design(),phaseArtifact:phaseArtifact(),questionArtifact:question()});
  const twice=mergeRecoveredQuestionIntoDraft({currentConfig:once.config,baseConfig:{schemaVersion:2,creationMode:'AI'},design:design(),
    phaseArtifact:phaseArtifact(),questionArtifact:question()});
  assert.equal(twice.changed,false);assert.deepEqual(twice.config,once.config);
});

test('normaliza una pregunta parcial firmada hacia la misma mezcla unitaria y conserva que queda sin validar',()=>{
  const source=question().artifact,item={...source.item};
  const recovered=recoveredQuestionFromCheckpoint({unit:'phase_2_item_1',target:{phaseIndex:1,itemIndex:0,itemId:item.id},item,activity:activity('act-2')});
  const merged=mergeRecoveredQuestionIntoDraft({currentConfig:{schemaVersion:2,creationMode:'AI'},baseConfig:{schemaVersion:2,creationMode:'AI'},
    design:design(),questionArtifact:recovered});
  assert.equal(merged.changed,true);assert.equal(merged.config.phases[1].items[0].id,item.id);
  assert.equal(merged.config.phases[1].items[0].question,item.question);
  assert.equal(merged.config.phases[1].items[1].question,undefined);
  assert.throws(()=>recoveredQuestionFromCheckpoint({target:{phaseIndex:1,itemIndex:0,itemId:item.id},item,activity:activity('foreign')}),
    {code:'AUTHORING_RECOVERY_PARTIAL_QUESTION_INVALID'});
});

test('P12-05b-05: mapea recibos por pregunta solo si coinciden identidad, actividad y posición',()=>{
  const target={phaseIndex:1,itemIndex:0,itemId:'draft_p1_i0',activityId:'act-2'};
  const unit={phaseIndex:1,itemIndex:0,itemId:target.itemId,activityId:target.activityId,reviewState:'PASS',
    normalizedItem:{id:target.itemId,activityId:target.activityId,activityPlan:activity(target.activityId),question:'Pregunta revisada.'}};
  const mapped=recoveredQuestionFromReviewUnitCheckpoint(unit,target);
  assert.equal(mapped.phaseIndex,1);assert.equal(mapped.itemIndex,0);assert.equal(mapped.itemId,target.itemId);
  assert.equal(mapped.item.question,'Pregunta revisada.');
  assert.throws(()=>recoveredQuestionFromReviewUnitCheckpoint(unit,{...target,itemIndex:1}),{code:'AUTHORING_RECOVERY_PHASE_ITEM_INVALID'});
  assert.throws(()=>recoveredQuestionFromReviewUnitCheckpoint(unit,{...target,activityId:'act-3'}),{code:'AUTHORING_RECOVERY_PHASE_ITEM_INVALID'});
  const altered=structuredClone(unit);altered.normalizedItem.activityPlan.activityId='foreign';
  assert.throws(()=>recoveredQuestionFromReviewUnitCheckpoint(altered,target),{code:'AUTHORING_RECOVERY_PHASE_ITEM_INVALID'});
});

test('P12-05b-05: mezcla solo las preguntas seleccionadas y deja los destinos restantes como cascarones',()=>{
  const base={schemaVersion:2,creationMode:'AI'},first={phaseIndex:1,itemIndex:0,itemId:'draft_p1_i0',
    item:{id:'draft_p1_i0',activityId:'act-2',activityPlan:activity('act-2'),question:'Pregunta recibida con recibo.'}};
  const second={phaseIndex:1,itemIndex:1,itemId:'draft_p1_i1',item:{id:'draft_p1_i1',activityId:'act-3',activityPlan:activity('act-3'),
    question:'Pregunta recuperada desde el informe.',scenario:'Contexto guardado.',expectedSolution:'x=3'}};
  const afterFirst=mergeRecoveredQuestionIntoDraft({currentConfig:base,baseConfig:base,design:design(),phaseArtifact:phaseArtifact(),questionArtifact:first});
  const afterSecond=mergeRecoveredQuestionIntoDraft({currentConfig:afterFirst.config,baseConfig:base,design:design(),phaseArtifact:phaseArtifact(),questionArtifact:second});
  assert.equal(afterSecond.config.phases[1].items[0].question,'Pregunta recibida con recibo.');
  assert.equal(afterSecond.config.phases[1].items[1].question,'Pregunta recuperada desde el informe.');
  assert.equal(afterSecond.config.phases[0].items[0].question,undefined);
});

test('el contrato exige revisión, hash, UUID y motivo; rechaza campos que simulen aprobación',()=>{
  const body={expectedRevision:2,artifactHash:'a'.repeat(64),requestId:'ef5a54c8-02e8-4632-9e90-b3642f0b6811',reason:'Decisión docente explícita.'};
  assert.equal(AuthoringManualArtifactAdoptionSchema.body.safeParse(body).success,true);
  for(const invalid of [{...body,artifactHash:'bad'},{...body,requestId:'no-uuid'},{...body,reason:' '},
    {...body,approved:true},{...body,validity:'VALIDATED'}])assert.equal(AuthoringManualArtifactAdoptionSchema.body.safeParse(invalid).success,false);
});

test('P12-05b-05: el contrato de adopción de fase requiere selección única, acotada y motivo',()=>{
  const body={expectedRevision:2,artifactHash:'a'.repeat(64),requestId:'ef5a54c8-02e8-4632-9e90-b3642f0b6811',
    itemIds:['q1','q2'],reason:'Revisé cada pregunta que seleccioné.'};
  assert.equal(AuthoringManualPhaseAdoptionSchema.body.safeParse(body).success,true);
  for(const invalid of [{...body,itemIds:[]},{...body,itemIds:['q1','q1']},{...body,itemIds:['1','2','3','4','5','6']},
    {...body,publication:'PUBLISH'}])assert.equal(AuthoringManualPhaseAdoptionSchema.body.safeParse(invalid).success,false);
});
