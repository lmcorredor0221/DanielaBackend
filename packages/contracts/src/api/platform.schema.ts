import { z } from 'zod';

export const PlatformLoginSchema = {
  body: z.object({
    username: z.string().trim().min(3).max(80),
    password: z.string().min(1).max(1024)
  }).strict(),
  response: z.object({
    principal: z.object({
      id: z.string().min(1),
      username: z.string().min(3),
      displayName: z.string().min(1),
      role: z.literal('platform_admin'),
      status: z.enum(['ACTIVE', 'INACTIVE', 'LOCKED']),
      credentialVersion: z.number().int().positive()
    }),
    csrfToken: z.string().min(1),
    expiresAt: z.number().int().positive()
  }).strict()
};

export const PlatformTenantStatusSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  status: z.enum(['PROVISIONING', 'ACTIVE', 'PILOT', 'SUSPENDED', 'ARCHIVED', 'RESTORE']),
  reason: z.string().trim().min(3).max(500)
}).strict();

export const PlatformProvisionTenantSchema = {
  body: z.object({
    idempotencyKey: z.string().trim().min(16).max(128),
    slug: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
    name: z.string().trim().min(2).max(255),
    adminUsername: z.string().trim().min(3).max(64).regex(/^[a-zA-Z0-9._-]+$/),
    adminName: z.string().trim().min(1).max(255)
  }).strict(),
  response: z.object({
    operationId: z.string().min(1), tenantId: z.string().min(1), slug: z.string().min(1),
    adminUserId: z.string().min(1), adminLogin: z.string().email(), invitationId: z.string().min(1),
    status: z.literal('COMPLETED'), createdAt: z.number().int().positive()
  }).strict()
};

export const PlatformIssueActivationLinkSchema = {
  params: z.object({ tenantId: z.string().trim().min(1).max(64) }).strict(),
  body: z.object({ password: z.string().min(12).max(1024) }).strict()
};

export const PlatformActivateAdminSchema = {
  body: z.object({ token: z.string().min(32).max(128), password: z.string().min(12).max(1024) }).strict()
};

const PlatformTenantStatus = z.enum(['PROVISIONING','ACTIVE','PILOT','SUSPENDED','ARCHIVED']);
const PlatformLocale = z.enum(['es-CO','es-MX','es-CL','es-ES','en-US']);
const PlatformTimezone = z.enum(['America/Bogota','America/Mexico_City','America/Lima','America/Santiago','Europe/Madrid','UTC']);

export const PlatformTenantCatalogSchema = {
  query: z.object({
    status: PlatformTenantStatus.optional(),
    search: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(10000).default(0)
  }).strict(),
  params: z.object({ tenantId: z.string().trim().min(1).max(64) }).strict()
};

export const PlatformAuditActions = [
  'TENANT_PROVISION_INITIAL_ADMIN','TENANT_ADMIN_LOCAL_LINK_ISSUED','INITIAL_ADMIN_ACTIVATED',
  'TENANT_CONFIGURATION_UPDATED','TENANT_SUSPENDED','TENANT_REACTIVATED','TENANT_ARCHIVED','TENANT_RESTORED',
  'TENANT_AI_CONFIGURATION_UPDATED','TENANT_AUTH_PROVIDER_UPDATED','TENANT_AUTH_POLICY_UPDATED','TENANT_AUTH_PROVIDER_VALIDATED',
  'TENANT_AI_CONNECTION_PROBE_REQUESTED','TENANT_AI_CONNECTION_PROBE_COMPLETED','TENANT_AI_CONNECTION_PROBE_FAILED','TENANT_AI_CONNECTION_PROBE_UNKNOWN',
  'LICENSE_PERIOD_CREATED','LICENSE_PERIOD_CONFIRMED','LICENSE_PERIOD_AMENDED','LICENSE_PERIOD_CLOSED','LICENSE_PERIOD_CANCELLED',
  'PERIOD_COST_CREATED','PERIOD_COST_REVERSED','PLATFORM_ANALYTICS_EXPORT'
] as const;

