import { TenantIsolationError, AuthorizationError } from '../errors.js';
import type { UserRole } from '@plataforma/contracts';

export interface SecurityPrincipal {
  userId: string;
  tenantId: string;
  role: UserRole;
  isSuperAdmin?: boolean;
}

export interface SecurableResource {
  tenantId: string;
  resourceType:
    | 'SECTION'
    | 'WORKSHOP'
    | 'EVIDENCE'
    | 'BRANDING'
    | 'AUDIT'
    | 'ASSIGNMENT'
    | 'SESSION'
    | 'EVALUATION'
    | 'GRADE'
    | 'AI_CONFIG'
    | 'INTEGRATION'
    | 'EXPORT';
  assignedTeacherId?: string | null;
  studentId?: string | null;
}

/**
 * Validador Canónico de la Cadena de Aislamiento:
 * Usuario -> Institución -> Recurso
 */
export class AccessGuard {
  static verifyAccess(principal: SecurityPrincipal, resource: SecurableResource): void {
    // 1. Verificación de Institución (Aislamiento Multi-Tenant)
    if (principal.tenantId !== resource.tenantId && !principal.isSuperAdmin) {
      throw new TenantIsolationError(
        `Acceso bloqueado: el usuario pertenece a la institución ${principal.tenantId} y solicitó un recurso de ${resource.tenantId}.`
      );
    }

    // 2. Verificación de Rol y Permiso Contextual
    switch (resource.resourceType) {
      case 'BRANDING':
      case 'AUDIT':
        if (principal.role !== 'admin' && !principal.isSuperAdmin) {
          throw new AuthorizationError('Solo los administradores institucionales pueden acceder a este recurso.');
        }
        break;

      case 'SECTION':
        if (principal.role === 'admin' || principal.isSuperAdmin) {
          return; // Los administradores tienen acceso a la estructura académica
        }
        if (principal.role === 'docente') {
          if (resource.assignedTeacherId && resource.assignedTeacherId !== principal.userId) {
            throw new AuthorizationError('No eres el docente responsable de esta sección.');
          }
        }
        break;

      case 'EVIDENCE':
        if (principal.role === 'admin') {
          throw new AuthorizationError(
            'La administración solo tiene acceso a analítica agregada, no a evidencias individuales de estudiantes.'
          );
        }
        if (principal.role === 'estudiante') {
          if (resource.studentId && resource.studentId !== principal.userId) {
            throw new AuthorizationError('Esta evidencia pertenece a otro estudiante.');
          }
        }
        if (principal.role === 'docente') {
          if (resource.assignedTeacherId && resource.assignedTeacherId !== principal.userId) {
            throw new AuthorizationError('La evidencia pertenece a una sección de otro docente.');
          }
        }
        break;

      default:
        break;
    }
  }
}
