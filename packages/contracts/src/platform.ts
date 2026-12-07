import type { TenantStatus } from './tenant.js';

export type PlatformPrincipalStatus = 'ACTIVE' | 'INACTIVE' | 'LOCKED';

/** Identidad global. No pertenece a un tenant ni se representa con UserRole. */
export interface PlatformPrincipalDto {
  id: string;
  username: string;
  displayName: string;
  role: 'platform_admin';
  status: PlatformPrincipalStatus;
  credentialVersion: number;
  createdAt: number;
  updatedAt: number;
}

export type PlatformPermission =
  | 'platform:tenant:read'
  | 'platform:tenant:create'
  | 'platform:tenant:configure'
  | 'platform:tenant:status'
  | 'platform:tenant-admin:invite'
  | 'platform:tenant-admin:recover'
  | 'platform:tenant-ai:read'
  | 'platform:tenant-ai:write'
  | 'platform:tenant-ai:test'
  | 'platform:tenant-auth:read'
  | 'platform:tenant-auth:write'
  | 'platform:licenses:read'
  | 'platform:licenses:manage'
  | 'platform:costs:read'
  | 'platform:costs:manage'
  | 'platform:analytics:read'
  | 'platform:analytics:compare'
  | 'platform:analytics:export'
  | 'platform:operations:read'
  | 'platform:audit:read'
  | 'platform:session:manage-own';

export type PlatformTenantAiProvider = 'deepseek' | 'openai' | 'gemini' | 'mock';
export type PlatformTenantAiCredentialAction = 'preserve' | 'replace' | 'clear';
export type PlatformTenantCatalogAiStatus = 'NOT_CONFIGURED' | 'CREDENTIAL_CONFIGURED' | 'CREDENTIAL_MISSING';
export interface PlatformTenantCatalogAiSummary {
  status: PlatformTenantCatalogAiStatus;
  provider?: PlatformTenantAiProvider;
  model?: string | null;
  /** Indica presencia para el proveedor activo; nunca contiene ni valida el secreto. */
  credentialConfigured?: boolean;
}
export interface PlatformTenantCatalogAccessSummary {
  mode: 'LOCAL' | 'LOCAL_AND_OIDC' | 'OIDC';
  providerStatus: 'NOT_REQUIRED' | 'VALID' | 'NOT_VALIDATED' | 'INVALID' | 'UNKNOWN';
  configured: boolean;
}
export interface PlatformTenantCatalogSummaryDto {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  aiSummary: PlatformTenantCatalogAiSummary;
  accessSummary: PlatformTenantCatalogAccessSummary;
}
export type PlatformQuotaPurpose = 'TUTOR_OPEN' | 'WORKSHOP_EVALUATION' | 'AUTHORING' | 'TEACHER_TESTING' | 'OTHER';
export interface PlatformPurposeQuotaLimit {
  monthlyTokenLimit?: number;
  monthlyBudgetUsd?: number;
  dailyTokensPerUser?: number;
}

/** Configuración visible al operador global; nunca contiene una clave API. */
export interface PlatformTenantAiConfigDto {
  tenantId: string;
  version: number;
  configured: boolean;
  activeProvider: PlatformTenantAiProvider;
  providers: Record<Exclude<PlatformTenantAiProvider, 'mock'>, { model: string; credentialConfigured: boolean }>;
  temperature: number;
  maxOutputTokens: number;
  forcePromptCache: boolean;
  quotas: {
    monthlyTokenLimit: number;
    monthlyBudgetUsd: number;
    dailyTokensPerUser: number;
    tokensPerMinute: number;
    purposeQuotaLimits: Partial<Record<PlatformQuotaPurpose, PlatformPurposeQuotaLimit>>;
    alertThresholdPct: number;
  };
  updatedAt: number;
}

export interface PlatformTenantAuthPolicyDto {
  tenantId: string;
  version: number;
  mode: 'LOCAL' | 'LOCAL_AND_OIDC' | 'OIDC';
  providerId?: string;
  updatedAt: number;
  pocAccess: PilotAccessPolicy;
}

export type PilotAccessChannel = 'EMAIL_OTP' | 'EMAIL_LINK';

/** Tenant-scoped pilot-access overlay. Roles remain fixed to eligible pre-provisioned users in v1. */
export interface PilotAccessPolicy {
  enabled: boolean;
  startsAt: string | null;
  endsAt: string | null;
  channels: PilotAccessChannel[];
  allowInstitutionalHandoff: boolean;
}

export interface PlatformTenantAuthProviderDto {
  tenantId: string;
  id: string;
  version: number;
  name: string;
  type: 'OIDC';
  /** Omit for a persisted legacy provider until its claims policy is explicitly configured. */
  providerKind?: PlatformTenantAuthProviderKind;
  claimsPolicy?: PlatformTenantAuthClaimsPolicy;
  clientId: string;
  issuer: string;
  domainRestriction: string;
  defaultRole: 'estudiante' | 'docente';
  enabled: boolean;
  credentialConfigured: boolean;
  validationStatus: 'NOT_VALIDATED' | 'VALID' | 'INVALID' | 'UNKNOWN';
  updatedAt: number;
}

export type PlatformTenantAuthProviderKind = 'GENERIC_OIDC' | 'ENTRA' | 'GOOGLE_WORKSPACE';

/** Provider claims are evaluated only after the OIDC library validates the token. */
export type PlatformTenantAuthClaimsPolicy =
  | { providerKind: 'GENERIC_OIDC'; jitMode: 'DISABLED' | 'VERIFIED_EMAIL' }
  | { providerKind: 'ENTRA'; allowedDirectoryIds: string[]; jitMode: 'DISABLED' }
  | { providerKind: 'GOOGLE_WORKSPACE'; allowedHostedDomains: string[]; jitMode: 'DISABLED' };

export interface PlatformTenantStatusChange {
  tenantId: string;
  expectedVersion: number;
  status: TenantStatus | 'RESTORE';
  reason: string;
}

export interface PlatformOperationReceiptDto {
  id: string;
  action: string;
  targetTenantId?: string;
  status: 'COMPLETED' | 'PENDING' | 'FAILED';
  createdAt: number;
}
