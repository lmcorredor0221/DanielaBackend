import type pg from 'pg';

export type TenantAuthMode = 'LOCAL' | 'LOCAL_AND_OIDC' | 'OIDC';
export type TenantAuthMethod = 'LOCAL' | 'OIDC' | 'DEMO' | 'LEGACY' | 'POC_ACCESS';

export type TenantAuthProofChannel = 'EMAIL_OTP' | 'EMAIL_LINK' | 'ADMIN_HANDOFF';

export interface TenantPocAccessPolicy {
  enabled: boolean;
  startsAt: string | null;
  endsAt: string | null;
  channels: Array<'EMAIL_OTP' | 'EMAIL_LINK'>;
  allowInstitutionalHandoff: boolean;
}

export interface TenantAuthPolicy {
  tenantId: string;
  mode: TenantAuthMode;
  providerId?: string;
  version: number;
  updatedAt: number;
  /** Absent in pre-PA02 callers/fixtures is treated as disabled. */
  pocAccess?: TenantPocAccessPolicy;
  pocAccessVersion?: number;
}

export class TenantAuthPolicyError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'TenantAuthPolicyError';
  }
}

/** Read through the app-scoped SQL capability while the caller holds a tenant transaction. */
export async function readTenantAuthPolicy(client: pg.PoolClient): Promise<TenantAuthPolicy> {
  const result = await client.query('SELECT app_tenant_auth_policy() AS result;');
  const value = result.rows[0]?.result as Record<string, unknown> | undefined;
  if (!value || value.status === 'NOT_FOUND') throw new TenantAuthPolicyError('AUTH_POLICY_MISSING', 'La institución no tiene una política de acceso configurada.');
  const mode = value.mode;
  if (!['LOCAL', 'LOCAL_AND_OIDC', 'OIDC'].includes(String(mode))) {
    throw new TenantAuthPolicyError('AUTH_POLICY_INVALID', 'La política de acceso institucional no es válida.');
  }
  const rawPocAccess = value.pocAccess as Record<string, unknown> | undefined;
  const pocAccess = rawPocAccess && typeof rawPocAccess === 'object' ? rawPocAccess : {
    enabled: false, startsAt: null, endsAt: null, channels: [], allowInstitutionalHandoff: false
  };
  if (typeof pocAccess.enabled !== 'boolean' ||
      !(pocAccess.startsAt === null || typeof pocAccess.startsAt === 'string') ||
      !(pocAccess.endsAt === null || typeof pocAccess.endsAt === 'string') ||
      !Array.isArray(pocAccess.channels) ||
      pocAccess.channels.some(channel => channel !== 'EMAIL_OTP' && channel !== 'EMAIL_LINK') ||
      typeof pocAccess.allowInstitutionalHandoff !== 'boolean') {
    throw new TenantAuthPolicyError('AUTH_POLICY_INVALID', 'La política de acceso institucional no es válida.');
  }
  const pocAccessVersion = value.pocAccessVersion === undefined ? 1 : Number(value.pocAccessVersion);
  if (!Number.isSafeInteger(pocAccessVersion) || pocAccessVersion < 1) {
    throw new TenantAuthPolicyError('AUTH_POLICY_INVALID', 'La política de acceso institucional no es válida.');
  }
  return {
    tenantId: String(value.tenantId),
    mode: mode as TenantAuthMode,
    ...(typeof value.providerId === 'string' && value.providerId ? { providerId: value.providerId } : {}),
    version: Number(value.version),
    updatedAt: Number(value.updatedAt),
    pocAccess: {
      enabled: pocAccess.enabled as boolean,
      startsAt: pocAccess.startsAt as string | null,
      endsAt: pocAccess.endsAt as string | null,
      channels: [...pocAccess.channels] as Array<'EMAIL_OTP' | 'EMAIL_LINK'>,
      allowInstitutionalHandoff: pocAccess.allowInstitutionalHandoff as boolean
    },
    pocAccessVersion
  };
}

export function allowsTenantAuthMethod(
  policy: TenantAuthPolicy,
  method: TenantAuthMethod,
  providerId?: string | null,
  context?: {
    proofChannel?: TenantAuthProofChannel | null;
    pocPolicyVersion?: number | null;
    role?: string | null;
    now?: number;
    absoluteExpiresAt?: number | null;
    expiresAt?: number | null;
    sessionCreatedAt?: number | null;
  }
): boolean {
  if (method === 'LOCAL' || method === 'DEMO') return policy.mode !== 'OIDC';
  if (method === 'OIDC') return policy.mode !== 'LOCAL' && Boolean(policy.providerId) && policy.providerId === providerId;
  if (method === 'POC_ACCESS') {
    const poc = policy.pocAccess;
    const now = context?.now ?? Date.now();
    const startsAt = poc?.startsAt ? Date.parse(poc.startsAt) : Number.NaN;
    const endsAt = poc?.endsAt ? Date.parse(poc.endsAt) : Number.NaN;
    const absoluteExpiresAt = Number(context?.absoluteExpiresAt);
    const expiresAt = Number(context?.expiresAt);
    const sessionCreatedAt = Number(context?.sessionCreatedAt);
    const role = String(context?.role || '').toLowerCase();
    const normalizedRole = role === 'student' ? 'estudiante' : role === 'teacher' ? 'docente' : role;
    const proofChannel = context?.proofChannel;
    const channelAllowed = proofChannel === 'EMAIL_OTP' || proofChannel === 'EMAIL_LINK'
      ? Boolean(poc?.channels.includes(proofChannel))
      : proofChannel === 'ADMIN_HANDOFF' && Boolean(poc?.allowInstitutionalHandoff);
    return Boolean(poc?.enabled && Number.isFinite(startsAt) && Number.isFinite(endsAt) &&
      startsAt <= now && now < endsAt && channelAllowed &&
      Number(context?.pocPolicyVersion) === Number(policy.pocAccessVersion) &&
      ['estudiante', 'docente'].includes(normalizedRole) &&
      Number.isSafeInteger(absoluteExpiresAt) && absoluteExpiresAt > now && absoluteExpiresAt <= endsAt &&
      Number.isSafeInteger(sessionCreatedAt) && absoluteExpiresAt <= sessionCreatedAt + 8 * 60 * 60 * 1000 &&
      Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= absoluteExpiresAt);
  }
  return false;
}
