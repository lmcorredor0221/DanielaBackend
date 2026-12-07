import crypto from 'node:crypto';
import type pg from 'pg';
import type { AuthEmailDeliveryKeyring } from '../../security/auth-email-delivery-codec.js';
import type { AuthAccessConfig } from '../../config/auth-access-config.js';
import { AuthAccessLimits, AuthAccessLimitUnavailableError } from '../../security/auth-access-limits.js';
import { generateOtp, hashAccessToken, macOtp, newAccessToken } from '../../security/one-time-access-secret.js';
import { PgAuthEmailFlowRepository } from '../../infrastructure/pg/auth-email-flow.repo.js';
import { AuthEmailDeliveryService } from './auth-email-delivery.service.js';
import { withTenant } from '../../db/tenant-context.js';
import { createSession } from '../../security/sessions.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy } from '../../security/tenant-auth-policy.js';
import { PgAuditRepository } from '../../infrastructure/pg/audit.repo.js';
import { newId } from '../../util/ids.js';

const FLOW_TTL_MS = 10 * 60_000;
const PROOF_TTL_MS = 120_000;
const MAX_POC_SESSION_MS = 8 * 60 * 60_000;

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizedRole(value: unknown): 'docente' | 'estudiante' | null {
  const role = String(value || '').trim().toLowerCase();
  if (role === 'teacher') return 'docente';
  if (role === 'student') return 'estudiante';
  return role === 'docente' || role === 'estudiante' ? role : null;
}

export interface EmailAccessServiceOptions {
  pool: pg.Pool;
  authConfig: AuthAccessConfig;
  deliveryKeyring: AuthEmailDeliveryKeyring;
  now?: () => number;
}

export interface EmailAccessRequestInput {
  email: string;
  channel: 'EMAIL_OTP' | 'EMAIL_LINK';
  contextId: string;
  browserNonce: string;
  tenantHint?: string;
}

export class EmailAccessService {
  private readonly flows: PgAuthEmailFlowRepository;
  private readonly deliveries: AuthEmailDeliveryService;
  private readonly limits: AuthAccessLimits;
  private readonly audit: PgAuditRepository;
  private readonly now: () => number;

  constructor(private readonly options: EmailAccessServiceOptions) {
    this.flows = new PgAuthEmailFlowRepository(options.pool);
    this.deliveries = new AuthEmailDeliveryService(options.deliveryKeyring);
    this.limits = new AuthAccessLimits(options.pool, options.authConfig, options.now);
    this.audit = new PgAuditRepository(options.pool);
    this.now = options.now || Date.now;
  }

