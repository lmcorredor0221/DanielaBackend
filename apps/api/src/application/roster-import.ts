import { z } from 'zod';
import type pg from 'pg';
import { Enrollment, User } from '@plataforma/domain';
import { PgUserRepository } from '../infrastructure/pg/user.repo.js';
import { PgAcademicRepository } from '../infrastructure/pg/academic.repo.js';
import { resolveImportedRole } from '../security/identity-role-policy.js';
import { parseRosterCsv } from './roster-csv-parser.js';

export const RosterRowSchema = z.object({
  email: z.string().email('Correo electrónico inválido').trim().toLowerCase(),
  name: z.string().min(2, 'El nombre debe tener al menos 2 caracteres').trim(),
  role: z.enum(['admin', 'docente', 'estudiante']).optional(),
  ssoGroups: z.union([z.string(), z.array(z.string())]).optional(),
  subjectCode: z.string().trim().optional(),
  sectionCode: z.string().trim().optional()
});

export type RosterRowInput = z.infer<typeof RosterRowSchema>;

export interface RosterRowError {
  row: number;
  email?: string;
  field?: string;
  message: string;
}

export interface RosterImportOptions {
  tenantId: string;
  dryRun?: boolean;
  groupRoleMappings?: Record<string, 'docente' | 'estudiante'>;
  defaultRole?: 'docente' | 'estudiante';
  actorId?: string;
}

export interface RosterImportResult {
  dryRun: boolean;
  totalRows: number;
  successfulRows: number;
  failedRows: number;
  createdUsers: number;
  existingUsers: number;
  createdEnrollments: number;
  existingEnrollments: number;
  errors: RosterRowError[];
  details: Array<{
    row: number;
    email: string;
    action: 'USER_CREATED' | 'USER_EXISTS' | 'ENROLLED' | 'ENROLLMENT_EXISTS' | 'SKIPPED';
    resolvedRole: string;
    details?: string;
  }>;
}

/** Legacy CSV route: preserve its input headers while sharing the bounded parser. */
export function parseCsv(csvContent: string): Array<Record<string, string>> {
  return parseRosterCsv(csvContent, { delimiter: ',', allowLegacyHeaders: true });
}

/**
 * Caso de uso: Importación de nómina de usuarios y matrículas desde CSV
 */
export class RosterImportUseCase {
  constructor(private readonly pool: pg.Pool) {}

