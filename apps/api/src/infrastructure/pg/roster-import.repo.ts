import type pg from 'pg';
import crypto from 'node:crypto';
import type {
  RosterImportPreviewCounts,
  RosterImportPreviewReceipt,
  RosterImportRowPlan,
  RosterImportOperationResponse
} from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';
import type { PlanRosterImportInput } from '../../application/roster-import-planner.js';
import { OutboxService } from '../../jobs/outbox.js';

export type RosterImportJobStatus = 'PREVIEW_READY' | 'QUEUED' | 'RUNNING' | 'PARTIAL' | 'COMPLETED' | 'CANCELLED' | 'FAILED' | 'EXPIRED';

export interface RosterImportJobExecution {
  tenantId: string;
  jobId: string;
  actorId: string;
  status: RosterImportJobStatus;
  leaseGeneration: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  nextRowNumber: number;
  totalRows: number;
  failureCode: string | null;
}

export interface RosterImportWorkerLease extends RosterImportJobExecution {
  claimed: boolean;
}

export interface RosterImportExecutionCounts {
  totalRows: number;
  appliedRows: number;
  noOpRows: number;
  conflictRows: number;
  pendingRows: number;
}

export type RosterImportOperationAction = 'APPLY' | 'CANCEL' | 'RETRY';

export interface RosterImportOperationMutation {
  idempotencyKeyHash: string;
  payloadSha256: string;
  correlationId?: string;
  auditMetadata?: Record<string, string | boolean>;
}

export interface RosterImportOperationResult {
  statusCode: number;
  body: RosterImportOperationResponse;
  replayed: boolean;
}

const TERMINAL_JOB_STATUSES: RosterImportJobStatus[] = ['COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED'];

function eventId(jobId: string, generation: number, rowNumber: number): string {
  const suffix = crypto.createHash('sha256').update(`${jobId}:${generation}:${rowNumber}`).digest('hex').slice(0, 40);
  return `evt_rimp_${suffix}`;
}

function execution(row: any): RosterImportJobExecution {
  return {
    tenantId: row.tenant_id, jobId: row.id, actorId: row.actor_id, status: row.status,
    leaseGeneration: Number(row.lease_generation ?? 0), leaseOwner: row.lease_owner ?? null,
    leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
    nextRowNumber: Number(row.next_row_number ?? 2), totalRows: Number(row.total_rows),
    failureCode: row.failure_code ?? null
  };
}

export class RosterImportRepositoryError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'REQUEST_ID_REUSED' | 'OFFERING_CHANGED' | 'PREVIEW_EXPIRED' | 'PII_PURGED' | 'INVALID_CURSOR' | 'ROW_NOT_READY' | 'ROW_ALREADY_RECEIPTED' | 'ACTOR_FORBIDDEN' | 'JOB_NOT_APPLICABLE' | 'JOB_CHANGED' | 'STALE_LEASE' | 'TENANT_INACTIVE' | 'IDEMPOTENCY_CONFLICT', message: string) {
    super(message);
    this.name = 'RosterImportRepositoryError';
  }
}

export interface StoredRosterImportRow extends RosterImportRowPlan {
  name: string;
}

export interface RosterImportApplyReceipt {
  status: 'APPLIED' | 'NOOP' | 'CONFLICT';
  resultCode: string;
  completedAt: number;
}

export interface RosterImportApplyClaim {
  tenantId: string;
  jobId: string;
  rowNumber: number;
  offeringId: string;
  subjectId: string;
  periodId: string;
  offeringRevision: number;
  outcome: RosterImportRowPlan['outcome'];
  email: string;
  name: string;
  actions: RosterImportRowPlan['actions'];
  conflicts: RosterImportRowPlan['conflicts'];
  receipt: RosterImportApplyReceipt | null;
}

export interface RosterImportPreviewInput {
  id: string;
  tenantId: string;
  actorId: string;
  requestId: string;
  requestSha256: string;
  csvSha256: string;
  optionsSha256: string;
  offeringId: string;
  subjectId: string;
  periodId: string;
  offeringRevision: number;
  counts: RosterImportPreviewCounts;
  rows: StoredRosterImportRow[];
  createdAt: number;
  expiresAt: number;
  piiExpiresAt: number;
}

function receipt(row: any, now: number): RosterImportPreviewReceipt {
  return {
    id: row.id,
    requestId: row.request_id,
    status: row.status === 'PREVIEW_READY' && Number(row.expires_at) <= now ? 'EXPIRED' : row.status,
    leaseGeneration: Number(row.lease_generation ?? 0),
    offeringId: row.offering_id,
    offeringRevision: Number(row.offering_revision),
    counts: {
      totalRows: Number(row.total_rows), readyRows: Number(row.ready_rows), noOpRows: Number(row.noop_rows),
      conflictRows: Number(row.conflict_rows), userCreates: Number(row.user_creates),
      enrollments: Number(row.enrollments), teacherAssignments: Number(row.teacher_assignments)
    },
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    piiExpiresAt: Number(row.pii_expires_at),
    rowsAvailable: row.expires_at > now && row.pii_expires_at > now
  };
}

function withoutPii(action: RosterImportRowPlan['actions'][number]): Record<string, unknown> {
  const { email: _email, name: _name, ...safeAction } = action;
  return safeAction;
}

export class PgRosterImportRepository {
  constructor(private readonly pool: pg.Pool) {}

