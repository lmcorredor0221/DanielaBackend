import { z } from 'zod';
import { ActivityPreparationSchema, ResponseDemandSchema } from './response-demand.js';
import {AuthoringComponentRequirementsSchema} from './authoring-components.js';

/** Shared instructions for authors, repairs and evaluators that consume activity scoring contracts. */
export const AUTHORING_SCORING_EVIDENCE_GUIDANCE=[
  'Distingue unidad curricular planificada (evidenceId), requisito observable (requirementId) y fragmento real de la respuesta (segmentId); no intercambies sus identificadores.',
  'Un mismo evidenceId puede vincularse a varios scoringComponents solo si cada componente evalúa un logro distinto, explícito en sus requisitos y mapeado a ese componente. Compartir la unidad curricular no autoriza doble crédito por un mismo logro; no dupliques el logro bajo IDs, etiquetas o pesos diferentes.',
  'Usa V3 para una evaluación atómica. Usa V4 solo para logros independientemente calificables: cada dimensión REQUIRED debe conservar un requisito observable y cada requirementId se asigna a exactamente un componente, preservando criterio, evidencia y peso aprobados.',
  'evidenceReuse regula fragmentos reales de la respuesta, no IDs curriculares: REQUIRE_DISTINCT exige segmentos citados distintos; ALLOW_REUSE permite que un segmento sustente requisitos de logros distintos, pero no crea evidencia ausente ni elimina requisitos.',
  'Cada scoringComponent puede declarar competencyIds únicamente cuando sus propios requisitos y evidencia demuestran esas competencias; la alineación general de la actividad es contexto y nunca se copia automáticamente a cada componente. Si la atribución es ambigua, deja competencyIds vacío para revisión docente.'
].join(' ');

/** Declares genuinely independent, gradable parts before the question is authored. */
export const ActivityScoringComponentSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  label:z.string().trim().min(1).max(180),
  criterionId:z.string().trim().min(1).max(64),
  competencyIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  learningObjectiveIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  conceptIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  curriculumCriterionIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  demandRole:z.enum(['PRODUCT','JUSTIFICATION','SUPPORT','PROCEDURE']).default('PRODUCT'),
  evidenceIds:z.array(z.string().regex(/^ev_[a-zA-Z0-9_-]{1,58}$/)).min(1).max(4),
  weightBps:z.number().int().min(1).max(10000),
  mathRole:z.enum(['RESULT','PROCESS','EXPLANATION']).optional()
}).strict();

export const ActivityScoringComponentsSchema=z.array(ActivityScoringComponentSchema).min(2).max(12).superRefine((components,ctx)=>{
  // Curricular evidenceIds may recur across components for distinct outcomes; they may not repeat within one component.
  if(new Set(components.map(row=>row.id)).size!==components.length)
    ctx.addIssue({code:'custom',message:'Los componentes de calificación deben tener IDs únicos.'});
  if(components.reduce((sum,row)=>sum+row.weightBps,0)!==10000)
    ctx.addIssue({code:'custom',message:'Los pesos de los componentes deben sumar 10000 puntos básicos.'});
  for(const component of components)if(new Set(component.evidenceIds).size!==component.evidenceIds.length)
    ctx.addIssue({code:'custom',message:`La evidencia de ${component.label} no debe repetirse.`});
  for(const component of components)for(const key of ['competencyIds','learningObjectiveIds','conceptIds','curriculumCriterionIds'] as const)
    if(new Set(component[key]).size!==component[key].length)ctx.addIssue({code:'custom',message:`Las referencias curriculares de ${component.label} no deben repetirse.`});
});
export const ActivityScoringPlanSchema=z.object({components:ActivityScoringComponentsSchema}).strict();

export type ActivityScoringComponent=z.infer<typeof ActivityScoringComponentSchema>;
export type ActivityScoringPlan=z.infer<typeof ActivityScoringPlanSchema>;

const CurriculumAssignmentSchema=z.object({
  competencyIds:z.array(z.string().trim().min(1).max(64)).default([]),
  learningObjectiveIds:z.array(z.string().trim().min(1).max(64)).default([]),
  conceptIds:z.array(z.string().trim().min(1).max(64)).default([]),
  curriculumCriterionIds:z.array(z.string().trim().min(1).max(64)).default([])
}).strict();

