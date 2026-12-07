import crypto from 'node:crypto';
import type pg from 'pg';
import {
  RosterImportOptionsSchema,
  RosterImportPreviewRequestSchema,
  RosterImportPreviewReceiptSchema,
  RosterImportPreviewCountsSchema,
  RosterImportRowPlanSchema,
  type RosterImportPreviewRequest,
  type RosterImportPreviewReceipt,
  type RosterImportRowPlan
} from '@plataforma/contracts';
import { PgRosterImportRepository, RosterImportRepositoryError, type StoredRosterImportRow, type RosterImportJobExecution, type RosterImportExecutionCounts, type RosterImportOperationAction, type RosterImportOperationMutation, type RosterImportOperationResult } from '../infrastructure/pg/roster-import.repo.js';
import { PgAcademicRepository } from '../infrastructure/pg/academic.repo.js';
import { PgAuditRepository } from '../infrastructure/pg/audit.repo.js';
import { PgUserRepository } from '../infrastructure/pg/user.repo.js';
import { RosterImportApplier } from './roster-import-applier.js';
import { RosterCsvParseError, parseRosterCsv } from './roster-csv-parser.js';
import { planRosterImport, RosterImportPlannerError } from './roster-import-planner.js';

const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
const PII_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 100;

export class RosterImportServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'RosterImportServiceError';
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeCsvRows(csvContent: string, delimiter: RosterImportPreviewRequest['delimiter']) {
  return parseRosterCsv(csvContent, { delimiter }).map((row, index) => ({
    rowNumber: index + 2,
    email: safeString(row.email, 320),
    name: safeString(row.name, 255),
    ...(row.role ? { role: safeString(row.role, 64) } : {}),
    ...(row.ssoGroups ? { ssoGroups: row.ssoGroups } : {}),
    ...(row.subjectCode ? { subjectCode: safeString(row.subjectCode, 64) } : {}),
    ...(row.sectionId ? { sectionId: safeString(row.sectionId, 128) } : {})
  }));
}

function countsFor(rows: RosterImportRowPlan[]) {
  const counts = {
    totalRows: rows.length,
    readyRows: rows.filter(row => row.outcome === 'READY').length,
    noOpRows: rows.filter(row => row.outcome === 'NOOP').length,
    conflictRows: rows.filter(row => row.outcome === 'CONFLICT').length,
    userCreates: rows.reduce((count,row) => count + row.actions.filter(action => action.type === 'CREATE_USER').length, 0),
    enrollments: rows.reduce((count,row) => count + row.actions.filter(action => action.type === 'ENROLL_STUDENT').length, 0),
    teacherAssignments: rows.reduce((count,row) => count + row.actions.filter(action => action.type === 'ASSIGN_TEACHER').length, 0)
  };
  return RosterImportPreviewCountsSchema.parse(counts);
}

function escapeCsvCell(value: unknown): string {
  let text = String(value ?? '');
  if (/^[\s\u0000-\u001f\u007f]*[=+\-@]/u.test(text)) text = `'${text}`;
  return /[",\r\n\t]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}

function encodeCursor(cursor: { createdAt: number; id: string } | null): string | null {
  return cursor ? Buffer.from(JSON.stringify(cursor)).toString('base64url') : null;
}

function decodeCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(value.createdAt) || typeof value.id !== 'string' || value.id.length > 64) throw new Error();
    return { createdAt: value.createdAt, id: value.id };
  } catch {
    throw new RosterImportServiceError(400, 'INVALID_CURSOR', 'El cursor de paginación no es válido.');
  }
}

export class RosterImportService {
  private readonly repository: PgRosterImportRepository;
  private readonly applier: RosterImportApplier;

  constructor(pool: pg.Pool, applier?: RosterImportApplier) {
    this.repository = new PgRosterImportRepository(pool);
    const auditRepo = new PgAuditRepository(pool);
    this.applier = applier ?? new RosterImportApplier(
      new PgUserRepository(pool), new PgAcademicRepository(pool, auditRepo), this.repository
    );
  }

  private operationMutation(
    action: RosterImportOperationAction, idempotencyKey: string, payload: Record<string, unknown>,
    correlationId?: string, auditMetadata?: Record<string, string | boolean>
  ): RosterImportOperationMutation {
    const normalizedKey = idempotencyKey.trim();
    if (normalizedKey.length < 16 || normalizedKey.length > 128) {
      throw new RosterImportServiceError(400, 'INVALID_IDEMPOTENCY_KEY', 'La clave de operación no es válida.');
    }
    return {
      idempotencyKeyHash:sha256(normalizedKey),
      payloadSha256:sha256(JSON.stringify(payload)),
      correlationId:typeof correlationId === 'string' && correlationId.length <= 64 ? correlationId : undefined,
      auditMetadata
    };
  }