  private operationBody(job: RosterImportJobExecution, now: number): RosterImportOperationResponse {
    if (job.status === 'EXPIRED') return {
      success: false, code: 'PREVIEW_EXPIRED', message: 'La vista previa venció; genera una nueva para continuar.',
      job: {
        id: job.jobId, status: job.status, leaseGeneration: job.leaseGeneration,
        nextRowNumber: job.nextRowNumber, totalRows: job.totalRows, failureCode: job.failureCode, retryable: false
      }
    };
    return {
      success: true,
      job: {
        id: job.jobId, status: job.status, leaseGeneration: job.leaseGeneration,
        nextRowNumber: job.nextRowNumber, totalRows: job.totalRows, failureCode: job.failureCode,
        retryable: job.status === 'FAILED' && job.failureCode === 'WORKER_TRANSIENT_EXHAUSTED'
          || job.status === 'RUNNING' && job.leaseUntil !== null && job.leaseUntil <= now
      }
    };
  }

  private async replayOperation(
    client: pg.PoolClient, tenantId: string, jobId: string, action: RosterImportOperationAction,
    operation: RosterImportOperationMutation
  ): Promise<RosterImportOperationResult | null> {
    const result = await client.query(
      `SELECT payload_sha256,status_code,response_body FROM roster_import_operation_receipts
        WHERE tenant_id=$1 AND job_id=$2 AND action=$3 AND idempotency_key_hash=$4`,
      [tenantId, jobId, action, operation.idempotencyKeyHash]
    );
    if (!result.rowCount) return null;
    if (result.rows[0].payload_sha256.trim() !== operation.payloadSha256) {
      throw new RosterImportRepositoryError('IDEMPOTENCY_CONFLICT', 'La clave de operación ya se utilizó con otros datos.');
    }
    const body = typeof result.rows[0].response_body === 'string' ? JSON.parse(result.rows[0].response_body) : result.rows[0].response_body;
    return { statusCode:Number(result.rows[0].status_code), body, replayed:true };
  }

