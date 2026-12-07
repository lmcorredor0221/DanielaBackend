import type { TenantStatus } from '@plataforma/contracts';

const ALLOWED_TRANSITIONS: Readonly<Record<TenantStatus, ReadonlySet<TenantStatus>>> = {
  PROVISIONING: new Set(['ACTIVE', 'ARCHIVED']),
  ACTIVE: new Set(['SUSPENDED', 'ARCHIVED']),
  PILOT: new Set(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
  SUSPENDED: new Set(['ACTIVE', 'ARCHIVED']),
  ARCHIVED: new Set(['ACTIVE'])
};

export function canTransitionTenantStatus(from: TenantStatus, to: TenantStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false;
}

export function transitionTenantStatus(from: TenantStatus, to: TenantStatus): TenantStatus {
  if (!canTransitionTenantStatus(from, to)) {
    throw new Error(`TENANT_STATUS_TRANSITION_NOT_ALLOWED:${from}->${to}`);
  }
  return to;
}
