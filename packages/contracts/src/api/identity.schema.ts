import { z } from 'zod';

const TenantId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/);
const UserId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/);
const InvitationId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const InvitationPurpose = z.enum(['LOCAL_SETUP', 'OIDC_LINK']);

/** Issue a one-time tenant-scoped invitation. The bearer is returned only in this response. */
export const AccessInvitationIssueSchema = {
  params: z.object({ id: UserId }).strict(),
  body: z.object({ purpose: InvitationPurpose }).strict(),
  response: z.object({
    success: z.literal(true),
    invitation: z.object({
      invitationId: InvitationId,
      purpose: InvitationPurpose,
      expiresAt: z.number().int().positive(),
      accessUrl: z.string().url()
    }).strict(),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  }).strict()
};

/** Start a verified OIDC identity-link flow using a one-time tenant invitation. */
export const IdentityLinkStartSchema = {
  body: z.object({
    tenantId: TenantId,
    invitationId: InvitationId,
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  }).strict(),
  response: z.object({ success: z.literal(true), authUrl: z.string().url() }).strict()
};

/** Redeem LOCAL_SETUP without creating a session; the user signs in through the normal login flow. */
export const RedeemSchema = {
  body: z.object({
    tenantId: TenantId,
    invitationId: InvitationId,
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    password: z.string().min(12).max(1024)
  }).strict(),
  response: z.object({ accepted: z.literal(true), next: z.literal('/login') }).strict()
};

export type AccessInvitationPurpose = z.infer<typeof InvitationPurpose>;
