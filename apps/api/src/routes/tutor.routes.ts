import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { TutorSubjectChatSchema, TutorCreateProfileSchema, TutorStartConversationSchema, AssessmentPolicySchema } from '@plataforma/contracts';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import {
  SubmitTurnUseCase,
  SessionNotFoundError,
  SessionClosedError,
  AiUnavailableError
} from '../application/submit-turn.js';
import { TutorRuntimeError } from '../application/tutor-runtime.js';
import { SubjectTutorService, SubjectTutorConfigSchema } from '../application/subject-tutor.js';
import { TutorLibraryService } from '../application/tutor-library.service.js';
import { PgItemResultRepository } from '../infrastructure/pg/item-result.repo.js';
import { enqueueQuestionEvaluation } from '../application/question-workshop-turn.js';
import { TeacherInterventionService } from '../application/teacher-intervention.js';
import { MathTraceQueryService } from '../application/math-trace-query.js';
import { initialPedagogicalWelcomeLog } from '@plataforma/domain';
import { AcademicOfferingAccessService } from '../application/academic/subject-offering-access.service.js';
import { TutorTurnCapacityError } from '../application/tutor-turn-admission.js';

export const tutorRouter = Router();

defineRoute(tutorRouter,{
  method:'get',path:'/interventions',fullPath:'/api/v1/tutor/interventions',permission:'evaluation:review',
  summary:'Consultar solicitudes de revisión de los talleres del docente',
  handler:async(req,res,next)=>{try{res.json({success:true,...await new TeacherInterventionService(getDbPool()).list(req.principal!)});}catch(error){next(error);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/interventions/:id/resolve',fullPath:'/api/v1/tutor/interventions/:id/resolve',permission:'evaluation:review',
  summary:'Resolver una respuesta incierta conservando evidencia e historial',
  schema:{body:z.object({expectedRevision:z.number().int().min(1),outcome:z.enum(['CORRECT','INCORRECT']),note:z.string().trim().min(10).max(4000)}).strict()},
  handler:async(req,res,next)=>{try{res.json(await new TeacherInterventionService(getDbPool()).resolve(req.principal!,req.params.id,req.body));}catch(error){next(error);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/math-traces',fullPath:'/api/v1/tutor/math-traces',permission:'evaluation:review',
  summary:'Consultar trazas privadas de fallos matemáticos de una sección autorizada',
  schema:{query:z.object({sectionId:z.string().trim().min(1).max(128),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await new MathTraceQueryService(getDbPool()).list(req.principal!,String(req.query.sectionId),Number(req.query.limit))});}catch(error){next(error);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/math-traces/:traceId',fullPath:'/api/v1/tutor/math-traces/:traceId',permission:'evaluation:review',
  summary:'Consultar y exportar detalle/replay de traza matemática de una sección autorizada',
  schema:{params:z.object({traceId:z.string().regex(/^mathtrace_[a-f0-9]{32}$/i)}),query:z.object({sectionId:z.string().trim().min(1).max(128)}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await new MathTraceQueryService(getDbPool()).detail(req.principal!,String(req.query.sectionId),req.params.traceId)});}catch(error){next(error);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/math-traces/:traceId/review',fullPath:'/api/v1/tutor/math-traces/:traceId/review',permission:'evaluation:review',
  summary:'Registrar revisión o cierre técnico de una traza sin modificar la calificación',
  schema:{
    params:z.object({traceId:z.string().regex(/^mathtrace_[a-f0-9]{32}$/i)}),
    query:z.object({sectionId:z.string().trim().min(1).max(128)}).strict(),
    body:z.object({status:z.enum(['REVIEWED','CLOSED']),note:z.string().trim().max(500).optional()}).strict()
  },
  handler:async(req,res,next)=>{try{res.json({success:true,...await new MathTraceQueryService(getDbPool()).review(req.principal!,String(req.query.sectionId),req.params.traceId,req.body)});}catch(error){next(error);}}
});

function getSubmitTurnUseCase(): SubmitTurnUseCase {
  return new SubmitTurnUseCase(getDbPool());
}

defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/start',
  fullPath: '/api/v1/tutor/sessions/start',
  summary: 'Iniciar sesión de tutoría adaptativa',
  permission: 'session:start',
  schema: { body: z.object({ assignmentId: z.string().trim().min(1).max(128) }).strict() },
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const studentId = req.principal?.userId || (req as any).userId || '';
      if (!tenantId || !studentId) {
        res.status(401).json({ error: 'Usuario o tenant no autenticado' });
        return;
      }
      const userRole = req.principal?.role || 'estudiante';
      const { assignmentId } = req.body;

      if (!assignmentId || !assignmentId.trim()) {
        res.status(400).json({ error: 'assignmentId es obligatorio' });
        return;
      }

      const pool = getDbPool();
      const offeringAccess = new AcademicOfferingAccessService(pool);
      const now = Date.now();

      const startResult = await withTenant(pool, tenantId, async (client) => {
        // 1. Verificar asignación y que esté publicada
        const asgRes = await client.query(
          `SELECT a.*, w.title, w.subject_id
           FROM workshop_assignments a
           JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
           WHERE a.tenant_id = $1 AND a.id = $2 AND a.status = 'PUBLISHED';`,
          [tenantId, assignmentId]
        );

        if (asgRes.rows.length === 0) {
          return { status: 404, error: 'Asignación no encontrada o no publicada' };
        }

        const assignment = asgRes.rows[0];
        if (userRole === 'estudiante') {
          await offeringAccess.assertStudentAssignmentAllowedInTransaction(client, {
            tenantId, studentId, assignmentId: assignment.id, action: 'START'
          });
        }
        // Serialize start/resume for this learner and assignment, including the first insert.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[tenantId,`${studentId}:${assignment.id}`]);
        const published=await client.query('SELECT config FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3',
          [tenantId,assignment.workshop_id,assignment.published_version_number]);
        if(!published.rows[0]) throw new TutorRuntimeError('VERSION_NOT_FOUND','No existe la versión publicada.',409);
        const publishedConfig=published.rows[0].config;
        const questionPolicy=publishedConfig.scoringPolicy==='QUESTION_HELP_V1';

        // 3. Verificar si ya existe una sesión en curso para este estudiante y asignación (start/resume)
        const existingSesRes = await client.query(
          `SELECT *
           FROM learning_sessions
           WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3
             AND (status != 'COMPLETED' OR scoring_policy='QUESTION_HELP_V1')
           ORDER BY started_at DESC LIMIT 1 FOR UPDATE;`,
          [tenantId, studentId, assignment.id]
        );

        let sessionId: string;
        let statusText = 'ACTIVE';
        let startedAt = now;
        let currentPhaseIndex = 0;
        let currentItemIndex = 0;
        let log: any[] = [];

        if (existingSesRes.rows.length > 0) {
          const row = existingSesRes.rows[0];
          sessionId = row.id;
          statusText = row.status;
          startedAt = Number(row.started_at);
          currentPhaseIndex = Number(row.current_phase_index || 0);
          currentItemIndex = Number(row.current_item_index || 0);
          log = typeof row.log === 'string' ? JSON.parse(row.log) : (row.log || []);
          if(row.status==='PAUSED') {
            await client.query("UPDATE learning_sessions SET status='ACTIVE',last_activity_at=$3,version=version+1 WHERE tenant_id=$1 AND id=$2",
              [tenantId,sessionId,now]);
            statusText='ACTIVE';
          }
        } else {
          // Crear identificador único de sesión
          sessionId = `ses_${Date.now()}_${crypto.randomUUID().substring(0, 8)}`;
          const vNumber = Number(assignment.published_version_number);
          log=initialPedagogicalWelcomeLog(publishedConfig,assignment.title,now);

          await client.query(
            `INSERT INTO learning_sessions (
              id, tenant_id, student_id, assignment_id, workshop_version_number,
              current_phase_index, current_item_index, attempts_count, hints_count,
              total_attempts, total_hints, status, started_at, last_activity_at, log, version,scoring_policy,policy_snapshot
            ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, 0, 0, 0, 'ACTIVE', $6, $6, $9, 1,$7,$8);`,
            [sessionId, tenantId, studentId, assignment.id, vNumber, now,questionPolicy?'QUESTION_HELP_V1':'RUBRIC_LEGACY',
              questionPolicy?JSON.stringify({...publishedConfig.assessmentPolicySnapshot,policy:AssessmentPolicySchema.parse(publishedConfig.assessmentPolicySnapshot?.policy)}):null,JSON.stringify(log)]
          );
          if(questionPolicy) await PgItemResultRepository.initialize(client,tenantId,sessionId,assignment.workshop_id,vNumber,now);
        }

        const storedSession=(await client.query('SELECT * FROM learning_sessions WHERE tenant_id=$1 AND id=$2',[tenantId,sessionId])).rows[0];
        const publicState=await PgItemResultRepository.publicState(client,tenantId,storedSession);

        return {
          status: 200,
          sessionId,
          statusText,
          startedAt,
          currentPhaseIndex,
          currentItemIndex,
          log,
          publicState
        };
      });

      if (startResult.status !== 200) {
        res.status(startResult.status).json({
          error: startResult.error,
          code: ('code' in startResult ? startResult.code : undefined) || (startResult.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN')
        });
        return;
      }

      res.status(200).json({
        success: true,
        sessionId: startResult.sessionId,
        status: startResult.statusText,
        startedAt: startResult.startedAt,
        session: {
          id: startResult.sessionId,
          studentId,
          assignmentId,
          status: startResult.statusText,
          currentPhaseIndex: startResult.currentPhaseIndex,
          currentItemIndex: startResult.currentItemIndex,
          log: startResult.log,
          ...startResult.publicState
        }
      });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/:id/turn',
  fullPath: '/api/v1/tutor/sessions/:id/turn',
  summary: 'Turno socrático con el TutorAgent',
  permission: 'session:turn',
  schema: {body:z.object({studentMessage:z.string().trim().max(12000).optional(),
    intent:z.enum(['SUBMIT_ANSWER','REQUEST_HELP','REQUEST_REVIEW_AND_CONTINUE','CLARIFY_STATEMENT','ACKNOWLEDGE']).optional(),
    itemId:z.string().min(1).max(64).optional(),expectedRevision:z.number().int().min(1).optional(),unableToAnswer:z.boolean().optional()
  }).strict().refine(data=>Boolean(data.intent)||Boolean(data.studentMessage?.length),'Escribe un mensaje o indica una intención.')},
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const studentId = req.principal?.userId || (req as any).userId || '';
      if (!tenantId || !studentId) {
        res.status(401).json({ error: 'Usuario o tenant no autenticado' });
        return;
      }
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;
      const { studentMessage,intent,itemId,expectedRevision,unableToAnswer } = req.body;

      const idempotencyKey =
        (req.headers['x-idempotency-key'] as string) ||
        (req.headers['idempotency-key'] as string) ||
        undefined;

      const useCase = getSubmitTurnUseCase();
      const result = await useCase.execute({
        tenantId,
        studentId,
        userRole,
        sessionId,
        studentMessage: studentMessage || '',
        idempotencyKey,intent,itemId,expectedRevision,unableToAnswer
      });

      res.json(result);
    } catch (err: any) {
      if (err instanceof SessionNotFoundError) {
        res.status(404).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof SessionClosedError) {
        res.status(400).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof AiUnavailableError) {
        res.status(503).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof TutorTurnCapacityError) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof TutorRuntimeError) { res.status(err.status).json({error:err.message,code:err.code}); return; }
      next(err);
    }
  }
});

defineRoute(tutorRouter, {
  method: 'get',
  path: '/sessions/:id',
  fullPath: '/api/v1/tutor/sessions/:id',
  summary: 'Obtener estado y registro de una sesión',
  permission: 'session:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const userId = req.principal?.userId;
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;
      const pool = getDbPool();

      const session = await withTenant(pool, tenantId, async (client) => {
        const query = `
          SELECT 
            s.*,
            a.section_id,
            cs.teacher_id
          FROM learning_sessions s
          JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
          JOIN class_sections cs ON cs.tenant_id = a.tenant_id AND cs.id = a.section_id
          WHERE s.tenant_id = $1 AND s.id = $2;
        `;
        const dbRes = await client.query(query, [tenantId, sessionId]);
        if (dbRes.rows.length === 0) return null;

        const row = dbRes.rows[0];

        if (userRole === 'estudiante') {
          await new AcademicOfferingAccessService(pool).assertStudentAssignmentAllowedInTransaction(client, {
            tenantId, studentId: userId || '', assignmentId: row.assignment_id, action: 'READ'
          });
        }

        // Regla de acceso: estudiante dueño de la sesión, docente titular de la sección, o admin
        if (userRole === 'estudiante' && row.student_id !== userId) {
          return null; // Ocultamiento => 404
        }
        if (userRole === 'docente' && row.teacher_id !== userId) {
          return null;
        }

        return {
          id: row.id,
          tenantId: row.tenant_id,
          studentId: row.student_id,
          assignmentId: row.assignment_id,
          workshopVersionNumber: Number(row.workshop_version_number),
          currentPhaseIndex: Number(row.current_phase_index || 0),
          currentItemIndex: Number(row.current_item_index || 0),
          attemptsCount: Number(row.attempts_count || 0),
          hintsCount: Number(row.hints_count || 0),
          totalAttempts: Number(row.total_attempts || 0),
          totalHints: Number(row.total_hints || 0),
          status: row.status,
          startedAt: Number(row.started_at),
          lastActivityAt: Number(row.last_activity_at),
          log: typeof row.log === 'string' ? JSON.parse(row.log) : row.log || [],
          version: Number(row.version || 1),
          ...await PgItemResultRepository.publicState(client,tenantId,row)
        };
      });

      if (!session) {
        res.status(404).json({ error: 'Sesión no encontrada' });
        return;
      }

      res.json({ success: true, session });
    } catch (err) {
      next(err);
    }
  }
});

