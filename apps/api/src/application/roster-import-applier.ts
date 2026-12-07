import crypto from 'node:crypto';
import { ClassSection, Enrollment, User } from '@plataforma/domain';
import type { AuditEventDto, RosterImportRowPlan } from '@plataforma/contracts';
import type { PgAcademicRepository } from '../infrastructure/pg/academic.repo.js';
import type { PgRosterImportRepository, RosterImportApplyClaim, RosterImportApplyReceipt } from '../infrastructure/pg/roster-import.repo.js';
import type { PgUserRepository } from '../infrastructure/pg/user.repo.js';

export interface RosterImportApplyResult {
  status: 'APPLIED' | 'NOOP' | 'CONFLICT';
  resultCode: string;
  rowNumber: number;
  replayed: boolean;
}

function rowConflict(code = 'ROW_REVALIDATION_CONFLICT') {
  return Object.assign(new Error('La fila cambió desde la vista previa; genera una nueva para continuar.'), {
    code,
    status: 409
  });
}

function isPermanentConflict(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  const status = (error as { status?: number })?.status;
  return status === 409 || status === 422 || code === '23505' || code === '23503';
}

function sameRoleAndActive(user: User, role: string): boolean {
  return user.status === 'ACTIVE' && user.role === role;
}

export class RosterImportApplier {
  constructor(
    private readonly userRepo: PgUserRepository,
    private readonly academicRepo: PgAcademicRepository,
    private readonly rosterRepo: PgRosterImportRepository,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * Applies one preview row in the only tenant transaction. `withWriteTransaction`
   * supplies its PoolClient as arg two; all repositories below use that client
   * directly and must not call a public method that opens another transaction.
   */
  async applyRowInTransaction(
    tenantId: string,
    jobId: string,
    rowNumber: number,
    actorId: string,
    correlationId: string,
    fence?: { leaseGeneration: number; leaseOwner: string; leaseMs?: number }
  ): Promise<RosterImportApplyResult> {
    const now = this.now();
    return this.academicRepo.withWriteTransaction(tenantId, async (unit, client) => {
      const actor = await this.userRepo.findByIdInTransaction(client, tenantId, actorId);
      if (!actor || actor.status !== 'ACTIVE' || actor.role !== 'admin') {
        throw Object.assign(new Error('El actor ya no tiene permiso para aplicar importaciones.'), {
          code: 'ROSTER_IMPORT_ACTOR_FORBIDDEN',
          status: 403
        });
      }

      const claim = await this.rosterRepo.claimRowInTransaction(client, tenantId, jobId, rowNumber, now, fence);
      if (claim.receipt) return this.fromReceipt(claim);

      const record = async (
        status: RosterImportApplyReceipt['status'],
        resultCode: string
      ): Promise<RosterImportApplyResult> => {
        await this.rosterRepo.commitReceiptInTransaction(client, {
          tenantId,
          jobId,
          rowNumber,
          status,
          resultCode,
          completedAt: now
        }, fence);
        return { status, resultCode, rowNumber, replayed: false };
      };

      const appendAudit = async (status: string, resultCode: string, actionTypes: string[]) => {
        const event: AuditEventDto = {
          id: `aud_${crypto.randomUUID()}`,
          tenantId,
          actorId: actor.id,
          actorRole: actor.role,
          action: `ROSTER_IMPORT_ROW_${status}`,
          entity: 'roster_import_row',
          entityId: `${jobId}:${rowNumber}`,
          correlationId,
          timestamp: now,
          metadata: { jobId, rowNumber, resultCode, actions: actionTypes }
        };
        await unit.appendAudit(event);
      };
      const rejectBeforeEffects = async (resultCode: string): Promise<RosterImportApplyResult> => {
        await appendAudit('CONFLICT', resultCode, claim.actions.map(action => action.type));
        return record('CONFLICT', resultCode);
      };

      if (claim.outcome === 'CONFLICT') {
        await appendAudit('CONFLICT', 'PREVIEW_CONFLICT', []);
        return record('CONFLICT', 'PREVIEW_CONFLICT');
      }
      const revisionMismatch = claim.actions.some(action =>
        (action.type === 'ENROLL_STUDENT' || action.type === 'ASSIGN_TEACHER')
          ? action.expectedOfferingRevision !== claim.offeringRevision
          : action.expectedOfferingRevision !== undefined && action.expectedOfferingRevision !== claim.offeringRevision
      );
      if (revisionMismatch) {
        await appendAudit('CONFLICT', 'PREVIEW_REVISION_MISMATCH', claim.actions.map(action => action.type));
        return record('CONFLICT', 'PREVIEW_REVISION_MISMATCH');
      }
      if (claim.actions.every(action => action.type === 'NOOP')) {
        await appendAudit('NOOP', 'ALREADY_SATISFIED', ['NOOP']);
        return record('NOOP', 'ALREADY_SATISFIED');
      }

      // The preview CAS belongs to subject_offerings.revision. The academic write
      // unit takes a separate CAS against the tenant-wide settings revision.
      // Lock the tenant gate first (same order as PgAcademicRepository), then the
      // selected offering; do both before creating a user so rejected rows stay atomic.
      let tenantWriteRevision: number | undefined;
      if (claim.actions.some(action => action.type === 'ENROLL_STUDENT' || action.type === 'ASSIGN_TEACHER')) {
        const gateResult = await client.query(
          `SELECT offering_mode,offering_revision,readiness_receipt
             FROM academic_tenant_settings WHERE tenant_id=$1 FOR UPDATE`,
          [tenantId]
        );
        const gate = gateResult.rows[0];
        if (!gate || gate.offering_mode !== 'ACTIVE') return rejectBeforeEffects('OFFERING_NOT_ACTIVE');
        if ((gate.readiness_receipt as { suspension?: { status?: string } } | null)?.suspension?.status === 'SUSPENDED') {
          return rejectBeforeEffects('ACADEMIC_ADMISSIONS_SUSPENDED');
        }
        tenantWriteRevision = Number(gate.offering_revision);
        if (!Number.isSafeInteger(tenantWriteRevision) || tenantWriteRevision < 1) return rejectBeforeEffects('INVALID_TENANT_OFFERING_REVISION');

        const offerResult = await client.query(
          `SELECT subject_id,period_id,status,revision FROM subject_offerings
            WHERE tenant_id=$1 AND id=$2 FOR SHARE`,
          [tenantId, claim.offeringId]
        );
        const offering = offerResult.rows[0];
        if (!offering || offering.subject_id !== claim.subjectId || offering.period_id !== claim.periodId
          || offering.status !== 'ACTIVE' || Number(offering.revision) !== claim.offeringRevision) {
          return rejectBeforeEffects('OFFERING_CHANGED');
        }
      }

      const role = claim.actions.find(action => action.role)?.role;
      if (!role) {
        await appendAudit('CONFLICT', 'INVALID_PREVIEW_ACTIONS', []);
        return record('CONFLICT', 'INVALID_PREVIEW_ACTIONS');
      }

      // Serialize imports for this tenant/email. The unique tenant email index
      // remains the final guard against an institutional manual-create race.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [tenantId, claim.email.trim().toLowerCase()]);
      let user = await this.userRepo.findByEmailInTransaction(client, tenantId, claim.email);
      const createAction = claim.actions.find(action => action.type === 'CREATE_USER');
      if (user && !sameRoleAndActive(user, role)) {
        await appendAudit('CONFLICT', 'USER_CHANGED', claim.actions.map(action => action.type));
        return record('CONFLICT', 'USER_CHANGED');
      }
      if (!user && !createAction) {
        await appendAudit('CONFLICT', 'USER_MISSING', claim.actions.map(action => action.type));
        return record('CONFLICT', 'USER_MISSING');
      }

      if (claim.actions.some(action => action.type === 'ENROLL_STUDENT') && user) {
        const enrollment = await client.query(
          `SELECT id,offering_id,status FROM enrollments
            WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3 AND offering_id=$4
            ORDER BY enrolled_at DESC,id DESC LIMIT 1 FOR UPDATE`,
          [tenantId, user.id, claim.subjectId, claim.offeringId]
        );
        if (enrollment.rowCount) {
          const existing = enrollment.rows[0];
          if (existing.offering_id === claim.offeringId && ['ACTIVE', 'PENDING_GROUP'].includes(existing.status)) {
            await appendAudit('NOOP', 'ENROLLMENT_ALREADY_EXISTS', ['NOOP']);
            return record('NOOP', 'ENROLLMENT_ALREADY_EXISTS');
          }
          await appendAudit('CONFLICT', 'ENROLLMENT_EXISTS', claim.actions.map(action => action.type));
          return record('CONFLICT', 'ENROLLMENT_EXISTS');
        }
      }

      await client.query('SAVEPOINT roster_import_row_effects');
      try {
        if (!user && createAction) {
          const newUser = new User(
            `usr_${crypto.randomUUID()}`,
            tenantId,
            claim.email.trim().toLowerCase(),
            createAction.name || claim.name,
            createAction.role || role,
            'local',
            'ACTIVE',
            now
          );
          await client.query('SAVEPOINT roster_import_user_create');
          try {
            await this.userRepo.saveInTransaction(client, newUser);
            await client.query('RELEASE SAVEPOINT roster_import_user_create');
            user = newUser;
          } catch (error) {
            if ((error as { code?: string })?.code !== '23505') throw error;
            await client.query('ROLLBACK TO SAVEPOINT roster_import_user_create');
            await client.query('RELEASE SAVEPOINT roster_import_user_create');
            user = await this.userRepo.findByEmailInTransaction(client, tenantId, claim.email);
            if (!user || !sameRoleAndActive(user, role)) throw rowConflict('USER_CHANGED');
          }
        }
        if (!user) throw rowConflict('USER_MISSING');

        let createdEnrollment = false;
        let assignedTeacher = false;
        for (const action of claim.actions) {
          if (action.type === 'CREATE_USER' || action.type === 'NOOP') continue;
          if (action.type === 'ENROLL_STUDENT') {
            if (action.expectedOfferingRevision === undefined || action.sectionId === undefined || action.role !== 'estudiante') {
              throw rowConflict('INVALID_ENROLLMENT_ACTION');
            }
            const enrollment = Enrollment.create({
              id: `enr_${crypto.randomUUID()}`,
              tenantId,
              studentId: user.id,
              subjectId: claim.subjectId,
              sectionId: action.sectionId,
              status: action.sectionId ? 'ACTIVE' : 'PENDING_GROUP',
              offeringId: claim.offeringId,
              scopeResolution: 'RESOLVED'
            });
            if (tenantWriteRevision === undefined) throw rowConflict('ACADEMIC_WRITE_REVISION_MISSING');
            await unit.saveEnrollment(enrollment, { expectedOfferingRevision: tenantWriteRevision });
            createdEnrollment = true;
            continue;
          }
          if (action.type === 'ASSIGN_TEACHER') {
            if (!action.expectedOfferingRevision || !action.sectionId || action.role !== 'docente') throw rowConflict('INVALID_TEACHER_ACTION');
            const section = await unit.findSectionById(action.sectionId);
            if (!section || section.offeringId !== claim.offeringId) throw rowConflict('SECTION_CHANGED');
            if (section.teacherId === user.id) continue;
            if (section.teacherId) throw rowConflict('TEACHER_ALREADY_ASSIGNED');
            const updated = ClassSection.create({ ...section.toDto(), teacherId: user.id });
            if (tenantWriteRevision === undefined) throw rowConflict('ACADEMIC_WRITE_REVISION_MISSING');
            if (!await unit.updateSection(updated, { expectedOfferingRevision: tenantWriteRevision })) throw rowConflict('SECTION_CHANGED');
            assignedTeacher = true;
            continue;
          }
          throw rowConflict('INVALID_PREVIEW_ACTIONS');
        }

        const status = createdEnrollment || assignedTeacher || Boolean(createAction) ? 'APPLIED' : 'NOOP';
        const resultCode = createdEnrollment && Boolean(createAction)
          ? 'USER_CREATED_AND_ENROLLED'
          : createdEnrollment
            ? 'ENROLLMENT_CREATED'
            : assignedTeacher && Boolean(createAction)
              ? 'USER_CREATED_AND_ASSIGNED'
              : assignedTeacher
                ? 'TEACHER_ASSIGNED'
                : 'ALREADY_SATISFIED';
        const actionTypes = claim.actions.map(action => action.type);
        await appendAudit(status, resultCode, actionTypes);
        await client.query('RELEASE SAVEPOINT roster_import_row_effects');
        return record(status, resultCode);
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT roster_import_row_effects');
        await client.query('RELEASE SAVEPOINT roster_import_row_effects');
        if (!isPermanentConflict(error)) throw error;
        await appendAudit('CONFLICT', 'ROW_REVALIDATION_CONFLICT', claim.actions.map(action => action.type));
        return record('CONFLICT', 'ROW_REVALIDATION_CONFLICT');
      }
    });
  }

  private fromReceipt(claim: RosterImportApplyClaim): RosterImportApplyResult {
    return {
      status: claim.receipt!.status,
      resultCode: claim.receipt!.resultCode,
      rowNumber: claim.rowNumber,
      replayed: true
    };
  }
}