export const PlatformAuditQuerySchema = z.object({
  tenantId: z.string().trim().min(1).max(64).optional(),
  action: z.enum(PlatformAuditActions).optional(),
  from: z.coerce.number().int().nonnegative().safe().optional(),
  to: z.coerce.number().int().positive().safe().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100)
}).strict().superRefine((value, context) => {
  if (value.from !== undefined && value.to !== undefined && (value.from >= value.to || value.to - value.from > 366 * 24 * 60 * 60 * 1000)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'El intervalo de auditoría debe ser positivo y no superar 366 días.' });
  }
});

export const PlatformTenantConfigurationSchema = {
  params: z.object({ tenantId: z.string().trim().min(1).max(64) }).strict(),
  body: z.object({
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(2).max(255),
    domain: z.string().trim().max(255).refine(value => value === '' || /^[a-z0-9.-]+$/i.test(value), 'Escribe un dominio válido o déjalo vacío.'),
    branding: z.object({
      color: z.string().regex(/^#[0-9a-f]{6}$/i),
      tagline: z.string().trim().max(160)
    }).strict(),
    regional: z.object({ locale: PlatformLocale, timezone: PlatformTimezone }).strict()
  }).strict()
};

const PlatformTenantIdParams = z.object({ tenantId: z.string().trim().min(1).max(64) }).strict();
const PlatformTenantAiProvider = z.enum(['deepseek', 'openai', 'gemini', 'mock']);
const PlatformStoredAiProvider = z.enum(['deepseek', 'openai', 'gemini']);
const PlatformQuotaPurposeLimit = z.object({
  monthlyTokenLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  monthlyBudgetUsd: z.number().positive().max(99_999_999.99).optional(),
  dailyTokensPerUser: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
}).strict();
const PlatformPurposeQuotaLimits = z.object({
  TUTOR_OPEN: PlatformQuotaPurposeLimit.optional(), WORKSHOP_EVALUATION: PlatformQuotaPurposeLimit.optional(),
  AUTHORING: PlatformQuotaPurposeLimit.optional(), TEACHER_TESTING: PlatformQuotaPurposeLimit.optional(), OTHER: PlatformQuotaPurposeLimit.optional()
}).strict();
const PlatformSecretMutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preserve') }).strict(),
  z.object({ action: z.literal('replace'), secret: z.string().min(1).max(4096) }).strict(),
  z.object({ action: z.literal('clear') }).strict()
]);
const PlatformAiQuotasPatch = z.object({
  monthlyTokenLimit: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  monthlyBudgetUsd: z.number().nonnegative().max(99_999_999.99).optional(),
  dailyTokensPerUser: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  tokensPerMinute: z.number().int().nonnegative().max(2_147_483_647).optional(),
  purposeQuotaLimits: PlatformPurposeQuotaLimits.optional(),
  alertThresholdPct: z.number().int().min(1).max(100).optional()
}).strict();

/** Contrato global de lectura: metadatos de credencial, nunca secretos. */
export const PlatformTenantAiConfigSchema = {
  params: PlatformTenantIdParams,
  response: z.object({
    tenantId: z.string().min(1), version: z.number().int().nonnegative(), configured: z.boolean(), activeProvider: PlatformTenantAiProvider,
    providers: z.object({
      deepseek: z.object({ model: z.string().min(1).max(64), credentialConfigured: z.boolean() }).strict(),
      openai: z.object({ model: z.string().min(1).max(64), credentialConfigured: z.boolean() }).strict(),
      gemini: z.object({ model: z.string().min(1).max(64), credentialConfigured: z.boolean() }).strict()
    }).strict(),
    temperature: z.number().min(0).max(2), maxOutputTokens: z.number().int().positive().max(1_000_000),
    forcePromptCache: z.boolean(),
    quotas: z.object({
      monthlyTokenLimit: z.number().int().nonnegative(), monthlyBudgetUsd: z.number().nonnegative(),
      dailyTokensPerUser: z.number().int().nonnegative(), tokensPerMinute: z.number().int().nonnegative(),
      purposeQuotaLimits: PlatformPurposeQuotaLimits, alertThresholdPct: z.number().int().min(1).max(100)
    }).strict(),
    updatedAt: z.number().int().nonnegative()
  }).strict()
};

