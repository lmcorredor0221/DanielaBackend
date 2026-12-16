import {hasTrustedReviewUnitCheckpoint,reviewUnitCheckpointKey} from './review-quality.service.js';
import {AUTHORING_REVIEW_CONTRACT_VERSION,hasWorkshopGuidance,workshopGuidanceLabel} from '@plataforma/contracts';
import {recoveredQuestionFromReviewUnitCheckpoint} from './recovery-adoption.js';
import {authoringBudgetHash} from './execution-budget.js';
import {questionRecoveryCodes,reconstructLegacyQuestion} from './question-recovery.js';
import {designEditingSource,designCanDispatch} from './design-recovery.js';
import {classifyAuthoringReviewState} from './human-review.js';
import {phaseRegenerationPrerequisiteIssues} from './manual-artifact-regeneration.js';
import {isRecoverableAuthoringResponseReceipt} from '../../infrastructure/pg/authoring-operation.repo.js';
import {canonicalAuthoringJson} from '@plataforma/domain';

/** Warnings survive for teacher review; an unverifiable report is not a verified warning. */
export const authoringReviewBlocksProgress=(issues:any[],acceptedDecisionIds:string[]=[])=>issues.some(issue=>
  !acceptedDecisionIds.includes(issue?.humanAcceptance?.decisionId)&&
  (issue?.severity!=='WARN'||issue.progressBlocking===true||issue.code==='REVIEW_EVIDENCE_UNVERIFIABLE'));
const retryableDesignErrors=new Set(['AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS','AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED',
  'AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID']);

function recoverableInventory(operation:any,checkpoints:any){
  const entries:any[]=[];
  const add=(key:string,kind:string,source:string,artifact:any,sourceRevision=operation.baseRevision,state='NOT_ASSESSED',details:any={})=>{
    if(artifact===undefined||artifact===null)return;
    entries.push({key,kind,source,sourceRevision:Number(sourceRevision),state,artifact:structuredClone(artifact),...details});
  };
  for(const [key,checkpoint] of Object.entries<any>(checkpoints||{})){
    if(key==='questionRecovery'&&checkpoint?.value){
      const receiptTrusted=hasTrustedReviewUnitCheckpoint(checkpoint,{operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,
        baseRevision:operation.baseRevision,requestHash:operation.requestHash});
      add(key,'QUESTION_OR_PHASE',receiptTrusted?'RECOVERY_CHECKPOINT':'UNTRUSTED_CHECKPOINT',checkpoint.value,checkpoint.baseRevision??operation.baseRevision,
        receiptTrusted?'PARTIAL_NOT_ASSESSED':'RECEIPT_INTEGRITY_UNVERIFIED',{artifactHash:checkpoint.artifactHash,errorCode:checkpoint.errorCode,
          receiptIntegrity:receiptTrusted?'VERIFIED':'UNVERIFIED'});
      continue;
    }
    if(key.startsWith('responseReceipt_')&&checkpoint?.capture?.response){
      const response=checkpoint.capture.response;
      const receiptTrusted=isRecoverableAuthoringResponseReceipt(key,checkpoint,operation);
      add(key,'PROVIDER_RESPONSE_RECEIPT',receiptTrusted?'DURABLE_RECEIPT':'UNTRUSTED_RECEIPT',response.output,checkpoint.sourceRevision,
        receiptTrusted?'RECEIVED_NOT_ASSESSED':'RECEIPT_INTEGRITY_UNVERIFIED',
        {requestId:checkpoint.providerRequestId,dispatchKey:checkpoint.dispatchKey,receiptHash:checkpoint.receiptHash,receivedAt:checkpoint.receivedAt,
          receiptIntegrity:receiptTrusted?'VERIFIED':'UNVERIFIED',provider:response.modelMetadata?.provider,model:response.modelMetadata?.model,usage:response.usage});
      continue;
    }
    if(key.startsWith('stage_')&&checkpoint&&Object.prototype.hasOwnProperty.call(checkpoint,'output')){
      const stage=String(checkpoint.stage||key.slice(6).split('_')[0]);
      const kind=stage.includes('DESIGN')?'DESIGN':stage.includes('RUBRIC')?'RUBRIC':stage.includes('QUESTION')||stage.includes('PHASE')?'QUESTION_OR_PHASE':
        stage.includes('ASSESS')||stage.includes('REVIEW')?'ASSESSMENT_OR_REVIEW':'GENERATION_COMPONENT';
      const history=key.includes('_history_');
      add(key,kind,'STAGE_OUTPUT',checkpoint.output,checkpoint.sourceRevision??operation.baseRevision,
        history?'HISTORICAL_VARIANT':'RECEIVED_NOT_ASSESSED',{stage,unit:kind==='DESIGN'?'DESIGN':kind==='RUBRIC'?'RUBRIC':checkpoint.unit,promptHash:checkpoint.promptHash,
          receivedAt:checkpoint.receivedAt,provider:checkpoint.provider,model:checkpoint.model,finishReason:checkpoint.finishReason,
          usage:checkpoint.usage,hasTrustworthyReceipt:Boolean(trustedCheckpoint(checkpoint,operation))});
      continue;
    }
    if(key.startsWith('components_')&&Array.isArray(checkpoint?.actions)){
      checkpoint.actions.forEach((action:any,index:number)=>add(`${key}:${index}`,'COMPONENT_COMPLETION','COMPONENT_CHECKPOINT',action,
        checkpoint.sourceRevision??operation.baseRevision,action.state==='COMPLETED'?'RECEIVED_NOT_ASSESSED':'PARTIAL',
        {target:action.target,action:action.action,attempt:action.attempt}));
      continue;
    }
    if(/^resource(Math|_)/i.test(key)||key.startsWith('resource_'))
      add(key,'RESOURCE','RESOURCE_CHECKPOINT',checkpoint?.resource??checkpoint?.output??checkpoint,checkpoint?.sourceRevision??operation.baseRevision,
        'RECEIVED_NOT_ASSESSED',{unit:checkpoint?.unit});
    if(/assessment|reviewUnit/i.test(key)&&checkpoint&&key!=='executionBudget'){
      const trusted=trustedCheckpoint(checkpoint,operation);
      const artifact=checkpoint.artifact??checkpoint.assessment??checkpoint.report??checkpoint.findings??checkpoint.output??(key.startsWith('reviewUnit_')?
        {itemId:checkpoint.itemId,unit:checkpoint.unit,status:checkpoint.status,issues:checkpoint.issues,contentHash:checkpoint.contentHash}:undefined);
      if(artifact!==undefined)add(key,'ASSESSMENT_OR_REVIEW','ASSESSMENT_CHECKPOINT',artifact,checkpoint.baseRevision??operation.baseRevision,
        trusted?'REVIEW_RECEIPT_VERIFIED':'NOT_ASSESSED',{receiptTrusted:trusted,unit:checkpoint.unit});
    }
  }
  if(checkpoints.designRecovery?.value)add('designRecovery','DESIGN','RECOVERY_CHECKPOINT',checkpoints.designRecovery.value,
    checkpoints.designRecovery.baseRevision??operation.baseRevision,checkpoints.designRecovery.state==='VALIDATED'?'REVIEW_RECEIPT_VERIFIED':'NOT_ASSESSED',
    {unit:'DESIGN',sourceHash:checkpoints.designRecovery.sourceHash,state:checkpoints.designRecovery.state});
  if(checkpoints.manualReviewArtifact?.artifact)add('manualReviewArtifact',checkpoints.manualReviewArtifact.kind==='QUESTION'?'QUESTION_OR_PHASE':'DESIGN','TEACHER_RECOVERY_EDIT',checkpoints.manualReviewArtifact.artifact,
    checkpoints.manualReviewArtifact.baseRevision??operation.baseRevision,'TEACHER_EDIT_PENDING_REVIEW',
    {unit:checkpoints.manualReviewArtifact.unit||(checkpoints.manualReviewArtifact.kind==='QUESTION'?'': 'DESIGN'),artifactHash:checkpoints.manualReviewArtifact.artifactHash,editVersion:checkpoints.manualReviewArtifact.editVersion});
  if(checkpoints.partialCandidate)add('partialCandidate','PARTIAL_CANDIDATE','DERIVED_CHECKPOINT',checkpoints.partialCandidate,
    checkpoints.partialCandidate.sourceRevision??operation.baseRevision,'PARTIAL_NOT_ASSESSED');
  if(operation.candidate)add('candidate','CANDIDATE','OPERATION_CANDIDATE',operation.candidate,operation.baseRevision,
    operation.status==='COMPLETED'?'READY_FOR_TEACHER_REVIEW':'NOT_ASSESSED');
  const groups=new Map<string,any[]>();
  for(const entry of entries){const id=`${entry.kind}:${entry.unit||entry.key}`;const rows=groups.get(id)||[];rows.push(entry);groups.set(id,rows);}
  for(const rows of groups.values()){
    rows.sort((left,right)=>{
      const priority=(row:any)=>row.source==='TEACHER_RECOVERY_EDIT'?0:row.source==='RECOVERY_CHECKPOINT'?1:
        row.source==='STAGE_OUTPUT'?2:row.source==='DURABLE_RECEIPT'?3:4;
      return priority(left)-priority(right);
    });
    rows[0].preferredForInspection=true;
  }
  return {version:1,operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,sourceRevision:operation.baseRevision,
    currentStatus:operation.status,entries};
}

