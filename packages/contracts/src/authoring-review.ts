import { z } from 'zod';
import {AUTHORING_PREPARATION_GUIDANCE,AUTHORING_PLAN_PREPARATION_GUIDANCE,resolvePlanPreparationReviewDisposition} from './authoring-preparation.js';

export const AuthoringReviewStageSchema=z.enum(['PLAN_REVIEW','QUESTIONS_PHASE','WORKSHOP_REVIEW','ITEM_ASSESSMENT','TEACHER_REVIEW']);
export const AUTHORING_REVIEW_CONTRACT_VERSION='10';
export const AuthoringReviewConcernSchema=z.enum([
  'PREPARATION_GAP','CURRENT_PLAN_CONTRADICTION','FUTURE_PRESENTATION','FUTURE_EVALUATION_POLICY','FUTURE_QUESTION_ABSENT','PEDAGOGICAL_UNCERTAINTY'
]);
export const AuthoringReviewBasisSchema=z.enum([
  'MISSING_PREPARATION','CURRENT_PLAN_CONTRADICTION','FUTURE_PRESENTATION_ABSENT','FUTURE_EVALUATION_POLICY_ABSENT','FUTURE_QUESTION_ABSENT','INSUFFICIENT_EVIDENCE'
]);
const PlanReviewEvidenceReferenceSchema=z.object({
  source:z.enum(['PLAN','INSTRUCTION']),
  path:z.string().trim().min(1).max(240),
  quote:z.string().trim().min(1).max(600)
}).strict();
const WorkshopReviewEvidenceReferenceSchema=z.object({
  source:z.literal('WORKSHOP'),
  sourceId:z.string().regex(/^src_[a-f0-9]{20}$/),
  quote:z.string().trim().min(1).max(600)
}).strict();
export const AuthoringReviewEvidenceReferenceSchema=z.union([PlanReviewEvidenceReferenceSchema,WorkshopReviewEvidenceReferenceSchema]);
export const AuthoringReviewIssueMetadataSchema=z.object({
  concern:AuthoringReviewConcernSchema,
  basis:AuthoringReviewBasisSchema,
  deferTo:AuthoringReviewStageSchema.optional(),
  evidenceRefs:z.array(AuthoringReviewEvidenceReferenceSchema).max(8).default([])
}).passthrough();

export type AuthoringReviewStage=z.infer<typeof AuthoringReviewStageSchema>;
export type AuthoringReviewConcern=z.infer<typeof AuthoringReviewConcernSchema>;
export type AuthoringReviewEvidenceReference=z.infer<typeof AuthoringReviewEvidenceReferenceSchema>;
export type AuthoringReviewDisposition={action:'REPAIR'}|{action:'DEFER';deferTo:AuthoringReviewStage}|{action:'REJECT';reason:string};

const planActivityPath='^phasePlan\\[\\d+\\]\\.activities\\[\\d+\\]\\.';
const planPreparationPath=new RegExp(`${planActivityPath}preparation\\.(assumedKnowledge(?:\\[\\d+\\])?|newLearning|support|rationale)$`);
const planDemandPath=new RegExp(`${planActivityPath}responseDemand\\.(product|justification|support|procedure)$`);
const planEvidencePath=new RegExp(`${planActivityPath}evidenceUnits\\[\\d+\\]\\.description$`);
const planAnyPath=new RegExp(`${planActivityPath}(?:purpose|cognitiveOperation|responseDemand\\.(?:product|justification|support|procedure)|preparation\\.(?:assumedKnowledge(?:\\[\\d+\\])?|newLearning|support|rationale)|evidenceUnits\\[\\d+\\]\\.description|scoringComponents(?:\\[\\d+\\])?\\.[A-Za-z][A-Za-z0-9]*)$`);