  async apply(
    tenantId: string, actorId: string, jobId: string, expectedOfferingRevision: number,
    now = Date.now(), request?: { idempotencyKey:string; correlationId?:string }
  ): Promise<RosterImportJobExecution | RosterImportOperationResult> {
    if (!Number.isInteger(expectedOfferingRevision) || expectedOfferingRevision < 1) {
      throw new RosterImportServiceError(400, 'INVALID_OFFERING_REVISION', 'La revisión académica no es válida.');
    }
    const operation = request ? this.operationMutation('APPLY',request.idempotencyKey,{expectedOfferingRevision},request.correlationId) : undefined;
    return this.repository.queueApply(tenantId, actorId, jobId, expectedOfferingRevision, now, operation);
  }

  async cancel(
    tenantId: string, actorId: string, jobId: string, now = Date.now(),
    request?: { idempotencyKey:string; expectedLeaseGeneration:number; reason?:string; correlationId?:string }
  ): Promise<RosterImportJobExecution | RosterImportOperationResult> {
    const reason = request?.reason;
    const operation = request ? this.operationMutation('CANCEL',request.idempotencyKey,
      { expectedLeaseGeneration:request.expectedLeaseGeneration,reason:reason || null },request.correlationId,
      reason ? { reasonCode:reason } : { reasonCode:'NOT_PROVIDED' }) : undefined;
    return this.repository.cancelJob(tenantId, actorId, jobId, now, operation, request?.expectedLeaseGeneration);
  }

  async retry(
    tenantId: string, actorId: string, jobId: string, now = Date.now(),
    request?: { idempotencyKey:string; expectedLeaseGeneration:number; correlationId?:string }
  ): Promise<RosterImportJobExecution | RosterImportOperationResult> {
    const operation = request ? this.operationMutation('RETRY',request.idempotencyKey,
      { expectedLeaseGeneration:request.expectedLeaseGeneration },request.correlationId) : undefined;
    return this.repository.retryJob(tenantId, actorId, jobId, now, operation, request?.expectedLeaseGeneration);
  }

  async runQueuedBatch(input: { tenantId: string; jobId: string; eventId?: string }, now = Date.now()): Promise<{ job: RosterImportJobExecution; counts: RosterImportExecutionCounts }> {
    const workerId = `roster-${process.pid}-${crypto.randomUUID()}`;
    const leaseMs = 30_000;
    const lease = await this.repository.claimJob(input.tenantId, input.jobId, workerId, now, leaseMs);
    if (!lease.claimed) {
      return { job: lease, counts: await this.repository.executionCounts(input.tenantId, input.jobId) };
    }
    try {
      const rows = await this.repository.nextBatchRowNumbers(input.tenantId, input.jobId, lease.leaseGeneration, workerId, 100);
      for (const rowNumber of rows) {
        await this.applier.applyRowInTransaction(input.tenantId, input.jobId, rowNumber, lease.actorId,
          input.eventId || `roster_import_${input.jobId}`, { leaseGeneration: lease.leaseGeneration, leaseOwner: workerId, leaseMs });
      }
      const job = await this.repository.finishBatch(input.tenantId, input.jobId, lease.leaseGeneration, workerId, Date.now());
      return { job, counts: await this.repository.executionCounts(input.tenantId, input.jobId) };
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const status = (error as { status?: number })?.status;
      if (status === 403 || code === 'ROSTER_IMPORT_ACTOR_FORBIDDEN' || code === 'ACTOR_FORBIDDEN') {
        const failed = await this.repository.markJobFailed(input.tenantId, input.jobId, lease.leaseGeneration, workerId, 'ACTOR_REVOKED');
        const job = failed ?? await this.repository.getExecution(input.tenantId, input.jobId) ?? lease;
        return { job, counts: await this.repository.executionCounts(input.tenantId, input.jobId) };
      }
      if (['STALE_LEASE','TENANT_INACTIVE','PREVIEW_EXPIRED','PII_PURGED'].includes(code || '')) {
        const job = await this.repository.getExecution(input.tenantId, input.jobId) ?? lease;
        return { job, counts: await this.repository.executionCounts(input.tenantId, input.jobId) };
      }
      throw error;
    }
  }