function trustedCheckpoint(checkpoint:any,operation:any){
  return hasTrustedReviewUnitCheckpoint(checkpoint,{operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,
    baseRevision:operation.baseRevision,requestHash:operation.requestHash});
}

function recoverablePhaseQuestions(checkpoints:any,binding:any,phaseCheckpoint:any,design:any,reportCheckpoint:any,adoptedIds:Set<string>){
  const phase=phaseCheckpoint?.artifact,phaseIndex=Number(phase?.phaseIndex),targets=phase?.itemTargets||[];
  if(!Array.isArray(targets))return [];
  const rows:any[]=[];
  for(const target of targets){
    const itemId=String(target?.itemId||''),itemIndex=Number(target?.itemIndex);
    if(!itemId||adoptedIds.has(itemId)||!Number.isInteger(itemIndex)||itemIndex<0)continue;
    const checkpoint=checkpoints[reviewUnitCheckpointKey(itemId)];
    const unitTrusted=hasTrustedReviewUnitCheckpoint(checkpoint,binding)&&checkpoint.reviewContractVersion===AUTHORING_REVIEW_CONTRACT_VERSION&&
      checkpoint.itemId===itemId&&Number(checkpoint.phaseIndex)===phaseIndex&&Number(checkpoint.itemIndex)===itemIndex&&
      String(checkpoint.activityId||'')===String(target.activityId||'')&&checkpoint.globalDesignHash===phase.globalReviewDesignHash&&
      /^[a-f0-9]{64}$/i.test(String(checkpoint.contentHash||''))&&['PASS','NEEDS_REVIEW'].includes(String(checkpoint.reviewState));
    let item:any,sourceKind='',sourceArtifactHash='',reviewState='NOT_ASSESSED',contentHash:string|null=null;
    if(unitTrusted){
      try{item=recoveredQuestionFromReviewUnitCheckpoint(checkpoint,{...target,phaseIndex}).item;}catch{continue;}
      sourceKind='SIGNED_REVIEW_UNIT';sourceArtifactHash=authoringBudgetHash(checkpoint);reviewState=checkpoint.reviewState;contentHash=checkpoint.contentHash;
    }else if(reportCheckpoint&&Number(reportCheckpoint.artifact?.itemIndex)===itemIndex&&
      String(reportCheckpoint.artifact?.itemId||reportCheckpoint.artifact?.item?.id||'')===itemId&&
      String(reportCheckpoint.artifact?.item?.id||'')===itemId&&
      String(reportCheckpoint.artifact?.item?.activityPlan?.activityId||'')===String(target.activityId||'')){
      item=reportCheckpoint.artifact.item;sourceKind='MANUAL_REVIEW_ARTIFACT';sourceArtifactHash=reportCheckpoint.artifactHash;
    }else continue;
    rows.push({itemId,phaseIndex,itemIndex,activityId:String(target.activityId),question:String(item.question||item.q||item.prompt||''),
      scenario:String(item.scenario||''),expectedSolution:String(item.expectedSolution||item.sampleAnswer||''),
      hints:(Array.isArray(item.hints)?item.hints:[]).map((hint:any)=>String(typeof hint==='string'?hint:hint?.text||'')),
      sourceKind,sourceArtifactHash,reviewState,contentHash,
      assessmentDisposition:sourceKind==='MANUAL_REVIEW_ARTIFACT'?'REVIEW_REQUIRED':reviewState==='PASS'?'SOURCE_REVIEW_PASS_PENDING_TEACHER':'SOURCE_REVIEW_NEEDS_ATTENTION'});
  }
  return rows;
}

