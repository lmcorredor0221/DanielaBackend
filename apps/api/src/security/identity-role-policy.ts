export type AssignableInstitutionalRole = 'docente' | 'estudiante';
export type ExistingInstitutionalRole = AssignableInstitutionalRole | 'admin';

export type RolePolicyResult =
  | { valid: true; role: ExistingInstitutionalRole; source: 'explicit' | 'group' | 'default' | 'existing' }
  | { valid: false; code: 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN' | 'ROLE_CONFLICT' | 'ROLE_POLICY_INVALID' };

const INVALID: RolePolicyResult = { valid: false, code: 'ROLE_POLICY_INVALID' };
const ADMIN_FORBIDDEN: RolePolicyResult = { valid: false, code: 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedRole(value: unknown): ExistingInstitutionalRole | 'INVALID' {
  if (typeof value !== 'string') return 'INVALID';
  const role = value.trim().toLowerCase();
  if (role === 'admin' || role === 'administrator') return 'admin';
  if (['docente', 'teacher', 'profesor'].includes(role)) return 'docente';
  if (['estudiante', 'student', 'alumno'].includes(role)) return 'estudiante';
  return 'INVALID';
}

/**
 * Resolves CSV/import role intent without granting administrative access.
 * Existing institutional roles remain authoritative; an explicit mismatch is
 * returned as a conflict rather than silently changing a previously provisioned
 * account. Group mappings retain their existing precedence over row defaults.
 */
export function resolveImportedRole(input: {
  explicitRole?: unknown;
  ssoGroups?: unknown;
  groupRoleMappings?: unknown;
  defaultRole?: unknown;
  existingRole?: unknown;
}): RolePolicyResult {
  const mappings = input.groupRoleMappings ?? {};
  if (!isRecord(mappings)) return INVALID;

  for (const value of Object.values(mappings)) {
    const mappedRole = normalizedRole(value);
    if (mappedRole === 'admin') return ADMIN_FORBIDDEN;
    if (mappedRole === 'INVALID') return INVALID;
  }

  let explicit: ExistingInstitutionalRole | null = null;
  if (input.explicitRole !== undefined && input.explicitRole !== null && input.explicitRole !== '') {
    const parsedExplicit = normalizedRole(input.explicitRole);
    if (parsedExplicit === 'admin') return ADMIN_FORBIDDEN;
    if (parsedExplicit === 'INVALID') return INVALID;
    explicit = parsedExplicit;
  }

  const groups = input.ssoGroups === undefined || input.ssoGroups === null || input.ssoGroups === ''
    ? []
    : Array.isArray(input.ssoGroups)
      ? input.ssoGroups
      : typeof input.ssoGroups === 'string'
        ? input.ssoGroups.split(/[,;|]/)
        : null;
  if (!groups) return INVALID;
  if (groups.some(group => typeof group !== 'string')) return INVALID;

  const mapped = (groups as string[])
    .map(group => Object.entries(mappings).find(([key]) => key.trim().toLowerCase() === group.trim().toLowerCase())?.[1])
    .filter((role): role is string => typeof role === 'string');
  const mappedRoles = [...new Set(mapped.map(normalizedRole))];
  if (mappedRoles.includes('admin')) return ADMIN_FORBIDDEN;
  if (mappedRoles.includes('INVALID')) return INVALID;
  if (mappedRoles.length > 1) return { valid: false, code: 'ROLE_CONFLICT' };
  const groupRole = mappedRoles[0] as AssignableInstitutionalRole | undefined;

  const defaultValue = input.defaultRole === undefined || input.defaultRole === null || input.defaultRole === ''
    ? 'estudiante'
    : input.defaultRole;
  const fallback = normalizedRole(defaultValue);
  if (fallback === 'admin') return ADMIN_FORBIDDEN;
  if (fallback === 'INVALID') return INVALID;

  if (explicit && groupRole && explicit !== groupRole) return { valid: false, code: 'ROLE_CONFLICT' };
  const role = groupRole ?? explicit ?? fallback;
  const source = groupRole ? 'group' : explicit ? 'explicit' : 'default';

  if (input.existingRole !== undefined && input.existingRole !== null) {
    const existing = normalizedRole(input.existingRole);
    if (existing === 'INVALID') return INVALID;
    if ((groupRole || explicit) && role !== existing) return { valid: false, code: 'ROLE_CONFLICT' };
    return { valid: true, role: existing, source: 'existing' };
  }

  // All admin sources were rejected above; new users receive only doc/student.
  return { valid: true, role, source };
}

/** Only a tenant's validated default role may be used for OIDC JIT creation. */
export function resolveJitRole(defaultRole: unknown): RolePolicyResult {
  const role = defaultRole === undefined || defaultRole === null || defaultRole === ''
    ? 'estudiante'
    : normalizedRole(defaultRole);
  if (role === 'admin') return ADMIN_FORBIDDEN;
  if (role === 'INVALID') return INVALID;
  return { valid: true, role, source: 'default' };
}