/** Stage authority is shared by prompt generation and review validation. */
export const AUTHORING_REVIEW_STAGE_CONTRACT={
  PLAN_REVIEW:{
    repairNow:['PREPARATION_GAP','CURRENT_PLAN_CONTRADICTION'],
    defer:{FUTURE_PRESENTATION:'WORKSHOP_REVIEW',FUTURE_EVALUATION_POLICY:'ITEM_ASSESSMENT',FUTURE_QUESTION_ABSENT:'WORKSHOP_REVIEW'},
    guidance:'En PLAN revisa solo contradicciones actuales demostrables o preparación insuficiente. No conviertas en bloqueo la ausencia o ubicación de contenido que se redactará en QUESTIONS_PHASE ni una política de evaluación por ítem que se configurará después. Esas observaciones se registran como FUTURE_PRESENTATION/FUTURE_EVALUATION_POLICY/FUTURE_QUESTION_ABSENT con basis y deferTo correctos. Si falta evidencia para juzgar una preparación antes de materializarla, usa planPreparation.kind=UNCERTAIN; se comprobará en WORKSHOP_REVIEW. Otras decisiones genuinas de intención usan PEDAGOGICAL_UNCERTAINTY y deferTo=TEACHER_REVIEW. Toda observación incluye concern, basis y evidenceRefs con citas exactas.'
  },
  DESIGN:{
    guidance:'PLAN conserva la intención de preparación y las restricciones docentes. No escribas políticas de evaluación en responseDemand.product ni en evidenceUnits; la presentación final y el enrutamiento evaluativo se verifican en sus etapas posteriores. Distingue datos de la tarea, preparación y producto evaluado: especifica la intención de recursos que QUESTION_ITEM materializará, sin entregar como ayuda el producto que el estudiante debe producir.'
  },
  QUESTIONS_PHASE:{
    guidance:'Para cada actividad, interpreta preparation.support como intención pedagógica y conviértela en una orientación breve, concreta y dirigida al estudiante. Escríbela como primer párrafo visible de scenario, antes del contexto y de la consigna. No copies literalmente metatexto sobre lo que hará el docente ni instrucciones administrativas: traduce su propósito a una acción o recordatorio útil para quien responde. No incluyas la solución, un resultado esperado, la clasificación que debe producir, ni una pregunta adicional. No conviertas políticas de evaluación o revisión docente en texto para el estudiante. Conserva el contexto, la pregunta y la respuesta esperada; aplica la orientación solo a las actividades que la planificaron.'
  },
  WORKSHOP_REVIEW:{
    guidance:'Aplica los criterios compartidos de preparación a cada actividad. Determina el producto mínimo de responseDemand.product/question, las dimensiones REQUIRED, los requisitos y criterios locales y expectedSolution privada. Para EXPOSURE compara la fuente pública citada con el producto que realmente se solicita y califica: solo es filtración si entrega ese resultado, clasificación, evidencia o pasos evaluados. Una regla, método o ejemplo distinto que deja trabajo propio no es exposición solo por similitud; una pista tardía tampoco queda exenta. Cita sourceId y fragmento literal de la fuente pública, la demanda, expectedSolution privada y el requisito/criterio pertinente cuando exista. Una cita verifica procedencia, no filtración. Si faltó la orientación explícita planificada, clasifica MISSING; si revela producto evaluado, EXPOSURE; si falta evidencia, UNCERTAIN; si el plan protegido obliga a revelar, PLAN_CONFLICT. Devuelve solo preparation.kind/supportKind/relation para estos hallazgos: servidor deriva código, severidad y acción. No exijas orientación no planificada. Conserva políticas de evaluación en sus campos estructurados.'
  },
  ITEM_ASSESSMENT:{
    guidance:'Comprueba el routing y los criterios efectivos de evaluación del ítem usando sus campos estructurados. Una nota en texto libre no configura ni acredita un evaluador.'
  }
} as const;

export function authoringReviewPromptGuidance(stage:keyof typeof AUTHORING_REVIEW_STAGE_CONTRACT):string {
  return authoringReviewStageGuidance(stage)+'\n'+AUTHORING_PREPARATION_GUIDANCE+(stage==='PLAN_REVIEW'?'\n'+AUTHORING_PLAN_PREPARATION_GUIDANCE:'');
}

/** Stage-only guidance for prompts that already include the shared policy. */
export function authoringReviewStageGuidance(stage:keyof typeof AUTHORING_REVIEW_STAGE_CONTRACT):string {
  return AUTHORING_REVIEW_STAGE_CONTRACT[stage].guidance;
}