export type AuthoringApplicationReceipt={operationId:string;draftId:string;baseRevision:number;requestHash:string;appliedRevision:number;appliedAt:number|null;teacherEditsHash?:string;selectedHints?:{questionId:string;index:number}[]};
export type AuthoringOperationProjection<T> = T & {applicationReceipt?:AuthoringApplicationReceipt;progress:any};

/** Read-only teacher projection of signed operation evidence; never exposes provider prompts. */
export function projectAuthoringOperation<T extends {id:string;tenantId:string;draftId:string;baseRevision:number;requestHash:string;status:string;stage?:string|null;scope?:string;progress?:any;appliedRevision?:number|null;appliedAt?:number|null}>(operation:T,checkpoints:any,snapshot?:any):AuthoringOperationProjection<T>{
  const progress={...operation.progress};
  // These permissions must always be derived from the signed server state.
  delete progress.relationRecovery;
  delete progress.promptDiagnostics;
  progress.sourceRevision=operation.baseRevision;
  progress.recoverableInventory=recoverableInventory(operation,checkpoints);
  if(progress.recoverableInventory.entries.length)progress.recoverable=true;
  const expected={operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,baseRevision:operation.baseRevision,requestHash:operation.requestHash};
  const trusted=(checkpoint:any)=>hasTrustedReviewUnitCheckpoint(checkpoint,expected);
  const budget=trusted(checkpoints.executionBudget)?checkpoints.executionBudget.budget:undefined;
  let remaining=false;
  if(budget?.version===1&&Array.isArray(budget.entries)){
    const {entries,limits}=budget;
    const count=(k:string,g?:string)=>entries.filter((row:any)=>row.kind===k&&(g===undefined||row.group===g)).length;
    const usedTokens=entries.reduce((n:number,row:any)=>n+(row.state==='SETTLED'?Number(row.usage?.inputTokens||0)+Number(row.usage?.outputTokens||0):row.tokens),0);
    const usedCost=entries.reduce((n:number,row:any)=>n+(row.state==='SETTLED'?Number(row.usage?.estimatedCostUsd||0):row.costUsd),0);
    const unsettled=entries.filter((row:any)=>row.state!=='SETTLED').length;
    const units=[...new Set<string>(entries.map((row:any)=>String(row.group)))].map(group=>({group,
      repairs:{used:count('REPAIR',group)+count('ASSESSMENT',group),limit:limits.repairsPerUnit},
      assessment:{used:count('ASSESSMENT',group),limit:limits.assessmentPerUnit},
      reports:{used:count('REPORT',group),limit:limits.reportsPerUnit},
      format:{used:count('FORMAT',group),limit:limits.formatPerUnit}}));
    progress.executionSummary={version:1,calls:{used:entries.length,limit:limits.calls},tokens:{used:usedTokens,limit:limits.tokens},
      costUsd:{used:usedCost,limit:limits.costUsd},corrections:{used:count('REPAIR')+count('ASSESSMENT'),limit:limits.repairsGlobal},unsettledCalls:unsettled,units};
    progress.reconciliationRequired=unsettled>0;
    if(unsettled)progress.resumeAvailable=false;
    remaining=!unsettled&&entries.length<limits.calls&&usedTokens<limits.tokens&&(limits.costUsd===0?usedCost===0:usedCost<limits.costUsd)
      &&count('REPAIR','DESIGN')<limits.repairsPerUnit&&count('REPAIR')+count('ASSESSMENT')<limits.repairsGlobal
      &&count('REPORT','DESIGN')<limits.reportsPerUnit;
  }
  const promptDiagnostics=checkpoints.authoringPromptDiagnostics;
  if(trusted(promptDiagnostics)&&promptDiagnostics.kind==='AUTHORING_PROMPT_DIAGNOSTICS'&&promptDiagnostics.version===1&&
    Array.isArray(promptDiagnostics.entries)&&promptDiagnostics.entries.length<=64){
    const recent=promptDiagnostics.entries.slice(-12).filter((entry:any)=>entry?.version===1&&typeof entry.stage==='string'&&
      typeof entry.promptHash==='string'&&/^[a-f0-9]{64}$/i.test(entry.promptHash)&&
      ['systemCharacters','userCharacters','promptCharacters','estimatedInputTokens','outputTokenLimit','estimatedRequestTokens','inputTokenLimit'].every(key=>
        Number.isFinite(Number(entry[key]))&&Number(entry[key])>=0));
    const projectEntry=(entry:any)=>({stage:entry.stage,unit:String(entry.unit||''),unitGroup:typeof entry.unitGroup==='string'&&/^[A-Z0-9_:-]{1,80}$/.test(entry.unitGroup)?entry.unitGroup:undefined,
      method:entry.method,promptHash:entry.promptHash,
      ...(entry.admissionVersion===2?{admissionVersion:2,margin:Number(entry.margin),
        providerContextLimit:entry.providerContextLimit,capabilityDate:entry.capabilityDate}:{}),
      systemCharacters:Number(entry.systemCharacters),userCharacters:Number(entry.userCharacters),promptCharacters:Number(entry.promptCharacters),
      estimatedInputTokens:Number(entry.estimatedInputTokens),outputTokenLimit:Number(entry.outputTokenLimit),
      estimatedRequestTokens:Number(entry.estimatedRequestTokens),inputTokenLimit:Number(entry.inputTokenLimit),
      inputLimitBasis:entry.inputLimitBasis==='LOCAL_OUTPUT_MULTIPLIER'?'LOCAL_OUTPUT_MULTIPLIER':'LOCAL_CONFIGURED_LIMIT',
      inputLimitMultiplier:Math.max(0,Number(entry.inputLimitMultiplier)||0),providerContextLimitKnown:Boolean(entry.providerContextLimitKnown),
      exceedsInputLimit:Boolean(entry.exceedsInputLimit),provider:String(entry.provider||''),model:String(entry.model||''),
      runtimeConfigVersion:Number(entry.runtimeConfigVersion)||0,capturedAt:Number(entry.capturedAt)||0,
      userPromptFields:(Array.isArray(entry.userPromptFields)?entry.userPromptFields:[]).slice(0,24).map((field:any)=>({name:String(field.name||'').slice(0,80),
        characters:Math.max(0,Number(field.characters)||0),estimatedInputTokens:Math.max(0,Number(field.estimatedInputTokens)||0)})),
      omittedUserPromptFieldCount:Math.max(0,Number(entry.omittedUserPromptFieldCount)||0),
      userPromptSections:(Array.isArray(entry.userPromptSections)?entry.userPromptSections:[]).slice(0,32).map((field:any)=>({name:String(field.name||'').slice(0,100),
        characters:Math.max(0,Number(field.characters)||0),estimatedInputTokens:Math.max(0,Number(field.estimatedInputTokens)||0)})),
      operationBudget:entry.operationBudget&&typeof entry.operationBudget==='object'?{
        tokensUsed:Math.max(0,Number(entry.operationBudget.tokensUsed)||0),tokensLimit:Math.max(0,Number(entry.operationBudget.tokensLimit)||0),
        tokensRemaining:Math.max(0,Number(entry.operationBudget.tokensRemaining)||0),callsUsed:Math.max(0,Number(entry.operationBudget.callsUsed)||0),
        callsLimit:Math.max(0,Number(entry.operationBudget.callsLimit)||0),callsRemaining:Math.max(0,Number(entry.operationBudget.callsRemaining)||0)}:undefined});
    if(recent.length)progress.promptDiagnostics={version:1,latest:projectEntry(recent.at(-1)),recent:recent.map(projectEntry)};
  }
  if(['AUTHORING_ACTION_BUDGET_EXHAUSTED','AUTHORING_OPERATION_BUDGET_EXHAUSTED','AUTHORING_DISPATCH_UNCERTAIN',
    'AUTHORING_ACTION_BUDGET_CHECKPOINT_INVALID','AUTHORING_PROMPT_CONTEXT_EXCEEDED'].includes(progress.errorCode))progress.resumeAvailable=false;
  const design=checkpoints.designRecovery;
  const editing=operation.status==='FAILED'?designEditingSource(operation,checkpoints,snapshot):undefined;
  if(editing)progress.designEditing={value:editing.value,artifactHash:editing.artifactHash,rubricLocked:editing.rubricLocked,
    canCompleteRubric:editing.canCompleteRubric,saved:editing.saved,issues:editing.issues,
    canContinue:editing.saved&&!editing.issues.length&&designCanDispatch(editing.budget)};
  const decisions=(checkpoints.humanDecisions||[]).filter(trusted);
  if(decisions.length)progress.humanDecisions=decisions.map(({decisionId,requestId,unit,artifactHash,findingsHash,issues,actorId,acceptedAt,reason}:any)=>
    ({decisionId,requestId,unit,artifactHash,findingsHash,issues,actorId,acceptedAt,reason}));
  const human=checkpoints.humanEscalation;
  if(trusted(human)&&operation.status==='FAILED'&&human.errorCode===progress.errorCode
    &&!decisions.some((d:any)=>d.requestId===human.requestId)){
    const summary=progress.executionSummary;
    const canContinue=Boolean(summary&&!progress.reconciliationRequired&&summary.calls.used<summary.calls.limit
      &&summary.tokens.used<summary.tokens.limit&&(summary.costUsd.limit===0?summary.costUsd.used===0:summary.costUsd.used<summary.costUsd.limit));
    progress.humanEscalation={requestId:human.requestId,artifactHash:human.artifactHash,findingsHash:human.findingsHash,
      unit:human.unit,mode:human.mode,content:human.content,issues:human.issues,canAccept:canContinue,
      reason:canContinue?'La corrección automática se detuvo. Puedes aceptar estas observaciones y continuar creando el borrador.':'Se conserva la decisión pendiente; primero debe resolverse el consumo o el límite global de la operación.'};
    progress.resumeAvailable=false;
  }
  if(trusted(design)&&!['VALIDATED','ACCEPTED_BY_TEACHER'].includes(design.state)&&design.value?.phasePlan&&design.sourceHash===authoringBudgetHash(design.value)){
    progress.designRecovery={sourceHash:design.sourceHash,value:structuredClone(design.value),state:design.state,
      sequence:Number(checkpoints.designRecoverySequence||0),
      canRetry:operation.status==='FAILED'&&remaining&&retryableDesignErrors.has(progress.errorCode),
      reason:!remaining?'No hay presupuesto confirmado disponible para otro intento.':'Se conserva el último diseño; reintentar usa los límites originales.'};
    // A design retry must carry its artifact hash, never the generic resume action.
    progress.resumeAvailable=false;
  }
  const components=Object.entries(checkpoints).filter(([key,value]:[string,any])=>key.startsWith('components_')&&Array.isArray(value?.actions)&&value.actions.length)
    .flatMap(([,value]:[string,any])=>value.actions.map((action:any)=>({target:action.target,action:action.action,attempt:action.attempt,
      fields:action.fields,state:action.state,accepted:action.accepted,errorCode:action.errorCode})));
  if(components.length)progress.componentActions=components;
  const manualArtifactCheckpoint=checkpoints.manualReviewArtifact,designArtifact=checkpoints.designRecovery;
  let manualArtifact:any,manualArtifactEdited=false,manualArtifactRemoved=false;
  if(operation.status==='FAILED'&&['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'].includes(progress.errorCode)){
    if(operation.stage==='COHERENCE_REVIEW'&&trusted(manualArtifactCheckpoint)&&manualArtifactCheckpoint.errorCode===progress.errorCode
      &&manualArtifactCheckpoint.artifactHash===authoringBudgetHash(manualArtifactCheckpoint.artifact))
      manualArtifact={kind:'QUESTION',unit:manualArtifactCheckpoint.unit,artifact:structuredClone(manualArtifactCheckpoint.artifact),artifactHash:manualArtifactCheckpoint.artifactHash};
    else if(operation.stage==='DESIGN_REVIEW'&&trusted(designArtifact)&&designArtifact.sourceHash===authoringBudgetHash(designArtifact.value))
      manualArtifact={kind:'DESIGN',unit:'DESIGN',artifact:structuredClone(designArtifact.value),artifactHash:designArtifact.sourceHash};
  }
  const manualArtifactEdit=checkpoints.manualReviewEdit;
  if(manualArtifact&&trusted(manualArtifactEdit)&&manualArtifactEdit.kind==='MANUAL_ARTIFACT_EDIT'
    &&manualArtifactEdit.afterHash===manualArtifact.artifactHash&&manualArtifactEdit.sequence===manualArtifactCheckpoint.editVersion){
    manualArtifactEdited=manualArtifactEdit.reportArtifactHash!==manualArtifactEdit.afterHash;
    manualArtifactRemoved=Boolean(manualArtifactEdit.removedFromActiveDraft);
    progress.manualArtifactEdit={action:manualArtifactEdit.action,sequence:manualArtifactEdit.sequence,actorId:manualArtifactEdit.actorId,
      reason:manualArtifactEdit.reason,beforeHash:manualArtifactEdit.beforeHash,afterHash:manualArtifactEdit.afterHash,
      changedFields:manualArtifactEdit.changedFields,savedAt:manualArtifactEdit.savedAt,validity:manualArtifactEdit.validity,
      removedFromActiveDraft:manualArtifactRemoved,reportValidity:'INVALID_REPORT'};
    progress.manualArtifactEdited=manualArtifactEdited;
    progress.manualArtifactRemoved=manualArtifactRemoved;
    progress.retryReviewAvailable=manualArtifactEdited?false:progress.retryReviewAvailable;
    if(manualArtifactEdited){progress.resumeAvailable=false;progress.recoveryArtifact=structuredClone(manualArtifact.artifact);}
  }
  const manualDecision=checkpoints.manualReview;
  const hasManualDecision=Boolean(manualArtifact&&trusted(manualDecision)&&manualDecision.artifactHash===manualArtifact.artifactHash);
  if(hasManualDecision)progress.manualReview={kind:manualDecision.kind,unit:manualDecision.unit,artifactHash:manualDecision.artifactHash,
    decision:manualDecision.decision,reason:manualDecision.reason,actorId:manualDecision.actorId,reviewedAt:manualDecision.reviewedAt,
    validity:manualDecision.validity};
  else if(manualArtifact&&trusted(manualDecision)&&manualDecision.artifactHash!==manualArtifact.artifactHash)
    progress.previousManualReview={kind:manualDecision.kind,decision:manualDecision.decision,reason:manualDecision.reason,
      actorId:manualDecision.actorId,reviewedAt:manualDecision.reviewedAt,artifactHash:manualDecision.artifactHash,validity:manualDecision.validity};
  const reviewState=classifyAuthoringReviewState({errorCode:progress.errorCode,stage:operation.stage,hasArtifact:Boolean(manualArtifact),failed:operation.status==='FAILED',
    retryReviewAvailable:progress.retryReviewAvailable,retryDesignAvailable:Boolean(progress.designRecovery?.canRetry),
    designEditing:Boolean(progress.designEditing),questionRecovery:Boolean(progress.questionRecovery),manualArtifactEditable:manualArtifact?.kind==='QUESTION',
    manualArtifactEdited,manualArtifactRemoved,manualDecision:hasManualDecision?manualDecision.decision:undefined});
  progress.contentValidity=reviewState.contentValidity;progress.reviewValidity=reviewState.reviewValidity;
  progress.teacherDecision=reviewState.teacherDecision;progress.actionAvailability={...reviewState.actions,
    recordManualReview:reviewState.actions.recordManualReview&&!hasManualDecision};
  if(manualArtifact){
    progress.manualReviewArtifact=manualArtifact;
    const adoption=checkpoints.manualArtifactAdoption;
    const adoptionTrusted=trusted(adoption)&&adoption.kind==='MANUAL_ARTIFACT_ADOPTION'&&adoption.sourceArtifactHash===manualArtifact.artifactHash;
    if(adoptionTrusted)progress.manualArtifactAdoption={requestId:adoption.requestId,artifactHash:adoption.sourceArtifactHash,
      appliedRevision:adoption.appliedRevision,target:adoption.target,validity:adoption.validity,actorId:adoption.actorId,reason:adoption.reason};
    const canIncorporate=operation.status==='FAILED'&&operation.stage==='COHERENCE_REVIEW'&&manualArtifact.kind==='QUESTION'&&
      !manualArtifact.artifact?.removedFromActiveDraft&&!adoptionTrusted&&trusted(designArtifact)&&
      ['VALIDATED','ACCEPTED_BY_TEACHER'].includes(String(designArtifact.state))&&designArtifact.sourceHash===authoringBudgetHash(designArtifact.value)&&
      !progress.reconciliationRequired;
    progress.actionAvailability.incorporateRecoveredQuestion=canIncorporate;
    const target=manualArtifact.artifact?.item;
    const canRegenerate=operation.status==='FAILED'&&operation.stage==='COHERENCE_REVIEW'&&manualArtifact.kind==='QUESTION'&&
      !manualArtifact.artifact?.removedFromActiveDraft&&Boolean(String(target?.id||'').trim())&&remaining&&!progress.reconciliationRequired;
    progress.actionAvailability.regenerateManualQuestion=canRegenerate;
    progress.actionAvailability.regenerateManualComponent=canRegenerate;
    if(!canRegenerate&&manualArtifact.kind==='QUESTION')progress.manualQuestionRegenerationAvailabilityReason=
      progress.reconciliationRequired?'Confirma primero el consumo pendiente.':remaining?'Restaura la pregunta para regenerarla.':'La operación no tiene presupuesto confirmado disponible para otra llamada.';
    const phaseCheckpoint=checkpoints.manualPhaseArtifact,phaseSource=phaseCheckpoint?.artifact;
    const phaseBindingMatches=trusted(phaseCheckpoint)&&phaseCheckpoint.kind==='PHASE'&&phaseCheckpoint.errorCode===progress.errorCode&&
      phaseCheckpoint.artifactHash===authoringBudgetHash(phaseSource)&&phaseSource?.reportArtifactHash===manualArtifact.artifactHash&&
      Number(phaseSource?.phaseIndex)===Number(manualArtifact.artifact?.phaseIndex)&&
      phaseSource?.sourceDraftConfigHash===authoringBudgetHash(snapshot?.draft?.config||{})&&
      Array.isArray(phaseSource?.itemTargets)&&phaseSource.itemTargets.length===Number(phaseSource.phasePlan?.itemCount)&&
      phaseSource.itemTargets.every((target:any,index:number)=>Number(target.itemIndex)===index&&String(target.itemId||'').trim());
    const designMatches=trusted(designArtifact)&&['VALIDATED','ACCEPTED_BY_TEACHER'].includes(String(designArtifact.state))&&
      designArtifact.sourceHash===phaseSource?.designHash&&designArtifact.sourceHash===authoringBudgetHash(designArtifact.value)&&
      Array.isArray(designArtifact.value?.phasePlan)&&Boolean(designArtifact.value.phasePlan[Number(phaseSource?.phaseIndex)]);
    const dependencyIssues=phaseBindingMatches&&designMatches?phaseRegenerationPrerequisiteIssues({config:phaseSource.prefixConfig,
      design:designArtifact.value,phaseIndex:Number(phaseSource.phaseIndex)}):[];
    const phaseReportCheckpoint=[...(Array.isArray(checkpoints.manualReviewArtifactHistory)?checkpoints.manualReviewArtifactHistory:[]),
      ...(checkpoints.manualReviewArtifact?[checkpoints.manualReviewArtifact]:[])].find((checkpoint:any)=>checkpoint?.kind==='QUESTION'&&
        checkpoint.errorCode===progress.errorCode&&checkpoint.artifactHash===phaseSource?.reportArtifactHash&&
        checkpoint.artifactHash===authoringBudgetHash(checkpoint.artifact)&&Number(checkpoint.artifact?.phaseIndex)===Number(phaseSource?.phaseIndex)&&trusted(checkpoint));
    const phasePlan=designArtifact?.value?.phasePlan?.[Number(phaseSource?.phaseIndex)],sourceDraftConfig=typeof snapshot?.draft?.config==='string'
      ?JSON.parse(snapshot.draft.config):snapshot?.draft?.config||{};
    const phaseAdoptionBindingMatches=operation.status==='FAILED'&&operation.stage==='COHERENCE_REVIEW'&&operation.scope==='FULL'&&
      ['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'].includes(String(progress.errorCode))&&
      trusted(phaseCheckpoint)&&phaseCheckpoint.kind==='PHASE'&&phaseCheckpoint.errorCode===progress.errorCode&&
      phaseCheckpoint.artifactHash===authoringBudgetHash(phaseSource)&&phaseSource?.sourceDraftConfigHash===authoringBudgetHash(sourceDraftConfig)&&
      phaseSource?.designHash===designArtifact?.sourceHash&&phaseSource?.reportArtifactHash===phaseReportCheckpoint?.artifactHash&&
      Array.isArray(phaseSource?.itemTargets)&&Array.isArray(phaseSource?.phasePlan?.activities)&&
      phaseSource.itemTargets.length===Number(phaseSource.phasePlan?.itemCount)&&phaseSource.itemTargets.length===phaseSource.phasePlan.activities.length&&
      Number(phaseSource?.phaseIndex)>=0&&canonicalAuthoringJson(phaseSource.phasePlan)===canonicalAuthoringJson(phasePlan)&&
      phaseSource?.phase?.items?.length===phaseSource.itemTargets.length&&phaseSource.itemTargets.every((row:any,index:number)=>
        (row.phaseIndex===undefined||Number(row.phaseIndex)===Number(phaseSource.phaseIndex))&&Number(row.itemIndex)===index&&String(row.itemId||'').trim()&&
        String(row.activityId||'')===String(phasePlan?.activities?.[index]?.activityId||'')&&
        String(phaseSource.phase.items[index]?.id||'')===String(row.itemId)&&
        String(phaseSource.phase.items[index]?.activityId||phaseSource.phase.items[index]?.activityPlan?.activityId||'')===String(row.activityId));
    const alreadyAdoptedIds=new Set<string>();
    for(const receipt of [...(Array.isArray(checkpoints.manualPhaseAdoptionHistory)?checkpoints.manualPhaseAdoptionHistory:[]),
      ...(checkpoints.manualPhaseAdoption?[checkpoints.manualPhaseAdoption]:[]),
      ...(Array.isArray(checkpoints.manualArtifactAdoptionHistory)?checkpoints.manualArtifactAdoptionHistory:[]),
      ...(checkpoints.manualArtifactAdoption?[checkpoints.manualArtifactAdoption]:[])]){
      if(!trusted(receipt)||Number(receipt.target?.phaseIndex)!==Number(phaseSource?.phaseIndex))continue;
      for(const row of receipt.target?.items||[])if(row?.itemId)alreadyAdoptedIds.add(String(row.itemId));
      if(receipt.target?.itemId)alreadyAdoptedIds.add(String(receipt.target.itemId));
    }
    const recoverableQuestions=phaseAdoptionBindingMatches&&designMatches
      ?recoverablePhaseQuestions(checkpoints,expected,phaseCheckpoint,designArtifact,phaseReportCheckpoint,alreadyAdoptedIds):[];
    const canRegeneratePhase=operation.status==='FAILED'&&operation.stage==='COHERENCE_REVIEW'&&manualArtifact.kind==='QUESTION'&&
      phaseBindingMatches&&designMatches&&!manualArtifactEdited&&!manualArtifactRemoved&&!progress.reconciliationRequired&&remaining&&!dependencyIssues.length;
    progress.actionAvailability.regenerateManualPhase=canRegeneratePhase;
    progress.actionAvailability.incorporateRecoveredPhaseQuestions=phaseAdoptionBindingMatches&&designMatches&&recoverableQuestions.length>0&&!progress.reconciliationRequired;
    if(phaseAdoptionBindingMatches&&designMatches)progress.manualPhaseArtifact={artifactHash:phaseCheckpoint.artifactHash,phaseIndex:phaseSource.phaseIndex,
      phaseName:phaseSource.phaseName,itemCount:phaseSource.itemTargets.length,designHash:phaseSource.designHash,dependencyIssues,recoverableQuestions,
      adoptedItemIds:[...alreadyAdoptedIds]};
    if(!canRegeneratePhase&&manualArtifact.kind==='QUESTION')progress.manualPhaseRegenerationAvailabilityReason=
      manualArtifactEdited||manualArtifactRemoved?'La pregunta cambió en recuperación; revisa y guarda una versión coherente antes de regenerar toda la fase.':
      !phaseBindingMatches||!designMatches?'No hay un diseño global validado y una fase recuperada que coincidan.':
      dependencyIssues.length?'No se puede regenerar la fase hasta definir sus productos prerrequisito.':
      progress.reconciliationRequired?'Confirma primero el consumo pendiente.':remaining?'La operación no tiene presupuesto confirmado suficiente para esta acción.':'La operación no tiene presupuesto confirmado disponible para otra llamada.';
  }
  const regeneration=checkpoints.manualQuestionRegeneration;
  if(trusted(regeneration)&&regeneration.kind==='MANUAL_QUESTION_REGENERATION'&&regeneration.sourceArtifactHash===authoringBudgetHash(regeneration.referenceArtifact))
    progress.manualQuestionRegeneration={unit:regeneration.unit,target:regeneration.target,reason:regeneration.reason,sourceArtifactHash:regeneration.sourceArtifactHash,
      sequence:regeneration.sequence,requestedBy:regeneration.actorId,requestedAt:regeneration.requestedAt};
  const componentRegeneration=checkpoints.manualComponentRegeneration;
  if(trusted(componentRegeneration)&&componentRegeneration.kind==='MANUAL_COMPONENT_REGENERATION'
    &&componentRegeneration.sourceArtifactHash===authoringBudgetHash(componentRegeneration.referenceArtifact))
    progress.manualComponentRegeneration={unit:componentRegeneration.unit,target:componentRegeneration.target,component:componentRegeneration.component,
      reason:componentRegeneration.reason,sourceArtifactHash:componentRegeneration.sourceArtifactHash,sequence:componentRegeneration.sequence,
      requestedBy:componentRegeneration.actorId,requestedAt:componentRegeneration.requestedAt};
  const phaseRegeneration=checkpoints.manualPhaseRegeneration;
  if(trusted(phaseRegeneration)&&phaseRegeneration.kind==='MANUAL_PHASE_REGENERATION'&&phaseRegeneration.target?.items?.length)
    progress.manualPhaseRegeneration={target:phaseRegeneration.target,reason:phaseRegeneration.reason,sourceArtifactHash:phaseRegeneration.sourceArtifactHash,
      itemCount:phaseRegeneration.target.items.length,sequence:phaseRegeneration.sequence,requestedBy:phaseRegeneration.actorId,requestedAt:phaseRegeneration.requestedAt};
  if(operation.status==='FAILED'&&manualArtifactEdited){
    progress.authoringState=hasManualDecision?'TEACHER_DECISION_RECORDED':manualArtifactRemoved?'QUESTION_REMOVED_PENDING_REGENERATION':'CONTENT_EDITED_PENDING_REVIEW';
    progress.message=hasManualDecision?'La decisión docente corresponde a la versión editada. El contenido sigue sin validación automática y no se publica.':
      manualArtifactRemoved?'La pregunta se retiró de la propuesta de recuperación; su lugar en el diseño sigue pendiente.':'Edición guardada en recuperación; el contenido sigue pendiente de revisión y no se aplicó al borrador.';
  }else if(operation.status==='FAILED'&&reviewState.reviewValidity==='INVALID_REPORT'){
    progress.authoringState=hasManualDecision?'TEACHER_DECISION_RECORDED':'REQUIRES_TEACHER_DECISION';
    progress.message=hasManualDecision?'Revisión docente registrada para el borrador; el informe automático continúa inválido.':
      'El informe automático no es válido. El contenido se conserva para inspección docente; no se confirma un defecto.';
  }else if(operation.status==='FAILED'&&reviewState.contentValidity==='DEFECT_CONFIRMED')progress.authoringState='CONTENT_DEFECT_CONFIRMED';
  else if(operation.status==='FAILED'&&reviewState.contentValidity==='STRUCTURAL_INVALID')progress.authoringState='STRUCTURAL_REQUIREMENT_FAILED';
  else if(operation.status==='COMPLETED'&&progress.candidateDisposition?.decision==='DISCARDED')progress.authoringState='CANDIDATE_DISCARDED';
  else if(operation.status==='COMPLETED')progress.authoringState='CANDIDATE_READY_FOR_TEACHER_REVIEW';
  else progress.authoringState=operation.status;
  const question=checkpoints.questionRecovery||reconstructLegacyQuestion(operation,checkpoints);
  const questionDecisions=(checkpoints.questionDecisions||[]).filter(trusted);
  if(questionDecisions.length)progress.questionDecisions=questionDecisions.map(({actorId,reason,decidedAt,inputHash,beforeHash,afterHash,decisionId,continued}:any)=>
    ({actorId,reason,decidedAt,inputHash,beforeHash,afterHash,decisionId,continued}));
  if(trusted(question)&&question.artifactHash===authoringBudgetHash(question.value)&&operation.status==='FAILED'&&question.errorCode===progress.errorCode){
    const summary=progress.executionSummary;
    const canCorrect=Boolean(summary&&!progress.reconciliationRequired&&summary.calls.used<summary.calls.limit&&summary.tokens.used<summary.tokens.limit
      &&(summary.costUsd.limit===0?summary.costUsd.used===0:summary.costUsd.used<summary.costUsd.limit));
    const target=question.value.target,item=question.value.item,activity=question.value.activity;
    const designMatches=trusted(design)&&['VALIDATED','ACCEPTED_BY_TEACHER'].includes(String(design.state))&&
      design.sourceHash===authoringBudgetHash(design.value)&&Number.isInteger(Number(target?.phaseIndex))&&Number.isInteger(Number(target?.itemIndex))&&
      design.value?.phasePlan?.[Number(target.phaseIndex)]?.activities?.[Number(target.itemIndex)]?.activityId===activity?.activityId&&
      item?.activityId===activity?.activityId&&String(item?.id||'')===String(target?.itemId||'');
    const adoption=checkpoints.manualArtifactAdoption;
    const adoptionTrusted=trusted(adoption)&&adoption.kind==='MANUAL_ARTIFACT_ADOPTION'&&adoption.sourceArtifactHash===question.artifactHash;
    const canIncorporate=questionRecoveryCodes.has(question.errorCode)&&designMatches&&!adoptionTrusted&&!progress.reconciliationRequired;
    progress.actionAvailability.incorporateRecoveredQuestion=Boolean(progress.actionAvailability.incorporateRecoveredQuestion||canIncorporate);
    const guidancePending=question.issues?.some((i:any)=>i.code==='AUTHORING_COMPONENT_GUIDANCE_MISSING');
    progress.questionRecovery={artifactHash:question.artifactHash,target:question.value.target,item:question.value.item,phase:question.value.phase,
      ...(guidancePending?{guidanceLabel:workshopGuidanceLabel(snapshot?.draft?.config?.language??snapshot?.draft?.config?.lang),
        guidancePresent:hasWorkshopGuidance(item?.scenario,snapshot?.draft?.config?.language??snapshot?.draft?.config?.lang)}:{}),
      resourceType:question.value.contract?.components?.resource?.type,
      issues:question.issues,audit:question.audit,canCorrect,canIncorporate,incorporated:adoptionTrusted,humanReviewed:false};
    progress.draftedItems=Math.min(Number(progress.totalItems)||Infinity,Number(progress.verifiedItems||0)+1);
    progress.partialItems=1;progress.resumeAvailable=false;
  }
  const designAdoption=checkpoints.designArtifactAdoption;
  const designAdoptionTrusted=trusted(designAdoption)&&designAdoption.kind==='DESIGN_ARTIFACT_ADOPTION'
    &&designAdoption.sourceArtifactHash===design?.sourceHash&&design?.sourceHash===authoringBudgetHash(design?.value);
  const adoptionBudget=checkpoints.executionBudget?.budget;
  const adoptionBudgetSettled=trusted(checkpoints.executionBudget)&&adoptionBudget?.version===1&&Array.isArray(adoptionBudget.entries)
    &&adoptionBudget.entries.every((entry:any)=>entry&&entry.state==='SETTLED');
  const canIncorporateDesign=operation.status==='FAILED'&&operation.scope==='FULL'&&!progress.reconciliationRequired&&!designAdoptionTrusted
    &&trusted(design)&&design.state==='VALIDATED'&&design.value&&design.sourceHash===authoringBudgetHash(design.value)
    &&Array.isArray(design.value?.phasePlan)&&design.value.phasePlan.length>0&&adoptionBudgetSettled;
  progress.actionAvailability.incorporateRecoveredDesign=Boolean(canIncorporateDesign);
  if(designAdoptionTrusted)progress.designArtifactAdoption={artifactHash:designAdoption.sourceArtifactHash,requestId:designAdoption.requestId,
    appliedRevision:designAdoption.appliedRevision,phaseCount:designAdoption.target?.phaseCount,activityCount:designAdoption.target?.activityCount,
    validity:designAdoption.validity,actorId:designAdoption.actorId,reason:designAdoption.reason};
  for(const entry of progress.recoverableInventory?.entries||[])if(entry.key==='designRecovery'&&entry.kind==='DESIGN')
    entry.canIncorporate=Boolean(canIncorporateDesign);
  const latest=progress.promptDiagnostics?.latest;
  if(operation.status==='FAILED'&&operation.stage==='COHERENCE_REVIEW'&&progress.errorCode==='AUTHORING_PROMPT_CONTEXT_EXCEEDED'
    &&latest?.stage==='COHERENCE_REVIEW'&&latest.unitGroup==='RELATIONS'&&latest.exceedsInputLimit){
    const phases=checkpoints.partialCandidate?.phases;
    const positions=Array.isArray(phases)?phases.flatMap((p:any,pi:number)=>(Array.isArray(p?.items)?p.items:[]).map((item:any,ii:number)=>({item,pi,ii}))):[];
    const verified=positions.filter(({item,pi,ii}:any)=>{
      if(!item?.id)return false;
      const saved=checkpoints[reviewUnitCheckpointKey(item.id)];
      return trusted(saved)&&saved.itemId===item.id&&saved.normalizedItem?.id===item.id&&saved.phaseIndex===pi&&saved.itemIndex===ii
        &&saved.reviewContractVersion===AUTHORING_REVIEW_CONTRACT_VERSION&&saved.checkpointState==='VERDICT'&&saved.reviewState==='PASS'
        &&authoringBudgetHash(saved.normalizedItem)===authoringBudgetHash(item);
    });
    const total=Number(progress.totalItems);
    const all=total>0&&total<=40&&verified.length===total&&positions.length===total&&new Set(verified.map((row:any)=>row.item.id)).size===total;
    const summary=progress.executionSummary;
    const available=Boolean(all&&operation.scope==='FULL'&&operation.appliedRevision==null&&!(operation as any).candidate&&
      latest.inputLimitBasis==='LOCAL_OUTPUT_MULTIPLIER'&&/^[a-f0-9]{24}_0$/.test(latest.unit)&&
      !checkpoints.relationRecovery&&!progress.decisionRequired&&!progress.humanEscalation&&!progress.designRecovery&&!progress.questionRecovery&&
      canIncorporateDesign&&design.reviewContractVersion===AUTHORING_REVIEW_CONTRACT_VERSION&&
      trusted(checkpoints.executionBudget)&&summary&&!progress.reconciliationRequired&&
      summary.calls.used<summary.calls.limit&&summary.tokens.used<summary.tokens.limit&&
      (summary.costUsd.limit===0?summary.costUsd.used===0:summary.costUsd.used<summary.costUsd.limit));
    progress.relationRecovery={verified:verified.length,total:total>0?total:null,available,
      questions:verified.slice(0,40).map(({item,pi,ii}:any)=>({phaseIndex:pi,itemIndex:ii,
        question:String(checkpoints[reviewUnitCheckpointKey(item.id)].normalizedItem.question||'').slice(0,8000)}))};
    progress.resumeAvailable=available;
    delete progress.phaseIndex;delete progress.itemIndex;
  }
  const appliedRevision=operation.appliedRevision==null?null:Number(operation.appliedRevision);
  const applicationReceipt=appliedRevision!==null&&Number.isInteger(appliedRevision)&&appliedRevision>=0?{
    operationId:operation.id,draftId:operation.draftId,baseRevision:operation.baseRevision,requestHash:operation.requestHash,
    ...(operation.scope==='FULL'&&typeof progress.candidateApplySelection?.editsHash==='string'?{teacherEditsHash:progress.candidateApplySelection.editsHash}:{}),
    ...(operation.scope==='HINTS'&&Array.isArray(progress.candidateApplySelection?.hints)?{selectedHints:progress.candidateApplySelection.hints}:{}),
    appliedRevision,appliedAt:operation.appliedAt!=null&&Number.isFinite(Number(operation.appliedAt))?Number(operation.appliedAt):null
  }:undefined;
  return {...operation,...(applicationReceipt?{applicationReceipt}:{}),progress};
}
