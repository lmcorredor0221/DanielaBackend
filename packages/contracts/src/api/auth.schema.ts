import { z } from 'zod';

const PilotAccessFlowId = z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);
const PilotAccessContextId = z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);
const PilotAccessEmail = z.string().trim().email().max(320);
const PilotAccessEmailChannel = z.enum(['EMAIL_OTP', 'EMAIL_LINK']);

/** The initial public step accepts no tenant/role/user identity as authority. */
export const PilotAccessRequestSchema = {
  body: z.object({
    email: PilotAccessEmail,
    tenantHint: z.string().trim().min(1).max(128).optional(),
    channel: PilotAccessEmailChannel
  }).strict(),
  response: z.object({ accepted: z.literal(true), flowId: PilotAccessFlowId }).strict()
};

/** The nonce and proof ticket are cookies; only the flow id and OTP travel in JSON. */
export const PilotAccessVerifySchema = {
  body: z.object({ flowId: PilotAccessFlowId, otp: z.string().regex(/^\d{8}$/) }).strict(),
  response: z.object({ verified: z.literal(true), contextId: PilotAccessContextId, expiresAt: z.string().datetime({ offset: false }) }).strict()
};

/** The bearer stays in the cleaned fragment until a user explicitly confirms; it is POST-only. */
export const PilotEmailLinkVerifySchema = {
  body: z.object({ flowId: PilotAccessFlowId, token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
  response: z.object({
    verified: z.literal(true),
    contextId: PilotAccessContextId,
    expiresAt: z.string().datetime({ offset: false }),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  }).strict()
};

/** Query contract for the post-verification membership lookup. */
export const PilotAccessMembershipsSchema = {
  query: z.object({ flowId: PilotAccessFlowId, contextId: PilotAccessContextId }).strict(),
  response: z.object({ memberships: z.array(z.object({
    tenantId: z.string().trim().min(1).max(64),
    tenantSlug: z.string().trim().min(1).max(128),
    tenantName: z.string().trim().min(1).max(255),
    role: z.enum(['docente', 'estudiante'])
  }).strict()).max(100) }).strict()
};

/** Selects only a tenant from the already verified flow; user and role are resolved server-side. */
export const PilotAccessSelectSchema = {
  body: z.object({ tenantId: z.string().trim().min(1).max(64), flowId: PilotAccessFlowId, contextId: PilotAccessContextId }).strict(),
  response: z.object({
    success: z.literal(true),
    user: z.object({
      id: z.string().trim().min(1).max(128),
      email: PilotAccessEmail,
      name: z.string().trim().min(1).max(255),
      role: z.enum(['docente', 'estudiante'])
    }).strict(),
    expiresAt: z.number().int().positive(),
    absoluteExpiresAt: z.number().int().positive()
  }).strict()
};

/** Redeems a pre-provisioned handoff grant; it cannot select the account or its role. */
export const PilotGrantRedeemSchema = {
  body: z.object({
    tenantId: z.string().trim().min(1).max(64),
    invitationId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
    email: PilotAccessEmail,
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  }).strict()
};

/** Latest manual PoC grant state for one pre-provisioned user. Never includes a token/hash. */
export const PilotGrantStateSchema = {
  params: z.object({ id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/) }).strict(),
  response: z.object({
    grant: z.object({
      invitationId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
      status: z.enum(['PENDING', 'REVOKED', 'EXPIRED', 'CONSUMED']),
      createdAt: z.number().int().nonnegative(),
      expiresAt: z.number().int().nonnegative()
    }).strict().nullable()
  }).strict()
};

/** Public institution access metadata only. No roster, client secret, email or role is exposed. */
export const AuthAccessContextSchema = {
  query: z.object({ tenant: z.string().trim().min(1).max(128) }).strict(),
  response: z.object({
    tenantId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(255),
    branding: z.object({ color: z.string().regex(/^#[0-9a-f]{6}$/i), tagline: z.string().max(160) }).strict(),
    methods: z.array(z.enum(['LOCAL', 'OIDC', 'EMAIL_OTP', 'EMAIL_LINK', 'ADMIN_HANDOFF'])).max(5),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  }).strict()
};

/** Tenant-neutral CSRF/context bootstrap for email-first pilot access. */
export const AuthEmailContextSchema = {
  response: z.object({ csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict()
};

export const DemoLoginSchema = {
  body: z.object({
    role: z.string().optional(),
    tenantId: z.string().optional()
  }),
  response: z.object({
    token: z.string(),
    user: z.record(z.any())
  })
};

export const LoginSchema = {
  body: z.object({
    role: z.string().optional(),
    provider: z.string().optional(),
    email: z.string().optional(),
    password: z.string().optional(),
    tenantId: z.string().optional()
  }),
  response: z.object({
    token: z.string(),
    user: z.record(z.any())
  })
};

export const LocalLoginSchema = {
  body: z.object({
    email: z.string().email(),
    password: z.string().min(1),
    tenantId: z.string().optional()
  }),
  response: z.object({
    token: z.string(),
    refreshToken: z.string(),
    user: z.record(z.any())
  })
};

export const OidcStartSchema = {
  query: z.object({
    tenant: z.string().optional(),
    tenantId: z.string().optional(),
    provider: z.string().optional(),
    prompt: z.string().optional()
  }),
  response: z.object({
    authorizationUrl: z.string(),
    state: z.string()
  })
};

export const OidcCallbackSchema = {
  body: z.object({
    code: z.string().optional(),
    state: z.string().optional()
  }).passthrough().optional(),
  query: z.object({
    code: z.string().optional(),
    state: z.string().optional()
  }).passthrough().optional(),
  response: z.object({
    success: z.boolean(),
    token: z.string(),
    refreshToken: z.string(),
    tenantId: z.string().optional(),
    user: z.record(z.any())
  })
};

export const RefreshSchema = {
  body: z.object({
    refreshToken: z.string().optional(),
    tenantId: z.string().optional()
  }).optional(),
  response: z.object({
    token: z.string(),
    refreshToken: z.string()
  })
};

export const LogoutSchema = {
  body: z.object({
    refreshToken: z.string().optional()
  }).optional(),
  response: z.object({
    success: z.boolean()
  })
};

export const MeSchema = {
  response: z.object({
    id: z.string().optional(),
    tenantId: z.string().optional(),
    email: z.string().optional(),
    name: z.string().optional(),
    role: z.string().optional(),
    roles: z.array(z.string()).optional(),
    userId: z.string().optional()
  })
};