/**
 * Finalizar sesión de aprendizaje y encolar evaluación asíncrona automática
 */
defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/:id/finish',
  fullPath: '/api/v1/tutor/sessions/:id/finish',
  summary: 'Finalizar sesión de tutoría y encolar evaluación automática en worker',
  permission: 'session:turn',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;

      if (!tenantId || !userId) {
        res.status(401).json({ error: 'Usuario o tenant no autenticado' });
        return;
      }

      const pool = getDbPool();
      const now = Date.now();

      const finishResult = await withTenant(pool, tenantId, async (client) => {
        const sesRes = await client.query(
          `SELECT s.*, a.section_id, cs.teacher_id
           FROM learning_sessions s
           JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
           JOIN class_sections cs ON cs.tenant_id = a.tenant_id AND cs.id = a.section_id
           WHERE s.tenant_id = $1 AND s.id = $2;`,
          [tenantId, sessionId]
        );

        if (sesRes.rows.length === 0) {
          return { notFound: true };
        }

        const sessionRow = sesRes.rows[0];

        // Ocultamiento / control de acceso
        if (userRole === 'estudiante' && sessionRow.student_id !== userId) {
          return { notFound: true };
        }
        if (userRole === 'docente' && sessionRow.teacher_id !== userId) {
          return { notFound: true };
        }

        // Only the server progression policy can complete all published items.
        if(sessionRow.status!=='COMPLETED') throw new TutorRuntimeError('SESSION_INCOMPLETE','Completa las actividades pendientes antes de finalizar el taller.',409);

        if(sessionRow.scoring_policy==='QUESTION_HELP_V1') {
          await enqueueQuestionEvaluation(client,tenantId,sessionRow,Number(sessionRow.version));
          return {success:true,sessionId,status:'COMPLETED',message:'El taller fue entregado; la evaluación conserva los ítems pendientes de revisión.'};
        }

        // Encolar evento outbox evaluate_evidence
        const outboxId = `out_final_${crypto.createHash('sha256').update(`${tenantId}:${sessionId}`).digest('hex').slice(0,40)}`;
        await client.query(
          `INSERT INTO outbox_events (
             id, tenant_id, event_type, payload, status, created_at
           ) VALUES ($1, $2, 'evaluate_evidence', $3, 'PENDING', $4) ON CONFLICT (tenant_id, id) DO NOTHING;`,
          [
            outboxId,
            tenantId,
            JSON.stringify({
              sessionId,
              studentId: sessionRow.student_id,
              assignmentId: sessionRow.assignment_id
            }),
            now
          ]
        );

        return {
          success: true,
          sessionId,
          status: 'COMPLETED',
          outboxEventId: outboxId
        };
      });

      if (finishResult.notFound) {
        res.status(404).json({ error: 'Sesión no encontrada' });
        return;
      }

      res.json(finishResult);
    } catch (err) {
      if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}
      next(err);
    }
  }
});

