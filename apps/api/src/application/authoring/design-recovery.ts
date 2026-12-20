import {authoringBudgetHash} from './execution-budget.js';
import {hasTrustedReviewUnitCheckpoint} from './review-quality.service.js';

export function rubricDependencyIssues(config:any,scope:string,locks:string[]=[]):string[]{
  if(!['PHASES','ITEM'].includes(scope)&&!(scope==='FULL'&&locks.includes('rubricCriteria')))return [];
  const rows=config?.rubricCriteria;
  if(!Array.isArray(rows)||!rows.length)return ['Completa la rúbrica antes de generar solo fases o preguntas: este alcance conserva los criterios existentes.'];
  if(rows.some((r:any)=>!r.id||!String(r.name||'').trim()||!Number.isInteger(r.weight)||r.weight<=0)
    ||new Set(rows.map((r:any)=>r.id)).size!==rows.length||rows.reduce((n:number,r:any)=>n+r.weight,0)!==100)
    return ['La rúbrica que se debe conservar necesita IDs únicos, nombres y pesos positivos que sumen 100 %.'];
  return [];
}
export function designEditingSource(operation:any,checkpoints:any,snapshot:any){
  if(!snapshot?.draft||!['FULL','PHASES','ITEM'].includes(operation.scope))return;
  const binding={operationId:operation.id,tenantId:operation.tenantId,draftId:operation.draftId,baseRevision:operation.baseRevision,requestHash:operation.requestHash};
  const saved=checkpoints.designRecovery,budget=checkpoints.executionBudget;
  if(!hasTrustedReviewUnitCheckpoint(saved,binding)||saved.sourceHash!==authoringBudgetHash(saved.value)
    ||!hasTrustedReviewUnitCheckpoint(budget,binding)||Object.keys(checkpoints).some(k=>k.startsWith('stage_QUESTION_ITEM_'))
    ||['VALIDATED','ACCEPTED_BY_TEACHER'].includes(saved.state))return;
  const edit=checkpoints.designEdit;
  if(edit&&(!hasTrustedReviewUnitCheckpoint(edit,binding)||edit.artifactHash!==authoringBudgetHash(edit.value)))return;
  const originalRubric=snapshot.draft.config?.rubricCriteria;
  const locked=operation.scope!=='FULL'||snapshot.options?.lockedFields?.includes('rubricCriteria');
  const canCompleteRubric=locked&&(!Array.isArray(originalRubric)||originalRubric.length===0);
  const value=edit?.value||{design:structuredClone(saved.value),rubricCriteria:structuredClone(locked&&originalRubric?.length?originalRubric:
    (saved.value.rubricPlan||[]).map((r:any)=>({id:r.id,name:r.name,weight:r.weight,desc:r.purpose||r.desc||r.name})))};
  return {value,artifactHash:authoringBudgetHash(value),canCompleteRubric,rubricLocked:locked&&!canCompleteRubric,
    originalSourceHash:saved.sourceHash,edit,issues:edit?.issues||[],saved:Boolean(edit),budget:budget.budget};
}
export function applyDesignFields(source:any,fields:any){
  const value=structuredClone(source.value);
  if(source.rubricLocked&&authoringBudgetHash(fields.rubricCriteria)!==authoringBudgetHash(value.rubricCriteria))
    throw Object.assign(new Error('La rúbrica existente está protegida; esta recuperación no puede sustituirla.'),{status:422,code:'AUTHORING_DESIGN_EDIT_SCOPE'});
  value.rubricCriteria=structuredClone(fields.rubricCriteria);
  value.design.rubricPlan=fields.rubricCriteria.map((r:any)=>({id:r.id,name:r.name,weight:r.weight,purpose:r.desc||r.name}));
  const activities=(value.design.phasePlan||[]).flatMap((p:any)=>p.activities||[]);
  const seen=new Set();
  for(const change of fields.activities){
    const activity=activities.find((a:any)=>a.activityId===change.activityId);
    if(!activity||seen.has(change.activityId))throw Object.assign(new Error('La actividad no pertenece al diseño o está duplicada.'),{status:422,code:'AUTHORING_DESIGN_EDIT_SCOPE'});
    seen.add(change.activityId);
    activity.purpose=change.purpose;activity.responseDemand={...activity.responseDemand,product:change.product};
    activity.preparation={...activity.preparation,support:change.support};
  }
  return value;
}
export function designCanDispatch(budget:any){
  const entries=budget?.entries||[],limits=budget?.limits;
  // CONTINUE_DESIGN abre una secuencia de revisión y su primera llamada ya cuenta como REPORT.
  return Boolean(limits&&!entries.some((e:any)=>e.state!=='SETTLED')&&entries.length<limits.calls
    &&entries.filter((e:any)=>e.kind==='REPORT'&&e.group==='DESIGN').length<limits.reportsPerUnit
    &&entries.reduce((n:number,e:any)=>n+Number(e.usage?.inputTokens||0)+Number(e.usage?.outputTokens||0),0)<limits.tokens
    &&(limits.costUsd===0?entries.every((e:any)=>!Number(e.usage?.estimatedCostUsd||0)):entries.reduce((n:number,e:any)=>n+Number(e.usage?.estimatedCostUsd||0),0)<limits.costUsd));
}
