import {canonicalAuthoringJson,ensureDraftItemIds} from '@plataforma/domain';

const same=(left:any,right:any)=>canonicalAuthoringJson(left??null)===canonicalAuthoringJson(right??null);
const adoptionConflict=(message:string,code='AUTHORING_RECOVERY_ADOPTION_CONFLICT')=>
  Object.assign(new Error(message),{status:409,code});
const isDesignOnlyShell=(item:any,activity:any)=>String(item?.activityId||'')===String(activity?.activityId||'')&&
  !String(item?.question||item?.q||item?.prompt||'').trim()&&!String(item?.scenario||'').trim()&&!String(item?.expectedSolution||'').trim()&&
  !String(item?.explanation||'').trim()&&!(Array.isArray(item?.hints)&&item.hints.length)&&!item?.assessmentSpec;

/** Map a signed partial question checkpoint to the common single-question merge contract. */
export function recoveredQuestionFromCheckpoint(value:any){
  const target=value?.target,item=value?.item,activity=value?.activity;
  const phaseIndex=Number(target?.phaseIndex),itemIndex=Number(target?.itemIndex),itemId=String(target?.itemId||'');
  if(!item||!activity||!itemId||!Number.isInteger(phaseIndex)||phaseIndex<0||!Number.isInteger(itemIndex)||itemIndex<0||
    String(item.id||'')!==itemId||!String(activity.activityId||'')||String(item.activityId||'')!==String(activity.activityId))
    throw adoptionConflict('El checkpoint parcial no conserva una pregunta, actividad e identidad compatibles.','AUTHORING_RECOVERY_PARTIAL_QUESTION_INVALID');
  return {phaseIndex,itemIndex,itemId,item:structuredClone(item),activity:structuredClone(activity)};
}

/** Map a signed per-item review receipt to the same unit used by question adoption. */
export function recoveredQuestionFromReviewUnitCheckpoint(checkpoint:any,target:any){
  const phaseIndex=Number(checkpoint?.phaseIndex),itemIndex=Number(checkpoint?.itemIndex),itemId=String(checkpoint?.itemId||''),
    item=checkpoint?.normalizedItem,activityId=String(target?.activityId||'');
  if(!item||!itemId||String(target?.itemId||'')!==itemId||Number(target?.phaseIndex)!==phaseIndex||Number(target?.itemIndex)!==itemIndex||
    !Number.isInteger(phaseIndex)||phaseIndex<0||!Number.isInteger(itemIndex)||itemIndex<0||String(item.id||'')!==itemId||
    !activityId||String(checkpoint?.activityId||'')!==activityId||String(item.activityId||item.activityPlan?.activityId||'')!==activityId||
    String(item.activityPlan?.activityId||'')!==activityId)
    throw adoptionConflict('El recibo de revisión no conserva una pregunta, actividad y posición compatibles con la fase.','AUTHORING_RECOVERY_PHASE_ITEM_INVALID');
  return {phaseIndex,itemIndex,itemId,item:structuredClone(item)};
}

function phasePlanFor(index:number,design:any,phaseArtifact:any){
  if(Number(phaseArtifact?.phaseIndex)===index&&Array.isArray(phaseArtifact.phasePlan?.activities))return phaseArtifact.phasePlan;
  if(Array.isArray(design?.phasePlan?.[index]?.activities))return design.phasePlan[index];
  const saved=phaseArtifact?.prefixConfig?.phases?.[index];
  const activities=(saved?.items||[]).map((item:any)=>item?.activityPlan).filter(Boolean);
  if(activities.length)return {name:saved.name,learningGoal:saved.learningGoal,difficultyBand:saved.difficultyBand,itemCount:activities.length,activities};
  return null;
}

