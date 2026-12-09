import crypto from 'node:crypto';
import type pg from 'pg';
import type { SecurityPrincipal } from '@plataforma/domain';
import type { SubjectOfferingDto, SubjectOfferingStatus } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';
import { PgSubjectOfferingRepository, type OfferingMode } from '../../infrastructure/pg/subject-offering.repo.js';

export interface OfferingContextInput {
  offeringId?: string;
  subjectId?: string;
  periodId?: string;
}

export interface OfferingCreateInput {
  id?: string;
  subjectId: string;
  periodId: string;
  sourceOfferingId?: string | null;
}

export interface OfferingStatusUpdateInput {
  status: Exclude<SubjectOfferingStatus, 'ACTIVE'>;
  expectedRevision: number;
}

export type AcademicOperationKind = 'WORKSHOP_TURN' | 'TUTOR_TURN' | 'WORKSHOP_GENERATION';
export interface AcademicOperationAcceptanceInput {
  tenantId: string;
  actorId: string;
  operationKind: AcademicOperationKind;
  canonicalOperationKey: string;
  offeringId: string;
  requestHash: string;
  snapshotHash: string;
}
export interface PeriodLifecycleCommand {
  status: 'CLOSED' | 'ACTIVE' | 'ARCHIVED';
  expectedRevision: number;
  reason: string;
}

export type StudentAssignmentAction = 'READ' | 'START' | 'TURN' | 'PAUSE' | 'RESUME' | 'RESTART';
export interface SectionTeacherReadRange { validFrom: number; validTo: number | null; grantKind: 'CURRENT_ASSIGNMENT' | 'HISTORICAL_ACCESS' }
export interface HistoricalTeacherReadInput { tenantId: string; teacherId: string; sectionId: string; occurredAt: number }

const fail = (status: number, code: string, message: string): never => { throw Object.assign(new Error(message), { status, code }); };

export class AcademicOfferingAccessService {
  constructor(private readonly pool: pg.Pool, private readonly repo = new PgSubjectOfferingRepository()) {}

  async teacherReadRangesInTransaction(client: pg.PoolClient, tenantId: string, teacherId: string, sectionId: string,
    options: { lock?: boolean } = {}): Promise<SectionTeacherReadRange[]> {
    const result = await client.query(`SELECT valid_from AS "validFrom",valid_to AS "validTo",grant_kind AS "grantKind"
      FROM section_teacher_assignments
      WHERE tenant_id=$1 AND section_id=$2 AND teacher_id=$3 AND revoked_at IS NULL
      ORDER BY valid_from,id${options.lock ? ' FOR SHARE' : ''}`, [tenantId, sectionId, teacherId]);
    return result.rows.map((row:any) => ({ validFrom:Number(row.validFrom),
      validTo:row.validTo==null?null:Number(row.validTo), grantKind:row.grantKind }));
  }

  async assertHistoricalReadAllowedInTransaction(client: pg.PoolClient, input: HistoricalTeacherReadInput): Promise<void> {
    const at=Number(input.occurredAt);
    // Keep authorization and the protected read/write in one transaction. A concurrent
    // reassignment or grant revocation must wait until this check and operation commit.
    const ranges=await this.teacherReadRangesInTransaction(client,input.tenantId,input.teacherId,input.sectionId,{lock:true});
    if(!Number.isFinite(at)||!ranges.some(range=>range.validFrom<=at&&(range.validTo===null||at<range.validTo)))
      return fail(404,'NOT_FOUND','El registro académico no está disponible para este docente.');
  }

  async capabilities(principal: SecurityPrincipal) {
    return withTenant(this.pool, principal.tenantId, async client => {
      const state = await this.repo.capabilities(client, principal.tenantId);
      return { ...state, canUseScopedResources: state.offeringMode === 'ACTIVE' };
    });
  }

  async resolve(principal: SecurityPrincipal, input: OfferingContextInput) {
    return withTenant(this.pool, principal.tenantId, client => this.resolveInTransaction(client, principal, input));
  }

