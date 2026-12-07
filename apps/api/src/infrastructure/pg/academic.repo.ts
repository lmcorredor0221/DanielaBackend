import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import {
  AcademicPeriod,
  Subject,
  ClassSection,
  Enrollment,
  Competency,
  type AcademicRepository
} from '@plataforma/domain';
import type { AuditEventDto } from '@plataforma/contracts';
import type { PgAuditRepository } from './audit.repo.js';
import { withTenant } from '../../db/tenant-context.js';

function academicWriteError(code: string, status: number, message: string) {
  return Object.assign(new Error(message), { code, status });
}

interface OfferingWriteContext {
  expectedOfferingRevision?: number;
}

export interface AcademicWriteUnit {
  findSectionById(id: string): Promise<ClassSection | null>;
  saveSection(section: ClassSection, context?: OfferingWriteContext): Promise<void>;
  updateSection(section: ClassSection, options?: OfferingWriteContext & { preserveOffering?: boolean }): Promise<boolean>;
  deleteSection(id: string, context?: OfferingWriteContext): Promise<boolean>;
  deleteSubject(id: string): Promise<boolean>;
  saveEnrollment(enrollment: Enrollment, context?: OfferingWriteContext): Promise<void>;
  assignEnrollmentSection(id: string, sectionId: string | null, context?: OfferingWriteContext): Promise<Enrollment | null>;
  appendAudit(event: AuditEventDto): Promise<void>;
}

async function assertOfferingWriteAccess(
  client: pg.PoolClient,
  tenantId: string,
  offeringId: string,
  expectedOfferingRevision?: number
) {
  if (!Number.isInteger(expectedOfferingRevision) || Number(expectedOfferingRevision) < 1) {
    throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'La edición requiere la revisión vigente para guardar cambios.');
  }
  const settings = await client.query(
    'SELECT offering_mode,offering_revision,readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1 FOR UPDATE;',
    [tenantId]
  );
  const current = settings.rows[0];
  if (!current || current.offering_mode !== 'ACTIVE') {
    throw academicWriteError('OFFERING_NOT_ACTIVE', 409, 'La edición académica aún no está habilitada para escritura.');
  }
  if (Number(current.offering_revision) !== expectedOfferingRevision) {
    throw academicWriteError('OFFERING_REVISION_CONFLICT', 409, 'La configuración académica cambió. Actualiza la vista y vuelve a intentar.');
  }
  if (current.readiness_receipt?.suspension?.status === 'SUSPENDED') {
    throw academicWriteError('ACADEMIC_ADMISSIONS_SUSPENDED', 409, 'Las nuevas escrituras académicas están suspendidas; las lecturas y matrículas existentes se conservan.');
  }
  return current;
}

async function assertSectionReferences(
  client: pg.PoolClient,
  tenantId: string,
  section: ClassSection,
  context: OfferingWriteContext = {}
) {
  const subject = await client.query('SELECT id FROM subjects WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL;', [tenantId, section.subjectId]);
  if (!subject.rowCount) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La materia de la sección no pertenece a esta institución.');
  const period = await client.query('SELECT id FROM academic_periods WHERE tenant_id=$1 AND id=$2;', [tenantId, section.periodId]);
  if (!period.rowCount) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'El período de la sección no pertenece a esta institución.');
  if (section.teacherId) {
    const teacher = await client.query("SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND role='docente' AND status='ACTIVE';", [tenantId, section.teacherId]);
    if (!teacher.rowCount) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'El responsable debe ser un docente activo de esta institución.');
  }
  if (section.offeringId) {
    const offering = await assertOfferingWriteAccess(client, tenantId, section.offeringId, context.expectedOfferingRevision);
    const offeringRow = await client.query(
      'SELECT id,subject_id,period_id,status FROM subject_offerings WHERE tenant_id=$1 AND id=$2 FOR SHARE;',
      [tenantId, section.offeringId]
    );
    const row = offeringRow.rows[0];
    if (!row || row.status !== 'ACTIVE' || row.subject_id !== section.subjectId || row.period_id !== section.periodId) {
      throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La edición debe estar activa y corresponder a la materia y período de la sección.');
    }
    void offering;
    if (section.scopeResolution !== 'RESOLVED') {
      throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'Una sección vinculada a una edición debe estar resuelta.');
    }
  } else if (section.scopeResolution !== 'LEGACY_TEMPLATE') {
    throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La sección sin edición debe conservar el alcance legado.');
  }
}