/**
 * Pausar sesión de aprendizaje adaptativa
 */
defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/:id/pause',
  fullPath: '/api/v1/tutor/sessions/:id/pause',
  summary: 'Pausar sesión de tutoría',
  permission: 'session:turn',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;

      if (!tenantId || !userId) {
        res.status(401).json({ error: 'No autenticado' });
        return;
      }

      const pool = getDbPool();
      const now = Date.now();

      const pauseResult = await withTenant(pool, tenantId, async (client) => {
        const sesRes = await client.query(
          'SELECT id, student_id, status, assignment_id FROM learning_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE;',
          [tenantId, sessionId]
        );
        if (sesRes.rows.length === 0) return { notFound: true };
        const row = sesRes.rows[0];
        if (userRole === 'estudiante' && row.student_id !== userId) return { notFound: true };

        if (userRole === 'estudiante') {
          await new AcademicOfferingAccessService(pool).assertStudentAssignmentAllowedInTransaction(client, {
            tenantId, studentId: userId, assignmentId: row.assignment_id, action: 'PAUSE'
          });
        }

        if(!['ACTIVE','PAUSED'].includes(row.status)) throw new TutorRuntimeError('SESSION_CLOSED','Esta sesión ya está cerrada.',409);

        await client.query(
          `UPDATE learning_sessions SET status = 'PAUSED', last_activity_at = $1, version=version+1 WHERE tenant_id = $2 AND id = $3 AND status='ACTIVE';`,
          [now, tenantId, sessionId]
        );
        return { success: true, sessionId, status: 'PAUSED' };
      });

      if (pauseResult.notFound) {
        res.status(404).json({ error: 'Sesión no encontrada' });
        return;
      }
      res.json(pauseResult);
    } catch (err) {
      if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}
      next(err);
    }
  }
});

