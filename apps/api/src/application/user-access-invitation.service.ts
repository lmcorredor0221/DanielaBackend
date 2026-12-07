import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { hashAccessToken, newAccessToken, verifyAccessSecret } from '../security/one-time-access-secret.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy, TenantAuthPolicyError } from '../security/tenant-auth-policy.js';
import { PgUserAccessInvitationRepository, type UserAccessInvitationPurpose } from '../infrastructure/pg/user-access-invitation.repo.js';

const DAY_MS = 24 * 60 * 60_000;
function newId(prefix: string): string { return `${prefix}_${crypto.randomBytes(16).toString('hex')}`; }

export class UserAccessInvitationService {
  private readonly repository: PgUserAccessInvitationRepository;

  constructor(private readonly pool: pg.Pool, repository?: PgUserAccessInvitationRepository, private readonly now: () => number = Date.now) {
    this.repository = repository || new PgUserAccessInvitationRepository();
  }

  async issue(input: {
    tenantId: string; userId: string; actorId: string; purpose: UserAccessInvitationPurpose;
  }): Promise<Record<string, unknown>> {
    const invitationId = newId('uai');
    const token = newAccessToken();
    const createdAt = this.now();
    const expiresAt = createdAt + DAY_MS;
    const tokenHash = hashAccessToken(token, { purpose: input.purpose, contextId: invitationId });
    const issued = await withTenant(this.pool, input.tenantId, async client => {
      if (!await this.repository.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
      let authBinding: { authProviderId: string; authPolicyVersion: number; authProviderConfigVersion: number } | undefined;
      if (input.purpose === 'OIDC_LINK') {
        let policy;
        try { policy = await readTenantAuthPolicy(client); }
        catch (error) {
          if (error instanceof TenantAuthPolicyError) return { status: 'AUTH_METHOD_NOT_ALLOWED' };
          throw error;
        }
        if (!allowsTenantAuthMethod(policy, 'OIDC', policy.providerId)) return { status: 'AUTH_METHOD_NOT_ALLOWED' };
        const provider = await client.query(
          `SELECT id,config_version FROM auth_providers
            WHERE tenant_id=$1 AND id=$2 AND upper(type)='OIDC' AND enabled=TRUE
              AND validation_status='VALID' AND coalesce(client_secret_encrypted,'')<>''`,
          [input.tenantId, policy.providerId]
        );
        if (!provider.rows[0]) return { status: 'AUTH_PROVIDER_UNAVAILABLE' };
        authBinding = {
          authProviderId: String(provider.rows[0].id),
          authPolicyVersion: policy.version,
          authProviderConfigVersion: Number(provider.rows[0].config_version || 1)
        };
      }
      return this.repository.issueInTransaction(client, {
        ...input, ...authBinding, invitationId, tokenHash, createdAt, expiresAt
      });
    });
    if (issued.status !== 'ISSUED') return issued;
    // The secret is returned only to the authorized in-memory caller; it is never persisted or logged here.
    return { ...issued, token };
  }

  async revoke(input: { tenantId: string; invitationId: string; actorId: string }): Promise<Record<string, unknown>> {
    return withTenant(this.pool, input.tenantId, client => this.repository.revokeInTransaction(client, {
      ...input, now: this.now()
    }));
  }

  async redeemLocal(input: {
    tenantId: string; invitationId: string; token: string; password: string;
  }): Promise<Record<string, unknown>> {
    let password = input.password;
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
      password = '';
      return { status: 'INVALID_PASSWORD' };
    }
    const passwordHash = await argon2.hash(password);
    try {
      return await withTenant(this.pool, input.tenantId, async client => {
        if (!await this.repository.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
        const invitation = await this.repository.loadForRedemptionInTransaction(client, input);
        if (!invitation) return { status: 'NOT_FOUND' };
        if (invitation.purpose !== 'LOCAL_SETUP') return { status: 'PURPOSE_MISMATCH' };
        if (invitation.status !== 'PENDING') return { status: invitation.status };
        const valid = verifyAccessSecret(input.token, {
          scheme: 'TOKEN_SHA256_V1', digest: String(invitation.token_hash)
        }, { purpose: 'LOCAL_SETUP', contextId: input.invitationId });
        if (!valid) return { status: 'INVALID' };
        return this.repository.consumeLocalInTransaction(client, {
          tenantId: input.tenantId, invitationId: input.invitationId, passwordHash, now: this.now()
        });
      });
    } finally {
      password = '';
    }
  }
}
