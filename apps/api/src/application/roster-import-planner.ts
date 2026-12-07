import { z } from 'zod';
import type {
  ClassSectionDto,
  EnrollmentDto,
  RosterImportOptions,
  RosterImportPlannerRowInput,
  RosterImportRowPlan,
  SubjectDto,
  SubjectOfferingDto,
  UserDto
} from '@plataforma/contracts';
import { RosterImportOptionsSchema, RosterImportPlannerRowInputSchema, RosterImportRowPlanSchema } from '@plataforma/contracts';
import { resolveImportedRole } from '../security/identity-role-policy.js';

export interface RosterImportPlannerSnapshot {
  tenantId: string;
  offering: SubjectOfferingDto;
  subject: SubjectDto;
  sections: ClassSectionDto[];
  users: UserDto[];
  enrollments: EnrollmentDto[];
}

export interface PlanRosterImportInput {
  options: RosterImportOptions;
  snapshot: RosterImportPlannerSnapshot;
  rows: RosterImportPlannerRowInput[];
}

export class RosterImportPlannerError extends Error {
  constructor(readonly code: 'INVALID_SNAPSHOT' | 'OFFERING_REVISION_MISMATCH' | 'INVALID_ROW_ORDER', message: string) {
    super(message);
    this.name = 'RosterImportPlannerError';
  }
}

type Section = ClassSectionDto;
type User = UserDto;
type PlanAction = RosterImportRowPlan['actions'][number];
type Conflict = RosterImportRowPlan['conflicts'][number];

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeLabel(value: string): string {
  return value.trim().toLocaleLowerCase('en-US');
}

function exactRowKey(row: RosterImportPlannerRowInput): string {
  return JSON.stringify([
    normalizeEmail(row.email), row.name.trim(), (row.role ?? '').trim().toLowerCase(), row.ssoGroups ?? null,
    normalizeLabel(row.subjectCode ?? ''), (row.sectionId ?? '').trim(), normalizeLabel(row.sectionCode ?? '')
  ]);
}

function conflict(code: Conflict['code'], message: string): Conflict {
  return { code, message };
}

function makePlan(
  rowNumber: number,
  email: string,
  expectedOfferingRevision: number,
  actions: PlanAction[],
  conflicts: Conflict[] = [],
  duplicateOfRow?: number
): RosterImportRowPlan {
  const outcome = conflicts.length ? 'CONFLICT' : actions.length === 1 && actions[0]?.type === 'NOOP' ? 'NOOP' : 'READY';
  return RosterImportRowPlanSchema.parse({ rowNumber, email, outcome, actions, conflicts, expectedOfferingRevision, ...(duplicateOfRow ? { duplicateOfRow } : {}) });
}

function validateSnapshot(options: RosterImportOptions, snapshot: RosterImportPlannerSnapshot): void {
  const { offering, subject } = snapshot;
  if (snapshot.tenantId !== options.tenantId || offering.tenantId !== options.tenantId || offering.id !== options.offeringId
    || subject.tenantId !== options.tenantId || subject.id !== offering.subjectId) {
    throw new RosterImportPlannerError('INVALID_SNAPSHOT', 'El snapshot no coincide con el tenant y la edición seleccionados.');
  }
  if (offering.revision !== options.expectedOfferingRevision) {
    throw new RosterImportPlannerError('OFFERING_REVISION_MISMATCH', 'La edición cambió desde que se preparó la importación; vuelve a generar la vista previa.');
  }
  if (!['PREPARING', 'ACTIVE'].includes(offering.status)) {
    throw new RosterImportPlannerError('INVALID_SNAPSHOT', 'La edición no admite nuevas asignaciones.');
  }
  if ([...snapshot.sections, ...snapshot.users, ...snapshot.enrollments].some(item => item.tenantId !== options.tenantId)) {
    throw new RosterImportPlannerError('INVALID_SNAPSHOT', 'El snapshot incluye datos de otro tenant.');
  }
  if (snapshot.sections.some(section => section.capacity < 1 || section.enrolledCount < 0 || section.enrolledCount > section.capacity)) {
    throw new RosterImportPlannerError('INVALID_SNAPSHOT', 'El snapshot contiene una capacidad o matrícula inconsistente.');
  }
}