function skeletonPhase(index:number,plan:any,sourcePhase:any,targets:any[]=[]){
  if(!plan||!Array.isArray(plan.activities)||!plan.activities.length)
    throw adoptionConflict(`No se puede reconstruir la estructura pedagógica de la fase ${index+1}.`,'AUTHORING_RECOVERY_PHASE_PLAN_MISSING');
  if(Number(plan.itemCount)!==plan.activities.length)
    throw adoptionConflict(`El plan guardado de la fase ${index+1} no coincide con sus actividades.`,'AUTHORING_RECOVERY_PHASE_PLAN_INVALID');
  const sourceItems=Array.isArray(sourcePhase?.items)?sourcePhase.items:[];
  const items=plan.activities.map((activity:any,itemIndex:number)=>{
    const target=targets.find((row:any)=>Number(row.itemIndex)===itemIndex);
    const source=sourceItems[itemIndex];
    const activityId=String(activity?.activityId||'');
    if(!activityId)throw adoptionConflict('Una actividad recuperada no tiene identidad estable.','AUTHORING_RECOVERY_PHASE_PLAN_INVALID');
    return {...(target?.itemId?{id:String(target.itemId)}:source?.id?{id:String(source.id)}:{}),activityId,
      learningPurpose:String(activity.purpose||source?.learningPurpose||''),
      ...(activity.cognitiveOperation||source?.cognitiveOperation?{cognitiveOperation:activity.cognitiveOperation||source.cognitiveOperation}:{}),
      expectedEvidence:(activity.evidenceUnits||[]).map((unit:any)=>String(unit.description||'')).filter(Boolean).join('; ')||String(source?.expectedEvidence||''),
      activityPlan:structuredClone(activity),
      curriculum:{competencyIds:activity.curriculum?.competencyIds||source?.curriculum?.competencyIds||[],
        learningObjectiveIds:activity.curriculum?.learningObjectiveIds||source?.curriculum?.learningObjectiveIds||[],
        conceptIds:activity.curriculum?.conceptIds||source?.curriculum?.conceptIds||[],
        achievementCriterionIds:activity.curriculum?.achievementCriterionIds||source?.curriculum?.achievementCriterionIds||[],
        criterionIds:activity.criterionIds||source?.curriculum?.criterionIds||[]}};
  });
  const phase={items,...(sourcePhase?.id?{id:sourcePhase.id}:{}),
    name:String(plan.name||sourcePhase?.name||`Fase ${index+1}`),
    ...(plan.learningGoal||sourcePhase?.learningGoal?{learningGoal:plan.learningGoal||sourcePhase.learningGoal}:{}),
    ...(plan.difficultyBand||sourcePhase?.difficultyBand?{difficultyBand:plan.difficultyBand||sourcePhase.difficultyBand}:{})};
  return phase;
}

/**
 * Three-way merge of a teacher-selected, signed design checkpoint into a draft.
 * It imports only global design/rubric fields and empty activity shells; it never
 * invents or imports question text, answers, hints, assessments, or publication state.
 */
