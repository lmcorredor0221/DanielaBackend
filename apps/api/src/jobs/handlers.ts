import { EvaluateEvidenceUseCase } from '../application/evaluation/evaluate-evidence.js';
import { getDbPool } from '../db/pool.js';
import { NotificationService } from '../application/notifications/notification.service.js';
import { SmtpMailAdapter } from '../application/notifications/mail-adapter.js';
import { notificationMailSettings, notificationEmailCutoff } from '../application/notifications/mail-config.js';
import { LtiSyncService, LtiSyncError, type LtiSyncJobPayload } from '../application/integrations/lti-sync.service.js';
import { AuthoringGenerationService } from '../application/authoring/generation.service.js';
import { GenerateRemediationWorkshopUseCase } from '../application/remediation/generate-workshop.js';
import { RosterImportService, RosterImportServiceError } from '../application/roster-import.service.js';
import { RosterImportRepositoryError } from '../infrastructure/pg/roster-import.repo.js';
import { withTenant } from '../db/tenant-context.js';
import { TenantJobTenantNotFoundError, waitForTenantActive } from './tenant-availability.js';
import { JobExecutionError } from './job-error.js';
import { createPlatformAiProbeJobHandler } from './platform-ai-probe-handler.js';
import { AcademicRolloverExecutionService } from '../application/academic/rollover-execution.service.js';
export { JobExecutionError } from './job-error.js';

export type JobHandler<T = any, R = any> = (data: T) => Promise<R>;

const handlers = new Map<string, JobHandler>();

/**
 * Registra un manejador para un tipo de evento o cola de trabajo
 */
export function registerHandler<T = any, R = any>(
  eventType: string,
  handler: JobHandler<T, R>
): void {
  handlers.set(eventType, handler);
}

/**
 * Obtiene el manejador registrado para un tipo de evento
 */
export function getHandler<T = any, R = any>(
  eventType: string
): JobHandler<T, R> | undefined {
  return handlers.get(eventType);
}

/**
 * Lista todos los tipos de eventos registrados
 */
export function listRegisteredEventTypes(): string[] {
  return Array.from(handlers.keys());
}

/**
 * Limpia los manejadores (útil en pruebas)
 */
export function clearHandlers(): void {
  handlers.clear();
}

/**
 * Ejecuta un job registrado de manera controlada.
 * Falla si el tipo de job no está implementado ni registrado.
 */
export async function executeJob<T = any, R = any>(
  eventType: string,
  data: T
): Promise<R> {
  const handler = getHandler<T, R>(eventType);
  if (!handler) {
    throw new Error(`Job inexistente o sin manejador registrado: ${eventType}`);
  }
  return await handler(data);
}

/* ------------------------------------------------------------------ */
/* Manejadores de producción implementados                            */
/* Conforme a D23: no registrar handlers simulados o que declaren    */
/* processed/synced/delivered/indexed sin ejecutar el caso de uso.   */
/* ------------------------------------------------------------------ */

// 1. evaluate_evidence: caso de uso real de evaluación pedagógica
export interface EvaluationJobData {
  tenantId: string;
  sessionId: string;
  evidenceId?: string;
  assignmentId?: string;
  studentId?: string;
  sessionRevision?: number;
}

