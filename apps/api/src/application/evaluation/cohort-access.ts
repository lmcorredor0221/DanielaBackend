import type pg from 'pg';
import type { SecurityPrincipal } from '@plataforma/domain';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';

const deny = (status: number, code: string, message: string): never => {
  throw Object.assign(new Error(message), { status, code });
};

/** Read access for aggregate cohort analytics; historical teacher grants are deliberately insufficient. */
export async function assertCohortReadableInTransaction(
  client: pg.PoolClient,
  academicAccess: AcademicOfferingAccessService,
  principal: SecurityPrincipal,
  sectionId: string
): Promise<void> {
  if (principal.isSuperAdmin === true) deny(403, 'FORBIDDEN', 'El acceso global de plataforma no otorga acceso a calificaciones institucionales.');
  if (principal.role === 'admin') return;
  if (!['docente', 'teacher'].includes(String(principal.role))) {
    deny(403, 'FORBIDDEN', 'Este rol no puede consultar analítica de calificaciones por cohorte.');
  }
  const ranges = await academicAccess.teacherReadRangesInTransaction(client, principal.tenantId, principal.userId, sectionId, { lock: true });
  const currentlyAssigned = ranges.some(range => range.grantKind === 'CURRENT_ASSIGNMENT'
    && range.validTo === null && range.validFrom <= Date.now());
  if (!currentlyAssigned) deny(404, 'NOT_FOUND', 'La sección no está disponible.');
}