export const PlatformTenantAiConfigPatchSchema = {
  params: PlatformTenantIdParams,
  body: z.object({
    expectedVersion: z.number().int().nonnegative(), activeProvider: PlatformStoredAiProvider.optional(),
    models: z.object({ deepseek: z.string().trim().min(1).max(64).optional(), openai: z.string().trim().min(1).max(64).optional(),
      gemini: z.string().trim().min(1).max(64).optional() }).strict().optional(),
    credentials: z.object({ deepseek: PlatformSecretMutation.optional(), openai: PlatformSecretMutation.optional(),
      gemini: PlatformSecretMutation.optional() }).strict().optional(),
    temperature: z.number().min(0).max(2).optional(), maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
    forcePromptCache: z.boolean().optional(), quotas: PlatformAiQuotasPatch.optional()
  }).strict().refine(({ expectedVersion: _version, ...patch }) => Object.keys(patch).length > 0,
    'La actualización debe incluir al menos un cambio.')
};

export const PlatformTenantAiProbeSchema = {
  params: PlatformTenantIdParams,
  // A newly provisioned tenant has no AI config row, so version 0 lets the API
  // return the explicit AI_PROVIDER_NOT_CONFIGURED response without queuing work.
  body: z.object({ expectedVersion: z.number().int().nonnegative(), idempotencyKey: z.string().trim().min(16).max(128) }).strict(),
  response: z.object({
    operationId: z.string().min(1), tenantId: z.string().min(1), configVersion: z.number().int().positive(),
    status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'UNKNOWN']), provider: PlatformStoredAiProvider.optional(),
    model: z.string().max(128).optional(), resultCode: z.string().max(80).optional(), message: z.string().max(500).optional(),
    simulated: z.boolean().optional(),
    consumption: z.object({ inputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(),
      costUsd: z.number().nonnegative().optional() }).strict().optional(), createdAt: z.number().int().positive(), completedAt: z.number().int().positive().optional()
  }).strict()
};

export const PlatformTenantAiProbeStatusSchema = {
  params: PlatformTenantIdParams.extend({ operationId: z.string().trim().min(1).max(128) }).strict()
};

const PlatformTenantAuthMode = z.enum(['LOCAL', 'LOCAL_AND_OIDC', 'OIDC']);
const PlatformProviderIdParams = PlatformTenantIdParams.extend({ providerId: z.string().trim().min(1).max(64) }).strict();
const PilotAccessChannel = z.enum(['EMAIL_OTP', 'EMAIL_LINK']);
const PilotAccessUtcDate = z.string().datetime({ offset: false });
const PILOT_ACCESS_DISABLED = {
  enabled: false,
  startsAt: null,
  endsAt: null,
  channels: [],
  allowInstitutionalHandoff: false
};
const refinePilotAccessPolicy = (value: {
  enabled: boolean; startsAt: string | null; endsAt: string | null;
  channels: string[]; allowInstitutionalHandoff: boolean;
}, ctx: z.RefinementCtx) => {
  if ((value.startsAt === null) !== (value.endsAt === null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'El inicio y el fin del acceso piloto se configuran juntos.' });
  }
  if (value.startsAt && value.endsAt) {
    const duration = Date.parse(value.endsAt) - Date.parse(value.startsAt);
    if (duration <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'El fin debe ser posterior al inicio.' });
    if (duration > 180 * 24 * 60 * 60 * 1000) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'Una habilitación no puede superar 180 días.' });
  }
  if (new Set(value.channels).size !== value.channels.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['channels'], message: 'No repitas canales de acceso.' });
  }
  if (value.enabled && (!value.startsAt || !value.endsAt)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['startsAt'], message: 'Un acceso piloto habilitado requiere inicio y fin UTC.' });
  }
  if (value.enabled && value.channels.length === 0 && !value.allowInstitutionalHandoff) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['channels'], message: 'Habilita al menos un canal de acceso.' });
  }
};
const PilotAccessPolicyPatch = z.object({
  enabled: z.boolean(),
  startsAt: PilotAccessUtcDate.nullable(),
  endsAt: PilotAccessUtcDate.nullable(),
  channels: z.array(PilotAccessChannel).max(2),
  allowInstitutionalHandoff: z.boolean()
}).strict().superRefine(refinePilotAccessPolicy);
const PilotAccessPolicyRead = z.object({
  enabled: z.boolean().default(false),
  startsAt: PilotAccessUtcDate.nullable().default(null),
  endsAt: PilotAccessUtcDate.nullable().default(null),
  channels: z.array(PilotAccessChannel).max(2).default([]),
  allowInstitutionalHandoff: z.boolean().default(false)
}).strict().superRefine(refinePilotAccessPolicy);
const PlatformIssuer = z.string().url().max(2048).refine(value => {
  try { const url = new URL(value); return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)); }
  catch { return false; }
}, 'El emisor debe usar HTTPS; HTTP solo se permite en loopback local.');

