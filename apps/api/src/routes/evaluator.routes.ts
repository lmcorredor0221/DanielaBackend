import { Router,type Request,type Response,type RequestHandler } from 'express';
import { z } from 'zod';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { EvaluateEvidenceUseCase,TeacherReviewUseCase,PublishEvaluationUseCase,EvaluationNotFoundError } from '../application/evaluation/index.js';
import { ReviseGradeUseCase } from '../application/evaluation/revise-grade.js';
import { ReassessSessionByComponentsUseCase } from '../application/evaluation/reassess-components.js';
import { ApplyRecoveryUseCase, RevertRecoveryCreditUseCase } from '../application/evaluation/apply-recovery.js';
import { LearningGapsQuery } from '../application/evaluation/learning-gaps.js';
import { classroomCommand, classroomReview } from '../application/evaluation/mastery-recovery.js';
import { EvaluationQueryService } from '../application/evaluation/evaluation-query.js';
import { ValidationError } from '@plataforma/domain';
import { EvaluatorEvaluateSchema, CohortCalibrationPreviewSchema, CohortCalibrationApplySchema,
  CohortCalibrationRevertSchema, CohortCalibrationRevertPreviewSchema, CohortCalibrationHistoryQuerySchema,
  CohortCalibrationRevertParamsSchema } from '@plataforma/contracts';
import { CohortCalibrationService } from '../application/evaluation/cohort-calibration.service.js';

export const evaluatorRouter=Router();
const revision=z.number().int().min(0).optional();
const score=z.number().finite().min(0).max(5).refine(value=>Math.abs(value*10000-Math.round(value*10000))<0.000001,'Máximo cuatro decimales.');
function handler(work:(req:Request,res:Response)=>Promise<void>):RequestHandler {
  return async(req,res,next)=>{try{await work(req,res);}catch(error){
    if(error instanceof EvaluationNotFoundError){res.status(404).json({error:error.message,code:'NOT_FOUND'});return;}
    if(error instanceof ValidationError){res.status(400).json({error:error.message,code:error.code});return;}
    next(error);
  }};
}
function reviewCommand(req:Request) {
  const p=req.principal!;
  return {tenantId:p.tenantId,teacherId:p.userId,evaluationId:req.params.id,isSuperAdmin:p.role==='admin'||p.isSuperAdmin===true,expectedRevision:req.body?.expectedRevision};
}
defineRoute(evaluatorRouter,{method:'post',path:'/evaluate',fullPath:'/api/v1/evaluator/evaluate',permission:'ai:evaluate',
  summary:'Evaluar evidencia o agregar resultados de sesión',schema:EvaluatorEvaluateSchema,
  handler:handler(async(req,res)=>{const p=req.principal!;const result=await new EvaluateEvidenceUseCase(getDbPool()).execute({tenantId:p.tenantId,userId:p.userId,
    isSuperAdmin:p.role==='admin'||p.isSuperAdmin===true,...req.body,executionSource:'HTTP'});res.json({success:true,...result});})});
defineRoute(evaluatorRouter,{method:'post',path:'/sessions/:sessionId/reassess-components',fullPath:'/api/v1/evaluator/sessions/:sessionId/reassess-components',permission:'evaluation:modify',
  summary:'Crear revisión de evaluación por componentes usando respuestas y ayudas guardadas',schema:{body:z.object({expectedSessionRevision:z.number().int().min(1),idempotencyKey:z.string().trim().min(1).max(128)}).strict()},
  handler:handler(async(req,res)=>{const p=req.principal!;const result=await new ReassessSessionByComponentsUseCase(getDbPool()).execute({tenantId:p.tenantId,
    sessionId:req.params.sessionId,actorId:p.userId,expectedSessionRevision:req.body.expectedSessionRevision,idempotencyKey:req.body.idempotencyKey});res.json(result);})});
defineRoute(evaluatorRouter,{method:'post',path:'/reviews/:id/approve',fullPath:'/api/v1/evaluator/reviews/:id/approve',permission:'evaluation:publish',
  summary:'Aprobar propuesta vigente sin alterar fórmula',schema:{body:z.object({note:z.string().max(4000).optional(),expectedRevision:revision}).strict().optional()},
  handler:handler(async(req,res)=>{res.json({success:true,...await new TeacherReviewUseCase(getDbPool()).approve({...reviewCommand(req),note:req.body?.note})});})});
