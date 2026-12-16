import {createHash} from 'node:crypto';
import {FunctionGraphSchema, graphScene} from '@plataforma/contracts';
import { Router } from 'express';
import {z} from 'zod';
import { AuthoringAgent, PromptCompiler, AUTHORING_QUESTIONS, isAuthoringQuestionComplete, authoringCurriculumPrompt } from '@plataforma/agents';
import type { KnowledgeMode } from '@plataforma/contracts';
import { AuthoringGenerationSchema, AuthoringGenerationResumeSchema, AuthoringGenerationHistorySchema, AuthoringCandidateDispositionSchema, AuthoringManualArtifactAdoptionSchema, AuthoringManualPhaseAdoptionSchema, AuthoringInstructionComposeSchema, AuthoringQuestionsSchema, AuthoringTurnSchema, AuthoringDraftScopeQuerySchema, AuthoringDraftScopeBodySchema } from '@plataforma/contracts';
import { Workshop,ValidationError,graphIssues,graphSuggestion } from '@plataforma/domain';
import {AuthoringDraftService} from '../application/authoring/draft-service.js';
import {AuthoringGenerationService} from '../application/authoring/generation.service.js';
import {AuthoringImportService} from '../application/authoring/import.service.js';
import {CurriculumImportOperationService} from '../application/authoring/curriculum-import-operation.service.js';
import {AuthoringPreviewService} from '../application/authoring/preview.service.js';
import {proposeItemAssessment} from '../application/authoring/item-assessment.service.js';
import {AuthoringConversationService} from '../application/authoring/conversation.service.js';
import {PedagogicalWelcomeService} from '../application/authoring/pedagogical-welcome.service.js';
import {AuthoringInstructionComposerService} from '../application/authoring/instruction-composer.service.js';
import { aiService } from '../services/ai.service.js';
import { AiRuntime } from '../services/ai-runtime.js';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { PgWorkshopRepository } from '../infrastructure/pg/workshop.repo.js';
import { PgAssignmentRepository } from '../infrastructure/pg/assignment.repo.js';
import { PgKnowledgeRepository } from '../infrastructure/pg/knowledge.repo.js';
import { DocumentJobService } from '../application/documents/index.js';
import { LocalDiskBlobStore, decryptBuffer } from '../application/files/index.js';
import { withTenant } from '../db/tenant-context.js';
import path from 'node:path';

export const authoringRouter = Router();
// Tope de transporte UTF-8. El dominio sigue limitando longitud, nodos y profundidad.
const draftJsonLimitBytes = 2 * 1024 * 1024;
const draftService=()=>new AuthoringDraftService(getDbPool());
const draftRevision=z.object({expectedRevision:z.number().int().min(1)}).strict();
const draftLifecycleRequest=z.object({expectedRevision:z.coerce.number().int().min(1),requestId:z.string().trim().min(1).max(128)}).strict();
const curriculumImportStartSchema=z.object({subjectId:z.string().trim().min(1).max(64),fileId:z.string().trim().min(1).max(64),requestId:z.string().trim().min(1).max(128),offeringId:z.string().trim().min(1).max(80).optional(),offeringMode:z.enum(['LEGACY','PREPARING','ACTIVE'])}).strict();
function draftHandler(work:(req:any,res:any)=>Promise<void>) {
  return async(req:any,res:any,next:any)=>{try{await work(req,res);}catch(error:any){
    if(error instanceof ValidationError||error.status===422) {res.status(422).json({error:error.message,code:error.code||'DRAFT_VALIDATION_FAILED',issues:error.issues||[{path:'config',message:error.message}]});return;}
    next(error);
  }};
}

defineRoute(authoringRouter,{
  method:'post',path:'/curriculum-imports',fullPath:'/api/v1/authoring/curriculum-imports',
  summary:'Iniciar importación curricular durable y recuperar su avance',permission:'workshop:create',
  schema:{body:curriculumImportStartSchema},
  handler:async(req,res,next)=>{try{res.status(202).json({success:true,...await new CurriculumImportOperationService(getDbPool()).start(req.principal!,req.body)});}catch(error){next(error);}}
});
defineRoute(authoringRouter,{
  method:'get',path:'/curriculum-imports/:id',fullPath:'/api/v1/authoring/curriculum-imports/:id',
  summary:'Consultar el estado y resultado de una importación curricular',permission:'workshop:create',
  schema:{params:z.object({id:z.string().trim().min(1).max(64)})},
  handler:async(req,res,next)=>{try{res.json({success:true,...await new CurriculumImportOperationService(getDbPool()).get(req.principal!,req.params.id)});}catch(error){next(error);}}
});
defineRoute(authoringRouter,{
  method:'post',path:'/curriculum-imports/:id/retry',fullPath:'/api/v1/authoring/curriculum-imports/:id/retry',
  summary:'Reanudar una importación curricular que conservó su progreso',permission:'workshop:create',
  schema:{params:z.object({id:z.string().trim().min(1).max(64)})},
  handler:async(req,res,next)=>{try{res.status(202).json({success:true,...await new CurriculumImportOperationService(getDbPool()).retry(req.principal!,req.params.id)});}catch(error){next(error);}}
});
defineRoute(authoringRouter,{method:'put',path:'/drafts/:id',fullPath:'/api/v1/authoring/drafts/:id',permission:'workshop:create',summary:'Editar revisión de borrador e invalidar aprobación',
  jsonLimitBytes: draftJsonLimitBytes,
  schema:{body:AuthoringDraftScopeBodySchema},
  handler:draftHandler(async(req,res)=>{res.json({success:true,draft:await draftService().update(req.principal,req.params.id,req.body)});})});