  async execute(csvContent: string, options: RosterImportOptions): Promise<RosterImportResult> {
    const {
      tenantId,
      dryRun = false,
      groupRoleMappings = {},
      defaultRole = 'estudiante'
    } = options;

    const optionRole = resolveImportedRole({ groupRoleMappings, defaultRole });
    if (!optionRole.valid) {
      throw Object.assign(new Error('La importación sólo puede asignar roles de estudiante o docente.'), {
        status: 400,
        code: optionRole.code
      });
    }

    const rawRecords = parseCsv(csvContent);

    const result: RosterImportResult = {
      dryRun,
      totalRows: rawRecords.length,
      successfulRows: 0,
      failedRows: 0,
      createdUsers: 0,
      existingUsers: 0,
      createdEnrollments: 0,
      existingEnrollments: 0,
      errors: [],
      details: []
    };

    if (rawRecords.length === 0) {
      return result;
    }

    const userRepo = new PgUserRepository(this.pool);
    const academicRepo = new PgAcademicRepository(this.pool);

    // Reutilizar repositorios tenant-scoped; el adaptador legacy no ejecuta SQL.
    const subjectsMap = new Map<string, any>(); // code -> subject
    const sectionsMap = new Map<string, any>(); // code -> section
    const requestedSubjectCodes = new Set(rawRecords
      .map(record => (record.subjectCode || record.materia || record.subject || '').trim().toUpperCase())
      .filter(Boolean));
    const subjects = await academicRepo.listSubjects(tenantId);
    for (const subject of subjects) {
      const normalizedCode = subject.code.trim().toUpperCase();
      if (!requestedSubjectCodes.has(normalizedCode)) continue;
      subjectsMap.set(normalizedCode, subject);
      const sections = await academicRepo.listSectionsBySubject(tenantId, subject.id);
      for (const section of sections) {
        sectionsMap.set(section.groupName.trim().toUpperCase(), section);
        sectionsMap.set(section.id.trim().toUpperCase(), section);
      }
    }

    for (let idx = 0; idx < rawRecords.length; idx++) {
      const rowNum = idx + 2; // +1 por 1-based, +1 por cabecera
      const record = rawRecords[idx];

      // Mapear nombres flexibles de columnas
      const email = record.email || record.correo || record.mail || '';
      const name = record.name || record.nombre || record.fullName || '';
      const rawRole = record.role || record.rol || '';
      const ssoGroups = record.ssoGroups || record.groups || record.grupos || '';
      const subjectCode = (record.subjectCode || record.materia || record.subject || '').toUpperCase().trim();
      const sectionCode = (record.sectionCode || record.seccion || record.section || record.grupo || '').toUpperCase().trim();

      // Validación con Zod
      const validation = RosterRowSchema.safeParse({
        email,
        name,
        role: rawRole ? (rawRole.toLowerCase() as any) : undefined,
        ssoGroups: ssoGroups || undefined,
        subjectCode: subjectCode || undefined,
        sectionCode: sectionCode || undefined
      });

      if (!validation.success) {
        result.failedRows++;
        for (const issue of validation.error.issues) {
          result.errors.push({
            row: rowNum,
            email: email || undefined,
            field: issue.path.join('.'),
            message: issue.message
          });
        }
        continue;
      }

      const validData = validation.data;
      const requestedRole = resolveImportedRole({
        explicitRole: validData.role,
        ssoGroups: validData.ssoGroups,
        groupRoleMappings,
        defaultRole
      });
      if (!requestedRole.valid) {
        result.failedRows++;
        result.errors.push({
          row: rowNum,
          email: validData.email,
          field: 'role',
          message: requestedRole.code === 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN'
            ? 'La importación no puede asignar el rol administrador.'
            : requestedRole.code === 'ROLE_CONFLICT'
              ? 'El rol del CSV no coincide con su mapeo; corrige la fila.'
              : 'El rol indicado en el CSV no es válido.'
        });
        continue;
      }
      let targetRole = requestedRole.role;

      // Validar existencia de materia si fue especificada
      let targetSubject: any = null;
      let targetSection: any = null;

      if (subjectCode) {
        targetSubject = subjectsMap.get(subjectCode);
        if (!targetSubject) {
          result.failedRows++;
          result.errors.push({
            row: rowNum,
            email: validData.email,
            field: 'subjectCode',
            message: `La materia con código '${subjectCode}' no existe en la institución.`
          });
          continue;
        }

        if (sectionCode) {
          targetSection = sectionsMap.get(sectionCode);
          if (!targetSection) {
            result.failedRows++;
            result.errors.push({
              row: rowNum,
              email: validData.email,
              field: 'sectionCode',
              message: `El grupo/sección con código '${sectionCode}' no existe en la institución.`
            });
            continue;
          }
          if (targetSection.subjectId !== targetSubject.id) {
            result.failedRows++;
            result.errors.push({
              row: rowNum,
              email: validData.email,
              field: 'sectionCode',
              message: `El grupo '${sectionCode}' no pertenece a la materia '${subjectCode}'.`
            });
            continue;
          }
        }
      }

      // Procesar usuario (idempotente)
      try {
        let existingUser = await userRepo.findByEmail(tenantId, validData.email);
        let userId = existingUser ? existingUser.id : `usr_rst_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

        if (existingUser) {
          const existingRole = resolveImportedRole({
            explicitRole: validData.role,
            ssoGroups: validData.ssoGroups,
            groupRoleMappings,
            defaultRole,
            existingRole: existingUser.role
          });
          if (!existingRole.valid) {
            result.failedRows++;
            result.errors.push({
              row: rowNum,
              email: validData.email,
              field: 'role',
              message: existingRole.code === 'ROLE_CONFLICT'
                ? 'La cuenta ya existe con un rol diferente; un administrador debe resolver el conflicto.'
                : 'No se puede asignar un rol administrativo durante la importación.'
            });
            continue;
          }
          targetRole = existingRole.role;
          result.existingUsers++;
          result.details.push({
            row: rowNum,
            email: validData.email,
            action: 'USER_EXISTS',
            resolvedRole: existingUser.role,
            details: `Usuario ya registrado con ID ${existingUser.id}`
          });
        } else {
          result.createdUsers++;
          if (!dryRun) {
            const newUser = new User(
              userId,
              tenantId,
              validData.email,
              validData.name,
              targetRole,
              'csv_roster',
              'ACTIVE',
              Date.now()
            );
            await userRepo.save(newUser);
          }
          result.details.push({
            row: rowNum,
            email: validData.email,
            action: 'USER_CREATED',
            resolvedRole: targetRole,
            details: dryRun ? 'Simulación de creación de usuario' : `Usuario creado con ID ${userId}`
          });
        }

        // Si es estudiante y se proporcionó materia, procesar matrícula (idempotente)
        if (targetRole === 'estudiante' && targetSubject) {
          const enrollments = await academicRepo.listEnrollmentsByStudent(tenantId, userId);
          const alreadyEnrolled = enrollments.find((e) => e.subjectId === targetSubject.id);

          if (alreadyEnrolled) {
            result.existingEnrollments++;
            result.details.push({
              row: rowNum,
              email: validData.email,
              action: 'ENROLLMENT_EXISTS',
              resolvedRole: targetRole,
              details: `Matrícula preexistente en materia ${subjectCode}`
            });
          } else {
            result.createdEnrollments++;
            if (!dryRun) {
              const enrollmentId = `enr_rst_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
              await academicRepo.saveEnrollment(Enrollment.create({
                id: enrollmentId,
                tenantId,
                studentId: userId,
                subjectId: targetSubject.id,
                sectionId: targetSection ? targetSection.id : null,
                status: 'ACTIVE',
                offeringId: null,
                scopeResolution: 'LEGACY_TEMPLATE'
              }));
            }
            result.details.push({
              row: rowNum,
              email: validData.email,
              action: 'ENROLLED',
              resolvedRole: targetRole,
              details: dryRun
                ? `Simulación de inscripción en materia ${subjectCode}`
                : `Inscrito en materia ${subjectCode}${sectionCode ? ` (Grupo ${sectionCode})` : ''}`
            });
          }
        }

        result.successfulRows++;
      } catch (err: any) {
        result.failedRows++;
        result.errors.push({
          row: rowNum,
          email: validData.email,
          message: err.message || 'Error en base de datos al procesar la fila.'
        });
      }
    }

    return result;
  }
}