function resolveSection(row: RosterImportPlannerRowInput, sections: Section[]): { section?: Section; issue?: Conflict } {
  const byId = row.sectionId?.trim();
  const legacyCode = row.sectionCode?.trim();
  if (!byId && !legacyCode) return {};

  const direct = byId ? sections.find(section => section.id === byId) : undefined;
  if (byId && !direct) return { issue: conflict('SECTION_NOT_FOUND', 'La sección indicada no existe en la edición seleccionada.') };
  if (direct && legacyCode) {
    const codeMatches = direct.id === legacyCode || normalizeLabel(direct.groupName) === normalizeLabel(legacyCode);
    if (!codeMatches) return { issue: conflict('SECTION_REFERENCE_MISMATCH', 'El ID y el grupo indicados no corresponden a la misma sección.') };
  }
  if (direct) return { section: direct };

  const candidates = sections.filter(section => section.id === legacyCode || normalizeLabel(section.groupName) === normalizeLabel(legacyCode ?? ''));
  if (candidates.length === 0) return { issue: conflict('SECTION_NOT_FOUND', 'El grupo no existe en la edición seleccionada.') };
  if (candidates.length > 1) return { issue: conflict('SECTION_AMBIGUOUS', 'El grupo coincide con más de una sección; usa el ID de sección.') };
  return { section: candidates[0] };
}