const PlatformTenantAuthProviderKind = z.enum(['GENERIC_OIDC', 'ENTRA', 'GOOGLE_WORKSPACE']);
const PlatformHostedDomain = z.string().trim().toLowerCase().max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Dominio alojado no válido.');
export const PlatformTenantAuthClaimsPolicySchema = z.discriminatedUnion('providerKind', [
  z.object({ providerKind: z.literal('GENERIC_OIDC'), jitMode: z.enum(['DISABLED', 'VERIFIED_EMAIL']) }).strict(),
  z.object({ providerKind: z.literal('ENTRA'), allowedDirectoryIds: z.array(z.string().uuid()).min(1).max(100), jitMode: z.literal('DISABLED') }).strict(),
  z.object({ providerKind: z.literal('GOOGLE_WORKSPACE'), allowedHostedDomains: z.array(PlatformHostedDomain).min(1).max(100), jitMode: z.literal('DISABLED') }).strict()
]);

function refineProviderIdentityMetadata(value: { providerKind?: string; claimsPolicy?: { providerKind: string } }, ctx: z.RefinementCtx): void {
  const hasKind = value.providerKind !== undefined;
  const hasPolicy = value.claimsPolicy !== undefined;
  if (hasKind !== hasPolicy) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [hasKind ? 'claimsPolicy' : 'providerKind'], message: 'providerKind y claimsPolicy deben configurarse juntos.' });
  } else if (hasKind && value.providerKind !== value.claimsPolicy?.providerKind) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['claimsPolicy'], message: 'providerKind debe coincidir con claimsPolicy.providerKind.' });
  }
}

export const PlatformTenantAuthPolicySchema = {
  params: PlatformTenantIdParams,
  response: z.object({ tenantId: z.string().min(1), version: z.number().int().positive(), mode: PlatformTenantAuthMode,
    providerId: z.string().min(1).optional(), updatedAt: z.number().int().nonnegative(),
    pocAccess: PilotAccessPolicyRead.default(PILOT_ACCESS_DISABLED) }).strict()
    .refine(value => value.mode === 'LOCAL' ? value.providerId === undefined : Boolean(value.providerId),
      'Una política con OIDC requiere proveedor explícito; LOCAL no selecciona proveedor.')
};

const PlatformTenantAuthPolicySsoPatchSchema = z.object({
  expectedVersion: z.number().int().positive(), mode: PlatformTenantAuthMode, providerId: z.string().trim().min(1).max(64).optional()
}).strict().refine(value => value.mode === 'LOCAL' ? value.providerId === undefined : Boolean(value.providerId),
  'LOCAL no selecciona proveedor; los modos con OIDC requieren uno explícito.');