defineRoute(evaluatorRouter,{method:'post',path:'/reviews/:id/modify',fullPath:'/api/v1/evaluator/reviews/:id/modify',permission:'evaluation:modify',
  summary:'Registrar nota manual legacy justificada',schema:{body:z.object({level:z.number().int().min(0).max(3),score,note:z.string().trim().min(1).max(4000),expectedRevision:revision}).strict()},
  handler:handler(async(req,res)=>{res.json({success:true,...await new TeacherReviewUseCase(getDbPool()).modify({...reviewCommand(req),level:req.body.level,score:req.body.score,note:req.body.note})});})});
defineRoute(evaluatorRouter,{method:'post',path:'/reviews/:id/publish',fullPath:'/api/v1/evaluator/reviews/:id/publish',permission:'evaluation:publish',
  summary:'Publicar revisión de nota con eventos idempotentes',schema:{body:z.object({expectedRevision:revision}).strict().optional()},
  handler:handler(async(req,res)=>{res.json({success:true,...await new PublishEvaluationUseCase(getDbPool()).execute(reviewCommand(req))});})});
defineRoute(evaluatorRouter,{method:'post',path:'/reviews/:id/revise',fullPath:'/api/v1/evaluator/reviews/:id/revise',permission:'evaluation:modify',
  summary:'Corregir evaluación conservando historia y nota oficial anterior',schema:{body:z.object({expectedRevision:z.number().int().min(0),
    note:z.string().trim().min(10).max(4000),level:z.number().int().min(0).max(3).optional(),score:score.optional(),
    itemCorrections:z.array(z.object({itemId:z.string().min(1).max(64),expectedRevision:z.number().int().min(1),
      outcome:z.enum(['CORRECT','INCORRECT']).optional(),componentLevels:z.array(z.object({componentId:z.string().min(1).max(64),levelId:z.string().min(1).max(64)}).strict()).min(1).max(12).optional(),
      note:z.string().trim().min(10).max(4000)}).strict().refine(value=>Boolean(value.outcome)!==Boolean(value.componentLevels),
        'Indica un resultado para ítems tradicionales o niveles por componente para la evaluación nueva.')).min(1).max(100).optional()}).strict()},
  handler:handler(async(req,res)=>{res.json(await new ReviseGradeUseCase(getDbPool()).execute({...reviewCommand(req),...req.body}));})});
defineRoute(evaluatorRouter,{method:'get',path:'/evaluations/:id',fullPath:'/api/v1/evaluator/evaluations/:id',permission:'grade:read',
  summary:'Consultar evaluación con proyección por rol',handler:handler(async(req,res)=>{
    res.json({success:true,evaluation:await new EvaluationQueryService(getDbPool()).detail(req.principal!,req.params.id)});
  })});
defineRoute(evaluatorRouter,{method:'get',path:'/reviews/section/:sectionId',fullPath:'/api/v1/evaluator/reviews/section/:sectionId',permission:'evaluation:review',
  schema:{query:z.object({limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().trim().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional()}).strict().refine(query=>!query.cursor||query.limit!==undefined,{message:'cursor requiere limit.'})},
  summary:'Consultar la bandeja docente con carga paginada opcional',handler:handler(async(req,res)=>{
    const principal=req.principal!,sectionId=req.params.sectionId,service=new EvaluationQueryService(getDbPool());
    if(typeof req.query.limit!=='number'){
      res.json({success:true,sectionId,evaluations:await service.section(principal,sectionId)});return;
    }
    let cursor:{createdAt:string;id:string}|undefined;
    if(typeof req.query.cursor==='string'){
      try{
        const parsed=z.object({createdAt:z.string().regex(/^\d+$/),id:z.string().min(1).max(128),tenantId:z.string().min(1).max(64),teacherId:z.string().min(1).max(64),sectionId:z.string().min(1).max(64)}).strict()
          .parse(JSON.parse(Buffer.from(req.query.cursor,'base64url').toString('utf8')));
        if(parsed.tenantId!==principal.tenantId||parsed.teacherId!==principal.userId||parsed.sectionId!==sectionId)throw new Error('El cursor no corresponde a esta consulta.');
        cursor={createdAt:parsed.createdAt,id:parsed.id};
      }catch{res.status(400).json({error:'Cursor de evaluaciones inválido.'});return}
    }
    const result=await service.sectionPage(principal,sectionId,{limit:req.query.limit,cursor});
    const nextCursor=result.page.hasMore&&result.page.nextCursor
      ?Buffer.from(JSON.stringify({...result.page.nextCursor,tenantId:principal.tenantId,teacherId:principal.userId,sectionId})).toString('base64url')
      :null;
    res.json({success:true,sectionId,evaluations:result.evaluations,page:{...result.page,nextCursor}});
  })});
