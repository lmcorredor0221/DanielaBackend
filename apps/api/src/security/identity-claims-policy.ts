import type { PlatformTenantAuthClaimsPolicy } from '@plataforma/contracts';

type Claims = Record<string, unknown>;

export type IdentityClaimsPolicyValidation =
  | {
      valid: true;
      providerKind: PlatformTenantAuthClaimsPolicy['providerKind'];
      issuer: string;
      subject: string;
      providerUserId: string;
      contactEmail: string | null;
      emailVerified: boolean;
      jitAllowed: boolean;
    }
  | { valid: false; code: string };

export interface ResolvedVerifiedExternalIdentity {
  providerKind: PlatformTenantAuthClaimsPolicy['providerKind'];
  issuer: string;
  subject: string;
  /** Stable provider identity; never derived from a mutable email address. */
  providerUserId: string;
  contactEmail: string | null;
  emailVerified: boolean;
  /** JIT is possible only for GENERIC_OIDC with explicit VERIFIED_EMAIL policy. */
  jitAllowed: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function isRecord(value: unknown): value is Claims {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeEmail(value: unknown): string | null {
  const email = cleanText(value)?.toLowerCase() ?? null;
  if (!email || email.length > 320 || /\s/.test(email)) return null;
  const at = email.indexOf('@');
  if (at < 1 || at !== email.lastIndexOf('@') || at === email.length - 1) return null;
  return email;
}

function validIssuer(value: unknown): string | null {
  const issuer = cleanText(value);
  if (!issuer || issuer.length > 2048) return null;
  try {
    const url = new URL(issuer);
    if (url.protocol === 'https:') return issuer;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return issuer;
    return null;
  } catch {
    return null;
  }
}

function failure(code: string): IdentityClaimsPolicyValidation {
  return { valid: false, code };
}

/**
 * Evaluates provider-specific membership and stable identifiers on claims already
 * verified by openid-client (signature, issuer, audience, state, nonce, expiry and PKCE).
 * It is not a JWT verifier and must never receive claims copied from a browser request.
 */
export function validateIdentityClaimsPolicy(
  policy: PlatformTenantAuthClaimsPolicy,
  verifiedClaims: unknown
): IdentityClaimsPolicyValidation {
  if (!isRecord(policy) || !isRecord(verifiedClaims)) return failure('IDENTITY_CLAIMS_MALFORMED');

  const issuer = validIssuer(verifiedClaims.iss);
  const subject = cleanText(verifiedClaims.sub);
  if (!issuer) return failure('IDENTITY_ISSUER_INVALID');
  if (!subject || subject.length > 1024) return failure('IDENTITY_SUBJECT_INVALID');

  const contactEmail = normalizeEmail(verifiedClaims.email);
  const emailVerified = verifiedClaims.email_verified === true;

  if (policy.providerKind === 'GENERIC_OIDC') {
    if (policy.jitMode !== 'DISABLED' && policy.jitMode !== 'VERIFIED_EMAIL') return failure('IDENTITY_JIT_POLICY_INVALID');
    return {
      valid: true, providerKind: policy.providerKind, issuer, subject, providerUserId: subject,
      contactEmail, emailVerified,
      jitAllowed: policy.jitMode === 'VERIFIED_EMAIL' && emailVerified && contactEmail !== null
    };
  }

  if (policy.providerKind === 'ENTRA') {
    const directoryId = cleanText(verifiedClaims.tid)?.toLowerCase();
    const objectId = cleanText(verifiedClaims.oid)?.toLowerCase();
    if (!directoryId || !UUID.test(directoryId) || !objectId || !UUID.test(objectId)) return failure('ENTRA_ID_CLAIMS_INVALID');
    if (!Array.isArray(policy.allowedDirectoryIds) || policy.allowedDirectoryIds.length === 0 ||
        policy.allowedDirectoryIds.some(id => typeof id !== 'string' || !UUID.test(id))) return failure('ENTRA_DIRECTORY_POLICY_INVALID');
    if (policy.jitMode !== 'DISABLED') return failure('ENTRA_JIT_NOT_SUPPORTED');
    if (!policy.allowedDirectoryIds.some(id => id.toLowerCase() === directoryId)) return failure('ENTRA_DIRECTORY_NOT_ALLOWED');
    return {
      valid: true, providerKind: policy.providerKind, issuer, subject,
      providerUserId: `entra:${directoryId}:${objectId}`, contactEmail, emailVerified, jitAllowed: false
    };
  }

  if (policy.providerKind === 'GOOGLE_WORKSPACE') {
    const hostedDomain = cleanText(verifiedClaims.hd)?.toLowerCase().replace(/\.$/, '');
    if (!hostedDomain || !DOMAIN.test(hostedDomain)) return failure('GOOGLE_HOSTED_DOMAIN_INVALID');
    if (!Array.isArray(policy.allowedHostedDomains) || policy.allowedHostedDomains.length === 0 ||
        policy.allowedHostedDomains.some(domain => typeof domain !== 'string' || !DOMAIN.test(domain.toLowerCase()))) {
      return failure('GOOGLE_DOMAIN_POLICY_INVALID');
    }
    if (policy.jitMode !== 'DISABLED') return failure('GOOGLE_JIT_NOT_SUPPORTED');
    if (!policy.allowedHostedDomains.some(domain => domain.toLowerCase().replace(/\.$/, '') === hostedDomain)) {
      return failure('GOOGLE_DOMAIN_NOT_ALLOWED');
    }
    return {
      valid: true, providerKind: policy.providerKind, issuer, subject, providerUserId: subject,
      contactEmail, emailVerified, jitAllowed: false
    };
  }

  return failure('IDENTITY_PROVIDER_KIND_UNSUPPORTED');
}

/** Resolves a stable identity without assigning roles or trusting email as identity. */
export function resolveVerifiedExternalIdentity(
  policy: PlatformTenantAuthClaimsPolicy,
  verifiedClaims: unknown
): ResolvedVerifiedExternalIdentity | null {
  const result = validateIdentityClaimsPolicy(policy, verifiedClaims);
  if (!result.valid) return null;
  return {
    providerKind: result.providerKind,
    issuer: result.issuer,
    subject: result.subject,
    providerUserId: result.providerUserId,
    contactEmail: result.contactEmail,
    emailVerified: result.emailVerified,
    jitAllowed: result.jitAllowed
  };
}