defineRoute(authoringRouter,{method:'get',path:'/drafts/:id/publication-readiness',fullPath:'/api/v1/authoring/drafts/:id/publication-readiness',permission:'workshop:create',summary:'Consultar el estado de preparación del borrador sin llamadas a IA',
  handler:draftHandler(async(req,res)=>{res.json({success:true,readiness:await draftService().publicationReadiness(req.principal!,req.params.id)});})});
defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/prepare-publication',fullPath:'/api/v1/authoring/drafts/:id/prepare-publication',permission:'workshop:create',summary:'Preparar determinísticamente un borrador para aprobación y publicación',schema:{body:draftRevision},
  handler:draftHandler(async(req,res)=>{res.json({success:true,draft:await draftService().prepareForPublication(req.principal!,req.params.id,req.body.expectedRevision)});})});
defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/review',fullPath:'/api/v1/authoring/drafts/:id/review',permission:'workshop:create',summary:'Validar y congelar contenido para revisión',schema:{body:draftRevision.extend({method:z.enum(['AI','TEACHER']).optional(),teacherConfirmed:z.literal(true).optional()})},
  handler:draftHandler(async(req,res)=>{
    if(req.body.method==='TEACHER'&&req.body.teacherConfirmed!==true)throw Object.assign(new Error('Confirma la revisión docente del contenido completo.'),{status:422,code:'TEACHER_REVIEW_CONFIRMATION_REQUIRED'});
    res.json({success:true,draft:await draftService().review(req.principal,req.params.id,req.body.expectedRevision,req.body.method||'AI')});
  })});
defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/approve',fullPath:'/api/v1/authoring/drafts/:id/approve',permission:'workshop:publish',summary:'Aprobar exactamente la revisión mostrada',
  schema:{body:draftRevision.extend({contentHash:z.string().regex(/^[a-f0-9]{64}$/)})},handler:draftHandler(async(req,res)=>{
    res.json({success:true,draft:await draftService().approve(req.principal,req.params.id,req.body.expectedRevision,req.body.contentHash)});
  })});
defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/publish',fullPath:'/api/v1/authoring/drafts/:id/publish',permission:'workshop:publish',summary:'Publicar revisión aprobada idempotentemente',schema:{body:draftRevision},
  handler:draftHandler(async(req,res)=>{res.json({success:true,...await draftService().publish(req.principal,req.params.id,req.body.expectedRevision)});})});
defineRoute(authoringRouter,{method:'delete',path:'/drafts/:id',fullPath:'/api/v1/authoring/drafts/:id',permission:'workshop:create',summary:'Retirar un borrador y conservarlo para restauración',
  schema:{query:draftLifecycleRequest},handler:draftHandler(async(req,res)=>{
    res.json({success:true,...await draftService().delete(req.principal!,req.params.id,req.query.expectedRevision,req.query.requestId)});
  })});
defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/restore',fullPath:'/api/v1/authoring/drafts/:id/restore',permission:'workshop:create',summary:'Restaurar un borrador retirado',
  schema:{body:draftLifecycleRequest},handler:draftHandler(async(req,res)=>{
    res.json({success:true,...await draftService().restore(req.principal!,req.params.id,req.body.expectedRevision,req.body.requestId)});
  })});
defineRoute(authoringRouter,{method:'post',path:'/workshops/:id/drafts',fullPath:'/api/v1/authoring/workshops/:id/drafts',permission:'workshop:create',summary:'Abrir borrador independiente para nueva versión del taller',
  schema:{body:z.object({versionNumber:z.number().int().min(1).optional(),resumeExisting:z.boolean().optional()}).strict().optional()},handler:draftHandler(async(req,res)=>{
    const draft=await draftService().fromPublished(req.principal,req.params.id,req.body?.versionNumber,req.body?.resumeExisting);res.status(201).json({success:true,draftId:draft.id,draft});
  })});

const generationService = () => new AuthoringGenerationService(getDbPool());
const conversationService = () => new AuthoringConversationService(getDbPool());
const pedagogicalWelcomeService=()=>new PedagogicalWelcomeService(getDbPool());
const instructionComposerService=()=>new AuthoringInstructionComposerService(getDbPool());

defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/pedagogical-welcome',fullPath:'/api/v1/authoring/drafts/:id/pedagogical-welcome',permission:'workshop:create',
  summary:'Generar y versionar una bienvenida pedagógica usando reglas de puntuación verificadas',
  schema:{body:z.object({expectedRevision:z.number().int().min(1),requestId:z.string().trim().min(1).max(128)}).strict()},
  handler:draftHandler(async(req,res)=>res.json(await pedagogicalWelcomeService().generate(req.principal!,req.params.id,req.body)))});
defineRoute(authoringRouter,{method:'post',path:'/drafts/:id/pedagogical-welcome/manual',fullPath:'/api/v1/authoring/drafts/:id/pedagogical-welcome/manual',permission:'workshop:create',
  summary:'Guardar apertura docente y componer las reglas públicas verificadas',
  schema:{body:z.object({expectedRevision:z.number().int().min(1),opening:z.string().trim().min(12).max(320)}).strict()},
  handler:draftHandler(async(req,res)=>res.json(await pedagogicalWelcomeService().saveManual(req.principal!,req.params.id,req.body)))});

defineRoute(authoringRouter, {
  method:'get',path:'/drafts/:id/generation/latest',fullPath:'/api/v1/authoring/drafts/:id/generation/latest',permission:'workshop:create',
  summary:'Recuperar la última generación pendiente o lista para revisar en la revisión vigente del borrador',
  handler:draftHandler(async(req,res)=>res.json({success:true,operation:await generationService().getLatestRecoverableOperation(req.principal!,req.params.id)}))
});

