import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { newId } from '../util/ids.js';
import { PgUserAccessInvitationRepository } from '../infrastructure/pg/user-access-invitation.repo.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy, TenantAuthPolicyError } from '../security/tenant-auth-policy.js';
import { verifyAccessSecret } from '../security/one-time-access-secret.js';

export interface IdentityLinkFlowSnapshot {
  stateHash: string;
  authProviderId: string;
  issuerUrl: string;
  clientId: string;
  redirectUri: string;
  nonce: string;
  pkceVerifierEncrypted: string;
  authPolicyVersion: number;
  authProviderConfigVersion: number;
  expiresAt: number;
  createdAt: number;
}

function auditId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

export class IdentityLinkService {
  private readonly invitations: PgUserAccessInvitationRepository;

  constructor(private readonly pool: pg.Pool, invitations?: PgUserAccessInvitationRepository) {
    this.invitations = invitations || new PgUserAccessInvitationRepository();
  }

  async prepareFlow(input: {
    tenantId: string;
    invitationId: string;
    token: string;
    flow: IdentityLinkFlowSnapshot;
  }): Promise<Record<string, unknown>> {
    const flow = input.flow;
    if (!/^[a-f0-9]{64}$/.test(flow.stateHash) || !flow.authProviderId || !flow.issuerUrl ||
        !flow.clientId || !flow.redirectUri || !flow.nonce || !flow.pkceVerifierEncrypted ||
        !Number.isSafeInteger(flow.authPolicyVersion) || !Number.isSafeInteger(flow.authProviderConfigVersion) ||
        !Number.isSafeInteger(flow.expiresAt) || !Number.isSafeInteger(flow.createdAt) || flow.expiresAt <= flow.createdAt) {
      return { status: 'INVALID_FLOW' };
    }

    return withTenant(this.pool, input.tenantId, async client => {
      if (!await this.invitations.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
      const result = await client.query(
        `SELECT id,user_id,purpose,token_hash,status,expires_at,auth_provider_id,
                auth_policy_version,auth_provider_config_version
           FROM user_access_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [input.tenantId, input.invitationId]
      );
      const invitation = result.rows[0];
      if (!invitation) return { status: 'NOT_FOUND' };
      if (invitation.purpose !== 'OIDC_LINK') return { status: 'PURPOSE_MISMATCH' };
      if (invitation.status !== 'PENDING') return { status: String(invitation.status) };
      if (Number(invitation.expires_at) <= flow.createdAt) return { status: 'EXPIRED' };
      if (!invitation.auth_provider_id || !invitation.auth_policy_version || !invitation.auth_provider_config_version) {
        return { status: 'UNBOUND_LEGACY_INVITATION' };
      }
      const valid = verifyAccessSecret(input.token, {
        scheme: 'TOKEN_SHA256_V1', digest: String(invitation.token_hash)
      }, { purpose: 'OIDC_LINK', contextId: input.invitationId });
      if (!valid) return { status: 'INVALID' };

      let policy;
      try { policy = await readTenantAuthPolicy(client); }
      catch (error) {
        if (error instanceof TenantAuthPolicyError) return { status: 'POLICY_CHANGED' };
        throw error;
      }
      if (!allowsTenantAuthMethod(policy, 'OIDC', policy.providerId) ||
          policy.version !== Number(invitation.auth_policy_version) ||
          policy.providerId !== String(invitation.auth_provider_id) ||
          flow.authPolicyVersion !== Number(invitation.auth_policy_version)) {
        return { status: 'POLICY_CHANGED' };
      }
      const providerResult = await client.query(
        `SELECT id,issuer_url,client_id,config_version FROM auth_providers
          WHERE tenant_id=$1 AND id=$2 AND upper(type)='OIDC' AND enabled=TRUE
            AND validation_status='VALID' AND coalesce(client_secret_encrypted,'')<>''`,
        [input.tenantId, invitation.auth_provider_id]
      );
      const provider = providerResult.rows[0];
      if (!provider || Number(provider.config_version || 1) !== Number(invitation.auth_provider_config_version) ||
          flow.authProviderId !== String(invitation.auth_provider_id) ||
          flow.authProviderConfigVersion !== Number(invitation.auth_provider_config_version) ||
          flow.issuerUrl !== String(provider.issuer_url) || flow.clientId !== String(provider.client_id)) {
        return { status: 'PROVIDER_CHANGED' };
      }
      const user = await client.query(
        `SELECT id,status FROM users WHERE tenant_id=$1 AND id=$2 FOR SHARE`,
        [input.tenantId, invitation.user_id]
      );
      if (!user.rows[0] || user.rows[0].status !== 'ACTIVE') return { status: 'USER_INACTIVE' };

      await client.query(
        `INSERT INTO oidc_login_flows
          (tenant_id,state_hash,auth_provider_id,issuer_url,client_id,redirect_uri,nonce,pkce_verifier_encrypted,
           auth_policy_version,auth_provider_config_version,expires_at,created_at,link_invitation_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [input.tenantId, flow.stateHash, provider.id, provider.issuer_url, provider.client_id, flow.redirectUri,
          flow.nonce, flow.pkceVerifierEncrypted, flow.authPolicyVersion, flow.authProviderConfigVersion,
          flow.expiresAt, flow.createdAt, input.invitationId]
      );
      return { status: 'PREPARED', tenantId: input.tenantId, invitationId: input.invitationId,
        authProviderId: String(provider.id), issuerUrl: String(provider.issuer_url), clientId: String(provider.client_id),
        authPolicyVersion: policy.version, authProviderConfigVersion: Number(provider.config_version || 1) };
    });
  }

  async consumeInTransaction(client: pg.PoolClient, input: {
    tenantId: string;
    invitationId: string;
    stateHash: string;
    authProviderId: string;
    issuerUrl: string;
    providerUserId: string;
    now: number;
  }): Promise<Record<string, unknown>> {
    if (!/^[a-f0-9]{64}$/.test(input.stateHash) || !input.providerUserId || input.providerUserId.length > 512) {
      return { status: 'INVALID_IDENTITY' };
    }
    if (!await this.invitations.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
    const flowResult = await client.query(
      `SELECT auth_provider_id,issuer_url,auth_policy_version,auth_provider_config_version,expires_at,consumed_at
         FROM oidc_login_flows WHERE tenant_id=$1 AND state_hash=$2 AND link_invitation_id=$3 FOR UPDATE`,
      [input.tenantId, input.stateHash, input.invitationId]
    );
    const flow = flowResult.rows[0];
    if (!flow || flow.auth_provider_id !== input.authProviderId || flow.issuer_url !== input.issuerUrl ||
        flow.consumed_at === null || Number(flow.expires_at) <= input.now) return { status: 'INVALID_FLOW' };

    const invitationResult = await client.query(
      `SELECT user_id,status,expires_at,auth_provider_id,auth_policy_version,auth_provider_config_version
         FROM user_access_invitations WHERE tenant_id=$1 AND id=$2 AND purpose='OIDC_LINK' FOR UPDATE`,
      [input.tenantId, input.invitationId]
    );
    const invitation = invitationResult.rows[0];
    if (!invitation) return { status: 'NOT_FOUND' };
    if (invitation.status !== 'PENDING') return { status: String(invitation.status) };
    if (Number(invitation.expires_at) <= input.now) return { status: 'EXPIRED' };
    if (invitation.auth_provider_id !== input.authProviderId ||
        Number(invitation.auth_policy_version) !== Number(flow.auth_policy_version) ||
        Number(invitation.auth_provider_config_version) !== Number(flow.auth_provider_config_version)) {
      return { status: 'PROVIDER_CHANGED' };
    }

    let policy;
    try { policy = await readTenantAuthPolicy(client); }
    catch (error) {
      if (error instanceof TenantAuthPolicyError) return { status: 'POLICY_CHANGED' };
      throw error;
    }
    if (!allowsTenantAuthMethod(policy, 'OIDC', input.authProviderId) ||
        policy.version !== Number(invitation.auth_policy_version)) return { status: 'POLICY_CHANGED' };
    const providerResult = await client.query(
      `SELECT config_version FROM auth_providers WHERE tenant_id=$1 AND id=$2 AND upper(type)='OIDC'
        AND enabled=TRUE AND validation_status='VALID' AND coalesce(client_secret_encrypted,'')<>''`,
      [input.tenantId, input.authProviderId]
    );
    if (!providerResult.rows[0] || Number(providerResult.rows[0].config_version || 1) !== Number(invitation.auth_provider_config_version)) {
      return { status: 'PROVIDER_CHANGED' };
    }
    const userResult = await client.query(
      `SELECT id,role,status FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [input.tenantId, invitation.user_id]
    );
    const user = userResult.rows[0];
    if (!user || user.status !== 'ACTIVE') return { status: 'USER_INACTIVE' };

    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
      [`identity-link:${input.tenantId}:${input.authProviderId}:${input.issuerUrl}:${input.providerUserId}`]);
    const existing = await client.query(
      `SELECT user_id FROM auth_identities WHERE tenant_id=$1 AND provider_type='OIDC' AND auth_provider_id=$2
        AND issuer_url=$3 AND provider_user_id=$4 FOR UPDATE`,
      [input.tenantId, input.authProviderId, input.issuerUrl, input.providerUserId]
    );
    if (existing.rows[0] && String(existing.rows[0].user_id) !== String(invitation.user_id)) {
      return { status: 'IDENTITY_ALREADY_LINKED' };
    }
    if (!existing.rows[0]) {
      await client.query(
        `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,auth_provider_id,issuer_url,created_at,updated_at)
         VALUES($1,$2,$3,'OIDC',$4,$5,$6,$7,$7)`,
        [newId('idt'), input.tenantId, invitation.user_id, input.providerUserId, input.authProviderId, input.issuerUrl, input.now]
      );
    }
    await client.query(
      `UPDATE user_access_invitations SET status='CONSUMED',consumed_at=$3,updated_at=$3
        WHERE tenant_id=$1 AND id=$2 AND status='PENDING'`,
      [input.tenantId, input.invitationId, input.now]
    );
    await client.query(
      `INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
       VALUES($1,$2,$3,$4,'USER_ACCESS_IDENTITY_LINK_CONSUMED','USER_ACCESS_INVITATION',$5,$6,$7,$8::jsonb)`,
      [auditId('aud'), input.tenantId, invitation.user_id, String(user.role), input.invitationId,
        auditId('corr'), input.now, JSON.stringify({ purpose: 'OIDC_LINK', authProviderId: input.authProviderId,
          authPolicyVersion: Number(invitation.auth_policy_version), authProviderConfigVersion: Number(invitation.auth_provider_config_version) })]
    );
    return { status: existing.rows[0] ? 'ALREADY_LINKED' : 'LINKED', userId: String(invitation.user_id) };
  }
}