const PlatformTenantAuthPolicyPilotPatchSchema = z.object({
  expectedVersion: z.number().int().positive(), pocAccess: PilotAccessPolicyPatch
}).strict();

export const PlatformTenantAuthPolicyPatchSchema = {
  params: PlatformTenantIdParams,
  body: z.union([PlatformTenantAuthPolicySsoPatchSchema, PlatformTenantAuthPolicyPilotPatchSchema])
};

export const PlatformTenantAuthProvidersSchema = {
  params: PlatformTenantIdParams,
  response: z.array(z.object({
    tenantId: z.string().min(1), id: z.string().min(1), version: z.number().int().positive(), name: z.string().min(1).max(128),
    type: z.literal('OIDC'), providerKind: PlatformTenantAuthProviderKind.optional(),
    claimsPolicy: PlatformTenantAuthClaimsPolicySchema.optional(), clientId: z.string().max(255), issuer: PlatformIssuer, domainRestriction: z.string().max(255),
    defaultRole: z.enum(['estudiante', 'docente']), enabled: z.boolean(), credentialConfigured: z.boolean(),
    validationStatus: z.enum(['NOT_VALIDATED', 'VALID', 'INVALID', 'UNKNOWN']), updatedAt: z.number().int().nonnegative()
  }).strict().superRefine(refineProviderIdentityMetadata))
};

export const PlatformTenantAuthProviderPatchSchema = {
  params: PlatformProviderIdParams,
  body: z.object({
    expectedVersion: z.number().int().nonnegative(), name: z.string().trim().min(1).max(128), clientId: z.string().trim().min(1).max(255),
    issuer: PlatformIssuer, domainRestriction: z.string().trim().max(255).default(''), defaultRole: z.enum(['estudiante', 'docente']), enabled: z.boolean(),
    clientSecret: PlatformSecretMutation,
    providerKind: PlatformTenantAuthProviderKind.optional(), claimsPolicy: PlatformTenantAuthClaimsPolicySchema.optional()
  }).strict().superRefine((value, ctx) => {
    refineProviderIdentityMetadata(value, ctx);
  })
};

export const PlatformTenantAuthProviderValidationSchema = {
  params: PlatformProviderIdParams,
  body: z.object({ expectedVersion: z.number().int().positive(), idempotencyKey: z.string().trim().min(16).max(128) }).strict(),
  response: z.object({
    providerId: z.string().min(1), configVersion: z.number().int().positive(),
    status: z.enum(['VALID', 'INVALID', 'UNKNOWN']),
    checks: z.array(z.object({ code: z.string().min(1).max(80), status: z.enum(['PASS', 'FAIL', 'SKIPPED']),
      message: z.string().max(300) }).strict()).max(20), checkedAt: z.number().int().positive()
  }).strict()
};

export type PlatformTenantAiConfig = z.infer<typeof PlatformTenantAiConfigSchema.response>;
export type PlatformTenantAiConfigPatch = z.infer<typeof PlatformTenantAiConfigPatchSchema.body>;
export type PlatformTenantAiProbeRequest = z.infer<typeof PlatformTenantAiProbeSchema.body>;
export type PlatformTenantAiProbeReceipt = z.infer<typeof PlatformTenantAiProbeSchema.response>;
export type PlatformTenantAuthPolicy = z.infer<typeof PlatformTenantAuthPolicySchema.response>;
export type PlatformTenantAuthPolicyPatch = z.infer<typeof PlatformTenantAuthPolicyPatchSchema.body>;
export type PlatformTenantAuthProvider = z.infer<typeof PlatformTenantAuthProvidersSchema.response>[number];
export type PlatformTenantAuthProviderPatch = z.infer<typeof PlatformTenantAuthProviderPatchSchema.body>;
export type PlatformTenantAuthProviderValidation = z.infer<typeof PlatformTenantAuthProviderValidationSchema.response>;
