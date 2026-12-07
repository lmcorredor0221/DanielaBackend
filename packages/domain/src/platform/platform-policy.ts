import type { PlatformPermission, PlatformPrincipalDto } from '@plataforma/contracts';

const ALL_PLATFORM_PERMISSIONS: ReadonlySet<PlatformPermission> = new Set([
  'platform:tenant:read',
  'platform:tenant:create',
  'platform:tenant:configure',
  'platform:tenant:status',
  'platform:tenant-admin:invite',
  'platform:tenant-admin:recover',
  'platform:tenant-ai:read',
  'platform:tenant-ai:write',
  'platform:tenant-ai:test',
  'platform:tenant-auth:read',
  'platform:tenant-auth:write',
  'platform:licenses:read',
  'platform:licenses:manage',
  'platform:costs:read',
  'platform:costs:manage',
  'platform:analytics:read',
  'platform:analytics:compare',
  'platform:analytics:export',
  'platform:operations:read',
  'platform:audit:read',
  'platform:session:manage-own'
]);

/** La autorización global es explícita y no usa el bypass interno isSuperAdmin. */
export function canPlatform(
  principal: Pick<PlatformPrincipalDto, 'id' | 'role' | 'status'> | null | undefined,
  permission: PlatformPermission | string
): boolean {
  if (!principal?.id || principal.role !== 'platform_admin' || principal.status !== 'ACTIVE') return false;
  return ALL_PLATFORM_PERMISSIONS.has(permission as PlatformPermission);
}
