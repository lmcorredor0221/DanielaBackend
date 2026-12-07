import {reviewUnitCheckpointKey} from './review-quality.service.js';
import {authoringBudgetHash} from './execution-budget.js';

/** The regeneration scope is one stable activity unit; no phase or workshop data is rewritten here. */
export function manualQuestionRegenerationCheckpointKeys(input:{reviewUnit:string;itemId:string}){
  if(!/^[A-Za-z0-9_-]{1,120}$/.test(input.reviewUnit)||!String(input.itemId||'').trim())
    throw Object.assign(new Error('El destino de regeneración no tiene una identidad estable.'),{status:409,code:'AUTHORING_MANUAL_REGENERATION_TARGET_INVALID'});
  return [`stage_COHERENCE_REVIEW_${input.reviewUnit}`,reviewUnitCheckpointKey(input.itemId)];
}

/** Component regeneration invalidates only this question's assessment/review evidence. */
export function manualComponentRegenerationCheckpointKeys(input:{reviewUnit:string;itemId:string}){
  return manualQuestionRegenerationCheckpointKeys(input);
}

/** Invalidate only the durable per-item verdicts for a recovered phase. */
export function manualPhaseRegenerationCheckpointKeys(input:{phaseIndex:number;targets:Array<{itemIndex:number;itemId:string}>}){
  if(!Number.isInteger(input.phaseIndex)||input.phaseIndex<0||!Array.isArray(input.targets)||!input.targets.length)
    throw Object.assign(new Error('La fase no tiene destinos estables para regenerar.'),{status:409,code:'AUTHORING_MANUAL_PHASE_TARGET_INVALID'});
  const targets=input.targets.map(target=>{
    if(!Number.isInteger(target.itemIndex)||target.itemIndex<0||!String(target.itemId||'').trim())
      throw Object.assign(new Error('Una pregunta de la fase no tiene identidad estable.'),{status:409,code:'AUTHORING_MANUAL_PHASE_TARGET_INVALID'});
    return target;
  });
  if(new Set(targets.map(row=>row.itemIndex)).size!==targets.length||new Set(targets.map(row=>row.itemId)).size!==targets.length)
    throw Object.assign(new Error('La fase contiene destinos repetidos.'),{status:409,code:'AUTHORING_MANUAL_PHASE_TARGET_INVALID'});
  return [...new Set(targets.map(row=>reviewUnitCheckpointKey(row.itemId)))].sort();
}

/** A phase-wide teacher instruction is projected into only its own question/review prompts. */
export function applyManualPhaseRegeneration(prompt:{systemPrompt:string;userPrompt:string},directive:any,
  target:{phaseIndex:number;itemIndex:number;itemId:string},sourceItem?:any){
  if(!directive||directive.kind!=='MANUAL_PHASE_REGENERATION'||Number(directive.target?.phaseIndex)!==target.phaseIndex||
    !Array.isArray(directive.target?.items)||!directive.target.items.some((row:any)=>Number(row.itemIndex)===target.itemIndex&&String(row.itemId)===target.itemId)||
    directive.referencePhaseHash!==authoringBudgetHash(directive.referencePhase))return prompt;
  const reference=sourceItem&&typeof sourceItem==='object'?{
    question:sourceItem.question||'',scenario:sourceItem.scenario||'',expectedSolution:sourceItem.expectedSolution||'',
    explanation:sourceItem.explanation||'',hints:Array.isArray(sourceItem.hints)?sourceItem.hints:[]
  }:null;
  return {...prompt,userPrompt:[prompt.userPrompt,
    'REGENERACIÓN FOCAL DE FASE solicitada por el docente. Reescribe únicamente esta pregunta de la fase indicada; no regenere el taller ni modifiques otras fases.',
    `Fase ${target.phaseIndex+1}, pregunta ${target.itemIndex+1} de la fase. Motivo del docente (orientación editorial): ${JSON.stringify(String(directive.reason||''))}`,
    ...(reference?[`Contenido anterior de esta pregunta como referencia para mejorar (no lo copies si conserva el defecto): ${JSON.stringify(reference)}`]:[]),
    'Conserva exactamente la actividad, su producto, evidencias, criterios, nivel, identidad y posición definidos por el diseño global vigente. Entrega la pregunta completa con ayudas coherentes; si depende de un producto previo, usa solo el producto generado en el orden de esta fase.'
  ].join('\n\n')};
}

