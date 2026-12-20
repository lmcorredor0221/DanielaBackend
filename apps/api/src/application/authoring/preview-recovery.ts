import { workshopMessage } from '@plataforma/contracts';
import { canonicalAuthoringJson, scoreQuestion } from '@plataforma/domain';
import type { PreviewSessionState } from './preview.service.js';

/** Administrative, one-time import of the old append-only audit. Never re-evaluates answers. */
export function recoverPreviewAudit(session:PreviewSessionState, previewId:string, audits:any[]):PreviewSessionState {
  if(!audits.length)throw new Error('No preview evidence to recover');
  const rows=[...audits].sort((a,b)=>Number(a.created_at)-Number(b.created_at));
  session.id=previewId;
  session.createdAt=Number(rows[0].created_at);
  let priorItem='';
  for(const row of rows){
    if(row.tenant_id!==session.tenantId||row.teacher_id!==session.teacherId||row.draft_id!==session.draftId||
      Number(row.draft_revision)!==session.draftRevision||row.payload.previewId!==previewId)throw new Error('Preview recovery scope mismatch');
    const p=row.payload,item=session.items.find(i=>i.itemId===row.item_id);
    if(!item)throw new Error('Preview item missing');
    if(priorItem!==item.itemId){session.log.push({role:'ai',text:item.config.question,timestamp:Number(row.created_at)-1});priorItem=item.itemId;}
    const delivered=p.intent==='REQUEST_HELP'&&p.cycleIndex>item.cycleIndex;
    const answered=p.intent==='SUBMIT_ANSWER';
    if(answered){item.responses.push(p.answer||workshopMessage(session.config?.language??session.config?.lang,'unableDeclaration'));item.responseAssessments=[...(item.responseAssessments||[]),{cycleIndex:Number(p.cycleIndex),verification:p.verification}];session.totalAttempts++;}
    if(delivered){item.deliveredHelps[p.cycleIndex]=p.reply;item.helpTargets=[...(item.helpTargets||[]),{cycleIndex:Number(p.cycleIndex),helpLevel:Number(p.hintSelection?.level||p.cycleIndex),componentIds:p.hintSelection?.targetComponentIds||[]}];session.totalHints++;}
    if(answered)item.revision++;
    if(delivered)item.revision+=item.status==='HELP_REQUESTED'?1:2;
    if(item.responses.length!==p.attempts)throw new Error('Incomplete preview response audit');
    if(answered&&p.verification?.details?.forensicAudit?.provider){session.usage.providerCalls++;session.usage.estimatedTokens+=300;}
    if(delivered&&session.config.hintGenerationMode!=='TEACHER'){session.usage.providerCalls++;session.usage.estimatedTokens+=250;}
    item.status=p.status;item.cycleIndex=p.cycleIndex;item.highestDeliveredLevel=p.highestDeliveredLevel;
    item.verification=p.verification;
    if(answered||delivered)item.points=scoreQuestion({...item,...(item.config.assessmentSpec?.version===4?{assessedPoints:item.verification?.componentScoring?.exactScore,componentScoringVersion:1 as const}:{})},session.policy).exactPoints;
    if(p.intent!=='REQUEST_HELP'||delivered)session.log.push(
      {role:'me',text:p.answer||p.intent,timestamp:Number(row.created_at)},
      {role:'ai',text:p.reply,timestamp:Number(row.created_at)+1});
    session.version++;session.usage.turnsExecuted++;
    session.updatedAt=Number(row.created_at);
  }
  const next=session.items.find(i=>!['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED'].includes(i.status));
  if(next){session.currentPhaseIndex=next.phaseIndex;session.currentItemIndex=next.itemIndex;}
  else session.status='COMPLETED';
  return session;
}

/** Assessment rules, support scaffolds and hints may change without invalidating learner progress. */
export function previewLearningContent(config:any):string {
  const copy=structuredClone(config);
  delete copy.assessmentPolicySnapshot;delete copy.scoringPolicy;delete copy.assessmentDefaults;
  // An explicit adoption action may carry forward learner progress while
  // applying new assessment rules; it never recomputes prior results.
  delete copy.responsePolicy;delete copy.evalMode;delete copy.minConfidence;delete copy.pedagogicalWelcome;delete copy.assessmentPolicyOverride;
  for(const phase of copy.phases||[])for(const item of phase.items||[]){
    delete item.hints;
    if(item.assessmentSpec){
      const spec=item.assessmentSpec;
      item.assessmentSpec=JSON.parse(JSON.stringify({version:spec.version,responseType:spec.responseType,evidencePolicy:spec.evidencePolicy,
        options:spec.options,responseFormat:spec.responseFormat,
        requirements:(spec.requirements||[]).map((row:any)=>({id:row.id,criterionId:row.criterionId,kind:row.kind}))}));
    }
  }
  return canonicalAuthoringJson(copy);
}
