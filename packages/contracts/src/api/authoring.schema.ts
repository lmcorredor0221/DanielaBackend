import { z } from 'zod';
import { AuthoringGenerationScopeSchema } from '../authoring-generation.js';
import { ItemSupportPlanSchema } from '../item-assessment.js';

const AuthoringOfferingIdSchema=z.string().trim().min(1).max(64);
export const AuthoringDraftScopeQuerySchema=z.object({
  subjectId:z.string().trim().min(1).max(64).optional(),
  offeringId:AuthoringOfferingIdSchema.optional()
}).strict().optional();
export const AuthoringDraftScopeBodySchema=z.object({offeringId:AuthoringOfferingIdSchema.optional()}).passthrough();

export const AuthoringQuestionCorrectionFieldsSchema=z.object({question:z.string().max(8000).optional(),scenario:z.string().max(8000).optional(),
  expectedSolution:z.string().max(8000).optional(),explanation:z.string().max(8000).optional(),hints:z.array(z.string().max(2000)).max(10).optional(),supportPlan:ItemSupportPlanSchema.optional()}).strict()
  .refine(value=>Object.keys(value).length>0,'Incluye al menos un campo de la pregunta.');
export const AuthoringManualArtifactFieldsSchema=z.object({question:z.string().max(8000).optional(),scenario:z.string().max(8000).optional(),
  expectedSolution:z.string().max(8000).optional(),explanation:z.string().max(8000).optional(),
  hints:z.array(z.string().trim().min(12).max(1200)).max(3).optional(),supportPlan:ItemSupportPlanSchema.optional()}).strict()
  .refine(value=>Object.keys(value).length>0,'Incluye al menos un campo de la pregunta.');

export const AuthoringGenerationResumeSchema={body:z.object({expectedRevision:z.number().int().min(1),
  recovery:z.discriminatedUnion('action',[
    z.object({action:z.literal('SAVE_DESIGN'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(1).max(2000),fields:z.object({
      rubricCriteria:z.array(z.object({id:z.string().min(1).max(128),name:z.string().max(500),weight:z.number().int().min(0).max(100),desc:z.string().max(3000).optional()}).strict()).max(30),
      activities:z.array(z.object({activityId:z.string().min(1).max(128),purpose:z.string().max(3000),product:z.string().max(3000),support:z.string().max(4000)}).strict()).max(40)
    }).strict()}).strict(),
    z.object({action:z.literal('CONTINUE_DESIGN'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),confirmDependencyCompletion:z.boolean()}).strict(),
    z.object({action:z.literal('CORRECT_QUESTION'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(1).max(2000),fields:AuthoringQuestionCorrectionFieldsSchema}).strict(),
    z.object({action:z.literal('RETRY_DESIGN'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
    z.object({action:z.literal('ACCEPT_OBSERVATIONS'),requestId:z.string().regex(/^[a-f0-9]{64}$/),
      artifactHash:z.string().regex(/^[a-f0-9]{64}$/),findingsHash:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(1).max(2000)}).strict(),
    z.object({action:z.literal('RECORD_MANUAL_REVIEW'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),
      decision:z.enum(['CONTINUE_DRAFT','REQUEST_CHANGES']),reason:z.string().trim().min(1).max(2000)}).strict(),
    z.object({action:z.literal('SAVE_MANUAL_ARTIFACT'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),
      reason:z.string().trim().min(1).max(2000),fields:AuthoringManualArtifactFieldsSchema}).strict(),
    z.object({action:z.literal('REMOVE_MANUAL_ARTIFACT'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),
      reason:z.string().trim().min(1).max(2000)}).strict(),
    z.object({action:z.literal('REGENERATE_MANUAL_QUESTION'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),
      reason:z.string().trim().min(1).max(2000)}).strict(),
    z.object({action:z.literal('REGENERATE_MANUAL_COMPONENT'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),
      component:z.enum(['SCENARIO','REFERENCE','HINTS','RESOURCE','EXPLANATION']),reason:z.string().trim().min(1).max(2000)}).strict(),
    z.object({action:z.literal('REGENERATE_MANUAL_PHASE'),artifactHash:z.string().regex(/^[a-f0-9]{64}$/),
      reason:z.string().trim().min(1).max(2000)}).strict()
  ]).optional()}).strict()};
export const AuthoringManualArtifactAdoptionSchema={body:z.object({expectedRevision:z.number().int().min(1),
  artifactHash:z.string().regex(/^[a-f0-9]{64}$/),requestId:z.string().uuid(),reason:z.string().trim().min(1).max(2000)}).strict()};
export const AuthoringManualPhaseAdoptionSchema={body:z.object({expectedRevision:z.number().int().min(1),
  artifactHash:z.string().regex(/^[a-f0-9]{64}$/),requestId:z.string().uuid(),itemIds:z.array(z.string().min(1).max(64)).min(1).max(5),
  reason:z.string().trim().min(1).max(2000)}).strict().superRefine((body,ctx)=>{
    if(new Set(body.itemIds).size!==body.itemIds.length)ctx.addIssue({code:z.ZodIssueCode.custom,path:['itemIds'],message:'No repitas preguntas en la selección.'});
  })};
export type AuthoringRecoveryAction=NonNullable<z.infer<typeof AuthoringGenerationResumeSchema.body>['recovery']>;

export const AuthoringGenerationSchema={body:z.object({scope:AuthoringGenerationScopeSchema.optional(),instruction:z.string().max(30000).optional(),lockedFields:z.array(z.string().max(120)).max(40).optional(),targetPhaseIndex:z.number().int().min(0).optional(),itemAction:z.enum(['ADD','REPLACE']).optional(),targetItemId:z.string().min(1).max(64).optional(),idempotencyKey:z.string().trim().min(1).max(128).optional(),expectedRevision:z.number().int().min(1).optional()}).strict().superRefine((body,ctx)=>{
  if(body.scope==='ITEM'){
    const action=body.itemAction||'ADD';
    if(body.targetPhaseIndex===undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['targetPhaseIndex'],message:'Una pregunta focal requiere fase de destino.'});
    if(body.expectedRevision===undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['expectedRevision'],message:'Una pregunta focal requiere la revisión actual.'});
    if(action==='REPLACE'&&!body.targetItemId)ctx.addIssue({code:z.ZodIssueCode.custom,path:['targetItemId'],message:'El reemplazo requiere identidad de pregunta.'});
    if(action==='ADD'&&body.targetItemId!==undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['targetItemId'],message:'Una adición no admite identidad de reemplazo.'});
  }else if(body.itemAction!==undefined||body.targetItemId!==undefined){
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['itemAction'],message:'La acción de pregunta solo se admite con scope ITEM.'});
  }
  if(body.scope==='PHASES'&&body.targetPhaseIndex!==undefined&&body.expectedRevision===undefined)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['expectedRevision'],message:'La regeneración focal de fase requiere la revisión actual.'});
  if(body.targetPhaseIndex!==undefined&&!['ITEM','PHASES'].includes(body.scope||'FULL'))
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['targetPhaseIndex'],message:'El destino de fase solo se admite con scope ITEM o PHASES.'});
})};