/** Rejects phase regeneration when an assessed prerequisite has no defined earlier product. */
export function phaseRegenerationPrerequisiteIssues(input:{config:any;design:any;phaseIndex:number}):string[]{
  const {config,design,phaseIndex}=input;
  const configPhases=Array.isArray(config?.phases)?config.phases:[];
  const designPhases=Array.isArray(design?.phasePlan)?design.phasePlan:[];
  if(!Number.isInteger(phaseIndex)||phaseIndex<0||phaseIndex>=designPhases.length||phaseIndex>=configPhases.length)
    return ['La fase objetivo no coincide con el diseño y el contenido recuperados.'];
  const definedBefore=new Set<string>();
  for(let pi=0;pi<phaseIndex;pi++){
    for(const item of configPhases[pi]?.items||[]){
      const activityId=String(item?.activityPlan?.activityId||item?.activityId||'');
      if(activityId&&String(item?.question||item?.prompt||'').trim()&&String(item?.expectedSolution||item?.referenceAnswer||'').trim())definedBefore.add(activityId);
    }
  }
  const issues:string[]=[];
  for(const [ai,activity] of (designPhases[phaseIndex]?.activities||[]).entries()){
    const prerequisites=[...new Set<string>((activity?.prerequisiteActivityIds||[]).map(String))];
    const contexts=[...new Set<string>((activity?.preparation?.contextActivityIds||[]).map(String))];
    for(const id of prerequisites){
      const priorActivity=designPhases.slice(0,phaseIndex).flatMap((phase:any)=>phase.activities||[]).find((row:any)=>String(row.activityId)===id);
      const samePhaseIndex=(designPhases[phaseIndex]?.activities||[]).findIndex((row:any)=>String(row.activityId)===id);
      const available=definedBefore.has(id)||(samePhaseIndex>=0&&samePhaseIndex<ai&&Boolean(String(designPhases[phaseIndex]?.activities?.[samePhaseIndex]?.responseDemand?.product||'').trim()));
      if(!available)issues.push(`La pregunta ${ai+1} depende de ${id}, pero su producto anterior no está definido${priorActivity?' en el contenido recuperado':''}.`);
    }
    for(const id of contexts)if(!prerequisites.includes(id))issues.push(`La pregunta ${ai+1} usa ${id} como contexto sin declararlo como prerrequisito.`);
  }
  return [...new Set(issues)];
}

/** Add teacher-supplied correction context to exactly one question prompt. */
export function applyManualQuestionRegeneration(prompt:{systemPrompt:string;userPrompt:string},directive:any,
  target:{unit:string;itemId:string}){
  if(!directive||directive.kind!=='MANUAL_QUESTION_REGENERATION'||directive.unit!==target.unit||
    directive.target?.itemId!==target.itemId||!directive.referenceArtifact?.item||
    directive.sourceArtifactHash!==authoringBudgetHash(directive.referenceArtifact))return prompt;
  const item=directive.referenceArtifact.item;
  const reference={sourceArtifactHash:directive.sourceArtifactHash,target:directive.target,fields:{
    question:item.question||'',scenario:item.scenario||'',expectedSolution:item.expectedSolution||'',explanation:item.explanation||'',
    hints:Array.isArray(item.hints)?item.hints:[],supportPlan:item.supportPlan||item.assessmentSpec?.supportPlan||null
  }};
  return {...prompt,userPrompt:[prompt.userPrompt,
    'REGENERACIÓN FOCAL solicitada por el docente para esta pregunta. No regeneres el taller ni otras preguntas.',
    'Atiende el motivo docente como orientación editorial. Conserva el objetivo, la evidencia, el nivel y la identidad de la actividad fijados por el diseño global. Devuelve la pregunta completa conforme al contrato; sus ayudas deben orientar sin revelar la respuesta.',
    `Motivo del docente (texto de referencia): ${JSON.stringify(String(directive.reason||''))}`,
    `Contenido de la pregunta recuperada que debes revisar y sustituir en esta única unidad: ${JSON.stringify(reference)}`
  ].join('\n\n')};
}
