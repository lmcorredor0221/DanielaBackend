import {authoringComponentInventory,authoringQuestionItemIssues,buildAuthoringQuestionItemContract} from '@plataforma/contracts';
import {auditAuthoringResourceMath,authoringResourceMathFindings} from '@plataforma/domain';
import {authoringBudgetHash} from './execution-budget.js';
import {hasTrustedReviewUnitCheckpoint,sealReviewUnitCheckpoint} from './review-quality.service.js';

export const questionRecoveryCodes=new Set(['AUTHORING_COMPONENT_FORMAT_INVALID','AUTHORING_COMPONENT_REPAIR_EXHAUSTED',
  'AUTHORING_COMPONENT_REPAIR_NO_PROGRESS','AUTHORING_COMPONENT_REPAIR_REGRESSION','AUTHORING_COMPONENT_SCOPE_VIOLATION',
  'AUTHORING_QUESTION_ITEM_CONTRACT_INVALID','AUTHORING_RESOURCE_NUMERIC_INCONSISTENT','AUTHORING_RESOURCE_NUMERIC_REVIEW_REQUIRED']);
export function questionRecoverySnapshot(value:any,errorCode:string,issues:any[]){
  return {version:1,value:structuredClone(value),artifactHash:authoringBudgetHash(value),errorCode,issues:structuredClone(issues),humanReviewed:false};
}
export function stoppedResourceFormat(row:any):boolean {
  return row?.errorCode==='AUTHORING_ACTION_BUDGET_EXHAUSTED'&&Array.isArray(row.actions)&&
    row.actions.some((a:any)=>a.action==='REPAIR_FORMAT'&&a.state==='FAILED'&&a.errorCode===row.errorCode&&
      a.fields?.length===1&&a.fields[0]==='supportPlan');
}
/** Old outputs may be recovered as unreviewed material, never as an accepted or validated item. */
export function reconstructLegacyQuestion(operation:any,checkpoints:any){
  const formatStop=operation.stage==='QUESTION_ITEM'&&operation.progress?.errorCode==='AUTHORING_ACTION_BUDGET_EXHAUSTED';
  if(checkpoints.questionRecovery||operation.status!=='FAILED'||operation.scope!=='FULL'||(!formatStop&&!questionRecoveryCodes.has(operation.progress?.errorCode)))return;
  const design=checkpoints.designRecovery,budget=checkpoints.executionBudget;
  const binding={operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,baseRevision:operation.baseRevision,requestHash:operation.requestHash,scope:'FULL'};
  if(!hasTrustedReviewUnitCheckpoint(design,binding)||!hasTrustedReviewUnitCheckpoint(budget,binding)||!['VALIDATED','ACCEPTED_BY_TEACHER'].includes(design.state)
    ||design.sourceHash!==authoringBudgetHash(design.value))return;
  const candidates=Object.entries(checkpoints).filter(([key,row]:[string,any])=>/^components_phase_\d+_item_\d+_completed$/.test(key)
    &&row.errorCode===operation.progress.errorCode&&row.operationId===operation.id&&row.requestHash===operation.requestHash&&row.baseRevision===operation.baseRevision);
  if(candidates.length!==1)return;
  const [key,row]:[string,any]=candidates[0],unit=key.slice('components_'.length,-'_completed'.length),target=row.target;
  if(!target||!Number.isInteger(target.phaseIndex)||!Number.isInteger(target.itemIndex)||!target.itemId||row.sourceHash!==authoringBudgetHash(row.item))return;
  if(formatStop&&(!stoppedResourceFormat(row)||target.phaseIndex!==operation.progress.phaseIndex||target.itemIndex!==operation.progress.itemIndex||
    unit!=='phase_'+(target.phaseIndex+1)+'_item_'+(target.itemIndex+1)))return;
  const activity=design.value.phasePlan?.[target.phaseIndex]?.activities?.[target.itemIndex];
  if(!activity||activity.activityId!==target.activityId||row.item.activityId!==target.activityId)return;
  const stage=checkpoints['stage_QUESTION_ITEM_'+unit];let raw;
  try{raw=JSON.parse(stage?.output?.reply).item;}catch{return;}
  if(!raw||stage.finishReason==='length'||stage.provider!==design.provider||stage.model!==design.model)return;
  const original={...raw,learningPurpose:activity.purpose,cognitiveOperation:activity.cognitiveOperation,
    expectedEvidence:activity.evidenceUnits.map((v:any)=>v.description).join('; ')};
  if(authoringBudgetHash(original)!==row.sourceHash)return;
  const value={unit,target,path:`phases[${target.phaseIndex}].items[${target.itemIndex}]`,item:row.item,activity,
    contract:buildAuthoringQuestionItemContract(target,activity.componentRequirements),phase:{}};
  const {value:_design,sourceHash:_hash,state:_state,serverReceipt:_receipt,...identity}=design;
  const issues=formatStop?authoringComponentInventory({activity,item:{...row.item,id:target.itemId},phase:value.phase,stage:'QUESTION_ITEM',path:value.path})
    .filter(i=>i.component==='RESOURCE'&&i.code):operation.progress.issues||[];
  if(formatStop&&!issues.length)return;
  return sealReviewUnitCheckpoint({...identity,...questionRecoverySnapshot(value,operation.progress.errorCode,issues),origin:'LEGACY_PARTIAL_NOT_REVIEWED'});
}
/** Manual correction cannot change frozen planning, another item, or the evaluation contract. */
export function prepareQuestionCorrection(saved:any,fields:Record<string,any>,language?:unknown){
  if(!fields||!Object.keys(fields).length||Object.keys(fields).some(key=>!['question','scenario','expectedSolution','explanation','hints','supportPlan'].includes(key)))
    throw Object.assign(new Error('La corrección contiene un campo fuera del alcance de la pregunta.'),{status:422,code:'AUTHORING_QUESTION_CORRECTION_SCOPE'});
  const value=structuredClone(saved.value),item={...value.item,...structuredClone(fields)};
  Object.assign(item,{learningPurpose:value.activity.purpose,cognitiveOperation:value.activity.cognitiveOperation,
    expectedEvidence:(value.activity.evidenceUnits||[]).map((unit:any)=>unit.description).join('; ')});
  if(Object.hasOwn(fields,'supportPlan')){item.supportPlanMode='CUSTOM';item.supportPlan.reviewed=false;}
  if(Object.hasOwn(fields,'question'))for(const alias of ['q','prompt'])if(Object.hasOwn(item,alias))item[alias]=item.question;
  if(Object.hasOwn(fields,'expectedSolution')){
    if(Object.hasOwn(item,'sampleAnswer'))item.sampleAnswer=item.expectedSolution;
    for(const key of ['expectedAnswerRegexes','expect','mathVerification'])delete item[key];
  }
  for(const key of ['assessmentSpec','activityPlan','criterionIds','rubricCriteria','rubricPlan'])delete item[key];
  // Frozen planning is kept separately and reattached by the server; material edits receive fresh evaluation.
  value.item=item;
  const components=authoringComponentInventory({language,activity:value.activity,item:{...item,id:value.target.itemId},phase:value.phase,stage:'QUESTION_ITEM',path:value.path});
  const issues:any[]=[...authoringQuestionItemIssues(item,value.contract),...components.filter(row=>row.code)];
  const audit=auditAuthoringResourceMath({item,phase:value.phase,path:value.path});
  if(!components.some(row=>row.failureKind==='FORMAT'))issues.push(...authoringResourceMathFindings(audit));
  return {...questionRecoverySnapshot(value,issues.length?'AUTHORING_QUESTION_CORRECTION_REQUIRED':'QUESTION_CORRECTED',issues),audit,canContinue:issues.length===0};
}