export const AuthoringQuestionsSchema = {
  query: z.object({
    state: z.string().optional()
  }).strict().optional()
};

export const AuthoringGenerationHistorySchema={query:z.object({
  revision:z.coerce.number().int().min(1).optional(),limit:z.coerce.number().int().min(1).max(50).default(20),cursor:z.string().max(256).optional()
}).strict()};

export const AuthoringCandidateDispositionSchema={body:z.object({
  draftId:z.string().min(1).max(128),expectedRevision:z.number().int().min(1),decision:z.literal('DISCARDED'),
  requestId:z.string().uuid(),requestHash:z.string().regex(/^[a-f0-9]{64}$/)
}).strict()};

const boundedJsonRecord = z.record(z.unknown()).refine(value => {
  try { return JSON.stringify(value).length <= 10_000; } catch { return false; }
}, 'El resumen del taller supera el tamaño permitido.');

const authoringTurnBody = z.object({
  subjectId: z.string().min(1).max(128),
  draftId: z.string().min(1).max(128).optional(),
  expectedRevision: z.number().int().min(1).optional(),
  questionId: z.string().min(1).max(64).optional(),
  message: z.string().trim().min(1).max(1200).optional(),
  action: z.enum(['MESSAGE', 'EXPLAIN', 'EXAMPLE']).optional(),
  requestId: z.string().min(1).max(128).optional(),
  currentDraft: boundedJsonRecord.optional(),
  recentMessages: z.array(z.object({
    role: z.enum(['teacher', 'daniela']),
    content: z.string().max(500)
  }).strict()).max(6).optional(),
  knowledgeSourceIds: z.array(z.string().min(1).max(128)).max(12).optional(),
  // Compatibility with the former /turn payload during the client rollout.
  teacherMessage: z.string().trim().min(1).max(1200).optional(),
  userInput: z.string().trim().min(1).max(1200).optional(),
  state: boundedJsonRecord.optional(),
  creationMode: z.enum(['MANUAL', 'AI', 'DOCUMENT']).optional()
}).strict().superRefine((body, context) => {
  if (!body.message && !body.teacherMessage && !body.userInput) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['message'], message: 'Escribe una consulta.' });
  }
  if (!body.questionId && (body.action === 'EXPLAIN' || body.action === 'EXAMPLE')) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['questionId'], message: 'La acción requiere una pregunta guía.' });
  }
  if (body.expectedRevision !== undefined && !body.draftId) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['draftId'], message: 'expectedRevision requiere draftId.' });
  }
});

export const AuthoringTurnSchema = { body: authoringTurnBody };