defineRoute(authoringRouter,{
  method:'get',path:'/drafts/:id/generation/history',fullPath:'/api/v1/authoring/drafts/:id/generation/history',permission:'workshop:create',
  summary:'Listar de forma paginada las operaciones de generación por borrador y revisión, incluidas las fallidas y canceladas',
  schema:AuthoringGenerationHistorySchema,
  handler:draftHandler(async(req,res)=>res.json({success:true,...await generationService().getGenerationHistory(req.principal!,req.params.id,req.query)}))
});

defineRoute(authoringRouter,{
  method:'post',path:'/drafts/:id/generation/:operationId/incorporate-recovered-question',
  fullPath:'/api/v1/authoring/drafts/:id/generation/:operationId/incorporate-recovered-question',permission:'workshop:create',
  summary:'Incorporar explícitamente una pregunta recuperada a un borrador sin validarla ni publicarla',schema:AuthoringManualArtifactAdoptionSchema,
  handler:draftHandler(async(req,res)=>res.json({success:true,...await draftService().incorporateRecoveredQuestion(req.principal!,req.params.id,req.params.operationId,req.body)}))
});

defineRoute(authoringRouter,{
  method:'post',path:'/drafts/:id/generation/:operationId/incorporate-recovered-phase-questions',
  fullPath:'/api/v1/authoring/drafts/:id/generation/:operationId/incorporate-recovered-phase-questions',permission:'workshop:create',
  summary:'Incorporar una selección explícita de preguntas con recibo individual recuperable, sin validarlas ni publicarlas',
  schema:AuthoringManualPhaseAdoptionSchema,
  handler:draftHandler(async(req,res)=>res.json({success:true,...await draftService().incorporateRecoveredPhaseQuestions(req.principal!,req.params.id,req.params.operationId,req.body)}))
});

defineRoute(authoringRouter,{
  method:'post',path:'/drafts/:id/generation/:operationId/incorporate-recovered-design',
  fullPath:'/api/v1/authoring/drafts/:id/generation/:operationId/incorporate-recovered-design',permission:'workshop:create',
  summary:'Incorporar explícitamente un diseño firmado como estructura editable sin validarlo ni publicarlo',schema:AuthoringManualArtifactAdoptionSchema,
  handler:draftHandler(async(req,res)=>res.json({success:true,...await draftService().incorporateRecoveredDesign(req.principal!,req.params.id,req.params.operationId,req.body)}))
});