export function mergeRecoveredDesignIntoDraft(input:{currentConfig:any;baseConfig:any;design:any;lockedFields?:string[]}){
  const {currentConfig,baseConfig,design}=input,locked=new Set(input.lockedFields||[]);
  if(!design||!Array.isArray(design.phasePlan)||!design.phasePlan.length||design.phasePlan.length>8)
    throw adoptionConflict('El diseño recuperado no contiene un plan de fases utilizable.','AUTHORING_RECOVERY_DESIGN_INVALID');
  const rubricPlan=Array.isArray(design.rubricPlan)?design.rubricPlan:[];
  if(!rubricPlan.length||rubricPlan.some((row:any)=>!String(row?.id||'').trim()||!String(row?.name||'').trim()||!Number.isInteger(Number(row?.weight))||Number(row.weight)<=0)
    ||new Set(rubricPlan.map((row:any)=>String(row.id))).size!==rubricPlan.length
    ||rubricPlan.reduce((sum:number,row:any)=>sum+Number(row.weight),0)!==100)
    throw adoptionConflict('La rúbrica del diseño recuperado no conserva criterios únicos con pesos que sumen 100 %.','AUTHORING_RECOVERY_RUBRIC_INVALID');
  for(const [index,plan] of design.phasePlan.entries())if(!Array.isArray(plan?.activities)||!plan.activities.length
    ||Number(plan.itemCount)!==plan.activities.length||plan.activities.some((row:any)=>!String(row?.activityId||'').trim())
    ||new Set(plan.activities.map((row:any)=>String(row.activityId))).size!==plan.activities.length)
    throw adoptionConflict(`El diseño recuperado no conserva destinos estables para la fase ${index+1}.`,'AUTHORING_RECOVERY_PHASE_PLAN_INVALID');

  const next=structuredClone(currentConfig||{}),base=baseConfig||{};let changed=false;
  const designFields={...design};delete designFields.phasePlan;delete designFields.rubricPlan;delete designFields.title;
  for(const [key,value] of Object.entries(designFields)){
    if(value===undefined||locked.has(key))continue;
    const current=next[key],original=base[key];
    if(same(current,original)){next[key]=structuredClone(value);changed ||= !same(current,value);}
    else if(!same(current,value))throw adoptionConflict(`El campo «${key}» cambió mientras se generaba. Revisa esa diferencia antes de incorporar el diseño.`,'AUTHORING_RECOVERY_FIELD_CONFLICT');
  }
  const proposedRubric=rubricPlan.map((row:any)=>({id:String(row.id),name:String(row.name),weight:Number(row.weight),
    desc:String(row.purpose||row.desc||row.name)}));
  if(!locked.has('rubricCriteria')){
    const current=Array.isArray(next.rubricCriteria)?next.rubricCriteria:[],original=Array.isArray(base.rubricCriteria)?base.rubricCriteria:[];
    if(same(current,original)){next.rubricCriteria=structuredClone(proposedRubric);changed ||= !same(current,proposedRubric);}
    else if(!same(current,proposedRubric))throw adoptionConflict('La rúbrica cambió durante la generación. Revisa los criterios antes de incorporar el diseño.','AUTHORING_RECOVERY_RUBRIC_CONFLICT');
  }

  const phases=Array.isArray(next.phases)?next.phases:[],basePhases=Array.isArray(base.phases)?base.phases:[];
  for(const [phaseIndex,plan] of design.phasePlan.entries()){
    let phase=phases[phaseIndex];
    const proposed:any=skeletonPhase(phaseIndex,plan,undefined);
    if(!phase){
      // The operation may have generated a design before any question was saved.
      // Fill only missing positions, preserving any unrelated trailing draft data.
      while(phases.length<phaseIndex)throw adoptionConflict('El borrador tiene una fase intermedia sin resolver.','AUTHORING_RECOVERY_POSITION_CONFLICT');
      phases[phaseIndex]=proposed;phase=phases[phaseIndex];changed=true;continue;
    }
    const basePhase=basePhases[phaseIndex]||{};
    for(const key of ['name','learningGoal','difficultyBand'])if(Object.prototype.hasOwnProperty.call(proposed,key)){
      const current=phase[key],original=basePhase[key],value=proposed[key];
      if(same(current,original)){phase[key]=structuredClone(value);changed ||= !same(current,value);}
      else if(!same(current,value))throw adoptionConflict(`La fase ${phaseIndex+1} cambió mientras se generaba. Revisa el mismo destino antes de incorporar el diseño.`,'AUTHORING_RECOVERY_PHASE_CONFLICT');
    }
    if(!Array.isArray(phase.items))phase.items=[];
    const baseItems=Array.isArray(basePhase.items)?basePhase.items:[];
    for(const [itemIndex,plannedItem] of proposed.items.entries()){
      let item=phase.items[itemIndex];
      if(!item){phase.items[itemIndex]=structuredClone(plannedItem);item=phase.items[itemIndex];changed=true;continue;}
      const baseItem=baseItems[itemIndex]||{};
      for(const key of ['activityId','learningPurpose','cognitiveOperation','expectedEvidence','activityPlan','curriculum']){
        if(!Object.prototype.hasOwnProperty.call(plannedItem,key))continue;
        const current=item[key],original=baseItem[key],value=plannedItem[key];
        if(same(current,original)){item[key]=structuredClone(value);changed ||= !same(current,value);}
        else if(!same(current,value))throw adoptionConflict(`La pregunta ${itemIndex+1} de la fase ${phaseIndex+1} cambió en un campo de diseño. Revisa el destino antes de incorporarlo.`,'AUTHORING_RECOVERY_ITEM_DESIGN_CONFLICT');
      }
    }
  }
  next.phases=phases;
  const normalized=ensureDraftItemIds(next,next.schemaVersion);
  return {config:normalized,changed:changed&&!same(normalized,currentConfig||{}),phaseCount:design.phasePlan.length,
    activityCount:design.phasePlan.reduce((sum:number,phase:any)=>sum+phase.activities.length,0)};
}

/**
 * Three-way merge of one teacher-selected recovery question into the current draft.
 * It never imports sibling generated answers: missing slots receive design-only shells.
 */