/**
 * Reanudar sesión de aprendizaje adaptativa
 */
defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/:id/resume',
  fullPath: '/api/v1/tutor/sessions/:id/resume',
  summary: 'Reanudar sesión de tutoría',
  permission: 'session:turn',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;

      if (!tenantId || !userId) {
        res.status(401).json({ error: 'No autenticado' });
        return;
      }

      const pool = getDbPool();
      const now = Date.now();

      const resumeResult = await withTenant(pool, tenantId, async (client) => {
        const sesRes = await client.query(
          'SELECT id, student_id, status, assignment_id FROM learning_sessions WHERE tenant_id = $1 AND id = $2;',
          [tenantId, sessionId]
        );
        if (sesRes.rows.length === 0) return { notFound: true };
        const row = sesRes.rows[0];
        if (userRole === 'estudiante' && row.student_id !== userId) return { notFound: true };

        if (userRole === 'estudiante') {
          await new AcademicOfferingAccessService(pool).assertStudentAssignmentAllowedInTransaction(client, {
            tenantId, studentId: userId, assignmentId: row.assignment_id, action: 'RESUME'
          });
        }

        if(!['ACTIVE','PAUSED'].includes(row.status)) throw new TutorRuntimeError('SESSION_CLOSED','Esta sesión ya está cerrada.',409);

        await client.query(
          `UPDATE learning_sessions SET status = 'ACTIVE', last_activity_at = $1 WHERE tenant_id = $2 AND id = $3;`,
          [now, tenantId, sessionId]
        );
        return { success: true, sessionId, status: 'ACTIVE' };
      });

      if (resumeResult.notFound) {
        res.status(404).json({ error: 'Sesión no encontrada' });
        return;
      }
      res.json(resumeResult);
    } catch (err) {
      if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}
      next(err);
    }
  }
});

/**
 * Reiniciar sesión desde la primera fase
 */
defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/:id/restart',
  fullPath: '/api/v1/tutor/sessions/:id/restart',
  summary: 'Reiniciar sesión de tutoría desde la primera fase',
  permission: 'session:turn',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;

      if (!tenantId || !userId) {
        res.status(401).json({ error: 'No autenticado' });
        return;
      }

      const pool = getDbPool();
      const now = Date.now();

      const restartResult = await withTenant(pool, tenantId, async (client) => {
        const sesRes = await client.query(
          `SELECT s.*, a.workshop_id, a.published_version_number
           FROM learning_sessions s
           JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
           WHERE s.tenant_id = $1 AND s.id = $2;`,
          [tenantId, sessionId]
        );
        if (sesRes.rows.length === 0) return { notFound: true };
        const row = sesRes.rows[0];
        if (userRole === 'estudiante' && row.student_id !== userId) return { notFound: true };

        if (userRole === 'estudiante') {
          await new AcademicOfferingAccessService(pool).assertStudentAssignmentAllowedInTransaction(client, {
            tenantId, studentId: userId, assignmentId: row.assignment_id, action: 'RESTART'
          });
        }

        const verRes = await client.query(
          'SELECT config FROM workshop_versions WHERE tenant_id = $1 AND workshop_id = $2 AND version_number = $3;',
          [tenantId, row.workshop_id, row.workshop_version_number]
        );
        let initialQuestion = '¡Hola! Vamos a reiniciar este taller desde el principio.';
        if (verRes.rows.length > 0) {
          const cfg = typeof verRes.rows[0].config === 'string' ? JSON.parse(verRes.rows[0].config) : verRes.rows[0].config;
          const firstPhase = cfg.phases?.[0];
          const firstItem = firstPhase?.items?.[0] || firstPhase;
          if (firstItem?.question) initialQuestion = firstItem.question;
        }

        const newLog = [
          { role: 'assistant', content: initialQuestion, at: now }
        ];

        // A new attempt keeps the previous evidence and its item coordinates immutable.
        const newSessionId=`ses_${crypto.randomUUID()}`;
        await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log,version)
          VALUES($1,$2,$3,$4,$5,0,0,0,0,0,0,'ACTIVE',$6,$6,$7,1);`,[newSessionId,tenantId,row.student_id,row.assignment_id,row.workshop_version_number,now,JSON.stringify(newLog)]);

        return {
          success: true,
          sessionId:newSessionId,
          status: 'ACTIVE',
          currentPhaseIndex: 0,
          currentItemIndex: 0,
          log: newLog
        };
      });

      if (restartResult.notFound) {
        res.status(404).json({ error: 'Sesión no encontrada' });
        return;
      }
      res.json(restartResult);
    } catch (err) {
      next(err);
    }
  }
});

/**
 * Solicitar pista pedagógica en la sesión activa
 */
defineRoute(tutorRouter, {
  method: 'post',
  path: '/sessions/:id/hint',
  fullPath: '/api/v1/tutor/sessions/:id/hint',
  summary: 'Solicitar pista pedagógica en la sesión activa',
  permission: 'session:turn',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const sessionId = req.params.id;

      if (!tenantId || !userId) {
        res.status(401).json({ error: 'No autenticado' });
        return;
      }

      const result = await getSubmitTurnUseCase().execute({tenantId,studentId:userId,userRole,sessionId,studentMessage:'',hintOnly:true,idempotencyKey:(req.headers['x-idempotency-key']||req.headers['idempotency-key']) as string|undefined});
      res.json({...result,hint:result.reply,hintsCount:result.sessionStats.hintsCount,totalHints:result.sessionStats.totalHints});
    } catch (err) {
      if (err instanceof TutorRuntimeError || err instanceof SessionClosedError || err instanceof SessionNotFoundError) { res.status(err.status).json({error:err.message,code:err.code}); return; }
      next(err);
    }
  }
});

/**
 * Tutor Virtual Socrático de Asignatura (Espacio Abierto de Consulta por Materia)
 */
defineRoute(tutorRouter, {
  method: 'post',
  path: '/subject/chat',
  fullPath: '/api/v1/tutor/subject/chat',
  summary: 'Consulta abierta al Tutor de la materia',
  permission: 'session:turn',
  schema:TutorSubjectChatSchema,
  handler: async (req, res, next) => {
    try {
      const p=req.principal!;
      const service=new SubjectTutorService(getDbPool());
      res.json(await service.chat({tenantId:p.tenantId,userId:p.userId,role:p.role},req.body.subjectId,req.body.studentMessage,req.body.conversationId,req.body.tutorId,req.body.requestId,'SUBJECT_TUTOR',req.body.offeringId));
    } catch(err) {
      if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}
      next(err);
    }
  }
});

defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/turns',fullPath:'/api/v1/tutor/subjects/:id/turns',permission:'session:read',
  summary:'Listar solicitudes pendientes o inciertas del tutor para recuperación',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;const result=await new SubjectTutorService(getDbPool()).pendingTurns(
    {tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.query.offeringId as string|undefined);res.json({success:true,...result});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});

defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/turns/:requestId',fullPath:'/api/v1/tutor/subjects/:id/turns/:requestId',
  permission:'session:read',summary:'Recuperar estado de una solicitud del tutor sin volver a generar',
  schema:{params:z.object({id:z.string().min(1).max(64),requestId:z.string().min(8).max(128)}).strict(),query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;const result=await new SubjectTutorService(getDbPool()).turnStatus(
    {tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.requestId,req.query.offeringId as string|undefined);res.json({success:true,...result});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});

defineRoute(tutorRouter,{
  method:'get',path:'/subjects',fullPath:'/api/v1/tutor/subjects',permission:'session:read',summary:'Listar asignaturas propias con tutor',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).listSubjects({tenantId:p.tenantId,userId:p.userId,role:p.role},req.query.offeringId as string|undefined)});}catch(err){next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/tutors',fullPath:'/api/v1/tutor/subjects/:id/tutors',permission:'session:read',summary:'Listar tutores disponibles para la asignatura',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).listTutors({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.query.offeringId as string|undefined)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/tutors',fullPath:'/api/v1/tutor/subjects/:id/tutors',permission:'tutor:manage',summary:'Crear otro tutor independiente en la asignatura',schema:TutorCreateProfileSchema,
  handler:async(req,res,next)=>{try{const p=req.principal!;res.status(201).json({success:true,...await new SubjectTutorService(getDbPool()).createTutor({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.body)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/conversations',fullPath:'/api/v1/tutor/subjects/:id/conversations',permission:'session:turn',summary:'Iniciar conversación fijada a una versión concreta del tutor',schema:TutorStartConversationSchema,
  handler:async(req,res,next)=>{try{const p=req.principal!;res.status(201).json(await new SubjectTutorService(getDbPool()).startConversation({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.body.tutorId,req.body.offeringId));}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/messages',fullPath:'/api/v1/tutor/subjects/:id/messages',permission:'session:read',summary:'Consultar conversación propia con el tutor de asignatura',
  schema:{query:z.object({conversationId:z.string().min(1).max(64).optional(),tutorId:z.string().min(1).max(64).optional(),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).history({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.query.conversationId as string|undefined,req.query.tutorId as string|undefined,req.query.offeringId as string|undefined)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/config',fullPath:'/api/v1/tutor/subjects/:id/config',permission:'tutor:manage',summary:'Consultar configuración docente del tutor de asignatura',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).getConfig({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,undefined,req.query.offeringId as string|undefined)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/tutors/:tutorId/config',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/config',permission:'tutor:manage',summary:'Consultar configuración versionada de un tutor',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).getConfig({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/tutors/:tutorId/draft',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/draft',permission:'tutor:manage',summary:'Consultar borrador editable del tutor sin activar ni escribir por GET',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).getDraft({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/tutors/:tutorId/previews',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/previews',permission:'tutor:manage',summary:'Abrir sandbox docente aislado con una copia fijada del borrador del tutor',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.status(201).json(await new SubjectTutorService(getDbPool()).createPreview({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId));}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/tutors/:tutorId/previews/:previewId',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/previews/:previewId',permission:'tutor:manage',summary:'Recuperar historial y estado de un sandbox docente sin consultar al proveedor',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json(await new SubjectTutorService(getDbPool()).getPreview({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId,req.params.previewId));}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/tutors/:tutorId/previews/:previewId/turns',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/previews/:previewId/turns',permission:'tutor:manage',summary:'Consultar al tutor desde sandbox sin crear una sesión ni afectar datos académicos',
  schema:{body:z.object({requestId:z.string().trim().min(8).max(128),studentMessage:z.string().trim().min(1).max(4000)}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json(await new SubjectTutorService(getDbPool()).previewTurn({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId,req.params.previewId,req.body));}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'put',path:'/subjects/:id/tutors/:tutorId/draft',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/draft',permission:'tutor:manage',summary:'Guardar borrador del tutor con control optimista de revisión',
  schema:{body:z.object({config:SubjectTutorConfigSchema,expectedRevision:z.number().int().min(0),expectedBaseVersionNumber:z.number().int().min(1)}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).saveDraft({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId,req.body.config,req.body.expectedRevision,req.body.expectedBaseVersionNumber)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/tutors/:tutorId/readiness',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/readiness',permission:'tutor:manage',summary:'Validar si una revisión guardada de tutor se puede activar sin llamadas al LLM',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).readiness({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/tutors/:tutorId/activate',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/activate',permission:'tutor:manage',summary:'Activar explícitamente una revisión guardada del tutor; conserva conversaciones fijadas',
  schema:{body:z.object({expectedRevision:z.number().int().min(1),requestId:z.string().trim().min(8).max(128)}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).activateDraft({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId,req.body.expectedRevision,req.body.requestId)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/tutors/:tutorId/draft/discard',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/draft/discard',permission:'tutor:manage',summary:'Descartar sólo el borrador editable del tutor, con revisión esperada',
  schema:{body:z.object({expectedRevision:z.number().int().min(1)}).strict()},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).discardDraft({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.params.tutorId,req.body.expectedRevision)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'put',path:'/subjects/:id/config',fullPath:'/api/v1/tutor/subjects/:id/config',permission:'tutor:manage',summary:'Guardar configuración docente del tutor de asignatura',schema:{body:SubjectTutorConfigSchema},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).saveConfig({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.body)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'put',path:'/subjects/:id/tutors/:tutorId/config',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/config',permission:'tutor:manage',summary:'Guardar una nueva versión de un tutor sin modificar sesiones previas',schema:{body:SubjectTutorConfigSchema},
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).saveConfig({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.body,req.params.tutorId)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/sources',fullPath:'/api/v1/tutor/subjects/:id/sources',permission:'tutor:manage',summary:'Indexar texto docente como fuente verificada de la asignatura',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.status(201).json({success:true,source:await new SubjectTutorService(getDbPool()).addSource({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.body)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}if(err instanceof z.ZodError){res.status(400).json({error:'El contenido de la fuente no es válido.',code:'VALIDATION_ERROR'});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'get',path:'/subjects/:id/sources',fullPath:'/api/v1/tutor/subjects/:id/sources',permission:'tutor:manage',summary:'Listar fuentes autorizadas de la asignatura para selección explícita en un taller',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.json({success:true,...await new SubjectTutorService(getDbPool()).listSources({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}next(err);}}
});
defineRoute(tutorRouter,{
  method:'post',path:'/subjects/:id/tutors/:tutorId/sources',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/sources',permission:'tutor:manage',summary:'Indexar una fuente propia del tutor seleccionado',
  handler:async(req,res,next)=>{try{const p=req.principal!;res.status(201).json({success:true,source:await new SubjectTutorService(getDbPool()).addSource({tenantId:p.tenantId,userId:p.userId,role:p.role},req.params.id,req.body,req.params.tutorId)});}catch(err){if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}if(err instanceof z.ZodError){res.status(400).json({error:'El contenido de la fuente no es válido.',code:'VALIDATION_ERROR'});return;}next(err);}}
});

const libraryPrincipal=(p:NonNullable<Express.Request['principal']>)=>({tenantId:p.tenantId,userId:p.userId,role:p.role,isSuperAdmin:p.isSuperAdmin});
const tutorLibrary=()=>new TutorLibraryService(getDbPool());
const libraryError=(err:any,res:any,next:any)=>{if(err instanceof TutorRuntimeError||typeof err?.status==='number'){res.status(err.status||400).json({error:err.message,code:err.code||'TUTOR_LIBRARY_ERROR'});return;}if(err instanceof z.ZodError){res.status(400).json({error:'La configuración de tutor no es válida.',code:'VALIDATION_ERROR',details:err.issues});return;}next(err);};

defineRoute(tutorRouter,{method:'get',path:'/library',fullPath:'/api/v1/tutor/library',permission:'tutor:read',summary:'Consultar la biblioteca unificada de tutores docentes',
  schema:{query:z.object({subjectId:z.string().max(64).optional(),offeringId:z.string().trim().min(1).max(64).optional(),type:z.enum(['SUBJECT','REINFORCEMENT']).optional(),status:z.enum(['DRAFT','ACTIVE','PAUSED','ARCHIVED']).optional(),q:z.string().max(120).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().list(libraryPrincipal(req.principal!),{subjectId:req.query.subjectId as string|undefined,offeringId:req.query.offeringId as string|undefined,type:req.query.type as string|undefined,status:req.query.status as string|undefined,query:req.query.q as string|undefined,limit:Number(req.query.limit)||50,cursor:req.query.cursor as string|undefined})});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'get',path:'/subjects/:id/tutors/eligible-students',fullPath:'/api/v1/tutor/subjects/:id/tutors/eligible-students',permission:'tutor:assign',summary:'Consultar estudiantes activos en secciones autorizadas para una asignación',
  schema:{query:z.object({sectionId:z.string().max(64).optional(),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().eligibleStudents(libraryPrincipal(req.principal!),req.params.id,req.query.sectionId as string|undefined,req.query.offeringId as string|undefined)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'get',path:'/subjects/:id/reinforcement-policy',fullPath:'/api/v1/tutor/subjects/:id/reinforcement-policy',permission:'tutor:manage',summary:'Consultar la política de refuerzos de la materia',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().reinforcementPolicy(libraryPrincipal(req.principal!),req.params.id,req.query.offeringId as string|undefined)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'put',path:'/subjects/:id/reinforcement-policy',fullPath:'/api/v1/tutor/subjects/:id/reinforcement-policy',permission:'tutor:manage',summary:'Guardar reglas versionadas de asignación de tutores de refuerzo',
  schema:{body:z.object({expectedRevision:z.number().int().min(0),offeringId:z.string().trim().min(1).max(64).optional(),config:z.object({enabled:z.boolean(),autoAssignConfirmedGaps:z.boolean(),maxActivePerStudent:z.number().int().min(1).max(20),requireTeacherReview:z.boolean(),shareProfileByScope:z.boolean(),readinessThresholdBps:z.number().int().min(5000).max(10000).optional(),minIndependentChecks:z.number().int().min(1).max(10).optional(),requireTransferCheck:z.boolean().optional(),cohortMinLearners:z.number().int().min(2).max(100).optional(),cohortMinPrevalenceBps:z.number().int().min(500).max(10000).optional()}).strict()}).strict()},
  handler:async(req,res,next)=>{try{const {expectedRevision,config,offeringId}=req.body;res.json({success:true,...await tutorLibrary().saveReinforcementPolicy(libraryPrincipal(req.principal!),req.params.id,expectedRevision,config,offeringId)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'post',path:'/subjects/:id/reinforcement',fullPath:'/api/v1/tutor/subjects/:id/reinforcement',permission:'tutor:manage',summary:'Crear un borrador de tutor de refuerzo desde brechas confirmadas',
  schema:{body:z.object({planId:z.string().min(1).max(64),name:z.string().trim().min(2).max(120)}).strict()},handler:async(req,res,next)=>{try{res.status(201).json({success:true,...await tutorLibrary().createReinforcementProfile(libraryPrincipal(req.principal!),req.params.id,req.body.planId,req.body.name)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'get',path:'/subjects/:id/tutors/:tutorId/assignments',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/assignments',permission:'tutor:assign',summary:'Listar asignaciones de un tutor dentro del alcance docente',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().assignments(libraryPrincipal(req.principal!),req.params.id,req.params.tutorId,req.query.offeringId as string|undefined)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'post',path:'/subjects/:id/tutors/:tutorId/assignments',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/assignments',permission:'tutor:assign',summary:'Asignar tutor a estudiantes matriculados sin crear sesiones académicas',
  schema:{body:z.object({studentIds:z.array(z.string().min(1).max(64)).min(1).max(100),offeringId:z.string().trim().min(1).max(64).optional(),sectionId:z.string().max(64).optional(),sourcePlanId:z.string().max(64).optional(),sourceRevision:z.number().int().min(1).optional()}).strict().refine(x=>Boolean(x.sourcePlanId)===Boolean(x.sourceRevision),'El diagnóstico y su revisión deben indicarse juntos.')},
  handler:async(req,res,next)=>{try{res.status(201).json({success:true,...await tutorLibrary().assign(libraryPrincipal(req.principal!),req.params.id,req.params.tutorId,req.body)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'patch',path:'/subjects/:id/tutor-assignments/:assignmentId',fullPath:'/api/v1/tutor/subjects/:id/tutor-assignments/:assignmentId',permission:'tutor:assign',summary:'Pausar, reanudar, finalizar o revocar una asignación individual',
  schema:{body:z.object({status:z.enum(['ASSIGNED','PAUSED','REVOKED','COMPLETED','IN_PROGRESS']),expectedUpdatedAt:z.number().int().min(1),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().updateAssignment(libraryPrincipal(req.principal!),req.params.id,req.params.assignmentId,req.body)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'get',path:'/subjects/:id/tutors/:tutorId/progress',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId/progress',permission:'tutor:progress:read',summary:'Consultar progreso del tutor con evidencias autorizadas',
  schema:{query:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().progress(libraryPrincipal(req.principal!),req.params.id,req.params.tutorId,req.query.offeringId as string|undefined)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'post',path:'/subjects/:id/tutor-assignments/:assignmentId/progress',fullPath:'/api/v1/tutor/subjects/:id/tutor-assignments/:assignmentId/progress',permission:'tutor:progress:read',summary:'Añadir evidencia formativa idempotente al progreso del tutor',
  schema:{body:z.object({objectiveId:z.string().trim().min(1).max(64),evidenceId:z.string().trim().min(1).max(128),sourceRevision:z.number().int().min(1),achievementBps:z.number().int().min(0).max(10000),independence:z.enum(['INDEPENDENT','ASSISTED','UNCONFIRMED']),eventSource:z.enum(['TEACHER_REVIEW','REINFORCEMENT_CHECK']),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.status(201).json({success:true,...await tutorLibrary().recordProgress(libraryPrincipal(req.principal!),req.params.id,req.params.assignmentId,req.body)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'patch',path:'/subjects/:id/tutors/:tutorId',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId',permission:'tutor:manage',summary:'Renombrar un tutor con control de concurrencia optimista',
  schema:{body:z.object({name:z.string().trim().min(1).max(120),expectedUpdatedAt:z.number().int().min(1)}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().rename(libraryPrincipal(req.principal!),req.params.id,req.params.tutorId,req.body)});}catch(err){libraryError(err,res,next);}}
});
for(const action of ['pause','resume','archive','restore'] as const)defineRoute(tutorRouter,{method:'post',path:`/subjects/:id/tutors/:tutorId/${action}`,fullPath:`/api/v1/tutor/subjects/:id/tutors/:tutorId/${action}`,permission:action==='pause'||action==='resume'?'tutor:manage':'tutor:archive',summary:`${action==='pause'?'Pausar':action==='resume'?'Reanudar':action==='archive'?'Archivar':'Restaurar'} un tutor conservando su historial`,
  schema:{body:z.object({reason:z.string().trim().min(5).max(500)}).strict()},handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().lifecycle(libraryPrincipal(req.principal!),req.params.id,req.params.tutorId,action,req.body.reason)});}catch(err){libraryError(err,res,next);}}
});
defineRoute(tutorRouter,{method:'delete',path:'/subjects/:id/tutors/:tutorId',fullPath:'/api/v1/tutor/subjects/:id/tutors/:tutorId',permission:'tutor:archive',summary:'Eliminar físicamente únicamente un borrador sin historial ni dependencias',
  schema:{body:z.object({reason:z.string().trim().min(5).max(500)}).strict()},handler:async(req,res,next)=>{try{res.json({success:true,...await tutorLibrary().removeDraft(libraryPrincipal(req.principal!),req.params.id,req.params.tutorId,req.body.reason)});}catch(err){libraryError(err,res,next);}}
});