/** Canonical provenance ledger for factual claims shared by a case-based workshop. */
export const CaseFactSchema=z.object({
  id:z.string().regex(/^fact_[a-zA-Z0-9_-]{1,58}$/),
  statement:z.string().trim().min(8).max(420),
  provenance:z.enum(['MEASURED_DATA','USER_TESTIMONY','STAKEHOLDER_REPORT','STAKEHOLDER_BELIEF','SYSTEM_RECORD','SCENARIO_CONTEXT','PLANNED_UPDATE']),
  epistemicStatus:z.enum(['OBSERVATION','MEASUREMENT','TESTIMONY','HYPOTHESIS','INFERENCE','CONTEXT']),
  introducedInPhase:z.number().int().min(1).max(8),
  updateOfId:z.string().regex(/^fact_[a-zA-Z0-9_-]{1,58}$/).optional()
}).strict();
export const CaseFactLedgerSchema=z.array(CaseFactSchema).max(16).superRefine((facts,ctx)=>{
  const ids=new Set(facts.map(fact=>fact.id));
  if(ids.size!==facts.length)ctx.addIssue({code:'custom',message:'Los IDs del registro canónico de hechos deben ser únicos.'});
  facts.forEach((fact,index)=>{
    if(fact.updateOfId&&(!ids.has(fact.updateOfId)||fact.updateOfId===fact.id))
      ctx.addIssue({code:'custom',path:[index,'updateOfId'],message:'Una actualización debe referenciar un hecho canónico anterior distinto.'});
  });
});
export type CaseFact=z.infer<typeof CaseFactSchema>;
export type CaseFactLedger=z.infer<typeof CaseFactLedgerSchema>;

/** Canonical contract for activities newly authored under pedagogical design V2. */
export const ActivityPlanSchema=z.object({
  activityId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  role:z.enum(['FOUNDATION','PRACTICE','INTEGRATION','TRANSFER']),
  purpose:z.string().trim().min(3).max(600),
  cognitiveOperation:z.string().trim().min(3).max(180),
  evidenceUnits:z.array(z.object({
    id:z.string().regex(/^ev_[a-zA-Z0-9_-]{1,58}$/),
    description:z.string().trim().min(3).max(400)
  }).strict()).min(1).max(4).superRefine((rows,ctx)=>{
    if(new Set(rows.map(row=>row.id)).size!==rows.length)ctx.addIssue({code:'custom',message:'Los IDs de evidencia de la actividad deben ser únicos.'});
  }),
  criterionIds:z.array(z.string().trim().min(1).max(64)).min(1).max(12),
  caseFactIds:z.array(z.string().regex(/^fact_[a-zA-Z0-9_-]{1,58}$/)).max(12).default([]),
  curriculum:CurriculumAssignmentSchema.default({competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]}),
  prerequisiteActivityIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(8),
  difficultyBand:z.enum(['FOUNDATION','GUIDED','TRANSFER']),
  responseDemand:ResponseDemandSchema,
  preparation:ActivityPreparationSchema,
  componentRequirements:AuthoringComponentRequirementsSchema.optional(),
  scoringComponents:ActivityScoringComponentsSchema.optional()
}).strict().superRefine((activity,ctx)=>{
  if(activity.responseDemand.version!==2)ctx.addIssue({code:'custom',path:['responseDemand','version'],message:'Las actividades nuevas requieren ResponseDemand V2.'});
  if(new Set(activity.criterionIds).size!==activity.criterionIds.length)ctx.addIssue({code:'custom',path:['criterionIds'],message:'Los criterios de una actividad no deben repetirse.'});
  const allowed={competencyIds:new Set(activity.curriculum.competencyIds),learningObjectiveIds:new Set(activity.curriculum.learningObjectiveIds),
    conceptIds:new Set(activity.curriculum.conceptIds),curriculumCriterionIds:new Set(activity.curriculum.curriculumCriterionIds)};
  activity.scoringComponents?.forEach((component,index)=>{
    for(const key of Object.keys(allowed) as Array<keyof typeof allowed>)if(component[key].some(id=>!allowed[key].has(id)))
      ctx.addIssue({code:'custom',path:['scoringComponents',index,key],message:'Un componente sólo puede atribuir referentes declarados en la alineación de la actividad.'});
  });
});
export type ActivityPlan=z.infer<typeof ActivityPlanSchema>;