  async assertWriteAllowed(principal: SecurityPrincipal, input: OfferingContextInput, targetStatus?: SubjectOfferingStatus) {
    return withTenant(this.pool, principal.tenantId, async client => {
      let context = await this.resolveInTransaction(client, principal, input);
      await this.assertPeriodWritableInTransaction(client,principal.tenantId,context.periodId,true);
      context = await this.resolveInTransaction(client, principal, input, true);
      await this.assertWriteAllowedInTransaction(client, principal, context, targetStatus);
      return context;
    });
  }

  /** Validate a grade write against its section's academic period even when the tenant remains LEGACY. */
  async assertGradeWritePeriodOpenInTransaction(client: pg.PoolClient, tenantId: string, sectionId: string): Promise<string> {
    const section = (await client.query(
      'SELECT period_id FROM class_sections WHERE tenant_id=$1 AND id=$2', [tenantId, sectionId]
    )).rows[0];
    if (!section) return fail(404, 'NOT_FOUND', 'Sección académica no encontrada.');
    await this.assertPeriodWritableInTransaction(client, tenantId, section.period_id, true);
    return section.period_id;
  }

  /**
   * Creates the immutable cutoff receipt in the caller's short tenant transaction.
   * Period lock comes before offering lock, matching closePeriod's lock order.
   */
  async acceptOperationInTransaction(client: pg.PoolClient, input: AcademicOperationAcceptanceInput) {
    this.validateAcceptanceInput(input);
    const prior = await client.query(`SELECT offering_id AS "offeringId",request_sha256 AS "requestHash",
        snapshot_sha256 AS "snapshotHash",offering_revision AS "offeringRevision",accepted_at AS "acceptedAt"
      FROM academic_operation_acceptances
      WHERE tenant_id=$1 AND actor_id=$2 AND operation_kind=$3 AND canonical_operation_key=$4`,
    [input.tenantId,input.actorId,input.operationKind,input.canonicalOperationKey]);
    if (prior.rows[0]) return this.assertSameAcceptance(prior.rows[0],input,true);

    const scope = (await client.query(`SELECT period_id AS "periodId" FROM subject_offerings
      WHERE tenant_id=$1 AND id=$2`,[input.tenantId,input.offeringId])).rows[0];
    if (!scope) return fail(404,'NOT_FOUND','Edición académica no encontrada.');
    const period = (await client.query(`SELECT lifecycle_status AS status FROM academic_periods
      WHERE tenant_id=$1 AND id=$2 FOR SHARE`,[input.tenantId,scope.periodId])).rows[0];
    const offering = (await client.query(`SELECT status,revision,period_id AS "periodId" FROM subject_offerings
      WHERE tenant_id=$1 AND id=$2 AND period_id=$3 FOR SHARE`,[input.tenantId,input.offeringId,scope.periodId])).rows[0];
    if (!period || !offering) return fail(404,'NOT_FOUND','Edición académica no encontrada.');
    if (period.status !== 'ACTIVE' || offering.status !== 'ACTIVE') {
      return fail(409,'ACADEMIC_PERIOD_CLOSED','El período o la edición está cerrada. La sesión existente se conserva en modo de lectura.');
    }
    const acceptedAt=Date.now();
    const inserted=await client.query(`INSERT INTO academic_operation_acceptances
      (tenant_id,actor_id,operation_kind,canonical_operation_key,offering_id,request_sha256,snapshot_sha256,offering_revision,accepted_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,actor_id,operation_kind,canonical_operation_key) DO NOTHING
      RETURNING offering_id AS "offeringId",request_sha256 AS "requestHash",snapshot_sha256 AS "snapshotHash",
        offering_revision AS "offeringRevision",accepted_at AS "acceptedAt"`,
    [input.tenantId,input.actorId,input.operationKind,input.canonicalOperationKey,input.offeringId,input.requestHash,input.snapshotHash,Number(offering.revision),acceptedAt]);
    if (inserted.rows[0]) return {...inserted.rows[0],replayed:false};
    const raced=await client.query(`SELECT offering_id AS "offeringId",request_sha256 AS "requestHash",
        snapshot_sha256 AS "snapshotHash",offering_revision AS "offeringRevision",accepted_at AS "acceptedAt"
      FROM academic_operation_acceptances
      WHERE tenant_id=$1 AND actor_id=$2 AND operation_kind=$3 AND canonical_operation_key=$4`,
    [input.tenantId,input.actorId,input.operationKind,input.canonicalOperationKey]);
    if (!raced.rows[0]) return fail(409,'ACADEMIC_OPERATION_ACCEPTANCE_CONFLICT','La aceptación académica cambió; vuelve a consultar el estado de la operación.');
    return this.assertSameAcceptance(raced.rows[0],input,true);
  }

