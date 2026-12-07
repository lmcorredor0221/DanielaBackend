import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { createSession } from '../security/sessions.js';
import { readTenantAuthPolicy } from '../security/tenant-auth-policy.js';
import { hashAccessToken, newAccessToken, verifyAccessSecret } from '../security/one-time-access-secret.js';
import { PgUserAccessInvitationRepository } from '../infrastructure/pg/user-access-invitation.repo.js';

const DAY_MS = 24 * 60 * 60_000;
const SESSION_MAX_MS = 8 * 60 * 60_000;
function newId(): string { return `uai_${crypto.randomBytes(16).toString('hex')}`; }
function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string' || email.length > 320) return null;
  const value = email.normalize('NFKC').trim().toLowerCase();
  return value && value.includes('@') ? value : null;
}

export class PilotAccessGrantService {
  private readonly repository: PgUserAccessInvitationRepository;

  constructor(private readonly pool: pg.Pool, repository?: PgUserAccessInvitationRepository, private readonly now: () => number = Date.now) {
    this.repository = repository || new PgUserAccessInvitationRepository();
  }

  async getLatestState(input: { tenantId: string; userId: string }): Promise<Record<string, unknown> | null> {
    return withTenant(this.pool, input.tenantId, client =>
      this.repository.getLatestPilotGrantState(client, { ...input, now: this.now() }));
  }

  async issue(input: { tenantId: string; userId: string; actorId: string }): Promise<Record<string, unknown>> {
    const invitationId = newId();
    const token = newAccessToken();
    const createdAt = this.now();
    const tokenHash = hashAccessToken(token, { purpose: 'POC_LOGIN', contextId: invitationId });
    const issued = await withTenant(this.pool, input.tenantId, async client => {
      if (!await this.repository.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
      const policy = await readTenantAuthPolicy(client);
      const startAt = Date.parse(String(policy.pocAccess?.startsAt || ''));
      const endAt = Date.parse(String(policy.pocAccess?.endsAt || ''));
      if (!policy.pocAccess?.enabled || !policy.pocAccess.allowInstitutionalHandoff ||
          !Number.isFinite(startAt) || !Number.isFinite(endAt) || startAt > createdAt || createdAt >= endAt ||
          !Number.isSafeInteger(policy.pocAccessVersion) || Number(policy.pocAccessVersion) < 1) {
        return { status: 'PILOT_ACCESS_NOT_ALLOWED' };
      }
      const expiresAt = Math.min(createdAt + DAY_MS, endAt);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= createdAt) return { status: 'PILOT_ACCESS_NOT_ALLOWED' };
      return this.repository.issuePilotGrantInTransaction(client, {
        ...input, invitationId, tokenHash, pilotPolicyVersion: Number(policy.pocAccessVersion), createdAt, expiresAt
      });
    });
    if (issued.status !== 'ISSUED') return issued;
    return { ...issued, token };
  }

  async revoke(input: { tenantId: string; invitationId: string; actorId: string }): Promise<Record<string, unknown>> {
    return withTenant(this.pool, input.tenantId, client => this.repository.revokePilotGrantInTransaction(client, {
      ...input, now: this.now()
    }));
  }

  async redeem(input: {
    tenantId: string; invitationId: string; email: string; token: string; userAgent?: string; ipAddress?: string;
  }): Promise<Record<string, unknown>> {
    const email = normalizeEmail(input.email);
    if (!email || typeof input.token !== 'string' || input.token.length > 128 ||
        !/^[A-Za-z0-9_-]{43}$/.test(input.token) || typeof input.invitationId !== 'string') return { status: 'INVALID' };
    try {
      return await withTenant(this.pool, input.tenantId, async client => {
        const now = this.now();
        if (!await this.repository.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
        const policy = await readTenantAuthPolicy(client); // locks policy before grant and user rows
        const grant = await this.repository.loadPilotGrantForRedemptionInTransaction(client, input);
        if (!grant) return { status: 'NOT_FOUND' };
        if (grant.purpose !== 'POC_LOGIN') return { status: 'PURPOSE_MISMATCH' };
        if (grant.status !== 'PENDING') return { status: String(grant.status) };
        const tokenValid = verifyAccessSecret(input.token, { scheme: 'TOKEN_SHA256_V1', digest: String(grant.token_hash) },
          { purpose: 'POC_LOGIN', contextId: input.invitationId });
        if (!tokenValid) return { status: 'INVALID' };
        if (Number(grant.expires_at) <= now) {
          await this.repository.expirePilotGrantInTransaction(client, { tenantId: input.tenantId, invitationId: input.invitationId, now });
          return { status: 'EXPIRED' };
        }
        const startAt = Date.parse(String(policy.pocAccess?.startsAt || ''));
        const endAt = Date.parse(String(policy.pocAccess?.endsAt || ''));
        const policyAllowed = policy.pocAccess?.enabled === true && policy.pocAccess.allowInstitutionalHandoff === true &&
          Number(grant.pilot_policy_version) === Number(policy.pocAccessVersion) && grant.proof_channel === 'ADMIN_HANDOFF' &&
          Number.isFinite(startAt) && Number.isFinite(endAt) && startAt <= now && now < endAt;
        if (!policyAllowed) return { status: 'PILOT_ACCESS_NOT_ALLOWED' };

        const target = await this.repository.loadPilotRecipientInTransaction(client, {
          tenantId: input.tenantId, userId: String(grant.user_id)
        });
        if (!target || target.status !== 'ACTIVE') return { status: 'USER_INACTIVE' };
        const role = String(target.role).toLowerCase();
        if (role !== 'docente' && role !== 'estudiante') return { status: 'ROLE_NOT_ALLOWED' };
        if (normalizeEmail(target.email) !== email) return { status: 'INVALID' };

        const absoluteExpiresAt = Math.min(Math.max(now, Date.now()) + SESSION_MAX_MS - 1_000, endAt);
        if (!Number.isSafeInteger(absoluteExpiresAt) || absoluteExpiresAt <= Date.now()) return { status: 'PILOT_ACCESS_NOT_ALLOWED' };
        const session = await createSession(client, {
          tenantId: input.tenantId, userId: String(target.id), userAgent: input.userAgent, ipAddress: input.ipAddress,
          authMethod: 'POC_ACCESS', authPolicyVersion: policy.version,
          proofChannel: 'ADMIN_HANDOFF', pocPolicyVersion: Number(policy.pocAccessVersion), absoluteExpiresAt
        });
        const consumed = await this.repository.consumePilotGrantInTransaction(client, {
          tenantId: input.tenantId, invitationId: input.invitationId, userId: String(target.id), role, now
        });
        if (!consumed) throw Object.assign(new Error('Pilot grant changed while its transaction held the row lock.'), { code: 'PILOT_GRANT_CONSUMPTION_CONFLICT' });
        return {
          status: 'REDEEMED',
          user: { id: String(target.id), email: String(target.email), role },
          session: { id: String(session.session.id), expiresAt: Number(session.session.expires_at), absoluteExpiresAt },
          refreshToken: session.rawRefreshToken
        };
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'PILOT_GRANT_CONSUMPTION_CONFLICT') return { status: 'RETRY' };
      throw error;
    }
  }
}