defineRoute(evaluatorRouter,{
  method:'get',path:'/sections/:sectionId/learning-gaps',fullPath:'/api/v1/evaluator/sections/:sectionId/learning-gaps',
  permission:'evaluation:review',summary:'Consultar diagnóstico pedagógico y evidencia de la sección docente vigente',
  schema:{query:z.object({
    map:z.literal('1').optional(),
    cutId:z.string().trim().min(1).max(128).optional(),
    assignmentId:z.string().trim().min(1).max(128).optional(),
    itemId:z.string().trim().min(1).max(256).optional()
  }).strict().refine(q=>Boolean(q.assignmentId)===Boolean(q.itemId),{message:'La evidencia requiere asignación e ítem.'})},
  handler:handler(async(req,res)=>{
    const result=await new LearningGapsQuery(getDbPool()).read(req.principal!,req.params.sectionId,req.query);
    res.set('Cache-Control','no-store').json({success:true,...result});
  })
});
defineRoute(evaluatorRouter,{method:'get',path:'/sections/:sectionId/results',fullPath:'/api/v1/evaluator/sections/:sectionId/results',permission:'evaluation:review',
  schema:{query:z.object({studentId:z.string().trim().min(1).max(64).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().trim().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/).optional()}).strict()
    .refine(query=>!query.cursor||query.limit!==undefined,{message:'cursor requiere limit.'}).refine(query=>!query.studentId||query.limit===undefined,{message:'La consulta por estudiante no admite paginación de grupo.'})},
  summary:'Consultar resultados persistidos de una sección autorizada, opcionalmente para un estudiante',handler:handler(async(req,res)=>{
    const principal=req.principal!,sectionId=req.params.sectionId,studentId=req.query.studentId as string|undefined,service=new EvaluationQueryService(getDbPool());
    if(typeof req.query.limit!=='number'){
      res.json({success:true,...await service.sectionResults(principal,sectionId,studentId)});return;
    }
    let cursor:{name:string;id:string}|undefined;
    if(typeof req.query.cursor==='string'){
      try{
        const parsed=z.object({name:z.string().max(256),id:z.string().min(1).max(128),tenantId:z.string().min(1).max(64),teacherId:z.string().min(1).max(64),sectionId:z.string().min(1).max(64)}).strict()
          .parse(JSON.parse(Buffer.from(req.query.cursor,'base64url').toString('utf8')));
        if(parsed.tenantId!==principal.tenantId||parsed.teacherId!==principal.userId||parsed.sectionId!==sectionId)throw new Error('El cursor no corresponde a esta consulta.');
        cursor={name:parsed.name,id:parsed.id};
      }catch{res.status(400).json({error:'Cursor de resultados inválido.'});return}
    }
    const result=await service.sectionResults(principal,sectionId,undefined,{limit:req.query.limit,cursor});
    const nextCursor=result.page?.hasMore&&result.page.nextCursor
      ?Buffer.from(JSON.stringify({...result.page.nextCursor,tenantId:principal.tenantId,teacherId:principal.userId,sectionId})).toString('base64url')
      :null;
    res.json({success:true,...result,page:result.page?{...result.page,nextCursor}:null});
  })});
defineRoute(evaluatorRouter,{method:'get',path:'/sessions/:sessionId/status',fullPath:'/api/v1/evaluator/sessions/:sessionId/status',permission:'grade:read',
  summary:'Consultar estado seguro sin propuesta privada',handler:handler(async(req,res)=>{
    res.json({success:true,...await new EvaluationQueryService(getDbPool()).status(req.principal!,req.params.sessionId)});
  })});