export function createEvaluationJobHandler(execute: EvaluateEvidenceUseCase['execute']): JobHandler<EvaluationJobData> {
  return async (data) => {
    if (!data.tenantId || !data.sessionId) {
      throw new JobExecutionError('INVALID_EVALUATION_JOB', false);
    }
    let result: Awaited<ReturnType<EvaluateEvidenceUseCase['execute']>>;
    try {
      result = await execute({
        tenantId: data.tenantId,
        sessionId: data.sessionId,
        evidenceId: data.evidenceId,
        assignmentId: data.assignmentId,
        sessionRevision: data.sessionRevision,
        executionSource: 'WORKER',
        userId: data.studentId || 'system_worker',
        isSuperAdmin: true
      });
    } catch (error: any) {
      // Only explicit application rejections are permanent. PostgreSQL codes,
      // transport errors, throttling and server failures retain queue retries.
      const code = typeof error?.code === 'string' ? error.code : undefined;
      const status = error?.status ?? error?.statusCode;
      if ((code && ['VALIDATION_ERROR', 'FORBIDDEN', 'NOT_FOUND'].includes(code)) || [400, 403, 404, 422].includes(status)) {
        throw new JobExecutionError(code || `EVALUATION_REQUEST_REJECTED_${status}`, false);
      }
      throw error;
    }
    const technical = result.technical;
    if (technical?.kind === 'TRANSIENT_FAILURE' || technical?.kind === 'PERMANENT_FAILURE') {
      throw new JobExecutionError(technical.code, technical.retryable);
    }
    if (result.status === 'FAILED_TECHNICAL') throw new JobExecutionError('EVALUATION_FAILED_TECHNICAL', true);
    return {
      success: true,
      eventType: 'evaluate_evidence',
      sessionId: data.sessionId,
      evaluationId: result.evaluationId,
      status: result.status,
      evalMode: result.evalMode,
      score: result.score,
      confidence: result.confidence,
      technical,
      ignored: result.ignored === true,
      replayed: result.replayed === true,
      evaluationProduced: !result.ignored && !result.replayed && !!result.evaluationId,
      timestamp: Date.now()
    };
  };
}

export interface NotifyJobData {
  tenantId: string; eventId: string; recipient?: string; userId?: string;
  eventCreatedAt?: number;
  title?: string; message?: string; body?: string; sessionId?: string;
  itemId?: string; interventionId?: string; link?: string;
  templateKey?: string; context?: Record<string, any>;
  category?: 'retro' | 'recordatorio' | 'intervencion' | 'horario' | 'info';
}

export function createNotifyJobHandler(service: Pick<NotificationService, 'enqueueNotification'>,
  options: { emailNotBefore?: number } = {}): JobHandler<NotifyJobData> {
  return async (data) => {
    const userId = data.recipient || data.userId;
    if (!data.tenantId || !data.eventId || !userId) throw new JobExecutionError('INVALID_NOTIFICATION_JOB', false);
    const result = await service.enqueueNotification({
      tenantId: data.tenantId, userId, idempotencyKey: data.eventId,
      title: data.title, body: data.message ?? data.body, link: data.link,
      templateKey: data.templateKey,
      ...(options.emailNotBefore !== undefined &&
          (!Number.isFinite(data.eventCreatedAt) || Number(data.eventCreatedAt) < options.emailNotBefore)
        ? { channels: ['in_app'] as Array<'in_app' | 'email'> } : {}),
      context: { ...data.context, sessionId: data.sessionId, itemId: data.itemId, interventionId: data.interventionId },
      category: data.category ?? (data.interventionId ? 'intervencion' : 'info')
    });
    const failed = result.deliveries.filter(delivery => ['FAILED', 'UNKNOWN', 'SENDING', 'BOUNCED'].includes(delivery.status));
    if (failed.length) throw new JobExecutionError('NOTIFICATION_DELIVERY_FAILED', failed.some(delivery => delivery.retryable));
    return { success: true, eventType: 'notify', notificationId: result.notificationId, deliveries: result.deliveries };
  };
}