  /** Creates a flow and an encrypted delivery together, without looking up a user or tenant. */
  async request(input: EmailAccessRequestInput): Promise<{ status: 'CREATED' | 'SUPPRESSED' | 'GLOBAL_LIMITED' | 'UNAVAILABLE'; flowId: string }> {
    const flowId = newId('flow');
    if (!this.options.authConfig.discoveryEnabled || !this.options.authConfig.activeHmacKeyId ||
        !this.options.authConfig.hmacKeyring.size ||
        (input.channel === 'EMAIL_LINK' && !this.options.authConfig.publicAuthOrigins.length)) {
      return { status: 'UNAVAILABLE', flowId };
    }
    const email = input.email.trim().toLowerCase();
    if (!/^[^\s<>@,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) || email.length > 320) {
      return { status: 'UNAVAILABLE', flowId };
    }
    const now = this.now();
    const expiresAt = now + FLOW_TTL_MS;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt)) return { status: 'UNAVAILABLE', flowId };

    try {
      const emailLimit = await this.limits.consume('EMAIL_PER_HOUR', email);
      if (!emailLimit.allowed) return { status: 'SUPPRESSED', flowId };
      const globalLimit = await this.limits.consume('GLOBAL_SENDS_PER_HOUR', 'global');
      if (!globalLimit.allowed) return { status: 'GLOBAL_LIMITED', flowId };

      const secret = input.channel === 'EMAIL_LINK' ? newAccessToken() : generateOtp();
      const hmacKeyring = {
        activeKeyId: this.options.authConfig.activeHmacKeyId,
        keys: Object.fromEntries(this.options.authConfig.hmacKeyring)
      };
      const challenge = input.channel === 'EMAIL_LINK'
        ? { scheme: 'TOKEN_SHA256_V1' as const, digest: hashAccessToken(secret, { purpose: 'EMAIL_LINK', contextId: flowId }) }
        : macOtp(secret, hmacKeyring, { purpose: 'EMAIL_OTP', contextId: flowId });
      if ((input.channel === 'EMAIL_OTP' && challenge.scheme !== 'OTP_HMAC_SHA256_V1') ||
          (input.channel === 'EMAIL_LINK' && challenge.scheme !== 'TOKEN_SHA256_V1')) {
        throw new Error('AUTH_EMAIL_CHALLENGE_INVALID');
      }
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const created = await this.flows.createInTransaction(client, {
          flowId,
          contextId: input.contextId,
          normalizedEmail: email,
          channel: input.channel,
          challengeMac: challenge.digest,
          challengeKeyId: 'keyId' in challenge ? challenge.keyId : this.options.authConfig.activeHmacKeyId,
          browserNonceHash: sha256(input.browserNonce),
          tenantHint: input.tenantHint?.trim().slice(0, 64) || null,
          now,
          expiresAt
        });
        if (created.status !== 'CREATED') throw new Error('AUTH_EMAIL_FLOW_CREATE_UNCONFIRMED');
        const text = input.channel === 'EMAIL_LINK'
          ? (() => {
              const url = new URL(this.options.authConfig.publicAuthOrigins[0]);
              url.hash = `/login?${new URLSearchParams({ emailLinkFlowId: flowId, emailLinkToken: secret }).toString()}`;
              return `Para acceder a Daniela, abre este enlace y confirma el inicio de sesión: ${url.toString()}. El enlace vence en 10 minutos y sólo se puede usar una vez. Si no solicitaste este acceso, ignora este mensaje.`;
            })()
          : `Tu código de acceso a Daniela es ${secret}. Vence en 10 minutos. Si no solicitaste este código, ignora este mensaje.`;
        const queued = await this.deliveries.enqueueInTransaction(client, {
          deliveryId: newId('delivery'), flowId, channel: input.channel, expiresAt, now,
          recipient: email,
          subject: input.channel === 'EMAIL_LINK' ? 'Enlace de acceso a Daniela' : 'Código de acceso a Daniela',
          text
        });
        if (queued.status !== 'ENQUEUED' && queued.status !== 'ALREADY_ENQUEUED') {
          throw new Error('AUTH_EMAIL_DELIVERY_ENQUEUE_UNCONFIRMED');
        }
        await client.query('COMMIT');
        return { status: 'CREATED', flowId };
      } catch {
        await client.query('ROLLBACK').catch(() => {});
        return { status: 'UNAVAILABLE', flowId };
      } finally {
        client.release();
      }
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) return { status: 'UNAVAILABLE', flowId };
      return { status: 'UNAVAILABLE', flowId };
    }
  }

  async verify(input: {
    flowId: string; otp: string; contextId: string; browserNonce: string; challengeKeyId: string;
  }): Promise<{ status: string; contextId?: string; proofTicket?: string; proofExpiresAt?: number }> {
    if (!this.options.authConfig.activeHmacKeyId || !this.options.authConfig.hmacKeyring.size) return { status: 'UNAVAILABLE' };
    const keyId = input.challengeKeyId;
    if (!this.options.authConfig.hmacKeyring.has(keyId)) return { status: 'INVALID' };
    const now = this.now();
    try {
      const limit = await this.limits.consume('FLOW_VERIFY', input.flowId);
      if (!limit.allowed) return { status: 'RATE_LIMITED' };
      const challenge = macOtp(input.otp, {
        activeKeyId: keyId,
        keys: Object.fromEntries(this.options.authConfig.hmacKeyring)
      }, { purpose: 'EMAIL_OTP', contextId: input.flowId });
      if (challenge.scheme !== 'OTP_HMAC_SHA256_V1') return { status: 'INVALID' };
      const proofTicket = newAccessToken();
      const result = await this.flows.verify({
        flowId: input.flowId,
        contextId: input.contextId,
        channel: 'EMAIL_OTP',
        challengeMac: challenge.digest,
        browserNonceHash: sha256(input.browserNonce),
        proofTicketHash: sha256(proofTicket),
        proofKeyId: this.options.authConfig.activeHmacKeyId,
        now
      });
      if (result.status !== 'VERIFIED') return { status: String(result.status || 'INVALID') };
      return { status: 'VERIFIED', contextId: input.contextId, proofTicket, proofExpiresAt: Number(result.proofExpiresAt) || now + PROOF_TTL_MS };
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) return { status: 'UNAVAILABLE' };
      return { status: 'UNAVAILABLE' };
    }
  }

  /** Verifies the high-entropy link capability only after an explicit same-browser POST. */
  async verifyLink(input: {
    flowId: string; token: string; contextId: string; browserNonce: string;
  }): Promise<{ status: string; contextId?: string; proofTicket?: string; proofExpiresAt?: number }> {
    if (!this.options.authConfig.activeHmacKeyId || !this.options.authConfig.hmacKeyring.size) return { status: 'UNAVAILABLE' };
    const now = this.now();
    try {
      const limit = await this.limits.consume('FLOW_VERIFY', input.flowId);
      if (!limit.allowed) return { status: 'RATE_LIMITED' };
      const challengeMac = hashAccessToken(input.token, { purpose: 'EMAIL_LINK', contextId: input.flowId });
      const proofTicket = newAccessToken();
      const result = await this.flows.verify({
        flowId: input.flowId,
        contextId: input.contextId,
        channel: 'EMAIL_LINK',
        challengeMac,
        browserNonceHash: sha256(input.browserNonce),
        proofTicketHash: sha256(proofTicket),
        proofKeyId: this.options.authConfig.activeHmacKeyId,
        now
      });
      if (result.status !== 'VERIFIED') return { status: String(result.status || 'INVALID') };
      return { status: 'VERIFIED', contextId: input.contextId, proofTicket, proofExpiresAt: Number(result.proofExpiresAt) || now + PROOF_TTL_MS };
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) return { status: 'UNAVAILABLE' };
      return { status: 'INVALID' };
    }
  }

  async memberships(input: { flowId: string; contextId: string; browserNonce: string; proofTicket: string }): Promise<{
    status: string; memberships: Array<{ tenantId: string; tenantSlug: string; tenantName: string; role: 'docente' | 'estudiante' }>;
  }> {
    const result = await this.flows.listMemberships({
      flowId: input.flowId,
      contextId: input.contextId,
      proofTicketHash: sha256(input.proofTicket),
      browserNonceHash: sha256(input.browserNonce),
      now: this.now()
    });
    const raw = Array.isArray(result.memberships) ? result.memberships as Array<Record<string, unknown>> : [];
    const memberships = raw.flatMap(item => {
      const role = normalizedRole(item.role);
      if (!role || typeof item.tenantId !== 'string' || typeof item.tenantSlug !== 'string' || typeof item.tenantName !== 'string') return [];
      return [{ tenantId: item.tenantId, tenantSlug: item.tenantSlug, tenantName: item.tenantName, role }];
    });
    return { status: String(result.status || 'NOT_VERIFIED'), memberships };
  }

  /** Claims the verified membership, creates the session and audit row in one tenant transaction. */
  async select(input: {
    tenantId: string; flowId: string; contextId: string; browserNonce: string; proofTicket: string;
    userAgent?: string; ipAddress?: string;
  }): Promise<{ status: string; user?: { id: string; email: string; name: string; role: 'docente' | 'estudiante' }; session?: { id: string; expiresAt: number; absoluteExpiresAt: number; rawRefreshToken: string } }> {
    const now = this.now();
    try {
      const outcome = await withTenant(this.options.pool, input.tenantId, async client => {
        const claimed = await this.flows.claimMembershipInTransaction(client, {
          flowId: input.flowId,
          contextId: input.contextId,
          proofTicketHash: sha256(input.proofTicket),
          browserNonceHash: sha256(input.browserNonce),
          tenantId: input.tenantId,
          now
        });
        if (claimed.status !== 'CLAIMED') return { status: String(claimed.status || 'NOT_VERIFIED') };
        const role = normalizedRole(claimed.role);
        if (!role || typeof claimed.userId !== 'string' || String(claimed.tenantId) !== input.tenantId) {
          throw new Error('AUTH_EMAIL_MEMBERSHIP_INVALID');
        }
        const policy = await readTenantAuthPolicy(client);
        const startsAt = Date.parse(String(policy.pocAccess?.startsAt || ''));
        const endsAt = Date.parse(String(policy.pocAccess?.endsAt || ''));
        const absoluteExpiresAt = Math.min(now + MAX_POC_SESSION_MS, endsAt);
        const proofChannel = String(claimed.proofChannel || 'EMAIL_OTP') as 'EMAIL_OTP' | 'EMAIL_LINK';
        const pocPolicyVersion = Number(claimed.pocPolicyVersion);
        if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || absoluteExpiresAt <= now ||
            !allowsTenantAuthMethod(policy, 'POC_ACCESS', undefined, {
              proofChannel,
              pocPolicyVersion,
              role,
              now,
              absoluteExpiresAt,
              expiresAt: absoluteExpiresAt,
              sessionCreatedAt: now
            })) {
          throw new Error('AUTH_EMAIL_POLICY_REVALIDATION_FAILED');
        }
        const userResult = await client.query<{ id: string; email: string; name: string; role: string }>(
          `SELECT id,email,name,role FROM users WHERE tenant_id=$1 AND id=$2 AND status='ACTIVE' LIMIT 1`,
          [input.tenantId, claimed.userId]
        );
        const row = userResult.rows[0];
        if (!row || normalizedRole(row.role) !== role) throw new Error('AUTH_EMAIL_USER_REVALIDATION_FAILED');
        const sessionResult = await createSession(client, {
          tenantId: input.tenantId,
          userId: row.id,
          userAgent: input.userAgent,
          ipAddress: input.ipAddress,
          authMethod: 'POC_ACCESS',
          authPolicyVersion: policy.version,
          proofChannel,
          pocPolicyVersion,
          absoluteExpiresAt
        });
        const expiresAt = Number(sessionResult.session.expires_at);
        await this.audit.appendWithinTransaction(client, {
          id: newId('evd'), tenantId: input.tenantId, actorId: row.id, actorRole: role,
          action: proofChannel === 'EMAIL_LINK' ? 'AUTH_EMAIL_LINK_LOGIN' : 'AUTH_EMAIL_OTP_LOGIN', entity: 'AUTH_SESSION', entityId: sessionResult.session.id,
          correlationId: input.flowId, timestamp: now,
          metadata: { authMethod: 'POC_ACCESS', proofChannel, pocPolicyVersion }
        });
        return {
          status: 'SELECTED',
          user: { id: row.id, email: row.email, name: String(row.name || row.email), role },
          session: { id: sessionResult.session.id, expiresAt, absoluteExpiresAt, rawRefreshToken: sessionResult.rawRefreshToken }
        };
      });
      return outcome;
    } catch {
      return { status: 'UNAVAILABLE' };
    }
  }
}