defineRoute(evaluatorRouter,{method:'get',path:'/my-grades',fullPath:'/api/v1/evaluator/my-grades',permission:'grade:read',
  schema:{query:z.object({sectionId:z.string().trim().min(1).max(64).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().trim().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional()}).strict().refine(query=>!query.cursor||query.limit!==undefined,{message:'cursor requiere limit.'})},
  summary:'Consultar notas oficiales vigentes',handler:handler(async(req,res)=>{
    const principal=req.principal!,sectionId=req.query.sectionId as string|undefined;
    const service=new EvaluationQueryService(getDbPool());
    if(typeof req.query.limit!=='number'){
      res.json({success:true,grades:await service.myGrades(principal,sectionId)});return;
    }
    let cursor:{publishedAt:string;id:string}|undefined;
    if(typeof req.query.cursor==='string'){
      try{
        const parsed=z.object({publishedAt:z.string().regex(/^\d+$/),id:z.string().min(1).max(128),tenantId:z.string().min(1).max(64),studentId:z.string().min(1).max(64),sectionId:z.string().max(64).nullable()}).strict()
          .parse(JSON.parse(Buffer.from(req.query.cursor,'base64url').toString('utf8')));
        if(parsed.tenantId!==principal.tenantId||parsed.studentId!==principal.userId||parsed.sectionId!==(sectionId||null))throw new Error('El cursor no corresponde a esta consulta.');
        cursor={publishedAt:parsed.publishedAt,id:parsed.id};
      }catch{res.status(400).json({error:'Cursor de calificaciones inválido.'});return}
    }
    const result=await service.myGrades(principal,sectionId,{limit:req.query.limit,cursor});
    if(!Array.isArray(result)){
      const nextCursor=result.page.hasMore&&result.page.nextCursor
        ?Buffer.from(JSON.stringify({...result.page.nextCursor,tenantId:principal.tenantId,studentId:principal.userId,sectionId:sectionId||null})).toString('base64url')
        :null;
      res.json({success:true,grades:result.grades,page:{...result.page,nextCursor}});return;
    }
    res.json({success:true,grades:result});
  })});
defineRoute(evaluatorRouter,{method:'get',path:'/sections/:sectionId/students/:studentId/course-grade',fullPath:'/api/v1/evaluator/sections/:sectionId/students/:studentId/course-grade',permission:'grade:read',
  summary:'Calcular agregado de asignatura con pesos oficiales completos',handler:handler(async(req,res)=>{
    res.json({success:true,...await new EvaluationQueryService(getDbPool()).course(req.principal!,req.params.sectionId,req.params.studentId)});
  })});
defineRoute(evaluatorRouter,{method:'post',path:'/sections/:sectionId/classroom-review',fullPath:'/api/v1/evaluator/sections/:sectionId/classroom-review',
  permission:'evaluation:publish',summary:'Verificar aprendizaje en clase o resolver la recuperación del taller',
  schema:{body:classroomCommand},handler:handler(async(req,res)=>{
    const result=await classroomReview(getDbPool(),req.principal!,req.params.sectionId,req.body);
    res.json({success:true,seq:result.seq,replayed:!!result.replayed});
  })});
defineRoute(evaluatorRouter,{method:'get',path:'/sessions/:sessionId/recovery',fullPath:'/api/v1/evaluator/sessions/:sessionId/recovery',permission:'grade:read',
  summary:'Consultar historial de créditos de recuperación de una sesión origen',handler:handler(async(req,res)=>{
    const recovery=await new EvaluationQueryService(getDbPool()).recovery(req.principal!,req.params.sessionId);
    res.json({success:true,...recovery});
  })});
defineRoute(evaluatorRouter,{method:'post',path:'/remediation-sessions/:sessionId/apply-recovery',fullPath:'/api/v1/evaluator/remediation-sessions/:sessionId/apply-recovery',permission:'evaluation:publish',
  summary:'Aplicar créditos de recuperación desde una sesión de refuerzo publicada',handler:handler(async(req,res)=>{
    const p=req.principal!;
    res.json({success:true,...await new ApplyRecoveryUseCase(getDbPool()).execute({tenantId:p.tenantId,remediationSessionId:req.params.sessionId,actorId:p.userId,capsOverride:req.body?.caps})});
  })});