/** Rejects findings whose stated basis, code, cited path, or owning stage disagree. */
export function resolveAuthoringReviewDisposition(stage:AuthoringReviewStage,issue:any):AuthoringReviewDisposition {
  const parsed=AuthoringReviewIssueMetadataSchema.safeParse(issue);
  if(!parsed.success)return {action:'REJECT',reason:'review-metadata-invalid'};
  const value=parsed.data;
  if(stage!=='PLAN_REVIEW')return {action:'REJECT',reason:'stage-not-supported-by-plan-contract'};
  if(issue.planPreparation!==undefined){
    const decision=resolvePlanPreparationReviewDisposition(issue);
    if(decision.reason)return {action:'REJECT',reason:decision.reason};
    if(!planPreparationPath.test(String(issue.path||'')))return {action:'REJECT',reason:'plan-preparation-path-invalid'};
    const root=String(issue.path).split('.preparation.')[0];
    if(!value.evidenceRefs.some(ref=>ref.source==='PLAN'&&ref.path===root+'.responseDemand.product'))return {action:'REJECT',reason:'plan-preparation-needs-local-product'};
    if(issue.planPreparation.kind==='EXPOSURE'&&!value.evidenceRefs.some(ref=>ref.source==='PLAN'&&ref.path.startsWith(root+'.evidenceUnits[')&&ref.path.endsWith('.description')))
      return {action:'REJECT',reason:'plan-preparation-exposure-needs-assessed-evidence'};
    for(const key of ['code','concern','basis','severity','deferTo'])if(issue[key]!==decision[key])return {action:'REJECT',reason:'plan-preparation-decision-mismatch'};
    return decision.deferTo?{action:'DEFER',deferTo:decision.deferTo}:{action:'REPAIR'};
  }
  if(value.concern==='PREPARATION_GAP'){
    return {action:'REJECT',reason:'plan-preparation-metadata-required'};
  }
  if(value.concern==='CURRENT_PLAN_CONTRADICTION'){
    if(!['DEMAND_CONFLICT','HIDDEN_REQUIREMENT','REDUNDANCY','SCOPE_CONFLICT','CASE_DISCONTINUITY','HINT_SCOPE','RUBRIC_COMPONENT_OVERLAP'].includes(String(issue.code))||value.basis!=='CURRENT_PLAN_CONTRADICTION'||!(/^(?:objective|title)$/.test(String(issue.path||''))||planAnyPath.test(String(issue.path||''))))
      return {action:'REJECT',reason:'current-contradiction-code-basis-or-path-mismatch'};
    if(!value.evidenceRefs.length)return {action:'REJECT',reason:'current-contradiction-needs-corroborating-evidence'};
    if(value.evidenceRefs.every(ref=>ref.source==='PLAN'&&ref.path===issue.path))
      return {action:'REJECT',reason:'current-contradiction-needs-independent-evidence'};
    if(value.deferTo)return {action:'REJECT',reason:'current-contradiction-cannot-be-deferred'};
    return AUTHORING_REVIEW_STAGE_CONTRACT.PLAN_REVIEW.repairNow.includes(value.concern)?{action:'REPAIR'}:{action:'REJECT',reason:'contradiction-not-repairable-in-plan'};
  }
  if(value.concern==='FUTURE_PRESENTATION'){
    if(issue.code!=='DEMAND_CONFLICT'||value.basis!=='FUTURE_PRESENTATION_ABSENT'||!planPreparationPath.test(String(issue.path||''))||value.deferTo!=='WORKSHOP_REVIEW')
      return {action:'REJECT',reason:'future-presentation-stage-or-path-mismatch'};
    if(!value.evidenceRefs.some(ref=>ref.source==='INSTRUCTION'))return {action:'REJECT',reason:'future-presentation-needs-instruction-evidence'};
    return {action:'DEFER',deferTo:'WORKSHOP_REVIEW'};
  }
  if(value.concern==='FUTURE_EVALUATION_POLICY'){
    if(value.basis!=='FUTURE_EVALUATION_POLICY_ABSENT'||!(planDemandPath.test(String(issue.path||''))||planEvidencePath.test(String(issue.path||'')))||value.deferTo!==AUTHORING_REVIEW_STAGE_CONTRACT.PLAN_REVIEW.defer.FUTURE_EVALUATION_POLICY)
      return {action:'REJECT',reason:'future-policy-stage-or-path-mismatch'};
    if(!value.evidenceRefs.some(ref=>ref.source==='INSTRUCTION'))return {action:'REJECT',reason:'future-policy-needs-instruction-evidence'};
    return {action:'DEFER',deferTo:AUTHORING_REVIEW_STAGE_CONTRACT.PLAN_REVIEW.defer.FUTURE_EVALUATION_POLICY};
  }
  if(value.concern==='FUTURE_QUESTION_ABSENT'){
    if(issue.code!=='DEMAND_CONFLICT'||value.basis!=='FUTURE_QUESTION_ABSENT'||!planDemandPath.test(String(issue.path||''))||value.deferTo!=='WORKSHOP_REVIEW')
      return {action:'REJECT',reason:'future-question-stage-or-path-mismatch'};
    if(!value.evidenceRefs.some(ref=>ref.source==='INSTRUCTION'))return {action:'REJECT',reason:'future-question-needs-instruction-evidence'};
    return {action:'DEFER',deferTo:'WORKSHOP_REVIEW'};
  }
  if(value.concern==='PEDAGOGICAL_UNCERTAINTY'){
    if(value.basis!=='INSUFFICIENT_EVIDENCE'||value.deferTo!=='TEACHER_REVIEW')
      return {action:'REJECT',reason:'uncertainty-needs-teacher-review-disposition'};
    return {action:'DEFER',deferTo:'TEACHER_REVIEW'};
  }
  return {action:'REJECT',reason:'concern-not-authorized-in-plan-review'};
}
