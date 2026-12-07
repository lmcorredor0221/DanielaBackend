import {authoringBudgetHash} from './execution-budget.js';

/** Pedagogical stops only: invalid reports/structure/transport cannot be accepted as findings. */
export const humanReviewStopCodes=new Set(['AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS','AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED',
  'AUTHORING_PEDAGOGICAL_REPAIR_UNAVAILABLE','AUTHORING_REVIEW_DECISION_REQUIRED','AUTHORING_REVIEW_REPAIR_CONFLICT',
  'AUTHORING_ACTION_BUDGET_EXHAUSTED']);

const invalidReportCodes=new Set(['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID']);
const confirmedContentDefects=new Set(['AUTHORING_COMPONENT_FORMAT_INVALID','AUTHORING_COMPONENT_REPAIR_EXHAUSTED',
  'AUTHORING_COMPONENT_REPAIR_NO_PROGRESS','AUTHORING_COMPONENT_REPAIR_REGRESSION','AUTHORING_COMPONENT_SCOPE_VIOLATION',
  'AUTHORING_ITEM_PEDAGOGICAL_REVIEW_REQUIRED','AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED','AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS',
  'AUTHORING_RESOURCE_NUMERIC_INCONSISTENT']);

/** Separate what is known about content from the review's validity and human decisions. */
export function classifyAuthoringReviewState(input:any){
  const code=String(input.errorCode||''),stage=String(input.stage||'');
  const reportInvalid=invalidReportCodes.has(code)&&(stage==='COHERENCE_REVIEW'||stage==='DESIGN_REVIEW');
  const edited=Boolean(input.manualArtifactEdited),invalid=reportInvalid&&!edited;
  const defect=confirmedContentDefects.has(code);
  const structural=['AUTHORING_QUESTION_ITEM_CONTRACT_INVALID','AUTHORING_CONTENT_INCOMPLETE','AUTHORING_RUBRIC_DEPENDENCY_REQUIRED'].includes(code);
  return {contentValidity:invalid||edited?'NOT_ASSESSED':defect?'DEFECT_CONFIRMED':structural?'STRUCTURAL_INVALID':'NOT_ASSESSED',
    reviewValidity:edited?'NOT_VALIDATED':invalid?'INVALID_REPORT':stage.endsWith('_REVIEW')&&!defect?'REVIEW_FAILED':'NOT_VALIDATED',
    teacherDecision:input.manualDecision||'PENDING',
    actions:{inspect:Boolean(input.hasArtifact),edit:Boolean(input.failed&&(input.designEditing||input.questionRecovery||input.manualArtifactEditable)),
      retryReview:Boolean(input.retryReviewAvailable&&!edited),retryDesign:Boolean(input.retryDesignAvailable),
      recordManualReview:Boolean((invalid||edited)&&input.hasArtifact&&input.failed&&!input.manualDecision&&!input.manualArtifactRemoved),publish:false}};
}

export function manualReviewInputHash(input:any){
  return authoringBudgetHash({action:'RECORD_MANUAL_REVIEW',artifactHash:input.artifactHash,decision:input.decision,reason:String(input.reason||'').trim()});
}

export function humanReviewIdentity(input:any,value:any){
  const content=input.project?input.project(value):value;
  const unit=input.mode==='PLAN'?'DESIGN':input.reviewUnit?.kind==='ITEM'?`ITEM:${input.reviewUnit.id}`:'RELATIONS';
  return {unit,artifactHash:authoringBudgetHash({mode:input.mode,unit,content,context:input.context,
    scope:input.scope,lockedFields:input.lockedFields,generationContract:input.generationContract,targetItem:input.targetItem})};
}

export function humanReviewRequest(input:any,value:any,issues:any[],errorCode:string){
  const identity=humanReviewIdentity(input,value),findingsHash=authoringBudgetHash(issues);
  return {...identity,findingsHash,requestId:authoringBudgetHash({...identity,findingsHash}),errorCode,
    mode:input.mode,value:structuredClone(value),content:structuredClone(input.project?input.project(value):value),issues:structuredClone(issues)};
}

/** Called only with decisions verified against the operation's server receipt. */
export function acceptedReviewIssues(decision:any){
  return decision.issues.map((issue:any)=>({...issue,humanAcceptance:{decisionId:decision.decisionId,
    actorId:decision.actorId,acceptedAt:decision.acceptedAt,reason:decision.reason,artifactHash:decision.artifactHash}}));
}