defineRoute(evaluatorRouter,{method:'post',path:'/recovery-credits/:creditId/revert',fullPath:'/api/v1/evaluator/recovery-credits/:creditId/revert',permission:'evaluation:modify',
  summary:'Revertir crédito de recuperación mediante movimiento compensatorio único',schema:{body:z.object({reason:z.string().trim().min(5).max(1000)}).strict()},
  handler:handler(async(req,res)=>{
    const p=req.principal!;
    res.json({success:true,...await new RevertRecoveryCreditUseCase(getDbPool()).execute({tenantId:p.tenantId,creditId:req.params.creditId,actorId:p.userId,reason:req.body.reason})});
  })});

defineRoute(evaluatorRouter,{
  method:'post',path:'/sections/:sectionId/calibrations/preview',
  fullPath:'/api/v1/evaluator/sections/:sectionId/calibrations/preview',
  permission:'cohort:calibrate',
  summary:'Simular un ajuste de cohorte sin cambiar notas',
  schema:{params:z.object({sectionId:z.string().trim().min(1).max(128)}).strict(),body:CohortCalibrationPreviewSchema.body},
  handler:handler(async(req,res)=>{
    const result=await new CohortCalibrationService(getDbPool()).preview(req.principal!,req.params.sectionId,req.body);
    res.setHeader('Cache-Control','no-store');
    res.json({success:true,...result});
  })
});

defineRoute(evaluatorRouter,{
  method:'post',path:'/sections/:sectionId/calibrations',
  fullPath:'/api/v1/evaluator/sections/:sectionId/calibrations',
  permission:'cohort:calibrate',
  summary:'Aplicar un ajuste de cohorte aprobado por el docente',
  schema:{params:z.object({sectionId:z.string().trim().min(1).max(128)}).strict(),body:CohortCalibrationApplySchema.body},
  handler:handler(async(req,res)=>{
    const result=await new CohortCalibrationService(getDbPool()).apply(req.principal!,req.params.sectionId,req.body);
    res.setHeader('Cache-Control','no-store');
    res.json({success:true,...result});
  })
});

defineRoute(evaluatorRouter,{
  method:'get',path:'/sections/:sectionId/calibrations',
  fullPath:'/api/v1/evaluator/sections/:sectionId/calibrations',
  permission:'cohort:read',
  summary:'Consultar el historial de calibraciones o recuperar un recibo propio por clave',
  schema:{params:z.object({sectionId:z.string().trim().min(1).max(128)}).strict(),query:CohortCalibrationHistoryQuerySchema},
  handler:handler(async(req,res)=>{
    const query=CohortCalibrationHistoryQuerySchema.parse(req.query);
    const result=await new CohortCalibrationService(getDbPool()).history(req.principal!,req.params.sectionId,query);
    res.setHeader('Cache-Control','no-store');
    res.json({success:true,...result});
  })
});

defineRoute(evaluatorRouter,{
  method:'post',path:'/calibrations/:calibrationId/revert-preview',
  fullPath:'/api/v1/evaluator/calibrations/:calibrationId/revert-preview',
  permission:'cohort:revert',
  summary:'Simular la reversión del incremento sin cambiar notas',
  schema:{params:CohortCalibrationRevertParamsSchema,body:CohortCalibrationRevertPreviewSchema.body},
  handler:handler(async(req,res)=>{
    const result=await new CohortCalibrationService(getDbPool()).revertPreview(req.principal!,req.params.calibrationId);
    res.setHeader('Cache-Control','no-store');
    res.json({success:true,...result});
  })
});

defineRoute(evaluatorRouter,{
  method:'post',path:'/calibrations/:calibrationId/revert',
  fullPath:'/api/v1/evaluator/calibrations/:calibrationId/revert',
  permission:'cohort:revert',
  summary:'Revertir una calibración con auditoría e idempotencia',
  schema:{params:CohortCalibrationRevertParamsSchema,body:CohortCalibrationRevertSchema.body},
  handler:handler(async(req,res)=>{
    const result=await new CohortCalibrationService(getDbPool()).revert(req.principal!,req.params.calibrationId,req.body);
    res.setHeader('Cache-Control','no-store');
    res.json({success:true,...result});
  })
});
