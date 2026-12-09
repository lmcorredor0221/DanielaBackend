import { AccessGuard, type SecurityPrincipal, type SecurableResource } from './access-guard.js';

export type Permission =
  | 'authoring:read'
  | 'workshop:read'
  | 'workshop:create'
  | 'tutor:read'
  | 'tutor:manage'
  | 'tutor:assign'
  | 'tutor:progress:read'
  | 'tutor:archive'
  | 'workshop:publish'
  | 'session:read'
  | 'session:start'
  | 'session:turn'
  | 'evaluation:review'
  | 'evaluation:publish'
  | 'evaluation:modify'
  | 'grade:read'
  | 'insight:read'
  | 'ai_config:read'
  | 'ai:complete'
  | 'ai:evaluate'
  | 'metrics:read'
  | 'export:sis'
  | 'lti:sync'
  | 'auth:me'
  | 'auth:manage'
  | 'notification:read'
  | 'academic:read'
  | 'academic:write'
  | 'academic:faculty:manage'
  | 'academic:period:manage'
  | 'academic:subject:manage'
  | 'academic:section:manage'
  | 'academic:enrollment:manage'
  | 'academic:offering:manage'
  | 'academic:user:manage'
  | 'academic:competency:manage'
  | 'academic:rollover:manage'
  | 'file:upload'
  | 'file:read'
  | 'settings:read'
  | 'settings:write'
  | 'cohort:read'
  | 'cohort:calibrate'
  | 'cohort:revert'
  | 'cohort:policy:manage';

export function normalizeRole(role: string): 'admin' | 'docente' | 'estudiante' | null {
  const r = typeof role === 'string' ? role.toLowerCase() : '';
  if (r === 'admin' || r === 'superadmin' || r === 'service' || r === 'servicio') return 'admin';
  if (r === 'docente' || r === 'teacher') return 'docente';
  if (r === 'estudiante' || r === 'student') return 'estudiante';
  return null;
}

/**
 * Matriz RBAC centralizada de permisos por rol.
 */
const ROLE_PERMISSIONS: Record<'admin' | 'docente' | 'estudiante', readonly Permission[]> = {
  admin: [
    'auth:me',
    'auth:manage',
    'notification:read',
    'ai_config:read',
    'metrics:read',
    'authoring:read',
    'workshop:read',
    'tutor:read',
    'tutor:manage',
    'tutor:assign',
    'tutor:progress:read',
    'tutor:archive',
    'grade:read',
    'insight:read',
    'export:sis',
    'lti:sync',
    'academic:read',
    'academic:write',
    'academic:faculty:manage',
    'academic:period:manage',
    'academic:subject:manage',
    'academic:section:manage',
    'academic:enrollment:manage',
    'academic:offering:manage',
    'academic:user:manage',
    'academic:competency:manage',
    'academic:rollover:manage',
    'file:upload',
    'file:read',
    'settings:read',
    'settings:write',
    'cohort:read',
    'cohort:policy:manage'
  ],
  docente: [
    'auth:me',
    'notification:read',
    'authoring:read',
    'workshop:read',
    'workshop:create',
    'tutor:read',
    'tutor:manage',
    'tutor:assign',
    'tutor:progress:read',
    'tutor:archive',
    'workshop:publish',
    'session:read',
    'session:start',
    'session:turn',
    'evaluation:review',
    'evaluation:publish',
    'evaluation:modify',
    'grade:read',
    'insight:read',
    'ai:complete',
    'ai:evaluate',
    'ai_config:read',
    'export:sis',
    'lti:sync',
    'academic:read',
    'academic:offering:manage',
    'file:upload',
    'file:read',
    'settings:read',
    'settings:write',
    'cohort:read',
    'cohort:calibrate',
    'cohort:revert'
  ],
  estudiante: [
    'auth:me',
    'notification:read',
    'workshop:read',
    'session:read',
    'session:start',
    'session:turn',
    'grade:read',
    'insight:read',
    'file:read'
  ]
};

/**
 * Evalúa si un principal posee un permiso específico y cumple con la titularidad/aislamiento del recurso opcional.
 */
export function can(
  principal: SecurityPrincipal,
  permission: Permission,
  resource?: SecurableResource
): boolean {
  if (!principal || !principal.userId || !principal.tenantId) {
    return false;
  }

  if (principal.isSuperAdmin) {
    return true;
  }

  const role = normalizeRole(principal.role);
  if (!role) return false;
  const granted = ROLE_PERMISSIONS[role];

  if (!granted || !granted.includes(permission)) {
    return false;
  }

  // Si se provee un recurso, verificar aislamiento multi-tenant y reglas de titularidad
  if (resource) {
    try {
      AccessGuard.verifyAccess(principal, resource);
    } catch {
      return false;
    }
  }

  return true;
}