/** Builds a stable, tenant-scoped preview plan. This function has no repositories or side effects. */
export function planRosterImport(input: PlanRosterImportInput): RosterImportRowPlan[] {
  const options = RosterImportOptionsSchema.parse(input.options);
  validateSnapshot(options, input.snapshot);

  const parsedRows = input.rows.map((raw, index) => {
    const result = RosterImportPlannerRowInputSchema.safeParse(raw);
    const rawRowNumber = (raw as { rowNumber?: unknown } | null)?.rowNumber;
    const rowNumber = Number.isInteger(rawRowNumber) && (rawRowNumber as number) >= 2 ? rawRowNumber as number : index + 2;
    const rawEmail = (raw as { email?: unknown } | null)?.email;
    return { row: result.success ? result.data : undefined, rowNumber: result.success ? result.data.rowNumber : rowNumber,
      email: typeof rawEmail === 'string' ? rawEmail.trim().slice(0, 320) : '' };
  });
  if (parsedRows.some((item, index) => index > 0 && item.rowNumber <= parsedRows[index - 1].rowNumber)) {
    throw new RosterImportPlannerError('INVALID_ROW_ORDER', 'Las filas deben estar ordenadas y tener números únicos.');
  }

  const { offering, subject } = input.snapshot;
  const sections = input.snapshot.sections.filter(section => section.offeringId === offering.id && section.subjectId === offering.subjectId
    && section.periodId === offering.periodId && section.scopeResolution === 'RESOLVED');
  const usersByEmail = new Map<string, User[]>();
  for (const user of input.snapshot.users) {
    const email = normalizeEmail(user.email);
    usersByEmail.set(email, [...(usersByEmail.get(email) ?? []), user]);
  }
  const enrollmentsByStudent = new Map<string, EnrollmentDto[]>();
  for (const enrollment of input.snapshot.enrollments) {
    if (enrollment.offeringId !== offering.id) continue;
    enrollmentsByStudent.set(enrollment.studentId, [...(enrollmentsByStudent.get(enrollment.studentId) ?? []), enrollment]);
  }

  const projectedSeats = new Map(sections.map(section => {
    const activeEnrollments = input.snapshot.enrollments.filter(enrollment => enrollment.offeringId === offering.id
      && enrollment.sectionId === section.id && enrollment.status === 'ACTIVE').length;
    return [section.id, Math.max(section.enrolledCount, activeEnrollments)];
  }));
  const importedUserByEmail = new Map<string, { role: UserDto['role']; name: string; firstRow: number }>();
  const studentSectionByEmail = new Map<string, string | null>();
  const plannedTeacherBySection = new Map<string, string>();
  const firstExactRow = new Map<string, number>();
  const plans: RosterImportRowPlan[] = [];

  for (const item of parsedRows) {
    if (!item.row) {
      plans.push(makePlan(item.rowNumber, item.email, offering.revision, [], [conflict('INVALID_ROW', 'La fila tiene campos ausentes, demasiado largos o no permitidos.')]));
      continue;
    }
    const row = item.row;
    const rowNumber = row.rowNumber;
    const email = normalizeEmail(row.email);
    const exactRow = exactRowKey(row);
    const previousExact = firstExactRow.get(exactRow);
    if (previousExact !== undefined) {
      plans.push(makePlan(rowNumber, email, offering.revision, [{ type: 'NOOP', email }], [], previousExact));
      continue;
    }

    const conflicts: Conflict[] = [];
    if (!z.string().email().safeParse(email).success) conflicts.push(conflict('INVALID_EMAIL', 'El correo electrónico no es válido.'));

    const matchedUsers = usersByEmail.get(email) ?? [];
    if (matchedUsers.length > 1) conflicts.push(conflict('DUPLICATE_EMAIL_CONFLICT', 'Hay más de una cuenta existente con este correo en la institución.'));
    const existingUser = matchedUsers[0];
    if (existingUser && existingUser.status !== 'ACTIVE') conflicts.push(conflict('USER_INACTIVE', 'La cuenta existente está inactiva; la importación no la reactiva.'));
    if (existingUser && existingUser.name.trim() !== row.name.trim()) conflicts.push(conflict('DUPLICATE_EMAIL_CONFLICT', 'El nombre no coincide con la cuenta existente; la importación no modifica perfiles.'));
    const importedUser = importedUserByEmail.get(email);
    if (importedUser && (importedUser.name !== row.name.trim() || (row.role && normalizeLabel(row.role) !== importedUser.role))) {
      conflicts.push(conflict('DUPLICATE_EMAIL_CONFLICT', 'Las filas del archivo contienen datos incompatibles para el mismo correo.'));
    }

    const roleResolution = resolveImportedRole({
      explicitRole: row.role,
      ssoGroups: row.ssoGroups,
      groupRoleMappings: options.groupRoleMappings,
      defaultRole: options.defaultRole,
      existingRole: existingUser?.role ?? importedUser?.role
    });
    if (!roleResolution.valid) {
      conflicts.push(conflict(roleResolution.code === 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN' ? 'ADMIN_ROLE_FORBIDDEN' : roleResolution.code === 'ROLE_CONFLICT' ? 'ROLE_CONFLICT' : 'INVALID_ROLE',
        roleResolution.code === 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN' ? 'La importación no puede asignar el rol administrador.' : 'El rol solicitado es inválido o contradice el rol existente.'));
    }
    const role = roleResolution.valid ? roleResolution.role : undefined;
    if (role === 'admin') conflicts.push(conflict('ADMIN_ROLE_FORBIDDEN', 'No se importan cuentas con rol administrador.'));
    if (row.subjectCode && normalizeLabel(row.subjectCode) !== normalizeLabel(subject.code)) {
      conflicts.push(conflict('SUBJECT_MISMATCH', 'La materia indicada no corresponde a la edición seleccionada.'));
    }

    const sectionResolution = resolveSection(row, sections);
    if (sectionResolution.issue) conflicts.push(sectionResolution.issue);
    const section = sectionResolution.section;
    const actions: PlanAction[] = [];
    let pendingImportedUser: { role: UserDto['role']; name: string; firstRow: number } | undefined;
    let pendingStudentSection: { value: string | null } | undefined;
    let pendingTeacherSection: string | undefined;
    let pendingSeatSection: string | undefined;
    if (conflicts.length === 0 && role && role !== 'admin') {
      if (!existingUser && !importedUser) {
        actions.push({ type: 'CREATE_USER', email, name: row.name.trim(), role });
        pendingImportedUser = { role, name: row.name.trim(), firstRow: row.rowNumber };
      }

      if (section && role === 'estudiante') {
        const hasPreviousEnrollment = studentSectionByEmail.has(email);
        const previousSection = studentSectionByEmail.get(email);
        if (hasPreviousEnrollment && previousSection !== section.id) {
          conflicts.push(conflict('MULTIPLE_SECTIONS_PER_OFFERING', 'El estudiante ya tiene otra sección asignada en esta edición.'));
        } else if (hasPreviousEnrollment && previousSection === section.id) {
          actions.push({ type: 'NOOP', email });
        } else {
          const priorEnrollment = existingUser
            ? enrollmentsByStudent.get(existingUser.id)?.filter(enrollment => enrollment.status !== 'WITHDRAWN') ?? []
            : [];
          if (priorEnrollment.length > 1) {
            conflicts.push(conflict('ENROLLMENT_CONFLICT', 'El estudiante tiene más de una matrícula activa en esta edición.'));
          } else if (priorEnrollment.length === 1) {
            if (priorEnrollment[0].sectionId === section.id) {
              actions.push({ type: 'NOOP', email });
              pendingStudentSection = { value: section.id };
            }
            else conflicts.push(conflict('MULTIPLE_SECTIONS_PER_OFFERING', 'El estudiante ya está matriculado en otra sección de esta edición.'));
          } else if ((projectedSeats.get(section.id) ?? section.capacity) >= section.capacity) {
            conflicts.push(conflict('CAPACITY_EXCEEDED', 'La sección no tiene cupos disponibles en la proyección de esta importación.'));
          } else {
            actions.push({ type: 'ENROLL_STUDENT', email, role, sectionId: section.id, expectedOfferingRevision: offering.revision });
            pendingSeatSection = section.id;
            pendingStudentSection = { value: section.id };
          }
        }
      } else if (!section && role === 'estudiante') {
        if (studentSectionByEmail.has(email)) {
          actions.push({ type: 'NOOP', email });
        } else {
          const priorEnrollment = existingUser
            ? enrollmentsByStudent.get(existingUser.id)?.filter(enrollment => enrollment.status !== 'WITHDRAWN') ?? []
            : [];
          if (priorEnrollment.length > 1) conflicts.push(conflict('ENROLLMENT_CONFLICT', 'El estudiante tiene más de una matrícula en esta edición.'));
          else if (priorEnrollment.length === 1) {
            actions.push({ type: 'NOOP', email });
            pendingStudentSection = { value: priorEnrollment[0].sectionId };
          } else {
            actions.push({ type: 'ENROLL_STUDENT', email, role, sectionId: null, expectedOfferingRevision: offering.revision });
            pendingStudentSection = { value: null };
          }
        }
      } else if (section && role === 'docente') {
        const plannedTeacher = plannedTeacherBySection.get(section.id);
        const existingTeacherIsSame = existingUser && section.teacherId === existingUser.id;
        if (section.teacherId && !existingTeacherIsSame) conflicts.push(conflict('TEACHER_ALREADY_ASSIGNED', 'La sección ya tiene un docente responsable; la importación no lo reemplaza.'));
        else if (plannedTeacher && plannedTeacher !== email) conflicts.push(conflict('TEACHER_ALREADY_ASSIGNED', 'El archivo propone más de un docente responsable para la misma sección.'));
        else if (existingTeacherIsSame || plannedTeacher === email) actions.push({ type: 'NOOP', email });
        else {
          actions.push({ type: 'ASSIGN_TEACHER', email, role, sectionId: section.id, expectedOfferingRevision: offering.revision });
          pendingTeacherSection = section.id;
        }
      }
    }

    if (conflicts.length) {
      plans.push(makePlan(rowNumber, email, offering.revision, [], conflicts));
    } else if (actions.length === 0) {
      plans.push(makePlan(rowNumber, email, offering.revision, [{ type: 'NOOP', email }]));
      firstExactRow.set(exactRow, rowNumber);
    } else {
      if (pendingImportedUser) importedUserByEmail.set(email, pendingImportedUser);
      if (pendingStudentSection) studentSectionByEmail.set(email, pendingStudentSection.value);
      if (pendingSeatSection) projectedSeats.set(pendingSeatSection, (projectedSeats.get(pendingSeatSection) ?? 0) + 1);
      if (pendingTeacherSection) plannedTeacherBySection.set(pendingTeacherSection, email);
      plans.push(makePlan(rowNumber, email, offering.revision, actions));
      firstExactRow.set(exactRow, rowNumber);
    }
  }

  return plans;
}