export function mergeRecoveredQuestionIntoDraft(input:{currentConfig:any;baseConfig:any;design:any;phaseArtifact?:any;questionArtifact:any}){
  const {currentConfig,baseConfig,design,phaseArtifact,questionArtifact}=input;
  const artifact=questionArtifact?.artifact||questionArtifact;
  const item=artifact?.item;
  const phaseIndex=Number(artifact?.phaseIndex),itemIndex=Number(artifact?.itemIndex),itemId=String(item?.id||artifact?.itemId||'');
  if(!item||!itemId||String(item.id||'')!==itemId||!Number.isInteger(phaseIndex)||phaseIndex<0||!Number.isInteger(itemIndex)||itemIndex<0)
    throw adoptionConflict('La pregunta recuperada no conserva fase, posición e identidad verificables.','AUTHORING_RECOVERY_TARGET_INVALID');
  if(artifact.removedFromActiveDraft===true)throw adoptionConflict('Restaura la pregunta antes de incorporarla al borrador.','AUTHORING_RECOVERY_ARTIFACT_REMOVED');
  const next=structuredClone(currentConfig||{}),base=baseConfig||{};
  // Apply generated design fields only when the teacher has not changed that same field since generation.
  const designFields={...design};delete designFields.phasePlan;delete designFields.rubricPlan;delete designFields.title;
  for(const [key,value] of Object.entries(designFields)){
    if(value===undefined)continue;
    const current=next[key],original=base[key];
    if(same(current,original))next[key]=structuredClone(value);
    else if(!same(current,value))throw adoptionConflict(`El campo «${key}» cambió mientras se generaba. Revisa el borrador antes de incorporar la pregunta.`,'AUTHORING_RECOVERY_FIELD_CONFLICT');
  }
  const rubricPlan=Array.isArray(design?.rubricPlan)?design.rubricPlan:[];
  const currentRubric=Array.isArray(next.rubricCriteria)?structuredClone(next.rubricCriteria):[];
  const requiredCriterionIds=[...new Set([...(item.curriculum?.criterionIds||[]),...(item.assessmentSpec?.requirements||[]).map((row:any)=>row.criterionId).filter(Boolean)])].map(String);
  const missingCriteria=requiredCriterionIds.filter((id:string)=>!currentRubric.some((row:any)=>String(row.id)===id));
  if(missingCriteria.length){
    if(currentRubric.length&&!same(currentRubric,base.rubricCriteria||[]))
      throw adoptionConflict('La rúbrica cambió durante la generación y no contiene todos los criterios de esta pregunta. Resuelve esa diferencia antes de incorporarla.','AUTHORING_RECOVERY_RUBRIC_CONFLICT');
    const rows=rubricPlan.filter((row:any)=>missingCriteria.includes(String(row.id))).map((row:any)=>({id:String(row.id),name:String(row.name||''),weight:Number(row.weight)||0}));
    if(rows.length!==missingCriteria.length)
      throw adoptionConflict('La pregunta depende de criterios de rúbrica que no se conservaron en la operación.','AUTHORING_RECOVERY_RUBRIC_MISSING');
    next.rubricCriteria=[...currentRubric,...rows];
  }

  const phasePlans=Array.isArray(design?.phasePlan)?design.phasePlan:[];
  const phaseArtifactIndex=Number(phaseArtifact?.phaseIndex);
  const prefixPhases=Array.isArray(phaseArtifact?.prefixConfig?.phases)?phaseArtifact.prefixConfig.phases:[];
  const sourcePhase=phaseArtifactIndex===phaseIndex?phaseArtifact?.phase:prefixPhases[phaseIndex];
  const targets=phaseArtifactIndex===phaseIndex&&Array.isArray(phaseArtifact?.itemTargets)?phaseArtifact.itemTargets:[];
  const targetPlan=phasePlanFor(phaseIndex,design,phaseArtifact);
  if(!targetPlan||itemIndex>=Number(targetPlan.itemCount)||String(targetPlan.activities[itemIndex]?.activityId||'')!==String(item.activityId||''))
    throw adoptionConflict('La actividad recuperada ya no coincide con el plan pedagógico guardado.','AUTHORING_RECOVERY_TARGET_INVALID');

  const phases=Array.isArray(next.phases)?next.phases:[];
  for(let index=0;index<=phaseIndex;index++){
    if(phases[index])continue;
    const plan=phasePlanFor(index,design,phaseArtifact);
    const phaseSource=Number(phaseArtifact?.phaseIndex)===index?phaseArtifact.phase:prefixPhases[index];
    const phaseTargets=Number(phaseArtifact?.phaseIndex)===index&&Array.isArray(phaseArtifact?.itemTargets)?phaseArtifact.itemTargets:[];
    phases[index]=skeletonPhase(index,plan,phaseSource,phaseTargets);
  }
  const phase=phases[phaseIndex];
  if(!Array.isArray(phase.items))phase.items=[];
  const occurrences=phases.flatMap((row:any,pi:number)=>(row?.items||[]).map((candidate:any,ii:number)=>({candidate,pi,ii})))
    .filter((row:any)=>String(row.candidate?.id||'')===itemId);
  if(occurrences.some((row:any)=>row.pi!==phaseIndex||row.ii!==itemIndex))
    throw adoptionConflict('La identidad de la pregunta ya se usa en otra posición del borrador.','AUTHORING_RECOVERY_ID_CONFLICT');
  const currentAtPosition=phase.items[itemIndex];
  if(currentAtPosition&&String(currentAtPosition.id||'')!==itemId){
    const baseAtPosition=base.phases?.[phaseIndex]?.items?.[itemIndex];
    const emptyDesignShell=!String(currentAtPosition.id||'')&&isDesignOnlyShell(currentAtPosition,targetPlan.activities[itemIndex]);
    if((!baseAtPosition||!same(currentAtPosition,baseAtPosition))&&!emptyDesignShell)
      throw adoptionConflict('La posición de la pregunta fue ocupada durante la generación. Revisa el cambio concurrente antes de incorporar.','AUTHORING_RECOVERY_POSITION_CONFLICT');
    if(!emptyDesignShell)
      throw adoptionConflict('La pregunta recuperada no puede reemplazar silenciosamente otra pregunta del borrador.','AUTHORING_RECOVERY_POSITION_CONFLICT');
    phase.items[itemIndex]={...currentAtPosition,id:itemId};
  }
  if(currentAtPosition&&String(currentAtPosition.id||'')===itemId){
    const baseItem=(base.phases?.[phaseIndex]?.items||[]).find((row:any)=>String(row.id||'')===itemId);
    const activity=targetPlan.activities[itemIndex];
    const designShell=isDesignOnlyShell(currentAtPosition,activity);
    if(!same(currentAtPosition,baseItem)&&!same(currentAtPosition,item)&&!designShell)
      throw adoptionConflict('La pregunta se editó en el borrador desde que comenzó la generación. Incorpora manualmente los cambios antes de continuar.','AUTHORING_RECOVERY_ITEM_CONFLICT');
    if(same(currentAtPosition,item)){next.phases=phases;return {config:next,changed:false,phaseIndex,itemIndex,itemId};}
    phase.items[itemIndex]=structuredClone(item);
  }else{
    if(itemIndex>phase.items.length)throw adoptionConflict('La posición de la pregunta tiene un espacio sin resolver.','AUTHORING_RECOVERY_POSITION_CONFLICT');
    const plan=targetPlan;
    while(phase.items.length<Number(plan.itemCount)){
      const index=phase.items.length,activity=plan.activities[index];
      const shell=skeletonPhase(phaseIndex,{...plan,itemCount:1,activities:[activity]},
        {...(phaseIndex===phaseArtifactIndex?phaseArtifact?.phase:prefixPhases[phaseIndex]),items:[phase.items[index]]},
        targets.filter((row:any)=>Number(row.itemIndex)===index)).items[0];
      if(index===itemIndex)shell.id=itemId;
      phase.items.push(shell);
    }
    if(String(phase.items[itemIndex]?.id||'')!==itemId)
      throw adoptionConflict('El plan no conserva una identidad estable para la pregunta de destino.','AUTHORING_RECOVERY_ID_CONFLICT');
    phase.items[itemIndex]=structuredClone(item);
  }
  next.phases=phases;
  const normalized=ensureDraftItemIds(next,next.schemaVersion);
  if(String(normalized.phases?.[phaseIndex]?.items?.[itemIndex]?.id||'')!==itemId)
    throw adoptionConflict('La normalización cambió la identidad de la pregunta recuperada.','AUTHORING_RECOVERY_ID_CONFLICT');
  return {config:normalized,changed:true,phaseIndex,itemIndex,itemId};
}