  private async saveOperation(
    client: pg.PoolClient, tenantId: string, actorId: string, jobId: string,
    action: RosterImportOperationAction, operation: RosterImportOperationMutation,
    body: RosterImportOperationResponse, statusCode: number, now: number
  ): Promise<RosterImportOperationResult> {
    await client.query(
      `INSERT INTO roster_import_operation_receipts
        (tenant_id,job_id,action,idempotency_key_hash,payload_sha256,status_code,response_body,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [tenantId,jobId,action,operation.idempotencyKeyHash,operation.payloadSha256,statusCode,JSON.stringify(body),now]
    );
    await client.query(
      `INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
       VALUES($1,$2,$3,'admin',$4,'roster_import',$5,$6,$7,$8::jsonb)`,
      [`aud_rimp_${crypto.randomUUID()}`,tenantId,actorId,`ROSTER_IMPORT_${action}`,jobId,
        operation.correlationId || `cor_${crypto.randomUUID()}`,now,
        JSON.stringify({ idempotencyKeyHash:operation.idempotencyKeyHash, payloadSha256:operation.payloadSha256, ...operation.auditMetadata })]
    );
    return { statusCode, body, replayed:false };
  }

  async loadPlannerSnapshot(tenantId: string, offeringId: string): Promise<PlanRosterImportInput['snapshot'] | null> {
    return withTenant(this.pool, tenantId, async client => {
      const offeringResult = await client.query(
        `SELECT so.id,so.tenant_id,so.subject_id,so.period_id,so.source_offering_id,so.status,so.revision,so.created_by,so.created_at,so.updated_at,
                s.faculty_id,s.code,s.name,s.credits,s.grade_level,s.default_section_capacity
           FROM subject_offerings so JOIN subjects s ON s.tenant_id=so.tenant_id AND s.id=so.subject_id
          WHERE so.tenant_id=$1 AND so.id=$2`, [tenantId, offeringId]
      );
      const row = offeringResult.rows[0];
      if (!row) return null;

      const sectionResult = await client.query(`SELECT id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution
        FROM class_sections WHERE tenant_id=$1 AND offering_id=$2 ORDER BY id`, [tenantId, offeringId]);
      const usersResult = await client.query(`SELECT id,tenant_id,email,name,role,provider,status,created_at FROM users WHERE tenant_id=$1 ORDER BY id`, [tenantId]);
      const enrollmentResult = await client.query(`SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution
        FROM enrollments WHERE tenant_id=$1 AND offering_id=$2 ORDER BY id`, [tenantId, offeringId]);

      return {
        tenantId,
        offering: {
          id: row.id, tenantId: row.tenant_id, subjectId: row.subject_id, periodId: row.period_id,
          sourceOfferingId: row.source_offering_id ?? null, status: row.status, revision: Number(row.revision),
          createdBy: row.created_by, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
        },
        subject: {
          id: row.subject_id, tenantId: row.tenant_id, facultyId: row.faculty_id, code: row.code,
          name: row.name, credits: Number(row.credits), gradeLevel: row.grade_level,
          defaultSectionCapacity: row.default_section_capacity == null ? null : Number(row.default_section_capacity)
        },
        sections: sectionResult.rows.map(section => ({
          id: section.id, tenantId: section.tenant_id, subjectId: section.subject_id,
          groupName: section.group_name, periodId: section.period_id, schedule: section.schedule,
          teacherId: section.teacher_id, capacity: Number(section.capacity), enrolledCount: Number(section.enrolled_count),
          offeringId: section.offering_id, scopeResolution: section.scope_resolution
        })),
        users: usersResult.rows.map(user => ({
          id: user.id, tenantId: user.tenant_id, email: user.email, name: user.name, role: user.role,
          provider: user.provider, status: user.status, createdAt: Number(user.created_at)
        })),
        enrollments: enrollmentResult.rows.map(enrollment => ({
          id: enrollment.id, tenantId: enrollment.tenant_id, studentId: enrollment.student_id,
          subjectId: enrollment.subject_id, sectionId: enrollment.section_id, status: enrollment.status,
          enrolledAt: Number(enrollment.enrolled_at), offeringId: enrollment.offering_id,
          scopeResolution: enrollment.scope_resolution
        }))
      } as PlanRosterImportInput['snapshot'];
    });
  }

  async createPreview(input: RosterImportPreviewInput): Promise<RosterImportPreviewReceipt> {
    return withTenant(this.pool, input.tenantId, async client => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))`,
        [`${input.tenantId}:${input.actorId}`,input.requestId]
      );
      const prior = await client.query(
        `SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND actor_id=$2 AND request_id=$3 FOR UPDATE`,
        [input.tenantId, input.actorId, input.requestId]
      );
      if (prior.rowCount) {
        if (prior.rows[0].request_sha256 !== input.requestSha256) {
          throw new RosterImportRepositoryError('REQUEST_ID_REUSED', 'El identificador de solicitud ya se utilizó con otros datos.');
        }
        return receipt(prior.rows[0], input.createdAt);
      }

      const currentOffering = await client.query(
        `SELECT subject_id,period_id,revision,status FROM subject_offerings WHERE tenant_id=$1 AND id=$2 FOR SHARE`,
        [input.tenantId, input.offeringId]
      );
      const current = currentOffering.rows[0];
      if (!current || current.subject_id !== input.subjectId || current.period_id !== input.periodId
        || Number(current.revision) !== input.offeringRevision || !['PREPARING', 'ACTIVE'].includes(current.status)) {
        throw new RosterImportRepositoryError('OFFERING_CHANGED', 'La edición académica cambió durante la vista previa; vuelve a generarla.');
      }

      await client.query(
        `INSERT INTO roster_import_jobs
          (id,tenant_id,actor_id,request_id,request_sha256,csv_sha256,options_sha256,offering_id,subject_id,period_id,offering_revision,
           status,total_rows,ready_rows,noop_rows,conflict_rows,user_creates,enrollments,teacher_assignments,created_at,expires_at,pii_expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PREVIEW_READY',$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
        [input.id,input.tenantId,input.actorId,input.requestId,input.requestSha256,input.csvSha256,input.optionsSha256,
          input.offeringId,input.subjectId,input.periodId,input.offeringRevision,input.counts.totalRows,input.counts.readyRows,
          input.counts.noOpRows,input.counts.conflictRows,input.counts.userCreates,input.counts.enrollments,
          input.counts.teacherAssignments,input.createdAt,input.expiresAt,input.piiExpiresAt]
      );

      for (let offset = 0; offset < input.rows.length; offset += 500) {
        const batch = input.rows.slice(offset, offset + 500);
        const params: unknown[] = [];
        const valueSql = batch.map((item, index) => {
          const row = item as StoredRosterImportRow;
          const actions = row.actions.map(withoutPii);
          const targetSectionId = row.actions.find(action => action.sectionId)?.sectionId ?? null;
          const start = index * 10;
          params.push(input.tenantId,input.id,row.rowNumber,row.email,row.name,row.outcome,JSON.stringify(actions),JSON.stringify(row.conflicts),row.duplicateOfRow ?? null,targetSectionId);
          return `($${start+1},$${start+2},$${start+3},$${start+4},$${start+5},$${start+6},$${start+7}::jsonb,$${start+8}::jsonb,$${start+9},$${start+10},${input.createdAt})`;
        }).join(',');
        await client.query(
          `INSERT INTO roster_import_rows(tenant_id,job_id,row_number,email,person_name,outcome,actions,conflicts,duplicate_of_row,target_section_id,created_at)
           VALUES ${valueSql}`,
          params
        );
      }

      const saved = await client.query('SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2', [input.tenantId, input.id]);
      return receipt(saved.rows[0], input.createdAt);
    });
  }

  private async assertActiveAdmin(client: pg.PoolClient, tenantId: string, actorId: string): Promise<void> {
    const result = await client.query(
      `SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND role='admin' AND status='ACTIVE' FOR SHARE`,
      [tenantId, actorId]
    );
    if (!result.rowCount) throw new RosterImportRepositoryError('ACTOR_FORBIDDEN', 'El administrador ya no puede gestionar esta importación.');
  }

  private async enqueueInTransaction(client: pg.PoolClient, tenantId: string, jobId: string, generation: number, rowNumber: number): Promise<void> {
    await OutboxService.add(client, {
      id: eventId(jobId, generation, rowNumber), tenantId, eventType: 'roster_import',
      payload: { jobId, generation, rowNumber }
    });
  }

  async queueApply(
    tenantId: string, actorId: string, jobId: string, expectedOfferingRevision: number,
    now = Date.now(), operation?: RosterImportOperationMutation
  ): Promise<RosterImportJobExecution | RosterImportOperationResult> {
    return withTenant(this.pool, tenantId, async client => {
      await this.assertActiveAdmin(client, tenantId, actorId);
      const result = await client.query(`SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, jobId]);
      if (!result.rowCount) throw new RosterImportRepositoryError('NOT_FOUND', 'La vista previa no existe.');
      let job = execution(result.rows[0]);
      const replay = operation && await this.replayOperation(client, tenantId, jobId, 'APPLY', operation);
      if (replay) return replay;
      if (Number(result.rows[0].offering_revision) !== expectedOfferingRevision) {
        throw new RosterImportRepositoryError('OFFERING_CHANGED', 'La edición académica cambió; vuelve a generar la vista previa.');
      }
      const tenant = await client.query(`SELECT status FROM tenants WHERE id=$1 FOR SHARE`, [tenantId]);
      if (tenant.rows[0]?.status !== 'ACTIVE') throw new RosterImportRepositoryError('TENANT_INACTIVE', 'La institución está suspendida.');
      if (job.status === 'PREVIEW_READY' && Number(result.rows[0].expires_at) <= now) {
        const expired = await client.query(
          `UPDATE roster_import_jobs SET status='EXPIRED',failure_code='RETENTION_EXPIRED',updated_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *`,
          [tenantId, jobId, now]
        );
        job = execution(expired.rows[0]);
        if (!operation) return job;
        return this.saveOperation(client, tenantId, actorId, jobId, 'APPLY', operation, this.operationBody(job, now), 410, now);
      }
      if (Number(result.rows[0].pii_expires_at) <= now) throw new RosterImportRepositoryError('PII_PURGED', 'La vista previa venció; genera una nueva para continuar.');
      if (job.status !== 'PREVIEW_READY') {
        if (!['QUEUED','RUNNING','PARTIAL','COMPLETED'].includes(job.status)) {
          if (TERMINAL_JOB_STATUSES.includes(job.status)) {
            if (operation) throw new RosterImportRepositoryError('JOB_NOT_APPLICABLE', 'Esta importación ya no se puede aplicar.');
            return job;
          }
          return job;
        }
        if (!operation) return job;
        return this.saveOperation(client, tenantId, actorId, jobId, 'APPLY', operation, this.operationBody(job, now), 202, now);
      }
      const offering = await client.query(
        `SELECT revision,status FROM subject_offerings
          WHERE tenant_id=$1 AND id=$2 AND subject_id=$3 AND period_id=$4 FOR SHARE`,
        [tenantId,result.rows[0].offering_id,result.rows[0].subject_id,result.rows[0].period_id]
      );
      if (!offering.rowCount || Number(offering.rows[0].revision) !== expectedOfferingRevision
        || !['PREPARING','ACTIVE'].includes(offering.rows[0].status)) {
        throw new RosterImportRepositoryError('OFFERING_CHANGED', 'La edición académica cambió; vuelve a generar la vista previa.');
      }
      const queued = await client.query(
        `UPDATE roster_import_jobs SET status='QUEUED',updated_at=$3,failure_code=NULL
          WHERE tenant_id=$1 AND id=$2 AND status='PREVIEW_READY' RETURNING *`, [tenantId, jobId, now]
      );
      if (!queued.rowCount) throw new RosterImportRepositoryError('JOB_NOT_APPLICABLE', 'La importación ya cambió de estado.');
      await this.enqueueInTransaction(client, tenantId, jobId, job.leaseGeneration, job.nextRowNumber);
      job = execution(queued.rows[0]);
      if (!operation) return job;
      return this.saveOperation(client, tenantId, actorId, jobId, 'APPLY', operation, this.operationBody(job, now), 202, now);
    });
  }

  async claimJob(tenantId: string, jobId: string, workerId: string, now = Date.now(), leaseMs = 120_000): Promise<RosterImportWorkerLease> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query(`SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, jobId]);
      if (!result.rowCount) throw new RosterImportRepositoryError('NOT_FOUND', 'La importación no existe.');
      const row = result.rows[0];
      let current = execution(row);
      if (TERMINAL_JOB_STATUSES.includes(current.status)) return { ...current, claimed: false };
      // A competing delivery must never fence or purge a worker that still owns
      // a live lease, even if the PII retention timestamp was reached meanwhile.
      if (current.status === 'RUNNING' && current.leaseUntil !== null && current.leaseUntil > now) {
        return { ...current, claimed: false };
      }
      if (Number(row.pii_expires_at) <= now || (current.status === 'PREVIEW_READY' && Number(row.expires_at) <= now)) {
        const expired = await client.query(
          `UPDATE roster_import_jobs SET status='EXPIRED',cancel_requested_at=COALESCE(cancel_requested_at,$3),
             lease_generation=lease_generation+CASE WHEN status='RUNNING' THEN 1 ELSE 0 END,
             lease_owner=NULL,lease_until=NULL,failure_code='RETENTION_EXPIRED',updated_at=$3
            WHERE tenant_id=$1 AND id=$2 RETURNING *`, [tenantId, jobId, now]
        );
        // Expiration makes PII inaccessible immediately; the bounded retention
        // pass deletes it later. Do not make a delivery path perform unbounded
        // deletion or bypass the 100-row retention batch.
        return { ...execution(expired.rows[0]), claimed: false };
      }
      const tenant = await client.query(`SELECT status FROM tenants WHERE id=$1 FOR SHARE`, [tenantId]);
      if (tenant.rows[0]?.status !== 'ACTIVE') return { ...current, claimed: false };
      if (current.status === 'RUNNING' && current.leaseUntil !== null && current.leaseUntil > now) return { ...current, claimed: false };
      if (!['QUEUED', 'PARTIAL', 'RUNNING'].includes(current.status)) return { ...current, claimed: false };
      const actor = await client.query(`SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND role='admin' AND status='ACTIVE' FOR SHARE`, [tenantId, current.actorId]);
      if (!actor.rowCount) {
        const failed = await client.query(
          `UPDATE roster_import_jobs SET status='FAILED',failure_code='ACTOR_REVOKED',lease_generation=lease_generation+1,
             lease_owner=NULL,lease_until=NULL,updated_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *`, [tenantId, jobId, now]
        );
        return { ...execution(failed.rows[0]), claimed: false };
      }
      const claimed = await client.query(
        `UPDATE roster_import_jobs SET status='RUNNING',lease_generation=lease_generation+1,lease_owner=$3,
           lease_until=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [tenantId, jobId, workerId, now + leaseMs, now]
      );
      current = execution(claimed.rows[0]);
      return { ...current, claimed: true };
    });
  }

  async nextBatchRowNumbers(tenantId: string, jobId: string, leaseGeneration: number, leaseOwner: string, limit = 100): Promise<number[]> {
    return withTenant(this.pool, tenantId, async client => {
      const job = await client.query(`SELECT next_row_number,status,lease_generation,lease_owner,lease_until
        FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2`, [tenantId, jobId]);
      const row = job.rows[0];
      if (!row || row.status !== 'RUNNING' || Number(row.lease_generation) !== leaseGeneration || row.lease_owner !== leaseOwner) {
        throw new RosterImportRepositoryError('STALE_LEASE', 'La importación cambió de worker; recupera el estado guardado.');
      }
      const result = await client.query(
        `SELECT r.row_number FROM roster_import_rows r
          WHERE r.tenant_id=$1 AND r.job_id=$2 AND r.row_number >= $3
            AND NOT EXISTS (SELECT 1 FROM roster_import_row_receipts q WHERE q.tenant_id=r.tenant_id AND q.job_id=r.job_id AND q.row_number=r.row_number)
          ORDER BY r.row_number LIMIT $4`, [tenantId, jobId, Number(row.next_row_number), Math.max(1, Math.min(100, limit))]
      );
      return result.rows.map(item => Number(item.row_number));
    });
  }

  async finishBatch(tenantId: string, jobId: string, leaseGeneration: number, leaseOwner: string, now = Date.now()): Promise<RosterImportJobExecution> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query(`SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, jobId]);
      if (!result.rowCount) throw new RosterImportRepositoryError('NOT_FOUND', 'La importación no existe.');
      const current = execution(result.rows[0]);
      if (current.status !== 'RUNNING' || current.leaseGeneration !== leaseGeneration || current.leaseOwner !== leaseOwner
        || current.leaseUntil === null || current.leaseUntil <= now) return current;
      const pending = await client.query(
        `SELECT 1 FROM roster_import_rows r WHERE r.tenant_id=$1 AND r.job_id=$2 AND r.row_number >= $3
          AND NOT EXISTS (SELECT 1 FROM roster_import_row_receipts q WHERE q.tenant_id=r.tenant_id AND q.job_id=r.job_id AND q.row_number=r.row_number)
          LIMIT 1`, [tenantId, jobId, current.nextRowNumber]
      );
      if (!pending.rowCount) {
        const done = await client.query(
          `UPDATE roster_import_jobs SET status='COMPLETED',completed_at=$4,updated_at=$4,lease_owner=NULL,lease_until=NULL,failure_code=NULL
            WHERE tenant_id=$1 AND id=$2 AND lease_generation=$3 RETURNING *`, [tenantId, jobId, leaseGeneration, now]
        );
        return execution(done.rows[0]);
      }
      const partial = await client.query(
        `UPDATE roster_import_jobs SET status='PARTIAL',updated_at=$4,lease_owner=NULL,lease_until=NULL
          WHERE tenant_id=$1 AND id=$2 AND lease_generation=$3 RETURNING *`, [tenantId, jobId, leaseGeneration, now]
      );
      const next = execution(partial.rows[0]);
      await this.enqueueInTransaction(client, tenantId, jobId, leaseGeneration, next.nextRowNumber);
      return next;
    });
  }

  async cancelJob(
    tenantId: string, actorId: string, jobId: string, now = Date.now(), operation?: RosterImportOperationMutation,
    expectedLeaseGeneration?: number
  ): Promise<RosterImportJobExecution | RosterImportOperationResult> {
    return withTenant(this.pool, tenantId, async client => {
      await this.assertActiveAdmin(client, tenantId, actorId);
      const result = await client.query(`SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, jobId]);
      if (!result.rowCount) throw new RosterImportRepositoryError('NOT_FOUND', 'La importación no existe.');
      let current = execution(result.rows[0]);
      const replay = operation && await this.replayOperation(client, tenantId, jobId, 'CANCEL', operation);
      if (replay) return replay;
      if (operation && expectedLeaseGeneration !== current.leaseGeneration) {
        throw new RosterImportRepositoryError('JOB_CHANGED', 'La importación cambió; actualiza su estado antes de cancelarla.');
      }
      if (TERMINAL_JOB_STATUSES.includes(current.status)) {
        if (!operation) return current;
        if (current.status !== 'CANCELLED') throw new RosterImportRepositoryError('JOB_NOT_APPLICABLE', 'La importación ya terminó y no puede cancelarse.');
        return this.saveOperation(client, tenantId, actorId, jobId, 'CANCEL', operation, this.operationBody(current, now), 202, now);
      }
      const cancelled = await client.query(
        `UPDATE roster_import_jobs SET status='CANCELLED',cancel_requested_at=COALESCE(cancel_requested_at,$3),
          lease_generation=lease_generation+1,lease_owner=NULL,lease_until=NULL,updated_at=$3
          WHERE tenant_id=$1 AND id=$2 RETURNING *`, [tenantId, jobId, now]
      );
      current = execution(cancelled.rows[0]);
      if (!operation) return current;
      return this.saveOperation(client, tenantId, actorId, jobId, 'CANCEL', operation, this.operationBody(current, now), 202, now);
    });
  }

  async retryJob(
    tenantId: string, actorId: string, jobId: string, now = Date.now(), operation?: RosterImportOperationMutation,
    expectedLeaseGeneration?: number
  ): Promise<RosterImportJobExecution | RosterImportOperationResult> {
    return withTenant(this.pool, tenantId, async client => {
      await this.assertActiveAdmin(client, tenantId, actorId);
      const result = await client.query(`SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, jobId]);
      if (!result.rowCount) throw new RosterImportRepositoryError('NOT_FOUND', 'La importación no existe.');
      const current = execution(result.rows[0]);
      const replay = operation && await this.replayOperation(client, tenantId, jobId, 'RETRY', operation);
      if (replay) return replay;
      if (operation && expectedLeaseGeneration !== current.leaseGeneration) {
        throw new RosterImportRepositoryError('JOB_CHANGED', 'La importación cambió; actualiza su estado antes de reintentarla.');
      }
      const tenant = await client.query(`SELECT status FROM tenants WHERE id=$1 FOR SHARE`, [tenantId]);
      if (tenant.rows[0]?.status !== 'ACTIVE') throw new RosterImportRepositoryError('TENANT_INACTIVE', 'La institución está suspendida.');
      const retryableFailed = current.status === 'FAILED' && ['WORKER_TRANSIENT_EXHAUSTED'].includes(current.failureCode || '');
      const interrupted = current.status === 'RUNNING' && current.leaseUntil !== null && current.leaseUntil <= now;
      if (!retryableFailed && !interrupted) throw new RosterImportRepositoryError('JOB_NOT_APPLICABLE', 'Esta importación no tiene un fallo recuperable para reintentar.');
      const queued = await client.query(
        `UPDATE roster_import_jobs SET status='QUEUED',failure_code=NULL,lease_generation=lease_generation+1,
          lease_owner=NULL,lease_until=NULL,updated_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *`, [tenantId, jobId, now]
      );
      const next = execution(queued.rows[0]);
      await this.enqueueInTransaction(client, tenantId, jobId, next.leaseGeneration, next.nextRowNumber);
      if (!operation) return next;
      return this.saveOperation(client, tenantId, actorId, jobId, 'RETRY', operation, this.operationBody(next, now), 202, now);
    });
  }

  async markJobFailed(tenantId: string, jobId: string, leaseGeneration: number, leaseOwner: string, code: 'ACTOR_REVOKED' | 'WORKER_PERMANENT_FAILURE', now = Date.now()): Promise<RosterImportJobExecution | null> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query(
        `UPDATE roster_import_jobs SET status='FAILED',failure_code=$5,lease_generation=lease_generation+1,
          lease_owner=NULL,lease_until=NULL,updated_at=$6
          WHERE tenant_id=$1 AND id=$2 AND status='RUNNING' AND lease_generation=$3 AND lease_owner=$4 RETURNING *`,
        [tenantId, jobId, leaseGeneration, leaseOwner, code, now]
      );
      return result.rowCount ? execution(result.rows[0]) : null;
    });
  }

  async executionCounts(tenantId: string, jobId: string): Promise<RosterImportExecutionCounts> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query(`SELECT j.total_rows,
          count(q.row_number)::int AS processed,
          count(q.row_number) FILTER (WHERE q.status='APPLIED')::int AS applied,
          count(q.row_number) FILTER (WHERE q.status='NOOP')::int AS noops,
          count(q.row_number) FILTER (WHERE q.status='CONFLICT')::int AS conflicts
        FROM roster_import_jobs j LEFT JOIN roster_import_row_receipts q ON q.tenant_id=j.tenant_id AND q.job_id=j.id
        WHERE j.tenant_id=$1 AND j.id=$2 GROUP BY j.total_rows`, [tenantId, jobId]);
      if (!result.rowCount) throw new RosterImportRepositoryError('NOT_FOUND', 'La importación no existe.');
      const row = result.rows[0]; const totalRows = Number(row.total_rows);
      return { totalRows, appliedRows: Number(row.applied), noOpRows: Number(row.noops), conflictRows: Number(row.conflicts), pendingRows: Math.max(0, totalRows - Number(row.processed)) };
    });
  }

  async getExecution(tenantId: string, jobId: string): Promise<RosterImportJobExecution | null> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query('SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2', [tenantId, jobId]);
      return result.rowCount ? execution(result.rows[0]) : null;
    });
  }

  /** Must run on the caller's already tenant-scoped transaction/client. Locks this row for at-most-once apply. */
  async claimRowInTransaction(
    client: pg.PoolClient,
    tenantId: string,
    jobId: string,
    rowNumber: number,
    now = Date.now(),
    fence?: { leaseGeneration: number; leaseOwner: string }
  ): Promise<RosterImportApplyClaim> {
    const jobResult = await client.query(
      `SELECT j.id,j.offering_id,j.subject_id,j.period_id,j.offering_revision,j.status,j.expires_at,j.pii_expires_at,
              j.lease_generation,j.lease_owner,j.lease_until,t.status AS tenant_status
         FROM roster_import_jobs j JOIN tenants t ON t.id=j.tenant_id
        WHERE j.tenant_id=$1 AND j.id=$2 FOR SHARE OF j,t`,
      [tenantId, jobId]
    );
    const job = jobResult.rows[0];
    if (!job) throw new RosterImportRepositoryError('NOT_FOUND', 'La vista previa no existe.');
    if (job.status === 'EXPIRED' || (job.status === 'PREVIEW_READY' && Number(job.expires_at) <= now)) {
      throw new RosterImportRepositoryError('PREVIEW_EXPIRED', 'La vista previa venció; genera una nueva para continuar.');
    }
    if (fence) {
      if (job.tenant_status !== 'ACTIVE') throw new RosterImportRepositoryError('TENANT_INACTIVE', 'La institución está suspendida; no se aplican más filas.');
      if (job.status !== 'RUNNING' || Number(job.lease_generation) !== fence.leaseGeneration
        || job.lease_owner !== fence.leaseOwner || Number(job.lease_until) <= now) {
        throw new RosterImportRepositoryError('STALE_LEASE', 'El worker perdió su lease; recupera el estado guardado.');
      }
      if (Number(job.pii_expires_at) <= now) throw new RosterImportRepositoryError('PII_PURGED', 'La retención de datos de la vista previa venció.');
    }
    const rowResult = await client.query(
      `SELECT row_number,email,person_name,outcome,actions,conflicts
         FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2 AND row_number=$3 FOR UPDATE`,
      [tenantId, jobId, rowNumber]
    );
    const row = rowResult.rows[0];
    if (!row) {
      if (Number(job.pii_expires_at) <= now) throw new RosterImportRepositoryError('PII_PURGED', 'Los datos personales de esta vista previa ya se purgaron.');
      throw new RosterImportRepositoryError('NOT_FOUND', 'La fila de la vista previa no existe.');
    }
    const prior = await client.query(
      `SELECT status,result_code,completed_at FROM roster_import_row_receipts
        WHERE tenant_id=$1 AND job_id=$2 AND row_number=$3`,
      [tenantId, jobId, rowNumber]
    );
    const actions = (row.actions as Array<Record<string, unknown>>).map(action => ({
      ...action,
      email: row.email,
      ...(action.type === 'CREATE_USER' ? { name: row.person_name } : {})
    })) as RosterImportRowPlan['actions'];
    return {
      tenantId,
      jobId,
      rowNumber: Number(row.row_number),
      offeringId: job.offering_id,
      subjectId: job.subject_id,
      periodId: job.period_id,
      offeringRevision: Number(job.offering_revision),
      outcome: row.outcome,
      email: row.email,
      name: row.person_name,
      actions,
      conflicts: row.conflicts,
      receipt: prior.rowCount ? {
        status: prior.rows[0].status,
        resultCode: prior.rows[0].result_code,
        completedAt: Number(prior.rows[0].completed_at)
      } : null
    };
  }

  /** Persist the completion marker on the same transaction as academic and identity writes. */
  async commitReceiptInTransaction(
    client: pg.PoolClient,
    input: { tenantId: string; jobId: string; rowNumber: number; status: RosterImportApplyReceipt['status']; resultCode: string; completedAt: number },
    fence?: { leaseGeneration: number; leaseOwner: string; leaseMs?: number }
  ): Promise<void> {
    await client.query(
      `INSERT INTO roster_import_row_receipts(tenant_id,job_id,row_number,status,result_code,completed_at)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [input.tenantId, input.jobId, input.rowNumber, input.status, input.resultCode, input.completedAt]
    );
    if (fence) {
      const renewed = await client.query(
        `UPDATE roster_import_jobs SET next_row_number=GREATEST(next_row_number,$5),lease_until=$6,updated_at=$7
          WHERE tenant_id=$1 AND id=$2 AND status='RUNNING' AND lease_generation=$3 AND lease_owner=$4 AND lease_until>$7`,
        [input.tenantId,input.jobId,fence.leaseGeneration,fence.leaseOwner,input.rowNumber+1,
          input.completedAt + (fence.leaseMs ?? 120_000),input.completedAt]
      );
      if (renewed.rowCount !== 1) throw new RosterImportRepositoryError('STALE_LEASE', 'El worker perdió su lease antes de confirmar la fila.');
    }
  }

  async findByRequestId(tenantId: string, actorId: string, requestId: string, requestSha256: string, now = Date.now()): Promise<RosterImportPreviewReceipt | null> {
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query('SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND actor_id=$2 AND request_id=$3',[tenantId,actorId,requestId]);
      if(!result.rowCount)return null;
      if(result.rows[0].request_sha256!==requestSha256)throw new RosterImportRepositoryError('REQUEST_ID_REUSED','El identificador de solicitud ya se utilizó con otros datos.');
      return receipt(result.rows[0],now);
    });
  }

  async get(tenantId: string, id: string, now = Date.now()): Promise<RosterImportPreviewReceipt | null> {
    return withTenant(this.pool, tenantId, async client => {
      await client.query(`UPDATE roster_import_jobs SET status='EXPIRED',updated_at=$3
        WHERE tenant_id=$1 AND id=$2 AND expires_at<=$3 AND status='PREVIEW_READY'`, [tenantId,id,now]);
      const result = await client.query('SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2', [tenantId,id]);
      return result.rows[0] ? receipt(result.rows[0], now) : null;
    });
  }

  async list(tenantId: string, cursor: { createdAt: number; id: string } | null, limit: number, now = Date.now()): Promise<{ jobs: RosterImportPreviewReceipt[]; nextCursor: { createdAt: number; id: string } | null }> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query(
        `SELECT * FROM roster_import_jobs WHERE tenant_id=$1 AND pii_expires_at>$2
          AND ($3::bigint IS NULL OR (created_at,id)<($3,$4::varchar))
         ORDER BY created_at DESC,id DESC LIMIT $5`,
        [tenantId,now,cursor?.createdAt ?? null,cursor?.id ?? null,limit+1]
      );
      const hasMore = result.rows.length > limit;
      const rows = result.rows.slice(0,limit);
      const last = hasMore ? rows[rows.length-1] : undefined;
      return { jobs: rows.map(row => receipt(row,now)), nextCursor: last ? { createdAt:Number(last.created_at), id:last.id } : null };
    });
  }

  async listRows(tenantId: string, jobId: string, cursor: number | null, limit: number, now = Date.now()): Promise<{ rows: Array<{ plan: RosterImportRowPlan; name: string }>; nextCursor: number | null }> {
    return withTenant(this.pool, tenantId, async client => {
      const job = await client.query('SELECT expires_at,pii_expires_at,offering_revision FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2', [tenantId,jobId]);
      if (!job.rowCount) throw new RosterImportRepositoryError('NOT_FOUND','La vista previa no existe.');
      if (Number(job.rows[0].expires_at) <= now) throw new RosterImportRepositoryError('PREVIEW_EXPIRED','La vista previa venció; genera una nueva para continuar.');
      if (Number(job.rows[0].pii_expires_at) <= now) throw new RosterImportRepositoryError('PII_PURGED','Los datos personales de esta vista previa ya se purgaron.');
      const result = await client.query(
        `SELECT row_number,email,person_name,outcome,actions,conflicts,duplicate_of_row
           FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2 AND ($3::integer IS NULL OR row_number>$3)
          ORDER BY row_number LIMIT $4`, [tenantId,jobId,cursor,limit+1]
      );
      const hasMore = result.rows.length > limit;
      const source = result.rows.slice(0,limit);
      const rows = source.map(row => {
        const actions = (row.actions as Array<Record<string, unknown>>).map(action => ({
          ...action, email: row.email, ...(action.type === 'CREATE_USER' ? { name: row.person_name } : {})
        }));
        return {
          name: row.person_name,
          plan: {
            rowNumber: Number(row.row_number), email: row.email, outcome: row.outcome, actions,
            conflicts: row.conflicts, ...(row.duplicate_of_row ? { duplicateOfRow:Number(row.duplicate_of_row) } : {}),
            expectedOfferingRevision: Number(job.rows[0].offering_revision)
          } as RosterImportRowPlan
        };
      });
      return { rows, nextCursor: hasMore ? Number(source[source.length-1].row_number) : null };
    });
  }

  async errorRows(tenantId: string, jobId: string, now = Date.now()): Promise<Array<{ rowNumber:number; email:string; name:string; conflicts:Array<{code:string;message:string}> }>> {
    return withTenant(this.pool, tenantId, async client => {
      const job = await client.query('SELECT expires_at,pii_expires_at FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2', [tenantId,jobId]);
      if (!job.rowCount) throw new RosterImportRepositoryError('NOT_FOUND','La vista previa no existe.');
      if (Number(job.rows[0].pii_expires_at) <= now) throw new RosterImportRepositoryError('PII_PURGED','Los datos personales de esta vista previa ya se purgaron.');
      if (Number(job.rows[0].expires_at) <= now) throw new RosterImportRepositoryError('PREVIEW_EXPIRED','La vista previa venció; genera una nueva para continuar.');
      const result = await client.query(
        `SELECT row_number,email,person_name,conflicts FROM roster_import_rows
          WHERE tenant_id=$1 AND job_id=$2 AND outcome='CONFLICT' ORDER BY row_number`, [tenantId,jobId]
      );
      return result.rows.map(row => ({ rowNumber:Number(row.row_number), email:row.email, name:row.person_name, conflicts:row.conflicts }));
    });
  }

  async purgeExpiredPii(tenantId: string, now = Date.now()): Promise<number> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await this.purgeExpiredPiiInTransaction(client, tenantId, now);
      return result.purgedRowsCount;
    });
  }

  async purgeExpiredPiiInTransaction(
    client: pg.PoolClient, tenantId: string, now: number, batchSize = 100
  ): Promise<{ expiredJobsCount: number; purgedRowsCount: number }> {
    const requested = Number.isFinite(batchSize) ? Math.trunc(batchSize) : 100;
    const limit = Math.max(1, Math.min(100, requested));
    const expiredPreviews = await client.query(
      `WITH due AS (
         SELECT tenant_id,id FROM roster_import_jobs
          WHERE tenant_id=$1 AND status='PREVIEW_READY' AND expires_at<=$2
          ORDER BY expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED
       )
       UPDATE roster_import_jobs j SET status='EXPIRED',failure_code='RETENTION_EXPIRED',updated_at=$2
         FROM due d WHERE j.tenant_id=d.tenant_id AND j.id=d.id`,
      [tenantId, now, limit]
    );
    const expiredPiiJobs = await client.query(
      `WITH due AS (
         SELECT tenant_id,id,status FROM roster_import_jobs
          WHERE tenant_id=$1 AND pii_expires_at<=$2
            AND (status IN ('PREVIEW_READY','QUEUED','PARTIAL')
              OR (status='RUNNING' AND lease_until<=$2))
          ORDER BY pii_expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED
       )
       UPDATE roster_import_jobs j SET status='EXPIRED',
         cancel_requested_at=COALESCE(j.cancel_requested_at,$2),
         lease_generation=j.lease_generation+CASE WHEN j.status='RUNNING' THEN 1 ELSE 0 END,
         lease_owner=NULL,lease_until=NULL,failure_code='RETENTION_EXPIRED',updated_at=$2
        FROM due d WHERE j.tenant_id=d.tenant_id AND j.id=d.id`,
      [tenantId, now, limit]
    );
    const purgedRows = await client.query(
      `WITH due AS (
         SELECT r.tenant_id,r.job_id,r.row_number
           FROM roster_import_rows r
           JOIN roster_import_jobs j ON j.tenant_id=r.tenant_id AND j.id=r.job_id
          WHERE r.tenant_id=$1 AND j.pii_expires_at<=$2
            AND j.status IN ('COMPLETED','CANCELLED','FAILED','EXPIRED')
          ORDER BY j.pii_expires_at,j.id,r.row_number
          LIMIT $3 FOR UPDATE OF r SKIP LOCKED
       )
       DELETE FROM roster_import_rows r USING due d
        WHERE r.tenant_id=d.tenant_id AND r.job_id=d.job_id AND r.row_number=d.row_number`,
      [tenantId, now, limit]
    );
    return {
      expiredJobsCount: (expiredPreviews.rowCount ?? 0) + (expiredPiiJobs.rowCount ?? 0),
      purgedRowsCount: purgedRows.rowCount ?? 0
    };
  }

  static newId(): string { return `rimp_${crypto.randomUUID()}`; }
}
