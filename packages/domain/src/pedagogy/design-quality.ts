import { createHash } from 'node:crypto';
import { ResponseDemandSchema, ActivityPreparationSchema, ItemAssessmentSpecSchema, resolvePedagogicalAssessment, resolveItemSupportPlan } from '@plataforma/contracts';

export const PEDAGOGICAL_CONTENT_HASH_VERSION=3;

function productRequestsReason(product:string):boolean{
  const affirmative=String(product||'');
  const withoutNegatedPhrases=affirmative.replace(/\b(?:sin|no)\b[^.;,]{0,48}\b(?:justific\w*|argument\w*|explic\w*|raz[oó]n)\b/gi,' ');
  return /\b(?:justific\w*|argument\w*|expl(?:ic|iqu)\w*\s+(?:por qu[eé]|el criterio|la raz[oó]n|su elecci[oó]n|la decisi[oó]n))\b/i.test(withoutNegatedPhrases);
}

export function activityDemandIssues(item:any,withAssessment=true):string[] {
  const issues:string[]=[];
  const demand=ResponseDemandSchema.safeParse(item?.activityPlan?.responseDemand);
  if(!demand.success)issues.push('Define el producto suficiente y la exigencia de justificación, respaldo y procedimiento de la actividad.');
  else if(demand.data.justification!=='REQUIRED'&&productRequestsReason(demand.data.product))
    issues.push('El producto solicita verbalizar una razón o explicar un criterio, pero la justificación no está declarada como REQUIRED; reduce el producto a su resultado mínimo o alinea la demanda con la distribución explícita del docente.');
  if(!ActivityPreparationSchema.safeParse(item?.activityPlan?.preparation).success)
    issues.push('Explica conocimientos asumidos, aprendizaje nuevo, apoyo inicial y preparación para esta actividad.');
  if(!withAssessment)return issues;
  const spec=item.assessmentSpec;
  if(!spec)return [...issues,'La actividad necesita una evaluación local.'];
  if(!demand.success)return [...issues,'No se puede validar la evaluación local hasta definir las demandas de la actividad.'];
  for(const [field,role] of [['justification','JUSTIFICATION'],['support','SUPPORT'],['procedure','PROCEDURE']] as const)
    if(demand.data[field]==='REQUIRED'&&!spec.requirements?.some((r:any)=>r.demandRole===role))
      issues.push(`La dimensión ${field} requerida necesita un requisito local explícito.`);
  for(const requirement of spec.requirements||[]){
    if(!requirement.demandRole)issues.push(`El requisito ${requirement.id} debe distinguir producto, justificación o respaldo.`);
    if(requirement.demandRole==='SUPPORT'&&demand.data.support!=='REQUIRED')issues.push(`El respaldo opcional o no requerido no puede ser obligatorio en ${requirement.id}.`);
    if(requirement.demandRole==='JUSTIFICATION'&&demand.data.justification!=='REQUIRED')issues.push(`La justificación opcional o no requerida no puede ser obligatoria en ${requirement.id}.`);
    if(requirement.demandRole==='PROCEDURE'&&(demand.data.procedure||'NOT_REQUIRED')!=='REQUIRED')issues.push(`El procedimiento opcional o no requerido no puede ser obligatorio en ${requirement.id}.`);
  }
  const justificationIncludesEvidence=demand.data.justification==='REQUIRED'&&spec.requirements?.some((r:any)=>r.demandRole==='JUSTIFICATION');
  const assessmentBehaviors=[spec.behavior,...(spec.requirements||[]).map((r:any)=>r.behavior)];
  const separateSupportPolicy=assessmentBehaviors.some(b=>b?.evidencePlacement==='SEPARATE_REQUIRED')||
    (!justificationIncludesEvidence&&(spec.evidencePolicy!=='NONE'||assessmentBehaviors.some(b=>
      b&&(b.minimumDistinctEvidence>0||(b.evidencePolicy&&b.evidencePolicy!=='NONE')))));
  if(demand.data.support!=='REQUIRED'&&separateSupportPolicy)
    issues.push('La política exige respaldo adicional que el plan declaró opcional o no requerido.');
  if(demand.data.justification!=='REQUIRED'&&spec.responseType==='CHOICE_WITH_REASON')issues.push('El formato de elección con razón exige una justificación no prevista.');
  return issues;
}