const boundedInstructionConfig = z.record(z.unknown()).refine(value => {
  try { return new TextEncoder().encode(JSON.stringify(value)).length <= 70_000; } catch { return false; }
}, 'La configuración del taller supera el tamaño permitido para redactar la instrucción.');

export const AuthoringInstructionComposeSchema = {
  body: z.object({
    subjectId: z.string().min(1).max(128),
    requestId: z.string().trim().min(1).max(128),
    draftId: z.string().min(1).max(128).optional(),
    expectedRevision: z.number().int().min(1).optional(),
    currentInstruction: z.string().max(30_000).optional().default(''),
    currentConfig: boundedInstructionConfig.optional().default({}),
    scope: AuthoringGenerationScopeSchema.default('FULL'),
    lockedFields: z.array(z.enum(['title','rubricCriteria','phases','hintsPolicy'])).max(4).default([]),
    targetPhaseIndex: z.number().int().min(0).optional(),
    itemAction: z.enum(['ADD','REPLACE']).optional(),
    targetItemId: z.string().min(1).max(128).optional(),
    curriculumSelection: z.object({
      competencyIds: z.array(z.string().min(1).max(128)).max(64).default([]),
      conceptIds: z.array(z.string().min(1).max(128)).max(64).default([]),
      learningObjectiveIds: z.array(z.string().min(1).max(128)).max(64).default([]),
      achievementCriterionIds: z.array(z.string().min(1).max(128)).max(64).default([])
    }).strict().default({})
  }).strict().superRefine((body, context) => {
    if (body.expectedRevision !== undefined && !body.draftId) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['draftId'], message: 'expectedRevision requiere draftId.' });
    }
    const hasTarget = body.targetPhaseIndex !== undefined || body.itemAction !== undefined || body.targetItemId !== undefined;
    const focalItem = body.scope === 'ITEM';
    const focalPhase = body.scope === 'PHASES' && body.targetPhaseIndex !== undefined;
    if (focalItem || focalPhase) {
      if (!body.draftId) context.addIssue({ code: z.ZodIssueCode.custom, path: ['draftId'], message: 'La regeneración focal requiere un borrador guardado.' });
      if (body.expectedRevision === undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ['expectedRevision'], message: 'La regeneración focal requiere la revisión exacta del borrador.' });
      if (body.targetPhaseIndex === undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetPhaseIndex'], message: 'Selecciona la fase de destino.' });
    }
    if (focalItem) {
      if (!body.itemAction) context.addIssue({ code: z.ZodIssueCode.custom, path: ['itemAction'], message: 'Selecciona si añadirás o reemplazarás una pregunta.' });
      if (body.itemAction === 'REPLACE' && !body.targetItemId) context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetItemId'], message: 'La sustitución requiere la identidad de la pregunta seleccionada.' });
      if (body.itemAction === 'ADD' && body.targetItemId !== undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetItemId'], message: 'Una pregunta nueva no puede incluir identidad de sustitución.' });
      if (body.lockedFields.includes('phases')) context.addIssue({ code: z.ZodIssueCode.custom, path: ['lockedFields'], message: 'No se pueden bloquear las fases cuando el destino es una pregunta.' });
    } else if (body.itemAction !== undefined || body.targetItemId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['itemAction'], message: 'La acción y la pregunta destino solo se admiten para alcance ITEM.' });
    }
    if (hasTarget && !['ITEM','PHASES'].includes(body.scope)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['targetPhaseIndex'], message: 'El destino de fase requiere alcance ITEM o PHASES.' });
    }
    if (body.scope === 'PHASES' && body.targetPhaseIndex !== undefined && body.lockedFields.includes('phases')) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['lockedFields'], message: 'No se pueden bloquear las fases cuando se regenera una fase.' });
    }
    // Keep the complete request below the API's existing 100 KiB JSON parser limit,
    // including UTF-8 text, curriculum IDs and JSON escaping of newlines/quotes.
    const requestBytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    if (requestBytes > 90_000) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['currentInstruction'],
        message: 'La instrucción y su contexto superan el tamaño admitido por una sola solicitud. Reduce el contexto y conserva el texto antes de volver a redactar.' });
    }
  })
};

export const AuthoringCompileSchema = {
  body: z.object({
    title: z.string().optional(),
    workshopConfig: z.record(z.any()).optional(),
    state: z.record(z.any()).optional(),
    conversation: z.array(z.any()).optional()
  })
};

export const AuthoringPublishSchema = {
  body: z.object({
    workshopId: z.string().optional(),
    title: z.string().optional(),
    workshop: z.record(z.any()).optional(),
    config: z.record(z.any()).optional(),
    changeNote: z.string().optional()
  })
};

export const AuthoringParseDocumentSchema = {
  body: z.object({
    documentBase64: z.string().optional(),
    fileName: z.string().optional(),
    subjectName: z.string().optional(),
    competencies: z.array(z.any()).optional(),
    knowledgeMode: z.string().optional(),
    content: z.string().optional(),
    title: z.string().optional()
  })
};