async function closeCurrentTeacherAssignment(client: pg.PoolClient, tenantId: string, sectionId: string, at = Date.now()) {
  const result = await client.query(`UPDATE section_teacher_assignments
    SET valid_to=GREATEST($3,valid_from+1),revision=revision+1
    WHERE tenant_id=$1 AND section_id=$2 AND grant_kind='CURRENT_ASSIGNMENT'
      AND valid_to IS NULL AND revoked_at IS NULL
    RETURNING valid_to`, [tenantId, sectionId, at]);
  return result.rows[0] ? Number(result.rows[0].valid_to) : null;
}

async function recordTeacherAssignmentChange(client: pg.PoolClient, tenantId: string, sectionId: string,
  oldTeacherId: string | null, newTeacherId: string | null, at = Date.now()) {
  if (oldTeacherId === newTeacherId) return;
  const closedAt = await closeCurrentTeacherAssignment(client, tenantId, sectionId, at);
  if (!newTeacherId) return;
  const validFrom = Math.max(at, closedAt ?? at);
  await client.query(`INSERT INTO section_teacher_assignments
    (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
    VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,
  [tenantId, `hta_${randomUUID()}`, sectionId, newTeacherId, validFrom]);
}

export class PgAcademicRepository implements AcademicRepository {
  constructor(private readonly pool: pg.Pool, private readonly auditRepo?: PgAuditRepository) {}

  /** Ejecuta varias escrituras académicas y su auditoría en una única transacción tenant-scoped. */
  async withWriteTransaction<T>(tenantId: string, work: (unit: AcademicWriteUnit, client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withTenant(this.pool, tenantId, async (client) => work({
      findSectionById: (id) => this.findSectionByIdInTransaction(client, tenantId, id),
      saveSection: (section, context) => this.saveSectionInTransaction(client, tenantId, section, context),
      updateSection: (section, options) => this.updateSectionInTransaction(client, tenantId, section, options),
      deleteSection: (id, context) => this.deleteSectionInTransaction(client, tenantId, id, context),
      deleteSubject: (id) => this.deleteSubjectInTransaction(client, tenantId, id),
      saveEnrollment: (enrollment, context) => this.saveEnrollmentInTransaction(client, tenantId, enrollment, context),
      assignEnrollmentSection: (id, sectionId, context) => this.assignEnrollmentSectionInTransaction(client, tenantId, id, sectionId, context),
      appendAudit: async (event) => {
        if (event.tenantId !== tenantId) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La auditoría debe pertenecer a la institución de la transacción.');
        if (!this.auditRepo) throw new Error('PgAuditRepository is required for atomic academic writes.');
        await this.auditRepo.appendWithinTransaction(client, event);
      }
    }, client));
  }

  private async findSectionByIdInTransaction(client: pg.PoolClient, tenantId: string, id: string): Promise<ClassSection | null> {
    const res = await client.query('SELECT * FROM class_sections WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL;', [tenantId, id]);
    return res.rows[0] ? this.sectionFromRow(res.rows[0]) : null;
  }

  // ================= Faculties =================
  private facultyFromRow(row: any) {
    return { id: row.id, tenantId: row.tenant_id, code: row.code, name: row.name };
  }

  async listFaculties(tenantId: string) {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query('SELECT id,tenant_id,code,name FROM faculties WHERE tenant_id=$1 ORDER BY name,id;', [tenantId]);
      return res.rows.map((row) => this.facultyFromRow(row));
    });
  }

  async findFacultyById(tenantId: string, id: string) {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query('SELECT id,tenant_id,code,name FROM faculties WHERE tenant_id=$1 AND id=$2;', [tenantId, id]);
      return res.rows[0] ? this.facultyFromRow(res.rows[0]) : null;
    });
  }

  async createFaculty(faculty: { id: string; tenantId: string; code: string; name: string }) {
    return withTenant(this.pool, faculty.tenantId, async (client) => {
      const res = await client.query(
        'INSERT INTO faculties (id,tenant_id,code,name) VALUES ($1,$2,$3,$4) RETURNING id,tenant_id,code,name;',
        [faculty.id, faculty.tenantId, faculty.code, faculty.name]
      );
      return this.facultyFromRow(res.rows[0]);
    });
  }

  async updateFaculty(tenantId: string, id: string, code: string, name: string) {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'UPDATE faculties SET code=$1,name=$2 WHERE tenant_id=$3 AND id=$4 RETURNING id,tenant_id,code,name;',
        [code, name, tenantId, id]
      );
      return res.rows[0] ? this.facultyFromRow(res.rows[0]) : null;
    });
  }

  async deleteFaculty(tenantId: string, id: string): Promise<boolean> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query('DELETE FROM faculties WHERE tenant_id=$1 AND id=$2;', [tenantId, id]);
      return (res.rowCount || 0) > 0;
    });
  }

  // ================= Academic Periods =================
  private periodFromRow(row: any): AcademicPeriod {
    return new AcademicPeriod(
      row.id,
      row.tenant_id,
      row.name,
      Boolean(row.current),
      Number(row.start_date),
      Number(row.end_date),
      row.lifecycle_status || 'ACTIVE'
    );
  }

  async findPeriodById(tenantId: string, id: string): Promise<AcademicPeriod | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM academic_periods WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.periodFromRow(res.rows[0]);
    });
  }

  async savePeriod(period: AcademicPeriod): Promise<void> {
    await withTenant(this.pool, period.tenantId, async (client) => {
      if (period.current) {
        await client.query('UPDATE academic_periods SET current=FALSE WHERE tenant_id=$1;', [period.tenantId]);
      }
      await client.query(
        `INSERT INTO academic_periods (
          id, tenant_id, name, current, start_date, end_date, lifecycle_status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7);`,
        [
          period.id,
          period.tenantId,
          period.name,
          period.current,
          period.startDate,
          period.endDate,
          period.lifecycleStatus
        ]
      );
    });
  }

  async listPeriods(tenantId: string): Promise<AcademicPeriod[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM academic_periods WHERE tenant_id = $1 ORDER BY start_date DESC;',
        [tenantId]
      );
      return res.rows.map(r => this.periodFromRow(r));
    });
  }

  // ================= Subjects =================
  private subjectFromRow(row: any): Subject {
    return new Subject(
      row.id,
      row.tenant_id,
      row.faculty_id,
      row.code,
      row.name,
      Number(row.credits),
      row.grade_level ?? null,
      row.default_section_capacity == null ? null : Number(row.default_section_capacity)
    );
  }

  async findSubjectById(tenantId: string, id: string): Promise<Subject | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM subjects WHERE tenant_id = $1 AND id = $2 AND retired_at IS NULL;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.subjectFromRow(res.rows[0]);
    });
  }

  async saveSubject(subject: Subject): Promise<void> {
    await withTenant(this.pool, subject.tenantId, async (client) => {
      const faculty = await client.query('SELECT id FROM faculties WHERE tenant_id=$1 AND id=$2;', [subject.tenantId, subject.facultyId]);
      if (!faculty.rowCount && subject.facultyId === `fac_${subject.tenantId}_gen`) {
        await client.query('INSERT INTO faculties (id,tenant_id,code,name) VALUES ($1,$2,$3,$4);', [subject.facultyId, subject.tenantId, 'GEN', 'Facultad General']);
      } else if (!faculty.rowCount) {
        throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La facultad no pertenece a esta institución.');
      }
      await client.query(
        `INSERT INTO subjects (
          id, tenant_id, faculty_id, code, name, credits, grade_level,default_section_capacity
        ) VALUES ($1, $2, $3, $4, $5, $6, $7,$8);`,
        [
          subject.id,
          subject.tenantId,
          subject.facultyId,
          subject.code,
          subject.name,
          subject.credits,
          subject.gradeLevel,
          subject.defaultSectionCapacity
        ]
      );
    });
  }

  async updateSubject(subject: Subject, options: {preserveGradeLevel?: boolean;preserveDefaultSectionCapacity?:boolean} = {}): Promise<boolean> {
    return withTenant(this.pool, subject.tenantId, async (client) => {
      const faculty = await client.query('SELECT id FROM faculties WHERE tenant_id=$1 AND id=$2;', [subject.tenantId, subject.facultyId]);
      if (!faculty.rowCount) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La facultad no pertenece a esta institución.');
      const res = await client.query(
        `UPDATE subjects SET faculty_id=$1,code=$2,name=$3,credits=$4,grade_level=CASE WHEN $8 THEN grade_level ELSE $5 END,
          default_section_capacity=CASE WHEN $10 THEN default_section_capacity ELSE $9 END
         WHERE tenant_id=$6 AND id=$7 AND retired_at IS NULL;`,
        [subject.facultyId, subject.code, subject.name, subject.credits, subject.gradeLevel, subject.tenantId, subject.id,
          options.preserveGradeLevel === true,subject.defaultSectionCapacity,options.preserveDefaultSectionCapacity===true]
      );
      return (res.rowCount || 0) > 0;
    });
  }

  async listSubjects(tenantId: string): Promise<Subject[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM subjects WHERE tenant_id = $1 AND retired_at IS NULL ORDER BY name ASC;',
        [tenantId]
      );
      return res.rows.map(r => this.subjectFromRow(r));
    });
  }

  // ================= Class Sections =================
  private sectionFromRow(row: any): ClassSection {
    return new ClassSection(
      row.id,
      row.tenant_id,
      row.subject_id,
      row.group_name,
      row.period_id,
      typeof row.schedule === 'string' ? JSON.parse(row.schedule) : (row.schedule || {}),
      row.teacher_id || null,
      Number(row.capacity || 40),
      Number(row.enrolled_count || 0),
      row.offering_id ?? null,
      row.scope_resolution || 'LEGACY_TEMPLATE'
    );
  }

  async findSectionById(tenantId: string, id: string): Promise<ClassSection | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM class_sections WHERE tenant_id = $1 AND id = $2 AND retired_at IS NULL;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.sectionFromRow(res.rows[0]);
    });
  }

  async saveSection(section: ClassSection): Promise<void> {
    await withTenant(this.pool, section.tenantId, client => this.saveSectionInTransaction(client, section.tenantId, section));
  }

  private async saveSectionInTransaction(
    client: pg.PoolClient,
    tenantId: string,
    section: ClassSection,
    context: OfferingWriteContext = {}
  ): Promise<void> {
    if (section.tenantId !== tenantId) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La sección no pertenece a la institución de la transacción.');
    await assertSectionReferences(client, tenantId, section, context);
    await client.query(
      `INSERT INTO class_sections (
        id, tenant_id, subject_id, group_name, period_id, teacher_id, schedule,capacity,enrolled_count,offering_id,scope_resolution
      ) VALUES ($1, $2, $3, $4, $5, $6, $7,$8,0,$9,$10);`,
      [section.id, tenantId, section.subjectId, section.groupName, section.periodId, section.teacherId,
        JSON.stringify(section.schedule), section.capacity, section.offeringId, section.scopeResolution]
    );
    if (section.teacherId) await recordTeacherAssignmentChange(client, tenantId, section.id, null, section.teacherId);
  }

  async updateSection(section: ClassSection): Promise<boolean> {
    return withTenant(this.pool, section.tenantId, client => this.updateSectionInTransaction(client, section.tenantId, section));
  }

  private async updateSectionInTransaction(
    client: pg.PoolClient,
    tenantId: string,
    requested: ClassSection,
    options: OfferingWriteContext & { preserveOffering?: boolean } = {}
  ): Promise<boolean> {
    if (requested.tenantId !== tenantId) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La sección no pertenece a la institución de la transacción.');
    const existing = await client.query('SELECT * FROM class_sections WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL FOR UPDATE;', [tenantId, requested.id]);
    if (!existing.rowCount) return false;
    const row = existing.rows[0];
    const effectiveOfferingId = options.preserveOffering ? (row.offering_id ?? null) : requested.offeringId;
    const effectiveResolution = options.preserveOffering ? row.scope_resolution : requested.scopeResolution;
    if (row.offering_id !== effectiveOfferingId || row.scope_resolution !== effectiveResolution) {
      throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'La edición de una sección no se puede cambiar desde esta operación.');
    }
    const section = ClassSection.create({
      ...requested.toDto(),
      offeringId: effectiveOfferingId,
      scopeResolution: effectiveResolution
    });
    await assertSectionReferences(client, tenantId, section, options);
    const count = await client.query("SELECT COUNT(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE';", [tenantId, section.id]);
    const enrolledCount = Number(count.rows[0].count);
    if (section.capacity < enrolledCount) {
      throw academicWriteError('SECTION_CAPACITY_CONFLICT', 409, 'El cupo no puede ser menor al número de matrículas activas.');
    }
    const links = await client.query(
      `SELECT EXISTS(SELECT 1 FROM enrollments WHERE tenant_id=$1 AND section_id=$2)
           OR EXISTS(SELECT 1 FROM workshop_assignments WHERE tenant_id=$1 AND section_id=$2) AS linked;`,
      [tenantId, section.id]
    );
    if (links.rows[0].linked && (row.subject_id !== section.subjectId || row.period_id !== section.periodId)) {
      throw academicWriteError('SECTION_HAS_LINKED_RECORDS', 409, 'No se puede cambiar materia o período de un grupo con matrículas/asignaciones asociadas.');
    }
    await client.query(
      `UPDATE class_sections SET subject_id=$1,group_name=$2,period_id=$3,teacher_id=$4,schedule=$5,capacity=$6,enrolled_count=$7
       WHERE tenant_id=$8 AND id=$9;`,
      [section.subjectId, section.groupName, section.periodId, section.teacherId, JSON.stringify(section.schedule), section.capacity, enrolledCount, tenantId, section.id]
    );
    await recordTeacherAssignmentChange(client, tenantId, section.id, row.teacher_id ?? null, section.teacherId);
    return true;
  }

  private async deleteSectionInTransaction(client: pg.PoolClient, tenantId: string, id: string, context: OfferingWriteContext = {}): Promise<boolean> {
    const existing = await client.query('SELECT offering_id FROM class_sections WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL FOR UPDATE;', [tenantId, id]);
    if (!existing.rowCount) return false;
    if (existing.rows[0].offering_id) await assertOfferingWriteAccess(client, tenantId, existing.rows[0].offering_id, context.expectedOfferingRevision);
    const now = Date.now();
    await closeCurrentTeacherAssignment(client, tenantId, id, now);
    const result = await client.query('UPDATE class_sections SET retired_at=$3 WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL RETURNING id;', [tenantId, id, now]);
    return Boolean(result.rowCount);
  }

  async listSectionsBySubject(tenantId: string, subjectId: string, offering?: { offeringId: string | null }): Promise<ClassSection[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const filterClause = offering === undefined ? '' : offering.offeringId === null ? ' AND offering_id IS NULL' : ' AND offering_id = $3';
      const params = offering === undefined || offering.offeringId === null ? [tenantId, subjectId] : [tenantId, subjectId, offering.offeringId];
      const res = await client.query(
        `SELECT c.* FROM class_sections c JOIN subjects s ON s.tenant_id=c.tenant_id AND s.id=c.subject_id
         WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.retired_at IS NULL AND s.retired_at IS NULL${filterClause.replaceAll('offering_id','c.offering_id')} ORDER BY c.group_name ASC;`,
        params
      );
      return res.rows.map(r => this.sectionFromRow(r));
    });
  }

  async defaultSectionCapacity(tenantId:string,subjectId:string):Promise<number> {
    return withTenant(this.pool,tenantId,async client=>{
      const row=(await client.query(`SELECT COALESCE(s.default_section_capacity,t.default_section_capacity,30)::int AS capacity
        FROM subjects s LEFT JOIN academic_tenant_settings t ON t.tenant_id=s.tenant_id
        WHERE s.tenant_id=$1 AND s.id=$2 AND s.retired_at IS NULL`,[tenantId,subjectId])).rows[0];
      if(!row)throw academicWriteError('ACADEMIC_REFERENCE_INVALID',422,'La materia no pertenece a esta institución.');
      return Number(row.capacity);
    });
  }

  // ================= Enrollments =================
  private enrollmentFromRow(row: any): Enrollment {
    return new Enrollment(
      row.id,
      row.tenant_id,
      row.student_id,
      row.subject_id,
      row.section_id || null,
      row.status,
      Number(row.enrolled_at || Date.now()),
      row.previous_section_id || null,
      row.offering_id ?? null,
      row.scope_resolution || 'LEGACY_TEMPLATE'
    );
  }

  async saveEnrollment(enrollment: Enrollment): Promise<void> {
    await withTenant(this.pool, enrollment.tenantId, client => this.saveEnrollmentInTransaction(client, enrollment.tenantId, enrollment));
  }

  private async saveEnrollmentInTransaction(
    client: pg.PoolClient,
    tenantId: string,
    enrollment: Enrollment,
    context: OfferingWriteContext = {}
  ): Promise<void> {
    if (enrollment.tenantId !== tenantId) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La matrícula no pertenece a la institución de la transacción.');
    const student = await client.query("SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND role='estudiante' AND status='ACTIVE';", [tenantId, enrollment.studentId]);
    if (!student.rowCount) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La matrícula requiere un estudiante activo de esta institución.');
    const subject = await client.query('SELECT id FROM subjects WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL;', [tenantId, enrollment.subjectId]);
    if (!subject.rowCount) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La materia no pertenece a esta institución.');
    let section: any = null;
    if (enrollment.sectionId) {
      const sectionRes = await client.query('SELECT id,subject_id,period_id,capacity,offering_id,scope_resolution FROM class_sections WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL FOR UPDATE;', [tenantId, enrollment.sectionId]);
      section = sectionRes.rows[0] || null;
      if (!section || section.subject_id !== enrollment.subjectId) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La sección no pertenece a la materia y tenant seleccionados.');
    }
    if (enrollment.offeringId) {
      await assertOfferingWriteAccess(client, tenantId, enrollment.offeringId, context.expectedOfferingRevision);
      const result = await client.query('SELECT id,subject_id,period_id,status FROM subject_offerings WHERE tenant_id=$1 AND id=$2 FOR SHARE;', [tenantId, enrollment.offeringId]);
      const offeringRow = result.rows[0];
      if (!offeringRow || offeringRow.status !== 'ACTIVE' || offeringRow.subject_id !== enrollment.subjectId) {
        throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La edición activa no pertenece a la materia y tenant seleccionados.');
      }
      if (section && (section.offering_id !== enrollment.offeringId || section.period_id !== offeringRow.period_id || section.scope_resolution !== 'RESOLVED')) {
        throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La sección no pertenece a la misma edición y período de la matrícula.');
      }
      if (enrollment.scopeResolution !== 'RESOLVED') throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La matrícula vinculada a una edición debe estar resuelta.');
    } else {
      const settings = await client.query(
        'SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1 FOR UPDATE;', [tenantId]
      );
      const offeringMode = settings.rows[0]?.offering_mode ?? 'LEGACY';
      if (offeringMode === 'ACTIVE') {
        throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'La institución activa requiere una matrícula vinculada a una edición académica.');
      }
      if (enrollment.scopeResolution !== 'LEGACY_TEMPLATE') throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La matrícula sin edición debe conservar el alcance legado.');
      if (section?.offering_id) throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'La sección pertenece a una edición y la matrícula debe indicar ese contexto.');
    }

    const duplicate = enrollment.offeringId
      ? await client.query(
        'SELECT id FROM enrollments WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3 AND offering_id=$4 LIMIT 1;',
        [tenantId, enrollment.studentId, enrollment.subjectId, enrollment.offeringId]
      )
      : await client.query(
        'SELECT id FROM enrollments WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3 LIMIT 1;',
        [tenantId, enrollment.studentId, enrollment.subjectId]
      );
    if (duplicate.rowCount) throw academicWriteError('ENROLLMENT_DUPLICATE', 409, 'El estudiante ya se encuentra matriculado en esta edición académica.');

    if (section) {
      const count = await client.query("SELECT COUNT(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE';", [tenantId, enrollment.sectionId]);
      if (enrollment.status === 'ACTIVE' && Number(count.rows[0].count) >= Number(section.capacity)) {
        throw academicWriteError('SECTION_CAPACITY_CONFLICT', 409, 'El grupo no tiene cupos disponibles.');
      }
    }
    try {
      await client.query(
        `INSERT INTO enrollments (
        id, tenant_id, student_id, subject_id, section_id, status, previous_section_id, enrolled_at, offering_id, scope_resolution
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
        [enrollment.id, tenantId, enrollment.studentId, enrollment.subjectId, enrollment.sectionId, enrollment.status,
          enrollment.previousSectionId || null, enrollment.enrolledAt, enrollment.offeringId, enrollment.scopeResolution]
      );
    } catch (error: any) {
      if (error?.code === '23505' && String(error?.constraint || '').includes('ha05c0')) {
        throw academicWriteError('ENROLLMENT_DUPLICATE', 409, 'El estudiante ya se encuentra matriculado en esta edición académica.');
      }
      throw error;
    }
    if (section) {
      await client.query(
        `UPDATE class_sections SET enrolled_count=(SELECT COUNT(*) FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE')
         WHERE tenant_id=$1 AND id=$2;`, [tenantId, enrollment.sectionId]
      );
    }
  }

  async assignEnrollmentSection(tenantId: string, id: string, sectionId: string | null, context: OfferingWriteContext = {}) {
    return withTenant(this.pool, tenantId, client => this.assignEnrollmentSectionInTransaction(client, tenantId, id, sectionId, context));
  }

  private async assignEnrollmentSectionInTransaction(
    client: pg.PoolClient,
    tenantId: string,
    id: string,
    sectionId: string | null,
    context: OfferingWriteContext = {}
  ) {
      const existing = await client.query('SELECT * FROM enrollments WHERE tenant_id=$1 AND id=$2 FOR UPDATE;', [tenantId, id]);
      if (!existing.rowCount) return null;
      const enrollment = existing.rows[0];
      const oldSectionId = enrollment.section_id as string | null;
      const targetIds = [oldSectionId, sectionId].filter((value): value is string => Boolean(value));
      const sectionRows = targetIds.length
        ? await client.query('SELECT id,subject_id,period_id,capacity,offering_id,scope_resolution FROM class_sections WHERE tenant_id=$1 AND id=ANY($2::varchar[]) AND retired_at IS NULL ORDER BY id FOR UPDATE;', [tenantId, [...new Set(targetIds)].sort()])
        : { rows: [] as any[] };
      const sections = new Map<string, any>(sectionRows.rows.map(row => [row.id, row]));
      const source = oldSectionId ? sections.get(oldSectionId) : null;
      let target = null;
      if (sectionId) {
        target = sections.get(sectionId) || null;
        if (!target || target.subject_id !== enrollment.subject_id) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'El grupo debe pertenecer a la misma materia y tenant de la matrícula.');
        if (enrollment.offering_id) {
          await assertOfferingWriteAccess(client, tenantId, enrollment.offering_id, context.expectedOfferingRevision);
          const offering = await client.query('SELECT subject_id,period_id,status FROM subject_offerings WHERE tenant_id=$1 AND id=$2 FOR SHARE;', [tenantId, enrollment.offering_id]);
          const offer = offering.rows[0];
          if (!offer || offer.status !== 'ACTIVE' || offer.subject_id !== enrollment.subject_id || target.offering_id !== enrollment.offering_id || target.period_id !== offer.period_id || target.scope_resolution !== 'RESOLVED') {
            throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'La sección destino debe pertenecer a la misma edición y período de la matrícula.');
          }
        } else if (target.offering_id || target.scope_resolution !== 'LEGACY_TEMPLATE') {
          throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'No se puede asignar una matrícula legada a una sección de otra edición.');
        }
        if (enrollment.status === 'ACTIVE' && sectionId !== oldSectionId) {
          const count = await client.query("SELECT COUNT(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE';", [tenantId, sectionId]);
          if (Number(count.rows[0].count) >= Number(target.capacity)) throw academicWriteError('SECTION_CAPACITY_CONFLICT', 409, 'El grupo no tiene cupos disponibles.');
        }
      } else if (enrollment.offering_id) {
        await assertOfferingWriteAccess(client, tenantId, enrollment.offering_id, context.expectedOfferingRevision);
      }
      if (oldSectionId && !source) throw academicWriteError('ACADEMIC_REFERENCE_INVALID', 422, 'La sección actual de la matrícula no existe en esta institución.');
      if (source && enrollment.offering_id !== (source.offering_id ?? null)) throw academicWriteError('ACADEMIC_CONTEXT_REQUIRED', 409, 'La sección actual no coincide con la edición de la matrícula.');
      const result = await client.query(
        'UPDATE enrollments SET previous_section_id=section_id,section_id=$1 WHERE tenant_id=$2 AND id=$3 RETURNING *;',
        [sectionId, tenantId, id]
      );
      for (const changedId of new Set(targetIds)) {
        await client.query(
          `UPDATE class_sections SET enrolled_count=(SELECT COUNT(*) FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE')
           WHERE tenant_id=$1 AND id=$2;`, [tenantId, changedId]
        );
      }
      return this.enrollmentFromRow(result.rows[0]);
  }

  async listEnrollmentsByStudent(tenantId: string, studentId: string, offering?: { offeringId: string | null }): Promise<Enrollment[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const filterClause = offering === undefined ? '' : offering.offeringId === null ? ' AND offering_id IS NULL' : ' AND offering_id = $3';
      const params = offering === undefined || offering.offeringId === null ? [tenantId, studentId] : [tenantId, studentId, offering.offeringId];
      const res = await client.query(
        `SELECT * FROM enrollments WHERE tenant_id = $1 AND student_id = $2${filterClause};`,
        params
      );
      return res.rows.map(r => this.enrollmentFromRow(r));
    });
  }

  // ================= Competencies =================
  private competencyFromRow(row: any): Competency {
    return new Competency(
      row.id,
      row.tenant_id,
      row.subject_id,
      row.name,
      row.description || undefined,
      row.offering_id ?? null,
      row.scope_resolution ?? (row.offering_id ? 'RESOLVED' : 'LEGACY_TEMPLATE'),
      row.retired_at == null ? null : Number(row.retired_at)
    );
  }

  async saveCompetency(competency: Competency): Promise<void> {
    await withTenant(this.pool, competency.tenantId, async (client) => {
      await client.query(
        'INSERT INTO competencies (id, tenant_id, subject_id, name, description, offering_id, scope_resolution, retired_at) ' +
          'VALUES ($1, $2, $3, $4, $5, $6, $7, $8);',
        [
          competency.id,
          competency.tenantId,
          competency.subjectId,
          competency.name,
          competency.description || null,
          competency.offeringId,
          competency.scopeResolution,
          competency.retiredAt ?? null
        ]
      );
    });
  }

  async listCompetenciesBySubject(
    tenantId: string,
    subjectId: string,
    scope?: { offeringId: string | null }
  ): Promise<Competency[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const result = scope?.offeringId
        ? await client.query(
            'SELECT * FROM competencies ' +
              'WHERE tenant_id = $1 AND subject_id = $2 AND offering_id = $3 ' +
              "AND scope_resolution = 'RESOLVED' AND retired_at IS NULL " +
              'ORDER BY name ASC, id ASC;',
            [tenantId, subjectId, scope.offeringId]
          )
        : await client.query(
            'SELECT * FROM competencies ' +
              'WHERE tenant_id = $1 AND subject_id = $2 AND offering_id IS NULL ' +
              "AND scope_resolution = 'LEGACY_TEMPLATE' AND retired_at IS NULL " +
              'ORDER BY name ASC, id ASC;',
            [tenantId, subjectId]
          );
      return result.rows.map(r => this.competencyFromRow(r));
    });
  }

  private async deleteSubjectInTransaction(client: pg.PoolClient, tenantId: string, id: string): Promise<boolean> {
    const existing = await client.query('SELECT id FROM subjects WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL FOR UPDATE;', [tenantId, id]);
    if (!existing.rowCount) return false;
    const openOffering = await client.query(`SELECT id FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2
      AND status NOT IN ('CLOSED','ARCHIVED') LIMIT 1`, [tenantId, id]);
    if (openOffering.rowCount) throw academicWriteError('ACADEMIC_OFFERING_ACTIVE', 409, 'Cierra o archiva las ediciones académicas antes de retirar la materia.');
    const now = Date.now();
    await client.query(`UPDATE section_teacher_assignments sta
      SET valid_to=GREATEST($3,sta.valid_from+1),revision=revision+1
      FROM class_sections c WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.id=sta.section_id
        AND sta.tenant_id=c.tenant_id AND c.retired_at IS NULL AND sta.grant_kind='CURRENT_ASSIGNMENT'
        AND sta.valid_to IS NULL AND sta.revoked_at IS NULL`, [tenantId, id, now]);
    await client.query('UPDATE class_sections SET retired_at=$3 WHERE tenant_id=$1 AND subject_id=$2 AND retired_at IS NULL;', [tenantId, id, now]);
    const result = await client.query('UPDATE subjects SET retired_at=$3 WHERE tenant_id=$1 AND id=$2 AND retired_at IS NULL;', [tenantId, id, now]);
    return Boolean(result.rowCount);
  }

  async deleteSubject(tenantId: string, id: string): Promise<boolean> {
    return withTenant(this.pool, tenantId, client => this.deleteSubjectInTransaction(client, tenantId, id));
  }

  async deleteSection(tenantId: string, id: string): Promise<boolean> {
    return withTenant(this.pool, tenantId, async (client) => {
      return this.deleteSectionInTransaction(client, tenantId, id);
    });
  }
}
