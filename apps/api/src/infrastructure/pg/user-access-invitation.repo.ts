import type pg from 'pg';
import crypto from 'node:crypto';

export type UserAccessInvitationPurpose = 'LOCAL_SETUP' | 'OIDC_LINK';
export type PilotAccessGrantPurpose = 'POC_LOGIN';

export interface IssuePilotAccessGrant {
  tenantId: string;
  invitationId: string;
  userId: string;
  actorId: string;
  tokenHash: string;
  pilotPolicyVersion: number;
  createdAt: number;
  expiresAt: number;
}

export interface IssueUserAccessInvitation {
  tenantId: string;
  invitationId: string;
  userId: string;
  actorId: string;
  purpose: UserAccessInvitationPurpose;
  authProviderId?: string | null;
  authPolicyVersion?: number | null;
  authProviderConfigVersion?: number | null;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
}

export class PgUserAccessInvitationRepository {
  async expireDueInTransaction(client: pg.PoolClient, tenantId: string, now: number, batchSize = 100): Promise<number> {
    const requested = Number.isFinite(batchSize) ? Math.trunc(batchSize) : 100;
    const limit = Math.max(1, Math.min(100, requested));
    const expired = await client.query(
      `WITH due AS (
         SELECT tenant_id,id FROM user_access_invitations
          WHERE tenant_id=$1 AND status='PENDING' AND expires_at<=$2
          ORDER BY expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED
       )
       UPDATE user_access_invitations i SET status='EXPIRED',updated_at=$2
         FROM due d WHERE i.tenant_id=d.tenant_id AND i.id=d.id
       RETURNING i.id`,
      [tenantId, now, limit]
    );
    return expired.rowCount ?? 0;
  }

  async getLatestPilotGrantState(client: pg.PoolClient, input: { tenantId: string; userId: string; now: number }): Promise<Record<string, unknown> | null> {
    const result = await client.query(
      `SELECT id,
              CASE WHEN status='PENDING' AND expires_at<=$3 THEN 'EXPIRED' ELSE status END AS status,
              created_at,expires_at
         FROM user_access_invitations
        WHERE tenant_id=$1 AND user_id=$2 AND purpose='POC_LOGIN'
        ORDER BY created_at DESC,id DESC
        LIMIT 1`,
      [input.tenantId, input.userId, input.now]
    );
    const row = result.rows[0];
    return row ? { invitationId: String(row.id), status: String(row.status),
      createdAt: Number(row.created_at), expiresAt: Number(row.expires_at) } : null;
  }

  private async audit(client: pg.PoolClient, input: {
    tenantId: string; actorId: string; actorRole: string; action: string;
    invitationId: string; purpose: UserAccessInvitationPurpose | PilotAccessGrantPurpose; at: number;
  }): Promise<void> {
    await client.query(
      `INSERT INTO audit_events
       (id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
       VALUES ($1,$2,$3,$4,$5,'USER_ACCESS_INVITATION',$6,$7,$8,$9::jsonb)`,
      [`aud_${cryptoId()}`, input.tenantId, input.actorId, input.actorRole, input.action,
        input.invitationId, `corr_${cryptoId()}`, input.at, JSON.stringify({ purpose: input.purpose })]
    );
  }

  private async policyAllows(client: pg.PoolClient, tenantId: string, purpose: UserAccessInvitationPurpose): Promise<boolean> {
    const result = await client.query('SELECT tenant_auth_purpose_allowed($1,$2) AS allowed', [tenantId, purpose]);
    return result.rows[0]?.allowed === true;
  }

  private async activeAdmin(client: pg.PoolClient, tenantId: string, actorId: string): Promise<string | null> {
    const result = await client.query(
      `SELECT role FROM users WHERE tenant_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE`, [tenantId, actorId]
    );
    if (!result.rows[0] || result.rows[0].role !== 'admin') return null;
    return String(result.rows[0].role);
  }