defineRoute(authoringRouter, {
  method:'post',path:'/drafts/:id/generation/:operationId/resume',fullPath:'/api/v1/authoring/drafts/:id/generation/:operationId/resume',permission:'workshop:create',
  summary:'Reanudar una operación fallida usando solo etapas compatibles y checkpoints íntegros',
  schema:AuthoringGenerationResumeSchema,
  handler:draftHandler(async(req,res)=>{
    const operation=await generationService().resumeFailedOperation(req.principal!,req.params.id,req.params.operationId,req.body.expectedRevision,req.body.recovery);
    res.status(operation.status==='PENDING'?202:200).json({success:true,operation});
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/previews/:id/adopt-assessment-revision',
  fullPath: '/api/v1/authoring/previews/:id/adopt-assessment-revision',
  permission: 'workshop:create',
  summary: 'Actualizar las reglas de una vista previa conservando respuestas, ayudas y puntajes existentes',
  handler: draftHandler(async (req, res) => {
    const preview = await previewService().adoptAssessmentRevision(req.principal!, req.params.id);
    res.status(200).json({ success: true, preview });
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/drafts/:id/generate',
  fullPath: '/api/v1/authoring/drafts/:id/generate',
  permission: 'workshop:create',
  summary: 'Generar o regenerar propuesta selectiva de taller con cuota del gateway e idempotencia',
  schema:AuthoringGenerationSchema,
  handler: draftHandler(async (req, res) => {
    const operation = await generationService().generate(req.principal!, req.params.id, { ...(req.body || {}), deferExecution:true });
    res.status(operation.status==='PENDING'?202:200).json({ success: true, operation });
  })
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/operations/:id',
  fullPath: '/api/v1/authoring/operations/:id',
  permission: 'workshop:create',
  summary: 'Consultar estado de operación de autoría y candidato generado',
  handler: draftHandler(async (req, res) => {
    const operation = await generationService().getOperation(req.principal!, req.params.id);
    res.json({ success: true, operation });
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/operations/:id/apply',
  fullPath: '/api/v1/authoring/operations/:id/apply',
  permission: 'workshop:create',
  summary: 'Aplicar candidato generado al borrador verificando revisión base',
  schema: {
    body: z.object({
      draftId: z.string().min(1),
      expectedRevision: z.number().int().min(1),
      acceptDependencyImpact:z.boolean().optional(),
      selectedFields:z.array(z.string().min(1)).min(1).max(30).optional(),
      selectedQuestionIds:z.array(z.string().min(1)).min(1).max(100).optional(),
      teacherEdits:z.object({
        title:z.string().trim().min(1).max(500).optional(),
        objective:z.string().trim().min(1).max(8000).optional(),
        questions:z.array(z.object({id:z.string().min(1).max(128),text:z.string().trim().min(1).max(8000)}).strict()).min(1).max(100).optional()
      }).strict().optional(),
      selectedHints:z.array(z.object({questionId:z.string().min(1).max(128),index:z.number().int().min(0).max(2)}).strict()).min(1).max(300).optional()
    }).strict()
  },
  handler: draftHandler(async (req, res) => {
    const service=generationService();
    const draft = await service.applyCandidate(
      req.principal!,
      req.body.draftId,
      req.params.id,
      req.body.expectedRevision,
      req.body.acceptDependencyImpact===true,
      req.body.selectedFields,
      req.body.selectedQuestionIds,
      req.body.selectedHints,
      req.body.teacherEdits
    );
    let applicationReceipt;
    try{applicationReceipt=(await service.getOperation(req.principal!,req.params.id)).applicationReceipt;}catch{/* The committed draft response remains usable; the client can query the receipt route separately. */}
    res.json({ success: true, draft,...(applicationReceipt?{applicationReceipt}:{}) });
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/operations/:id/disposition',
  fullPath: '/api/v1/authoring/operations/:id/disposition',
  permission: 'workshop:create',
  summary: 'Registrar el descarte durable de un candidato completado sin modificar el borrador',
  schema: AuthoringCandidateDispositionSchema,
  handler: draftHandler(async (req, res) => {
    const {draftId,decision,expectedRevision,requestId,requestHash}=req.body;
    res.json({success:true,...await generationService().discardCandidate(req.principal!,draftId,req.params.id,{expectedRevision,decision,requestId,requestHash})});
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/operations/:id/cancel',
  fullPath: '/api/v1/authoring/operations/:id/cancel',
  permission: 'workshop:create',
  summary: 'Cancelar operación de generación en curso',
  handler: draftHandler(async (req, res) => {
    const result = await generationService().cancelOperation(req.principal!, req.params.id);
    res.json(result);
  })
});

const previewService = () => new AuthoringPreviewService(getDbPool());
defineRoute(authoringRouter,{
  method:'get',path:'/drafts/:id/preview',fullPath:'/api/v1/authoring/drafts/:id/preview',permission:'workshop:create',
  summary:'Reanudar la última prueba del docente conservando respuestas y ayudas',
  handler:draftHandler(async(req,res)=>res.json({success:true,preview:await previewService().resume(req.principal!,req.params.id)}))
});
defineRoute(authoringRouter,{
 method:'post',path:'/drafts/:id/item-assessment',fullPath:'/api/v1/authoring/drafts/:id/item-assessment',permission:'workshop:create',summary:'Proponer requisitos locales de una pregunta para revisión docente',
 handler:draftHandler(async(req,res)=>{
  const draft=await new AuthoringDraftService(getDbPool()).get(req.principal!,req.params.id);
  if(draft.revision!==req.body?.expectedRevision)throw Object.assign(new Error('Guarda o recarga la revisión actual antes de generar requisitos.'),{status:409,code:'DRAFT_REVISION_CONFLICT'});
  const item=draft.config.phases?.flatMap((p:any)=>p.items||[]).find((i:any)=>i.id===req.body?.itemId);
  if(!item)throw Object.assign(new Error('Pregunta no encontrada.'),{status:404});
  const proposal=await proposeItemAssessment(req.principal!,item,draft.config,`assessment_${draft.id}`);
  res.json({success:true,assessmentSpec:proposal.spec,draftRevision:draft.revision});
 })
});
defineRoute(authoringRouter, {
  method:'get',path:'/drafts/:id/preview-diagnostics',fullPath:'/api/v1/authoring/drafts/:id/preview-diagnostics',permission:'workshop:create',
  summary:'Diagnóstico docente privado de vistas previas recientes',
  handler:draftHandler(async(req,res)=>res.json({success:true,diagnostics:await previewService().diagnostics(req.principal!,req.params.id)}))
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/drafts/:id/preview',
  fullPath: '/api/v1/authoring/drafts/:id/preview',
  permission: 'workshop:create',
  summary: 'Iniciar vista previa aislada de borrador con motor real QUESTION_HELP_V1 (CT14)',
  handler: draftHandler(async (req, res) => {
    const preview = await previewService().startPreview(req.principal!, req.params.id, req.body?.expectedRevision);
    res.status(200).json({ success: true, preview });
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/previews/:id/turn',
  fullPath: '/api/v1/authoring/previews/:id/turn',
  permission: 'workshop:create',
  summary: 'Ejecutar turno de vista previa aislada usando verificador y ciclo real de ayudas (CT14)',
  handler: draftHandler(async (req, res) => {
    const turnResult = await previewService().executeTurn(req.principal!, req.params.id, req.body || {});
    res.status(200).json(turnResult);
  })
});

function getWorkshopRepo(): PgWorkshopRepository {
  return new PgWorkshopRepository(getDbPool());
}

function convertDocxXmlToMarkdown(xml: string, fileName: string): string {
  const cleanTitle = fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
  const lines: string[] = [`# ${cleanTitle}`, ''];

  const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let pMatch: RegExpExecArray | null;

  while ((pMatch = pRegex.exec(xml)) !== null) {
    const pContent = pMatch[1];
    const isH1 = /<w:pStyle\b[^>]*w:val="(?:Heading1|Title|T[ií]tulo1)"/i.test(pContent);
    const isH2 = /<w:pStyle\b[^>]*w:val="(?:Heading2|Subtitle|Subt[ií]tulo|T[ií]tulo2)"/i.test(pContent);
    const isH3 = /<w:pStyle\b[^>]*w:val="(?:Heading3|T[ií]tulo3)"/i.test(pContent);
    const isList = /<w:numPr\b/i.test(pContent);

    const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
    let tMatch: RegExpExecArray | null;
    let text = '';
    while ((tMatch = tRegex.exec(pContent)) !== null) {
      text += tMatch[1];
    }
    text = text.trim();
    if (!text) continue;

    if (isH1) lines.push(`## ${text}`, '');
    else if (isH2) lines.push(`### ${text}`, '');
    else if (isH3) lines.push(`#### ${text}`, '');
    else if (isList) lines.push(`- ${text}`);
    else lines.push(text, '');
  }

  const tblRegex = /<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g;
  let tblMatch: RegExpExecArray | null;
  while ((tblMatch = tblRegex.exec(xml)) !== null) {
    const tblContent = tblMatch[1];
    const trRegex = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
    let trMatch: RegExpExecArray | null;
    let rowIdx = 0;
    while ((trMatch = trRegex.exec(tblContent)) !== null) {
      const tcRegex = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
      let tcMatch: RegExpExecArray | null;
      const cells: string[] = [];
      while ((tcMatch = tcRegex.exec(trMatch[1])) !== null) {
        const tMatchInside = tcMatch[1].match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || [];
        const cellText = tMatchInside.map((t) => t.replace(/<\/?w:t\b[^>]*>/g, '')).join(' ').trim();
        cells.push(cellText || '—');
      }
      if (cells.length > 0) {
        lines.push(`| ${cells.join(' | ')} |`);
        if (rowIdx === 0) {
          lines.push(`| ${cells.map(() => '---').join(' | ')} |`);
        }
        rowIdx++;
      }
    }
    lines.push('');
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function formatTextAsMarkdown(text: string, title: string): string {
  if (/(^|\n)#{1,4}\s+/m.test(text)) return text.trim();
  const lines = text.split(/\r?\n/);
  const cleanTitle = title.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
  const out: string[] = [`# ${cleanTitle}`, ''];
  for (const l of lines) {
    const trimmed = l.trim();
    if (!trimmed) continue;
    if (/^(?:cap[ií]tulo|unidad|m[oó]dulo|tema|secci[oó]n|\d+\.)\s+/i.test(trimmed)) {
      out.push(`## ${trimmed}`, '');
    } else if (/^[\*\-•]\s+/.test(trimmed)) {
      out.push(`- ${trimmed.replace(/^[\*\-•]\s+/, '')}`);
    } else {
      out.push(trimmed, '');
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

defineRoute(authoringRouter, {
  method: 'get',
  path: '/questions',
  fullPath: '/api/v1/authoring/questions',
  summary: 'Preguntas guía para el diseño de talleres',
  permission: 'authoring:read',
  schema: AuthoringQuestionsSchema,
  handler: (_req, res) => {
    res.json({ questions: AUTHORING_QUESTIONS });
  }
});

// No writes. Bound previews verify the same teacher, draft revision and current unsaved inputs.
const graphContext=z.object({id:z.string().max(180).optional(),question:z.string().max(8000),scenario:z.string().max(8000).optional(),expectedSolution:z.string().max(12000).optional()}).strict();
defineRoute(authoringRouter, {
  method:'post',path:'/visual-preview',fullPath:'/api/v1/authoring/visual-preview',
  summary:'Previsualizar gráfica cartesiana sin guardar',permission:'workshop:create',
  schema:{body:z.object({graph:FunctionGraphSchema.optional(),items:z.array(graphContext).min(1).max(40).optional(),
    usage:z.enum(['SCAFFOLD','REQUIRED_INPUT']).optional(),title:z.string().max(500).optional(),content:z.string().max(8000).optional(),
    draftId:z.string().max(160).optional(),revision:z.number().int().optional()}).strict()},
  handler:draftHandler(async(req,res)=>{
    const {graph,items=[],draftId,revision}=req.body;
    if(draftId){
      const draft=await new AuthoringDraftService(getDbPool()).get(req.principal!,draftId);
      if(draft.revision!==revision)throw Object.assign(new Error('La revisión cambió. Vuelve a abrir el borrador.'),{status:409,code:'DRAFT_REVISION_CONFLICT'});
    }
    const suggestion=items.length===1?graphSuggestion(items[0]):undefined;
    if(!graph)return res.json({success:true,suggestion});
    const issues=items.flatMap((item:any)=>graphIssues(item,graph,req.body).map(issue=>({...issue,itemId:item.id})));
    const sourceHash=createHash('sha256').update('function-graph-2').update(JSON.stringify(req.body)).digest('hex');
    res.json({success:true,revision,sourceHash,suggestion,issues,...(!issues.length?{scene:graphScene(graph)}:{})});
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/turn',
  fullPath: '/api/v1/authoring/turn',
  summary: 'Turno de conversación con el agente de autoría',
  permission: 'workshop:create',
  schema: AuthoringTurnSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId;
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const teacherId = req.principal?.userId || (req as any).userId;
      if (!teacherId) {
        res.status(401).json({ error: 'Usuario no autenticado' });
        return;
      }
      const body = req.body;
      const legacyPayload = !body.questionId;
      const result = await conversationService().assist(req.principal!, {
        subjectId: body.subjectId,
        // The compatibility payload predates question IDs; treat it as a query
        // about the title field and never create or update its legacy draftId.
        questionId: body.questionId || 'title',
        message: body.message || body.teacherMessage || body.userInput,
        action: body.action || 'MESSAGE',
        requestId: body.requestId || req.get('x-request-id') || undefined,
        ...(legacyPayload ? {} : { draftId: body.draftId, expectedRevision: body.expectedRevision }),
        currentDraft: body.currentDraft || body.state || {},
        recentMessages: body.recentMessages || [],
        knowledgeSourceIds: body.knowledgeSourceIds || []
      });
      res.json({ ...result, compatibilityPayload: legacyPayload });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(authoringRouter, {
  method: 'post', path: '/compose-instruction', fullPath: '/api/v1/authoring/compose-instruction',
  summary: 'Redactar y conservar una instrucción pedagógica con la selección curricular del docente',
  permission: 'workshop:create', schema: AuthoringInstructionComposeSchema,
  handler: async (req, res, next) => {
    try {
      if (!req.principal?.tenantId || !req.principal?.userId) {
        res.status(401).json({ error: 'Usuario no autenticado' }); return;
      }
      const result = await instructionComposerService().compose(req.principal, req.body);
      res.json(result);
    } catch (error) { next(error); }
  }
});

defineRoute(authoringRouter, {
  method: 'get', path: '/instruction-responses/:id', fullPath: '/api/v1/authoring/instruction-responses/:id',
  summary: 'Recuperar una respuesta de composición propia del docente', permission: 'workshop:create',
  handler: async (req, res, next) => {
    try {
      if (!req.principal?.tenantId || !req.principal?.userId) {
        res.status(401).json({ error: 'Usuario no autenticado' }); return;
      }
      const result = await instructionComposerService().get(req.principal, req.params.id);
      if (!result) { res.status(404).json({ error: 'La respuesta guardada no existe o no pertenece al docente.' }); return; }
      res.json(result);
    } catch (error) { next(error); }
  }
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/workshops',
  fullPath: '/api/v1/authoring/workshops',
  summary: 'Listar talleres institucionales o por materia',
  permission: 'authoring:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId;
      const subjectId = req.query.subjectId as string | undefined;
      const repo = getWorkshopRepo();
      const workshops = await repo.listByTenant(tenantId, subjectId);
      res.json({
        success: true,
        workshops: workshops.map((w) => ({
          id: w.id,
          tenantId: w.tenantId,
          subjectId: w.subjectId,
          title: w.title,
          status: w.status,
          publishedVersionNumber: w.publishedVersionNumber,
          config: w.config
        }))
      });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/workshops/:id',
  fullPath: '/api/v1/authoring/workshops/:id',
  summary: 'Consultar detalle completo de un taller publicado',
  permission: 'authoring:read',
  handler: async (req, res, next) => {
    try {
      const principal=req.principal!;
      const pool=getDbPool();
      const workshop=await new PgWorkshopRepository(pool).findById(principal.tenantId,req.params.id);
      if(!workshop){res.status(404).json({success:false,code:'NOT_FOUND',error:'Taller no encontrado.'});return;}
      const assignments=await new PgAssignmentRepository(pool).listByWorkshop(principal.tenantId,workshop.id);
      const related=await withTenant(pool,principal.tenantId,async client=>{
        const subject=(await client.query('SELECT id,name,grade_level,tutor_config FROM subjects WHERE tenant_id=$1 AND id=$2',[principal.tenantId,workshop.subjectId])).rows[0];
        const sectionIds=[...new Set(assignments.map(row=>row.sectionId))];
        const sections=sectionIds.length?(await client.query(`SELECT id,subject_id,teacher_id,group_name,schedule
          FROM class_sections WHERE tenant_id=$1 AND id=ANY($2::varchar[])`,[principal.tenantId,sectionIds])).rows:[];
        const versions=(await client.query(`SELECT v.version_number,count(ls.id)::int AS sessions_count,
          count(ls.id) FILTER (WHERE ls.status='COMPLETED')::int AS completed_sessions_count
          FROM workshop_versions v
          LEFT JOIN workshop_assignments a ON a.tenant_id=$1 AND a.workshop_id=v.workshop_id
          LEFT JOIN learning_sessions ls ON ls.tenant_id=$1 AND ls.assignment_id=a.id AND ls.workshop_version_number=v.version_number
          WHERE v.workshop_id=$2 GROUP BY v.version_number ORDER BY v.version_number`,[principal.tenantId,workshop.id])).rows;
        const authorIds=[...new Set(workshop.versions.map(row=>row.createdById))];
        const authors=authorIds.length?(await client.query('SELECT id,name FROM users WHERE tenant_id=$1 AND id=ANY($2::varchar[])',[principal.tenantId,authorIds])).rows:[];
        const totals=(await client.query(`SELECT count(ls.id)::int AS count,
          count(ls.id) FILTER (WHERE ls.status='COMPLETED')::int AS completed_count FROM learning_sessions ls
          JOIN workshop_assignments a ON a.tenant_id=ls.tenant_id AND a.id=ls.assignment_id
          WHERE ls.tenant_id=$1 AND a.workshop_id=$2`,[principal.tenantId,workshop.id])).rows[0];
        return {subject,sections,versionCounts:versions,authors,totalSessions:Number(totals?.count||0),completedSessions:Number(totals?.completed_count||0)};
      });
      if(!related.subject){res.status(404).json({success:false,code:'ACADEMIC_CONTEXT_NOT_FOUND',error:'La asignatura de este taller ya no está disponible.'});return;}
      const sessionCounts=new Map(related.versionCounts.map(row=>[Number(row.version_number),Number(row.sessions_count)]));
      const sectionRows=related.sections.map(row=>{const schedule=typeof row.schedule==='string'?JSON.parse(row.schedule||'{}'):row.schedule||{};return {
        id:row.id,subjectId:row.subject_id,teacherId:row.teacher_id,group:row.group_name,
        days:Array.isArray(schedule.days)?schedule.days.join(', '):schedule.days||'',start:schedule.start||'',end:schedule.end||'',room:schedule.room||''
      }});
      res.json({success:true,workshop:{id:workshop.id,tenantId:workshop.tenantId,subjectId:workshop.subjectId,title:workshop.title,
        status:workshop.status,publishedVersionNumber:workshop.publishedVersionNumber,config:workshop.config,sessionCount:related.totalSessions,completedSessionCount:related.completedSessions,
        versions:workshop.versions.map(version=>({version:version.versionNumber,at:version.createdAt,note:version.changeNote,
          config:version.config,prompt:version.tutorPromptSpec,evaluatorPrompt:version.evaluatorPromptSpec,
          by:related.authors.find(row=>row.id===version.createdById)?.name||version.createdById,
          sessionsCount:sessionCounts.get(version.versionNumber)||0,
          completedSessionsCount:Number(related.versionCounts.find(row=>Number(row.version_number)===version.versionNumber)?.completed_sessions_count||0)}))},
        subject:{id:related.subject.id,name:related.subject.name,gradeLevel:related.subject.grade_level,tutorConfig:related.subject.tutor_config||{}},
        sections:sectionRows,
        assignments:assignments.map(row=>({id:row.id,workshopId:row.workshopId,sectionId:row.sectionId,publishedVersionNumber:row.publishedVersionNumber,
          weight:row.weight,type:row.isGraded?'Calificable':'Formativo',isGraded:row.isGraded,evalMode:row.evalMode,minConfidence:row.minConfidence,
          due:row.dueDate,status:({PUBLISHED:'Publicado',DRAFT:'Borrador',ARCHIVED:'Archivado'} as Record<string,string>)[row.status]||row.status}))});
    } catch(err){next(err);}
  }
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/library',
  fullPath: '/api/v1/authoring/library',
  summary: 'Listar talleres y borradores autorizados para la biblioteca docente',
  permission: 'authoring:read',
  schema:{query:AuthoringDraftScopeQuerySchema},
  handler: async (req,res,next) => {
    try {
      const tenantId=req.principal?.tenantId||(req as any).tenantId;
      const subjectId=typeof req.query.subjectId==='string'?req.query.subjectId:undefined;
      const offeringId=typeof req.query.offeringId==='string'?req.query.offeringId.trim()||undefined:undefined;
      const drafts=await draftService().list(req.principal!,{includeDeleted:true,subjectId,offeringId});
      let workshops=await new PgWorkshopRepository(getDbPool()).listByTenant(tenantId,subjectId);
      if(offeringId){
        const scopedIds=await withTenant(getDbPool(),tenantId,client=>client.query(
          'SELECT id FROM workshops WHERE tenant_id=$1 AND offering_id=$2 AND ($3::varchar IS NULL OR subject_id=$3)',[tenantId,offeringId,subjectId||null]));
        const ids=new Set(scopedIds.rows.map(row=>row.id));
        workshops=workshops.filter(workshop=>ids.has(workshop.id));
      }
      res.json({success:true,
        workshops:workshops.map(w=>({id:w.id,tenantId:w.tenantId,subjectId:w.subjectId,title:w.title,status:w.status,
          publishedVersionNumber:w.publishedVersionNumber,config:w.config})),
        drafts:drafts.filter(d=>d.status!=='DELETED'),
        deletedDrafts:drafts.filter(d=>d.status==='DELETED')});
    } catch(error) { next(error); }
  }
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/drafts',
  fullPath: '/api/v1/authoring/drafts',
  summary: 'Listar borradores del docente autenticado',
  permission: 'authoring:read',
  schema:{query:AuthoringDraftScopeQuerySchema},
  handler: async (req, res, next) => {
    try {
      const subjectId=typeof req.query.subjectId==='string'?req.query.subjectId.trim()||undefined:undefined;
      const offeringId=typeof req.query.offeringId==='string'?req.query.offeringId.trim()||undefined:undefined;
      const drafts = await draftService().list(req.principal!,{subjectId,offeringId});
      res.json({ success: true, drafts });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/drafts',
  fullPath: '/api/v1/authoring/drafts',
  summary: 'Guardar borrador de taller',
  permission: 'workshop:create',
  jsonLimitBytes: draftJsonLimitBytes,
  schema:{body:AuthoringDraftScopeBodySchema},
  handler: draftHandler(async(req,res)=>{
    const draft=req.body.id?await draftService().update(req.principal,req.body.id,req.body):await draftService().create(req.principal,req.body);
    res.status(req.body.id?200:201).json({success:true,draftId:draft.id,draft});
  })
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/simulate',
  fullPath: '/api/v1/authoring/simulate',
  summary: 'Simulador socrático de docente en modo sandbox sin persistencia',
  permission: 'workshop:create',
  handler: async (req, res, next) => {
    try {
      const { config, studentMessage, history = [], mode = 'SANDBOX' } = req.body;
      if (!config) {
        res.status(400).json({ error: 'config es obligatorio' });
        return;
      }
      const reply = `[SANDBOX] Analizando tu respuesta: "${studentMessage}". ¿Qué paso te permite comprobar este resultado?`;
      const proposal = (studentMessage && studentMessage.length > 10) ? { level: 2, rationale: 'Respuesta coherente en simulador' } : null;
      res.json({
        success: true,
        mode: 'SANDBOX',
        reply,
        proposal,
        at: Date.now()
      });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/drafts/:id/sources',
  fullPath: '/api/v1/authoring/drafts/:id/sources',
  summary: 'Listar documentos referenciados explícitamente por un borrador de taller',
  permission: 'authoring:read',
  handler: async (req, res, next) => {
    try {
      const result = await draftService().listSources(req.principal!, req.params.id);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(authoringRouter, {
  method: 'get',
  path: '/drafts/:id',
  fullPath: '/api/v1/authoring/drafts/:id',
  summary: 'Obtener un borrador por ID',
  permission: 'authoring:read',
  handler: async (req, res, next) => {
    try {
      const draft = await draftService().get(req.principal!, req.params.id);
      const progressState={...draft.config,title:draft.title,publication:draft.publication};
      const pendingQuestionIds=AUTHORING_QUESTIONS.filter(question=>!isAuthoringQuestionComplete(question,progressState)).map(question=>question.id);
      res.json({ success: true, draft:{...draft,progress:{pendingQuestionIds,nextQuestionId:pendingQuestionIds[0]||null}} });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/compile',
  fullPath: '/api/v1/authoring/compile',
  summary: 'Compilar configuración y especificación de prompts',
  permission: 'workshop:create',
  handler: (_req, res) => {
    const { title = 'Taller Adaptativo', workshopConfig } = _req.body;
    if (!workshopConfig) {
      res.status(400).json({ error: 'workshopConfig es requerido' });
      return;
    }

    const tutorPromptSpec = PromptCompiler.compileTutorPrompt(title, workshopConfig);
    const evaluatorPromptSpec = PromptCompiler.compileEvaluatorPrompt(title, workshopConfig);

    res.json({
      success: true,
      tutorPromptSpec,
      evaluatorPromptSpec
    });
  }
});

defineRoute(authoringRouter, {
  method: 'post',
  path: '/publish',
  fullPath: '/api/v1/authoring/publish',
  permission: 'workshop:publish',
  summary: 'Compatibilidad de publicación; exige un borrador persistido y la aprobación de su revisión exacta',
  handler: draftHandler(async (req, res) => {
    const { draftId, expectedRevision } = req.body || {};
    if (typeof draftId !== 'string' || !Number.isInteger(expectedRevision)) {
      res.status(409).json({
        error: 'Publica desde un borrador revisado y aprobado por el docente.',
        code: 'DRAFT_APPROVAL_REQUIRED'
      });
      return;
    }
    res.json({ success: true, ...await draftService().publish(req.principal!, draftId, expectedRevision) });
  })
});

/**
 * MEJ-01 / T094: Ingesta segura aislada de PDF / DOCX / TXT / MD y generación automatizada
 */
defineRoute(authoringRouter, {
  method: 'post',
  path: '/parse-document',
  fullPath: '/api/v1/authoring/parse-document',
  summary: 'Parsear e indexar documento pedagógico con aislamiento y persistencia durable (CT13)',
  permission: 'workshop:create',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const role = req.principal?.role || 'docente';
      if (!tenantId || !userId) {
        res.status(401).json({ error: 'Tenant o usuario no autenticado' });
        return;
      }

      const importService = new AuthoringImportService(getDbPool());
      let importParams = req.body || {};
      if (importParams.purpose != null && !['workshop', 'course_curriculum_catalog', 'course_knowledge'].includes(importParams.purpose)) {
        res.status(400).json({ success: false, error: 'La modalidad de procesamiento documental no es válida.', errorCode: 'INVALID_DOCUMENT_PURPOSE' });
        return;
      }
      if (importParams.purpose === 'course_curriculum_catalog') {
        const subjectId = String(importParams.subjectId || '').trim();
        if (!subjectId) {
          res.status(400).json({ success: false, error: 'Selecciona una materia antes de analizar el programa.', errorCode: 'SUBJECT_REQUIRED' });
          return;
        }
        const academicContext = await withTenant(getDbPool(), tenantId, async (client) => {
          const subject = await client.query(
            `SELECT s.id, s.name FROM subjects s
             WHERE s.tenant_id=$1 AND s.id=$2
               AND ($3='admin' OR EXISTS (
                 SELECT 1 FROM class_sections cs
                 WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$4
               ))`,
            [tenantId, subjectId, role, userId]
          );
          if (!subject.rowCount) return null;
          const existingCompetencies = await client.query(
            'SELECT id, name FROM competencies WHERE tenant_id=$1 AND subject_id=$2 ORDER BY name',
            [tenantId, subjectId]
          );
          return { subjectName: subject.rows[0].name, existingCompetencies: existingCompetencies.rows };
        });
        if (!academicContext) {
          res.status(403).json({ success: false, error: 'No tienes acceso al catálogo de esta materia.', errorCode: 'FORBIDDEN' });
          return;
        }
        importParams = {
          ...importParams,
          subjectName: academicContext.subjectName,
          competencies: academicContext.existingCompetencies,
          persistChunks: false,
          draftId: undefined
        };
      }
      if (importParams.purpose === 'course_knowledge') {
        const subjectId = String(importParams.subjectId || '').trim();
        if (!subjectId) {
          res.status(400).json({ success:false,error:'Selecciona una materia antes de incorporar una fuente.',errorCode:'SUBJECT_REQUIRED' });
          return;
        }
        const subject = await withTenant(getDbPool(),tenantId,async client=>(await client.query(
          `SELECT id,name FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2
            AND ($3='admin' OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$4))`,
          [tenantId,subjectId,role,userId])).rows[0]);
        if(!subject){res.status(403).json({success:false,error:'No tienes acceso al repositorio de esta materia.',errorCode:'FORBIDDEN'});return;}
        importParams={...importParams,subjectName:subject.name,persistChunks:false,draftId:undefined};
      }
      const result = await importService.importDocument(
        { tenantId, userId, role },
        importParams
      );

      res.json(result);
    } catch (err: any) {
      if ([403, 409].includes(err?.status)) {
        res.status(err.status).json({ success: false, error: err.message, errorCode: err.code || 'AUTHORING_CONTEXT_NOT_AUTHORIZED' });
        return;
      }
      if (err?.status === 404) {
        res.status(404).json({ error: err.message, code: err.code || 'NOT_FOUND' });
        return;
      }
      if (err?.status === 400) {
        res.status(400).json({
          success: false,
          error: err.message,
          errorCode: err.code || 'EXTRACTION_ERROR',
          jobId: err.jobId,
          status: err.jobStatus || 'FAILED'
        });
        return;
      }
      if (err?.status === 503) {
        res.status(503).json({
          success: false,
          error: err.message,
          errorCode: err.code || 'STAGE_FAILURE',
          stage: err.stage,
          jobId: err.jobId,
          sourceId: err.sourceId
        });
        return;
      }
      if ([422, 429, 502].includes(err?.status)) {
        res.status(err.status).json({ success: false, error: err.message, errorCode: err.code || 'DOCUMENT_PROCESSING_FAILED' });
        return;
      }
      next(err);
    }
  }
});