/** Both worker entrypoints use the same array-aware, failure-aware consumer. */
export async function registerBossWorkers(boss: any,scope:{eventTypes?:string[];queuePrefix?:string;pool?:any;localConcurrency?:number;availabilityPollIntervalMs?:number}={}): Promise<void> {
  const allowed=new Set(scope.eventTypes||listRegisteredEventTypes());
  const localConcurrency = Number(scope.localConcurrency ?? process.env.WORKER_LOCAL_CONCURRENCY ?? 2);
  if (!Number.isInteger(localConcurrency) || localConcurrency < 2 || localConcurrency > 4) {
    throw new Error('WORKER_LOCAL_CONCURRENCY debe ser un entero entre 2 y 4 para respetar el presupuesto de conexiones.');
  }
  for (const eventType of listRegisteredEventTypes().filter(type=>allowed.has(type))) {
    const queueName=`${scope.queuePrefix||''}${eventType}`;
    if (typeof boss.createQueue === 'function') await boss.createQueue(queueName);
    await boss.work(queueName, {
      batchSize: 1,
      localConcurrency,
      groupConcurrency: 1
    }, async (input: any) => {
      const jobs = Array.isArray(input) ? input : [input];
      const results = [];
      for (const job of jobs) {
        try {
          const data = job?.data ?? job;
          if (data?.tenantId) {
            await waitForTenantActive(scope.pool || getDbPool(), data.tenantId, {
              pollIntervalMs: scope.availabilityPollIntervalMs
            });
          }
          results.push(await executeJob(eventType, data));
        } catch (error) {
          if (error instanceof TenantJobTenantNotFoundError) {
            await boss.cancel(queueName, job.id);
            results.push({ success: false, status: 'PERMANENT_FAILURE', code: error.code });
            continue;
          }
          if (!(error instanceof JobExecutionError) || error.retryable) throw error;
          // Pg-boss cannot lower retryLimit for an active job. Cancellation is
          // terminal; returning normally afterwards cannot complete that row.
          await boss.cancel(queueName, job.id);
          results.push({ success: false, status: 'PERMANENT_FAILURE', code: error.code });
        }
      }
      return results.length === 1 ? results[0] : results;
    });
  }
}

export function createLtiSyncJobHandler(service: Pick<LtiSyncService, 'syncPublishedGrade'>): JobHandler<LtiSyncJobPayload> {
  return async (data) => {
    try {
      const result = await service.syncPublishedGrade(data);
      return {
        success: result.success,
        eventType: 'lti_sync',
        replayed: result.replayed,
        deliveryId: result.delivery.id,
        status: result.delivery.status,
        httpStatus: result.delivery.httpStatus,
        remoteAck: result.delivery.remoteAck
      };
    } catch (err: any) {
      if (err instanceof LtiSyncError) {
        throw new JobExecutionError(err.code, err.retryable);
      }
      throw new JobExecutionError(err?.code || 'LTI_SYNC_ERROR', true);
    }
  };
}

registerHandler('evaluate_evidence', createEvaluationJobHandler(command => new EvaluateEvidenceUseCase(getDbPool()).execute(command)));
registerHandler('notify', async (data: NotifyJobData) => {
  const { smtp, from } = notificationMailSettings();
  const mail = new SmtpMailAdapter(smtp);
  return createNotifyJobHandler(new NotificationService(getDbPool(), mail, from), {
    emailNotBefore: notificationEmailCutoff()
  })(data);
});
registerHandler('lti_sync', async (data: LtiSyncJobPayload) => {
  return createLtiSyncJobHandler(new LtiSyncService(getDbPool()))(data);
});
registerHandler('authoring_generation', async (data: { tenantId:string; operationId:string }) => {
  if(!data?.tenantId||!data?.operationId)throw new JobExecutionError('INVALID_AUTHORING_GENERATION_JOB',false);
  const operation=await new AuthoringGenerationService(getDbPool()).runQueuedOperation(data.tenantId,data.operationId);
  if(operation?.status==='PENDING')throw new JobExecutionError('AUTHORING_OPERATION_LEASED',true);
  return {success:operation?.status==='COMPLETED',status:operation?.status||'NOT_FOUND',operationId:data.operationId};
});

registerHandler('roster_import', async (data: { tenantId: string; jobId: string; eventId?: string }) => {
  if (!data?.tenantId || !data?.jobId) throw new JobExecutionError('INVALID_ROSTER_IMPORT_JOB', false);
  try {
    return await new RosterImportService(getDbPool()).runQueuedBatch(data);
  } catch (error) {
    if (error instanceof RosterImportRepositoryError || error instanceof RosterImportServiceError) {
      throw new JobExecutionError(error.code, false);
    }
    throw new JobExecutionError('ROSTER_IMPORT_RETRYABLE', true);
  }
});