  /** Checks a prior receipt before legacy access guards reject a closed offering. */
  async hasAcceptedOperationInTransaction(client: pg.PoolClient, input: Pick<AcademicOperationAcceptanceInput,
    'tenantId'|'actorId'|'operationKind'|'canonicalOperationKey'|'offeringId'|'requestHash'>): Promise<boolean> {
    const row=(await client.query(`SELECT offering_id AS "offeringId",request_sha256 AS "requestHash"
      FROM academic_operation_acceptances WHERE tenant_id=$1 AND actor_id=$2 AND operation_kind=$3 AND canonical_operation_key=$4`,
    [input.tenantId,input.actorId,input.operationKind,input.canonicalOperationKey])).rows[0];
    if(!row)return false;
    if(row.offeringId!==input.offeringId||row.requestHash!==input.requestHash)
      return fail(409,'ACADEMIC_OPERATION_ACCEPTANCE_CONFLICT','La clave de operación ya fue aceptada con otra edición o contenido.');
    return true;
  }

  async acceptOperation(input: AcademicOperationAcceptanceInput) {
    return withTenant(this.pool,input.tenantId,client=>this.acceptOperationInTransaction(client,input));
  }

  async changePeriodLifecycle(principal: SecurityPrincipal, periodId: string, input: PeriodLifecycleCommand) {
    if(this.role(principal)!=='admin')return fail(403,'FORBIDDEN','Solo un administrador institucional puede cambiar el estado del período.');
    const reason=String(input.reason||'').trim();
    if(reason.length<10||reason.length>500)return fail(422,'ACADEMIC_PERIOD_REASON_REQUIRED','Registra un motivo de entre 10 y 500 caracteres.');
    if(!Number.isInteger(input.expectedRevision)||input.expectedRevision<1)return fail(422,'ACADEMIC_PERIOD_REVISION_REQUIRED','Indica la revisión vigente del período.');
    return withTenant(this.pool,principal.tenantId,async client=>{
      const period=(await client.query(`SELECT id,lifecycle_status AS status,lifecycle_revision AS revision,closed_from_status AS "closedFromStatus"
        FROM academic_periods WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[principal.tenantId,periodId])).rows[0];
      if(!period)return fail(404,'NOT_FOUND','Período académico no encontrado.');
      if(Number(period.revision)!==input.expectedRevision)return fail(409,'ACADEMIC_PERIOD_REVISION_CONFLICT','El período cambió en otra sesión. Recarga y vuelve a intentar.');
      const allowed=(period.status==='ACTIVE'&&input.status==='CLOSED')||
        (period.status==='PREPARING'&&input.status==='CLOSED')||
        (period.status==='CLOSED'&&(input.status==='ACTIVE'||input.status==='ARCHIVED'));
      if(!allowed)return fail(409,'ACADEMIC_PERIOD_TRANSITION_INVALID','Solo se puede cerrar un período vigente/preparado; reabrir un período cerrado; o archivar uno cerrado.');

      // Lock every offering in stable order so concurrent admission, enrollment and publication
      // observe one cutoff boundary. No provider call runs while this transaction is open.
      const offerings=await client.query(`SELECT id,status,revision FROM subject_offerings
        WHERE tenant_id=$1 AND period_id=$2 ORDER BY id FOR UPDATE`,[principal.tenantId,periodId]);
      if(input.status==='CLOSED'){
        for(const offering of offerings.rows){
          if(['ACTIVE','PREPARING'].includes(offering.status))await client.query(`UPDATE subject_offerings
            SET status='CLOSED',period_close_previous_status=status,revision=revision+1,updated_at=$3
            WHERE tenant_id=$1 AND id=$2`,[principal.tenantId,offering.id,Date.now()]);
        }
      }else if(input.status==='ACTIVE'){
        for(const offering of offerings.rows){
          const restored=(await client.query(`UPDATE subject_offerings SET status=period_close_previous_status,
            period_close_previous_status=NULL,revision=revision+1,updated_at=$3
            WHERE tenant_id=$1 AND id=$2 AND status='CLOSED' AND period_close_previous_status IS NOT NULL
            RETURNING id`,[principal.tenantId,offering.id,Date.now()])).rows[0];
          void restored;
        }
      }
      const closedFrom=input.status==='CLOSED'?period.status:(input.status==='ACTIVE'?null:period.closedFromStatus);
      const updated=(await client.query(`UPDATE academic_periods SET lifecycle_status=$3,closed_from_status=$4,
        lifecycle_revision=lifecycle_revision+1 WHERE tenant_id=$1 AND id=$2 AND lifecycle_revision=$5
        RETURNING id,name,lifecycle_status AS "lifecycleStatus",lifecycle_revision AS "lifecycleRevision",current,start_date AS "startDate",end_date AS "endDate"`,
      [principal.tenantId,periodId,input.status,closedFrom,input.expectedRevision])).rows[0];
      if(!updated)return fail(409,'ACADEMIC_PERIOD_REVISION_CONFLICT','El período cambió en otra sesión. Recarga y vuelve a intentar.');
      return {...updated,reason};
    });
  }

  /** Publication is stricter than preparing drafts: only a cut-over tenant and
   * an ACTIVE offering may publish scoped resources. Legacy tenants without an
   * offering keep their existing publication path. The caller owns the tx. */
  async assertPublicationAllowedInTransaction(client: pg.PoolClient, principal: SecurityPrincipal, input: OfferingContextInput & { sectionIds?: string[] }): Promise<void> {
    this.assertSupportedRole(principal);
    const mode = (await this.repo.capabilities(client, principal.tenantId)).offeringMode as OfferingMode;
    if (mode === 'PREPARING') {
      return fail(409, 'ACADEMIC_PUBLICATION_DISABLED', 'La publicación queda deshabilitada mientras se prepara el cambio académico.');
    }
    if (mode === 'LEGACY' && !input.offeringId) return;
    let context = await this.resolveInTransaction(client, principal, input);
    await this.assertPeriodWritableInTransaction(client,principal.tenantId,context.periodId,true);
    context = await this.resolveInTransaction(client, principal, input, true);
    if (mode !== 'ACTIVE' || context.offering?.status !== 'ACTIVE') {
      return fail(409, 'ACADEMIC_PUBLICATION_DISABLED', 'Publica únicamente desde una edición académica activa.');
    }
    const sectionIds = input.sectionIds || [];
    if (!sectionIds.length) return fail(422, 'ACADEMIC_SECTION_OFFERING_MISMATCH', 'Selecciona al menos una sección de la edición activa.');
    const sections = await client.query(`SELECT id,subject_id,period_id,offering_id,teacher_id FROM class_sections
      WHERE tenant_id=$1 AND id=ANY($2::varchar[])`, [principal.tenantId, sectionIds]);
    if (sections.rowCount !== new Set(sectionIds).size || sections.rows.some(section => section.subject_id !== context.subjectId
      || section.period_id !== context.periodId || section.offering_id !== context.offering!.id
      || (this.role(principal) !== 'admin' && section.teacher_id !== principal.userId))) {
      return fail(422, 'ACADEMIC_SECTION_OFFERING_MISMATCH', 'Todas las secciones deben pertenecer a la misma edición activa y estar asignadas al docente.');
    }
  }

  /**
   * Derives student access from the published assignment and its section. The
   * caller never supplies an offering/period, and this runs in the caller's
   * tenant transaction so a turn is checked before its acceptance receipt.
   * Closed periods retain read-only access to an already authorized snapshot.
   */
  async assertStudentAssignmentAllowedInTransaction(
    client: pg.PoolClient,
    input: { tenantId: string; studentId: string; assignmentId: string; action: StudentAssignmentAction }
  ): Promise<void> {
    const mode = (await this.repo.capabilities(client, input.tenantId)).offeringMode;
    const result = await client.query(`
      SELECT a.id, a.status AS assignment_status, a.section_id,
        w.subject_id AS workshop_subject_id,
        cs.subject_id AS section_subject_id, cs.period_id, cs.offering_id,
        cs.scope_resolution, so.subject_id AS offering_subject_id,
        so.period_id AS offering_period_id, so.status AS offering_status,
        ap.lifecycle_status AS period_status,
        EXISTS (
          SELECT 1 FROM enrollments e
          WHERE e.tenant_id=a.tenant_id AND e.student_id=$3 AND e.section_id=cs.id
            AND e.subject_id=cs.subject_id AND e.status='ACTIVE'
            AND e.offering_id IS NOT DISTINCT FROM cs.offering_id
            AND e.scope_resolution=cs.scope_resolution
        ) AS active_enrollment,
        EXISTS (
          SELECT 1 FROM learning_sessions ls
          JOIN workshop_versions wv ON wv.tenant_id=ls.tenant_id AND wv.workshop_id=a.workshop_id
            AND wv.version_number=ls.workshop_version_number
          WHERE ls.tenant_id=a.tenant_id AND ls.assignment_id=a.id AND ls.student_id=$3
        ) AS has_historical_session,
        (NOT EXISTS (SELECT 1 FROM workshop_assignment_recipients r
          WHERE r.tenant_id=a.tenant_id AND r.assignment_id=a.id)
         OR EXISTS (SELECT 1 FROM workshop_assignment_recipients r
          WHERE r.tenant_id=a.tenant_id AND r.assignment_id=a.id AND r.student_id=$3)) AS recipient_allowed
      FROM workshop_assignments a
      JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
      JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
      LEFT JOIN subject_offerings so ON so.tenant_id=cs.tenant_id AND so.id=cs.offering_id
      LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
      WHERE a.tenant_id=$1 AND a.id=$2 AND a.status='PUBLISHED'`,
      [input.tenantId, input.assignmentId, input.studentId]
    );
    const row = result.rows[0];
    if (!row || row.workshop_subject_id !== row.section_subject_id) {
      return fail(404, 'NOT_FOUND', 'La asignación no está disponible para este estudiante.');
    }

    const legacy = row.scope_resolution === 'LEGACY_TEMPLATE' && row.offering_id === null;
    const resolved = row.scope_resolution === 'RESOLVED' && Boolean(row.offering_id)
      && row.offering_subject_id === row.section_subject_id && row.offering_period_id === row.period_id;
    const activeEnrollment = row.active_enrollment === true && row.recipient_allowed === true;
    const hasHistory = row.has_historical_session === true;
    const isRead = input.action === 'READ';
    const isPause = input.action === 'PAUSE';

    if (mode === 'ACTIVE' && resolved) {
      const isOpen = row.offering_status === 'ACTIVE' && row.period_status === 'ACTIVE';
      if (isRead) {
        if (row.offering_status === 'PREPARING' || row.period_status === 'PREPARING'
          || (isOpen && !activeEnrollment && !hasHistory)
          || (!isOpen && !hasHistory)) {
          return fail(404, 'NOT_FOUND', 'La asignación no está disponible para este estudiante.');
        }
        return;
      }
      if (isPause && hasHistory) return;
      if (!isOpen) return fail(409, 'OFFERING_NOT_ACTIVE', 'El período está cerrado; puedes consultar la sesión histórica, pero no continuarla.');
      if (!activeEnrollment) return fail(404, 'NOT_FOUND', 'La asignación no está disponible para este estudiante.');
      return;
    }

    // Before cutover, only explicit legacy templates remain usable. During an
    // ACTIVE cutover, an old legacy session may still be read/paused, never resumed.
    if (legacy && (mode === 'LEGACY' || mode === 'PREPARING')) {
      if (isRead && (activeEnrollment || hasHistory)) return;
      if (isPause && hasHistory) return;
      if (activeEnrollment && row.recipient_allowed === true) return;
      return fail(404, 'NOT_FOUND', 'La asignación no está disponible para este estudiante.');
    }
    if (legacy && mode === 'ACTIVE' && ((isRead || isPause) && hasHistory)) return;
    return fail(404, 'NOT_FOUND', 'La asignación no está disponible para este estudiante.');
  }

  async list(principal: SecurityPrincipal, filters: { subjectId?: string; periodId?: string } = {}): Promise<SubjectOfferingDto[]> {
    this.assertSupportedRole(principal);
    return withTenant(this.pool, principal.tenantId, client => this.repo.list(client, principal.tenantId, {
      ...filters, teacherId: this.role(principal) === 'docente' ? principal.userId : undefined
    }));
  }

  async create(principal: SecurityPrincipal, input: OfferingCreateInput): Promise<SubjectOfferingDto> {
    return withTenant(this.pool, principal.tenantId, async client => {
      const context = await this.resolveInTransaction(client, principal, input);
      await this.assertWriteAllowedInTransaction(client, principal, context, 'PREPARING');
      await this.assertPeriodWritableInTransaction(client,principal.tenantId,input.periodId);
      if (!await this.repo.scopeExists(client, principal.tenantId, input.subjectId, input.periodId)) {
        return fail(422, 'ACADEMIC_REFERENCE_INVALID', 'La materia o el período no pertenece a esta institución.');
      }
      return this.repo.create(client, {
        id: input.id || `off_${crypto.randomUUID()}`, tenantId: principal.tenantId, subjectId: input.subjectId,
        periodId: input.periodId, sourceOfferingId: input.sourceOfferingId || null, createdBy: principal.userId, now: Date.now()
      });
    }).catch(error => {
      if (error?.code === '23505') return fail(409, 'ACADEMIC_OFFERING_DUPLICATE', 'Ya existe una edición de esta materia para el período indicado.');
      throw error;
    });
  }

  async updateStatus(principal: SecurityPrincipal, id: string, input: OfferingStatusUpdateInput): Promise<SubjectOfferingDto> {
    return withTenant(this.pool, principal.tenantId, async client => {
      let context = await this.resolveInTransaction(client, principal, { offeringId: id });
      await this.assertPeriodWritableInTransaction(client,principal.tenantId,context.periodId,true);
      context = await this.resolveInTransaction(client, principal, { offeringId: id }, true);
      const current = context.offering!;
      await this.assertWriteAllowedInTransaction(client, principal, context, input.status);
      if (current.revision !== input.expectedRevision) return fail(409, 'ACADEMIC_OFFERING_REVISION_CONFLICT', 'La edición cambió en otra sesión. Recarga y vuelve a intentar.');
      const allowed = current.status === 'PREPARING'
        ? input.status === 'CLOSED' || input.status === 'ARCHIVED'
        : current.status === 'CLOSED' && (input.status === 'PREPARING' || input.status === 'ARCHIVED');
      if (!allowed || (context.mode === 'ACTIVE' && input.status === 'PREPARING')) {
        return fail(409, 'OFFERING_NOT_ACTIVE', 'El cambio de estado no está permitido por el gate de edición; la activación requiere el cutover controlado.');
      }
      const updated = await this.repo.updateStatus(client, principal.tenantId, id, input.expectedRevision, input.status, Date.now());
      if (!updated) return fail(409, 'ACADEMIC_OFFERING_REVISION_CONFLICT', 'La edición cambió en otra sesión. Recarga y vuelve a intentar.');
      return updated;
    });
  }

  private async resolveInTransaction(client: pg.PoolClient, principal: SecurityPrincipal, input: OfferingContextInput, lock = false) {
    this.assertSupportedRole(principal);
    const mode = (await this.repo.capabilities(client, principal.tenantId)).offeringMode as OfferingMode;
    let offering: SubjectOfferingDto | null = null;
    let subjectId = input.subjectId;
    let periodId = input.periodId;
    if (input.offeringId) {
      offering = await this.repo.findById(client, principal.tenantId, input.offeringId, lock);
      if (!offering) return fail(404, 'NOT_FOUND', 'Edición académica no encontrada.');
      if ((subjectId && subjectId !== offering.subjectId) || (periodId && periodId !== offering.periodId)) {
        return fail(409, 'ACADEMIC_CONTEXT_REQUIRED', 'La materia o el período no coincide con la edición solicitada.');
      }
      subjectId = offering.subjectId;
      periodId = offering.periodId;
    }
    if (!subjectId || !periodId) return fail(409, 'ACADEMIC_CONTEXT_REQUIRED', 'Indica una materia y un período para resolver la edición.');
    if (!await this.repo.scopeExists(client, principal.tenantId, subjectId, periodId)) {
      return fail(422, 'ACADEMIC_REFERENCE_INVALID', 'La materia o el período no pertenece a esta institución.');
    }
    const isAdmin = this.role(principal) === 'admin';
    if (!isAdmin && !await this.repo.hasTeachingAssignment(client, principal.tenantId, principal.userId, subjectId, periodId, offering?.id)) {
      return fail(403, 'FORBIDDEN', 'No tienes asignación docente para esta materia y período.');
    }
    if (mode !== 'LEGACY' && !offering) return fail(409, 'ACADEMIC_CONTEXT_REQUIRED', 'Selecciona la edición académica para continuar.');
    return { mode, offering, subjectId, periodId };
  }

  private async assertWriteAllowedInTransaction(client: pg.PoolClient, principal: SecurityPrincipal, context: { mode: OfferingMode; offering: SubjectOfferingDto | null; subjectId: string; periodId: string }, targetStatus?: SubjectOfferingStatus) {
    this.assertSupportedRole(principal);
    if (targetStatus === 'ACTIVE') return fail(409, 'OFFERING_NOT_ACTIVE', 'La activación requiere el cutover controlado; no se habilita desde el CRUD de ediciones.');
    if (context.mode === 'ACTIVE') {
      const state=(await client.query(`SELECT readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1 FOR SHARE`,[principal.tenantId])).rows[0];
      if (state?.readiness_receipt?.suspension?.status === 'SUSPENDED') {
        return fail(409,'ACADEMIC_ADMISSIONS_SUSPENDED','Las nuevas escrituras académicas están suspendidas; las lecturas y matrículas existentes se conservan.');
      }
    }
    if (context.mode === 'ACTIVE' && context.offering?.status !== 'ACTIVE') return fail(409, 'OFFERING_NOT_ACTIVE', 'La edición no está activa para uso académico.');
    await this.assertPeriodWritableInTransaction(client,principal.tenantId,context.periodId);
  }

  private async assertPeriodWritableInTransaction(client:pg.PoolClient,tenantId:string,periodId:string,lock=false){
    const period=(await client.query(`SELECT lifecycle_status FROM academic_periods WHERE tenant_id=$1 AND id=$2${lock?' FOR SHARE':''}`,[tenantId,periodId])).rows[0];
    if(!period)return fail(404,'NOT_FOUND','Período académico no encontrado.');
    if(['CLOSED','ARCHIVED'].includes(period.lifecycle_status))return fail(409,'ACADEMIC_PERIOD_CLOSED','No se puede modificar una edición de un período cerrado o archivado.');
  }

  private validateAcceptanceInput(input:AcademicOperationAcceptanceInput){
    if(!input.tenantId||!input.actorId||!input.offeringId||!input.operationKind||!input.canonicalOperationKey||
      input.canonicalOperationKey.length>256||! /^[0-9a-f]{64}$/.test(input.requestHash)||! /^[0-9a-f]{64}$/.test(input.snapshotHash))
      return fail(400,'ACADEMIC_OPERATION_ACCEPTANCE_INVALID','La identidad y las huellas de la operación académica no son válidas.');
  }

  private assertSameAcceptance(row:any,input:AcademicOperationAcceptanceInput,replayed:boolean){
    if(row.offeringId!==input.offeringId||row.requestHash!==input.requestHash||row.snapshotHash!==input.snapshotHash)
      return fail(409,'ACADEMIC_OPERATION_ACCEPTANCE_CONFLICT','La clave de operación ya fue aceptada con otra edición, contenido o snapshot.');
    return {...row,replayed};
  }

  private assertSupportedRole(principal: SecurityPrincipal): void {
    if (!['admin', 'docente'].includes(this.role(principal))) fail(403, 'FORBIDDEN', 'El rol no puede acceder a ediciones académicas.');
  }

  private role(principal: SecurityPrincipal): string {
    const role = String(principal.role || '').toLowerCase();
    return role === 'teacher' ? 'docente' : role;
  }
}