  async preview(input: unknown, tenantId: string, actorId: string, now = Date.now()): Promise<RosterImportPreviewReceipt> {
    let request: RosterImportPreviewRequest;
    try { request = RosterImportPreviewRequestSchema.parse(input); }
    catch { throw new RosterImportServiceError(400, 'INVALID_PREVIEW_REQUEST', 'La solicitud de vista previa no cumple el formato requerido.'); }

    const options = RosterImportOptionsSchema.parse({
      tenantId, offeringId: request.offeringId, expectedOfferingRevision: request.expectedOfferingRevision,
      defaultRole: request.defaultRole, groupRoleMappings: request.groupRoleMappings
    });
    await this.repository.purgeExpiredPii(tenantId, now);

    const csvSha256 = sha256(request.csvContent);
    const optionsSha256 = sha256(JSON.stringify({ offeringId: options.offeringId,
      expectedOfferingRevision: options.expectedOfferingRevision, defaultRole: options.defaultRole,
      groupRoleMappings: options.groupRoleMappings, delimiter: request.delimiter }));
    const requestSha256 = sha256(`${csvSha256}:${optionsSha256}`);
    const previous = await this.repository.findByRequestId(tenantId,actorId,request.requestId,requestSha256,now);
    if (previous) return RosterImportPreviewReceiptSchema.parse(previous);

    let rows;
    try { rows = normalizeCsvRows(request.csvContent, request.delimiter); }
    catch (error) {
      if (error instanceof RosterCsvParseError) throw new RosterImportServiceError(400, 'ROSTER_CSV_INVALID', 'El archivo CSV tiene una estructura inválida. Revisa encabezados, delimitador y filas.');
      throw error;
    }

    const snapshot = await this.repository.loadPlannerSnapshot(tenantId, request.offeringId);
    if (!snapshot) throw new RosterImportServiceError(404, 'NOT_FOUND', 'La edición académica no existe en esta institución.');

    let plans: RosterImportRowPlan[];
    try { plans = planRosterImport({ options, snapshot, rows }); }
    catch (error) {
      if (error instanceof RosterImportPlannerError) {
        const status = error.code === 'OFFERING_REVISION_MISMATCH' ? 409 : error.code === 'INVALID_ROW_ORDER' ? 400 : 409;
        throw new RosterImportServiceError(status, error.code, error.message);
      }
      throw error;
    }

    const storedRows: StoredRosterImportRow[] = plans.map((plan,index) => ({
      ...plan, name: safeString(rows[index]?.name,255)
    }));
    const receipt = await this.repository.createPreview({
      id: PgRosterImportRepository.newId(), tenantId, actorId, requestId: request.requestId,
      requestSha256, csvSha256, optionsSha256, offeringId: snapshot.offering.id,
      subjectId: snapshot.offering.subjectId, periodId: snapshot.offering.periodId,
      offeringRevision: snapshot.offering.revision, counts: countsFor(plans), rows: storedRows,
      createdAt: now, expiresAt: now + PREVIEW_TTL_MS, piiExpiresAt: now + PII_TTL_MS
    });
    return RosterImportPreviewReceiptSchema.parse(receipt);
  }

  async list(tenantId: string, cursor: string | undefined, limit = 50, now = Date.now()) {
    await this.repository.purgeExpiredPii(tenantId, now);
    const boundedLimit = Math.max(1,Math.min(MAX_PAGE_SIZE,Math.trunc(limit)));
    const page = await this.repository.list(tenantId,decodeCursor(cursor),boundedLimit,now);
    return { jobs: page.jobs.map(job => RosterImportPreviewReceiptSchema.parse(job)), nextCursor: encodeCursor(page.nextCursor) };
  }

  async get(tenantId: string, jobId: string, now = Date.now()): Promise<RosterImportPreviewReceipt> {
    await this.repository.purgeExpiredPii(tenantId, now);
    const job = await this.repository.get(tenantId,jobId,now);
    if (!job) throw new RosterImportServiceError(404,'NOT_FOUND','La vista previa no existe.');
    return RosterImportPreviewReceiptSchema.parse(job);
  }

  async rows(tenantId: string, jobId: string, cursor: number | undefined, limit = 50, now = Date.now()) {
    const job = await this.get(tenantId,jobId,now);
    if (job.status === 'EXPIRED') throw new RosterImportServiceError(410,'PREVIEW_EXPIRED','La vista previa venció; genera una nueva para continuar.');
    if (!job.rowsAvailable) throw new RosterImportServiceError(410,'PII_PURGED','Los datos personales de esta vista previa ya se purgaron.');
    const page = await this.repository.listRows(tenantId,jobId,cursor ?? null,Math.max(1,Math.min(MAX_PAGE_SIZE,Math.trunc(limit))),now);
    return {
      job,
      rows: page.rows.map(row => RosterImportRowPlanSchema.parse(row.plan)),
      nextCursor: page.nextCursor
    };
  }

  async exportErrors(tenantId: string, jobId: string, now = Date.now()): Promise<string> {
    const job = await this.get(tenantId,jobId,now);
    if (job.status === 'EXPIRED') throw new RosterImportServiceError(410,'PREVIEW_EXPIRED','La vista previa venció; genera una nueva para continuar.');
    if (!job.rowsAvailable) throw new RosterImportServiceError(410,'PII_PURGED','Los datos personales de esta vista previa ya se purgaron.');
    const rows = await this.repository.errorRows(tenantId,jobId,now);
    const lines = [['fila','correo','nombre','codigos','motivos'].map(escapeCsvCell).join(',')];
    for (const row of rows) {
      lines.push([row.rowNumber,row.email,row.name,row.conflicts.map(item=>item.code).join('; '),row.conflicts.map(item=>item.message).join('; ')]
        .map(escapeCsvCell).join(','));
    }
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }
}