  async issueInTransaction(client: pg.PoolClient, input: IssueUserAccessInvitation): Promise<Record<string, unknown>> {
    const hasOidcBinding = Boolean(input.authProviderId && Number.isSafeInteger(input.authPolicyVersion) &&
      Number(input.authPolicyVersion) > 0 && Number.isSafeInteger(input.authProviderConfigVersion) &&
      Number(input.authProviderConfigVersion) > 0);
    if (input.purpose === 'OIDC_LINK' && !hasOidcBinding) return { status: 'AUTH_PROVIDER_UNAVAILABLE' };
    if (input.purpose !== 'OIDC_LINK' && (input.authProviderId || input.authPolicyVersion || input.authProviderConfigVersion)) {
      return { status: 'INVALID_BINDING' };
    }
    if (!await this.policyAllows(client, input.tenantId, input.purpose)) return { status: 'AUTH_METHOD_NOT_ALLOWED' };
    const actorRole = await this.activeAdmin(client, input.tenantId, input.actorId);
    if (!actorRole) return { status: 'ACTOR_NOT_ALLOWED' };

    const user = await client.query(
      `SELECT id,status,email FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [input.tenantId, input.userId]
    );
    if (!user.rows[0]) return { status: 'USER_NOT_FOUND' };
    if (user.rows[0].status !== 'ACTIVE') return { status: 'USER_INACTIVE' };

    if (input.purpose === 'LOCAL_SETUP') {
      const identity = await client.query(
        `SELECT 1 FROM auth_identities WHERE tenant_id=$1 AND user_id=$2 AND provider_type='LOCAL' LIMIT 1`,
        [input.tenantId, input.userId]
      );
      if (identity.rowCount) return { status: 'LOCAL_ALREADY_CONFIGURED' };
    }

    const expired = await client.query(
      `UPDATE user_access_invitations SET status='EXPIRED',updated_at=$4
       WHERE tenant_id=$1 AND user_id=$2 AND purpose=$3 AND status='PENDING' AND expires_at<=$4 RETURNING id`,
      [input.tenantId, input.userId, input.purpose, input.createdAt]
    );
    for (const previous of expired.rows) {
      await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
        action: 'USER_ACCESS_INVITATION_EXPIRED', invitationId: previous.id, purpose: input.purpose, at: input.createdAt });
    }

    const revoked = await client.query(
      `UPDATE user_access_invitations SET status='REVOKED',revoked_by=$4,revoked_at=$5,updated_at=$5
       WHERE tenant_id=$1 AND user_id=$2 AND purpose=$3 AND status='PENDING' RETURNING id`,
      [input.tenantId, input.userId, input.purpose, input.actorId, input.createdAt]
    );
    for (const previous of revoked.rows) {
      await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
        action: 'USER_ACCESS_INVITATION_REVOKED', invitationId: previous.id, purpose: input.purpose, at: input.createdAt });
    }

    await client.query(
      `INSERT INTO user_access_invitations
       (id,tenant_id,user_id,purpose,auth_provider_id,auth_policy_version,auth_provider_config_version,
        token_hash,status,created_by,created_at,updated_at,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$10,$10,$11)`,
      [input.invitationId, input.tenantId, input.userId, input.purpose, input.authProviderId || null,
        input.authPolicyVersion || null, input.authProviderConfigVersion || null, input.tokenHash,
        input.actorId, input.createdAt, input.expiresAt]
    );
    await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
      action: 'USER_ACCESS_INVITATION_ISSUED', invitationId: input.invitationId, purpose: input.purpose, at: input.createdAt });
    return { status: 'ISSUED', invitationId: input.invitationId, purpose: input.purpose, expiresAt: input.expiresAt };
  }

  async revokeInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string; actorId: string; now: number;
  }): Promise<Record<string, unknown>> {
    const actorRole = await this.activeAdmin(client, input.tenantId, input.actorId);
    if (!actorRole) return { status: 'ACTOR_NOT_ALLOWED' };
    const found = await client.query(
      `SELECT id,purpose,status,expires_at FROM user_access_invitations
       WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [input.tenantId, input.invitationId]
    );
    const invitation = found.rows[0];
    if (!invitation) return { status: 'NOT_FOUND' };
    if (invitation.status !== 'PENDING') return { status: 'NOT_PENDING', invitationStatus: invitation.status };
    if (Number(invitation.expires_at) <= input.now) {
      await client.query(`UPDATE user_access_invitations SET status='EXPIRED',updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
        [input.tenantId, input.invitationId, input.now]);
      await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
        action: 'USER_ACCESS_INVITATION_EXPIRED', invitationId: input.invitationId, purpose: invitation.purpose, at: input.now });
      return { status: 'EXPIRED' };
    }
    await client.query(
      `UPDATE user_access_invitations SET status='REVOKED',revoked_by=$3,revoked_at=$4,updated_at=$4 WHERE tenant_id=$1 AND id=$2`,
      [input.tenantId, input.invitationId, input.actorId, input.now]
    );
    await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
      action: 'USER_ACCESS_INVITATION_REVOKED', invitationId: input.invitationId, purpose: invitation.purpose, at: input.now });
    return { status: 'REVOKED' };
  }

  async loadForRedemptionInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string;
  }): Promise<Record<string, unknown> | null> {
    const result = await client.query(
      `SELECT id,tenant_id,user_id,purpose,token_hash,status,expires_at
       FROM user_access_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [input.tenantId, input.invitationId]
    );
    return result.rows[0] || null;
  }

  async consumeLocalInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string; passwordHash: string; now: number;
  }): Promise<Record<string, unknown>> {
    const loaded = await this.loadForRedemptionInTransaction(client, input);
    if (!loaded) return { status: 'NOT_FOUND' };
    if (loaded.purpose !== 'LOCAL_SETUP') return { status: 'PURPOSE_MISMATCH' };
    if (loaded.status !== 'PENDING') return { status: loaded.status };
    if (Number(loaded.expires_at) <= input.now) {
      await client.query(`UPDATE user_access_invitations SET status='EXPIRED',updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
        [input.tenantId, input.invitationId, input.now]);
      await this.audit(client, { tenantId: input.tenantId, actorId: String(loaded.user_id), actorRole: 'usuario',
        action: 'USER_ACCESS_INVITATION_EXPIRED', invitationId: input.invitationId, purpose: 'LOCAL_SETUP', at: input.now });
      return { status: 'EXPIRED' };
    }
    if (!await this.policyAllows(client, input.tenantId, 'LOCAL_SETUP')) return { status: 'AUTH_METHOD_NOT_ALLOWED' };
    const target = await client.query(
      `SELECT id,email,role,status FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [input.tenantId, loaded.user_id]
    );
    if (!target.rows[0] || target.rows[0].status !== 'ACTIVE') return { status: 'USER_INACTIVE' };
    const existing = await client.query(
      `SELECT 1 FROM auth_identities WHERE tenant_id=$1 AND user_id=$2 AND provider_type='LOCAL' LIMIT 1`,
      [input.tenantId, loaded.user_id]
    );
    if (existing.rowCount) return { status: 'LOCAL_ALREADY_CONFIGURED' };

    const identityId = `ident_${cryptoId()}`;
    await client.query(
      `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
       VALUES ($1,$2,$3,'LOCAL',$4,$5,$6,$6)`,
      [identityId, input.tenantId, loaded.user_id, String(target.rows[0].email).trim().normalize('NFKC').toLowerCase(), input.passwordHash, input.now]
    );
    await client.query(
      `UPDATE user_access_invitations SET status='CONSUMED',consumed_at=$3,updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
      [input.tenantId, input.invitationId, input.now]
    );
    await this.audit(client, { tenantId: input.tenantId, actorId: String(loaded.user_id), actorRole: String(target.rows[0].role),
      action: 'USER_ACCESS_INVITATION_CONSUMED', invitationId: input.invitationId, purpose: 'LOCAL_SETUP', at: input.now });
    return { status: 'REDEEMED', userId: loaded.user_id };
  }

  async activeTenantInTransaction(client: pg.PoolClient, tenantId: string): Promise<boolean> {
    const result = await client.query(
      `SELECT id FROM tenants WHERE id=$1 AND status='ACTIVE' FOR SHARE`, [tenantId]
    );
    return Boolean(result.rows[0]);
  }

  async issuePilotGrantInTransaction(client: pg.PoolClient, input: IssuePilotAccessGrant): Promise<Record<string, unknown>> {
    const actorRole = await this.activeAdmin(client, input.tenantId, input.actorId);
    if (!actorRole) return { status: 'ACTOR_NOT_ALLOWED' };
    // Serialize grants for a single user without reversing the redemption order (grant before user).
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`pilot-access:${input.tenantId}:${input.userId}`]);
    const pending = await client.query(
      `SELECT id,expires_at FROM user_access_invitations
       WHERE tenant_id=$1 AND user_id=$2 AND purpose='POC_LOGIN' AND status='PENDING'
       FOR UPDATE`, [input.tenantId, input.userId]
    );
    const target = await client.query(
      `SELECT id,role,status FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [input.tenantId, input.userId]
    );
    if (!target.rows[0]) return { status: 'USER_NOT_FOUND' };
    if (target.rows[0].status !== 'ACTIVE') return { status: 'USER_INACTIVE' };
    if (!['docente','estudiante'].includes(String(target.rows[0].role).toLowerCase())) return { status: 'ROLE_NOT_ALLOWED' };
    for (const previous of pending.rows) {
      const expired = Number(previous.expires_at) <= input.createdAt;
      await client.query(
        `UPDATE user_access_invitations SET status=$3::varchar,revoked_by=$4,revoked_at=CASE WHEN $3::varchar='REVOKED' THEN $5::bigint ELSE NULL::bigint END,updated_at=$5
         WHERE tenant_id=$1 AND id=$2 AND status='PENDING'`,
        [input.tenantId, previous.id, expired ? 'EXPIRED' : 'REVOKED', expired ? null : input.actorId, input.createdAt]
      );
      await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
        action: expired ? 'USER_ACCESS_INVITATION_EXPIRED' : 'USER_ACCESS_INVITATION_REVOKED',
        invitationId: previous.id, purpose: 'POC_LOGIN', at: input.createdAt });
    }
    await client.query(
      `INSERT INTO user_access_invitations
       (id,tenant_id,user_id,purpose,token_hash,status,created_by,created_at,updated_at,expires_at,pilot_policy_version,proof_channel)
       VALUES ($1,$2,$3,'POC_LOGIN',$4,'PENDING',$5,$6,$6,$7,$8,'ADMIN_HANDOFF')`,
      [input.invitationId, input.tenantId, input.userId, input.tokenHash, input.actorId, input.createdAt,
        input.expiresAt, input.pilotPolicyVersion]
    );
    await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
      action: 'USER_ACCESS_INVITATION_ISSUED', invitationId: input.invitationId, purpose: 'POC_LOGIN', at: input.createdAt });
    return { status: 'ISSUED', invitationId: input.invitationId, purpose: 'POC_LOGIN', expiresAt: input.expiresAt,
      pilotPolicyVersion: input.pilotPolicyVersion };
  }

  async revokePilotGrantInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string; actorId: string; now: number;
  }): Promise<Record<string, unknown>> {
    if (!await this.activeTenantInTransaction(client, input.tenantId)) return { status: 'TENANT_INACTIVE' };
    const found = await client.query(
      `SELECT id,user_id,purpose,status,expires_at FROM user_access_invitations
       WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [input.tenantId, input.invitationId]
    );
    const grant = found.rows[0];
    if (!grant) return { status: 'NOT_FOUND' };
    if (grant.purpose !== 'POC_LOGIN') return { status: 'PURPOSE_MISMATCH' };
    const actorRole = await this.activeAdmin(client, input.tenantId, input.actorId);
    if (!actorRole) return { status: 'ACTOR_NOT_ALLOWED' };
    if (grant.status !== 'PENDING') return { status: grant.status };
    if (Number(grant.expires_at) <= input.now) {
      await client.query(`UPDATE user_access_invitations SET status='EXPIRED',updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
        [input.tenantId, input.invitationId, input.now]);
      await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
        action: 'USER_ACCESS_INVITATION_EXPIRED', invitationId: input.invitationId, purpose: 'POC_LOGIN', at: input.now });
      return { status: 'EXPIRED' };
    }
    await client.query(
      `UPDATE user_access_invitations SET status='REVOKED',revoked_by=$3,revoked_at=$4,updated_at=$4
       WHERE tenant_id=$1 AND id=$2 AND purpose='POC_LOGIN' AND status='PENDING'`,
      [input.tenantId, input.invitationId, input.actorId, input.now]
    );
    await this.audit(client, { tenantId: input.tenantId, actorId: input.actorId, actorRole,
      action: 'USER_ACCESS_INVITATION_REVOKED', invitationId: input.invitationId, purpose: 'POC_LOGIN', at: input.now });
    return { status: 'REVOKED' };
  }

  async loadPilotGrantForRedemptionInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string;
  }): Promise<Record<string, unknown> | null> {
    const result = await client.query(
      `SELECT id,tenant_id,user_id,purpose,token_hash,status,expires_at,pilot_policy_version,proof_channel
       FROM user_access_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [input.tenantId, input.invitationId]
    );
    return result.rows[0] || null;
  }

  async loadPilotRecipientInTransaction(client: pg.PoolClient, input: {
    tenantId: string; userId: string;
  }): Promise<Record<string, unknown> | null> {
    const result = await client.query(
      `SELECT id,email,role,status FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [input.tenantId, input.userId]
    );
    return result.rows[0] || null;
  }

  async expirePilotGrantInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string; now: number;
  }): Promise<void> {
    const result = await client.query(
      `UPDATE user_access_invitations SET status='EXPIRED',updated_at=$3
       WHERE tenant_id=$1 AND id=$2 AND purpose='POC_LOGIN' AND status='PENDING' RETURNING user_id`,
      [input.tenantId, input.invitationId, input.now]
    );
    if (result.rowCount) await this.audit(client, { tenantId: input.tenantId, actorId: String(result.rows[0].user_id),
      actorRole: 'usuario', action: 'USER_ACCESS_INVITATION_EXPIRED', invitationId: input.invitationId,
      purpose: 'POC_LOGIN', at: input.now });
  }

  async consumePilotGrantInTransaction(client: pg.PoolClient, input: {
    tenantId: string; invitationId: string; userId: string; role: string; now: number;
  }): Promise<boolean> {
    const consumed = await client.query(
      `UPDATE user_access_invitations SET status='CONSUMED',consumed_at=$4,updated_at=$4
       WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND purpose='POC_LOGIN' AND status='PENDING' AND expires_at>$4
       RETURNING id`, [input.tenantId, input.invitationId, input.userId, input.now]
    );
    if (!consumed.rowCount) return false;
    await this.audit(client, { tenantId: input.tenantId, actorId: input.userId, actorRole: input.role,
      action: 'USER_ACCESS_INVITATION_CONSUMED', invitationId: input.invitationId, purpose: 'POC_LOGIN', at: input.now });
    return true;
  }
}

function cryptoId(): string {
  return crypto.randomBytes(16).toString('hex');
}