registerHandler('academic_rollover', async (data:{tenantId:string;actorId:string;operationId:string})=>{
  if(!data?.tenantId||!data.actorId||!data.operationId)throw new JobExecutionError('INVALID_ACADEMIC_ROLLOVER_JOB',false);
  const result=await new AcademicRolloverExecutionService(getDbPool()).run(data);
  if(!result.claimed&&!['COMPLETED','CANCELLED','PARTIAL'].includes(result.status))throw new JobExecutionError('ACADEMIC_ROLLOVER_LEASE_HELD',true);
  return {success:true,eventType:'academic_rollover',...result};
});

registerHandler('platform_ai_connection_probe',createPlatformAiProbeJobHandler());

registerHandler('document_ingestion',async(data:{tenantId:string;ingestionId:string})=>{
  if(!data?.tenantId||!data?.ingestionId)throw new JobExecutionError('INVALID_DOCUMENT_JOB',false);
  const {DocumentIngestionService}=await import('../application/documents/document-ingestion.service.js');
  const result=await new DocumentIngestionService(getDbPool()).run(data.tenantId,data.ingestionId);
  if(result.retryable)throw new JobExecutionError('DOCUMENT_RETRY_PENDING',true);
  return result;
});

registerHandler('curriculum_import',async(data:{tenantId:string;operationId:string})=>{
  if(!data?.tenantId||!data?.operationId)throw new JobExecutionError('INVALID_CURRICULUM_IMPORT_JOB',false);
  const {CurriculumImportOperationService}=await import('../application/authoring/curriculum-import-operation.service.js');
  return new CurriculumImportOperationService(getDbPool()).run(data.tenantId,data.operationId);
});

registerHandler('knowledge_embedding',async(data:{tenantId:string;subjectId:string;sourceId:string})=>{
  if(!data?.tenantId||!data?.subjectId||!data?.sourceId)throw new JobExecutionError('INVALID_EMBEDDING_JOB',false);
  const {EmbeddingIndexService}=await import('../application/knowledge/embedding-index.js');
  try{const result=await new EmbeddingIndexService(getDbPool()).run(data.tenantId,data.subjectId,data.sourceId);if(result.retryable)throw new Error('LEASED');return result;}
  catch{throw new JobExecutionError('EMBEDDING_RETRY_PENDING',true);}
});

registerHandler('reinforcement_validation_ready',async(data:{tenantId:string;planId:string;assignmentId:string;sourceRevision:number;readinessRevision:number})=>{
  if(!data?.tenantId||!data.planId||!data.assignmentId||!Number.isInteger(data.readinessRevision))throw new JobExecutionError('INVALID_REINFORCEMENT_VALIDATION_JOB',false);
  const pool=getDbPool();
  const teacher=await withTenant(pool,data.tenantId,async c=>(await c.query(`SELECT cs.teacher_id AS "userId" FROM subject_tutor_assignments a
    JOIN remediation_plans r ON r.tenant_id=a.tenant_id AND r.id=a.source_plan_id AND r.student_id=a.student_id
    JOIN learning_sessions ls ON ls.tenant_id=r.tenant_id AND ls.id=r.source_session_id
    JOIN workshop_assignments wa ON wa.tenant_id=ls.tenant_id AND wa.id=ls.assignment_id
    JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id
    WHERE a.tenant_id=$1 AND a.id=$2 AND a.source_plan_id=$3 AND a.source_revision=$4 AND a.status IN ('ASSIGNED','IN_PROGRESS')
      AND r.status IN ('ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL')`,[data.tenantId,data.assignmentId,data.planId,data.sourceRevision])).rows[0]);
  if(!teacher)throw new JobExecutionError('REINFORCEMENT_ASSIGNMENT_STALE',false);
  return new GenerateRemediationWorkshopUseCase(pool).execute({tenantId:data.tenantId,userId:teacher.userId,role:'docente'},data.planId,
    {idempotencyKey:`ready_${data.assignmentId}_${data.readinessRevision}`},{allowConfirmedGapsWhilePendingReview:true});
});