/** The reviewer sees source fields plus a read-only effective-policy summary. */
export function pedagogicalReviewContent(config:any) {
  return {contentContractVersion:PEDAGOGICAL_CONTENT_HASH_VERSION,language:config.language??config.lang??'es',objective:config.objective,caseFactLedger:config.caseFactLedger,prerequisites:config.prerequisites,rubricCriteria:config.rubricCriteria,
    assessmentDefaults:config.assessmentDefaults,curriculumFocus:config.curriculumFocus,interactionPolicy:config.interactionPolicy,feedbackPolicy:config.feedbackPolicy,
    hintsPolicy:config.hintsPolicy,tutorRules:config.tutorRules,
    // Empty visual support is semantically identical before and after the legacy
    // normalizer moves a textual value to legacySupportDescription. Keep the
    // canonical key so existing generated review hashes remain recoverable.
    phases:(config.phases||[]).map((phase:any)=>({id:phase.id,name:phase.name,scenario:phase.scenario,learningGoal:phase.learningGoal,difficultyBand:phase.difficultyBand,
      supportPlan:phase.supportPlan??phase.legacySupportDescription??'',
      items:(phase.items||[]).map((item:any)=>({id:item.id,activityPlan:item.activityPlan,question:item.question??item.q??item.prompt,scenario:item.scenario,
        expectedSolution:item.expectedSolution??item.sampleAnswer,explanation:item.explanation??item.explain,hints:item.hints,contextDependencyIds:item.contextDependencyIds,
        supportPlan:item.supportPlan,supportPlanMode:item.supportPlanMode,effectiveSupportPlan:resolveItemSupportPlan(phase,item),
        visual:item.visual,mathVerification:item.mathVerification,expectedAnswerRegexes:item.expectedAnswerRegexes??item.expect,
        assessmentSpec:item.assessmentSpec,...(ItemAssessmentSpecSchema.safeParse(item.assessmentSpec).success?{effectiveAssessmentPolicies:item.assessmentSpec.requirements.map((r:any)=>{
          const policy=resolvePedagogicalAssessment(config,item,r.id);return {requirementId:r.id,demandRole:r.demandRole||null,settings:policy.settings,rules:policy.rules,supportGuidance:policy.supportGuidance};
        })}:{})}))}))};
}
function sorted(value:any):any {return Array.isArray(value)?value.map(sorted):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>[k,sorted(value[k])])):value;}
export function pedagogicalContentHash(config:any):string {
  return createHash('sha256').update(JSON.stringify(sorted(pedagogicalReviewContent(config)))).digest('hex');
}

/** Called only for opted-in designs. Never turns a conceptual prerequisite into a copied answer. */
export function compileActivityContextDependencies(config:any,targetItemIds?:ReadonlySet<string>):void {
  if(Number(config.pedagogicalDesignVersion)<2)return;
  const earlier=new Map<string,string>();
  for(const phase of config.phases||[])for(const item of phase.items||[]){
    const plan=item.activityPlan;
    if(!plan?.responseDemand){if(plan?.activityId&&item.id)earlier.set(plan.activityId,item.id);continue;}
    if(!item.id)throw new Error('La compilación de contexto requiere actividades e ítems identificados.');
    const references=plan.preparation?.contextActivityIds||[];
    if(references.some((id:string)=>!earlier.has(id)||!plan.prerequisiteActivityIds?.includes(id)))
      throw new Error('El producto previo debe pertenecer a un prerrequisito anterior del mismo taller.');
    // A selective candidate persists only its destination. Do not hash changes
    // to unrelated questions that the scoped merge will intentionally discard.
    if(!targetItemIds||targetItemIds.has(item.id))item.contextDependencyIds=references.map((id:string)=>earlier.get(id)!);
    earlier.set(plan.activityId,item.id);
  }
}
