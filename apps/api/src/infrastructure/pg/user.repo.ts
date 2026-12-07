import type pg from 'pg';
import type { UserAccessState } from '@plataforma/contracts';
import { User, type UserRepository } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgUserRepository implements UserRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): User {
    return new User(
      row.id,
      row.tenant_id,
      row.email,
      row.name,
      row.role,
      row.provider,
      row.status,
      Number(row.created_at)
    );
  }

  async findById(tenantId: string, id: string): Promise<User | null> {
    return withTenant(this.pool, tenantId, client => this.findByIdInTransaction(client, tenantId, id));
  }

  async findByIdInTransaction(client: pg.PoolClient, tenantId: string, id: string): Promise<User | null> {
    const res = await client.query(
      'SELECT * FROM users WHERE tenant_id = $1 AND id = $2 FOR SHARE;',
      [tenantId, id]
    );
    return res.rows.length === 0 ? null : this.fromRow(res.rows[0]);
  }

  async findByEmailInTransaction(client: pg.PoolClient, tenantId: string, email: string): Promise<User | null> {
    const normalizedEmail = (email || '').trim().toLowerCase();
    const res = await client.query(
      'SELECT * FROM users WHERE tenant_id = $1 AND lower(btrim(email)) = $2 FOR UPDATE;',
      [tenantId, normalizedEmail]
    );
    return res.rows.length === 0 ? null : this.fromRow(res.rows[0]);
  }

  async findByEmail(tenantId: string, email: string): Promise<User | null> {
    const normalizedEmail = (email || '').trim().toLowerCase();
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM users WHERE tenant_id = $1 AND lower(btrim(email)) = $2;',
        [tenantId, normalizedEmail]
      );
      if (res.rows.length === 0) return null;
      return this.fromRow(res.rows[0]);
    });
  }

  async save(user: User): Promise<void> {
    await withTenant(this.pool, user.tenantId, client => this.saveInTransaction(client, user));
  }

  async saveInTransaction(client: pg.PoolClient, user: User): Promise<void> {
    await client.query(
      `INSERT INTO users (
        id, tenant_id, email, name, role, provider, status, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        email = EXCLUDED.email,
        name = EXCLUDED.name,
        role = EXCLUDED.role,
        provider = EXCLUDED.provider,
        status = EXCLUDED.status;`,
      [user.id, user.tenantId, user.email, user.name, user.role, user.provider, user.status, user.createdAt]
    );
  }

  async listByTenant(tenantId: string): Promise<User[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM users WHERE tenant_id = $1 ORDER BY created_at DESC;',
        [tenantId]
      );
      return res.rows.map(r => this.fromRow(r));
    });
  }

  async getAccessStatesByUserIds(
    tenantId: string,
    users: Array<Pick<User, 'id' | 'status'>>
  ): Promise<Record<string, UserAccessState>> {
    if (users.length === 0) return {};
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT user_id, ' +
        "bool_or(provider_type = 'LOCAL' AND NULLIF(btrim(password_hash), '') IS NOT NULL) AS local_ready, " +
        "bool_or(provider_type = 'OIDC') AS sso_linked " +
        'FROM auth_identities WHERE tenant_id = $1 AND user_id = ANY($2::varchar[]) GROUP BY user_id;',
        [tenantId, users.map(user => user.id)]
      );
      const identities = new Map(res.rows.map((row: any) => [row.user_id, row]));
      return Object.fromEntries(users.map((user) => {
        const identity: any = identities.get(user.id);
        const state: UserAccessState = user.status === 'INVITED'
          ? 'INVITATION_PENDING'
          : identity?.local_ready
            ? 'LOCAL_READY'
            : identity?.sso_linked
              ? 'SSO_LINKED'
              : 'ACCESS_PENDING';
        return [user.id, state];
      }));
    });
  }

  async getPendingAccessInvitationsByUserIds(
    tenantId: string,
    users: Array<Pick<User, 'id'>>
  ): Promise<Record<string, Array<{ invitationId: string; purpose: 'LOCAL_SETUP' | 'OIDC_LINK'; expiresAt: number }>>> {
    if (users.length === 0) return {};
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT user_id,id,purpose,expires_at
           FROM user_access_invitations
          WHERE tenant_id=$1 AND user_id=ANY($2::varchar[])
            AND status='PENDING' AND expires_at>$3
          ORDER BY created_at DESC,id DESC;`,
        [tenantId, users.map(user => user.id), Date.now()]
      );
      const invitations: Record<string, Array<{ invitationId: string; purpose: 'LOCAL_SETUP' | 'OIDC_LINK'; expiresAt: number }>> = {};
      for (const row of res.rows) {
        const list = invitations[String(row.user_id)] || (invitations[String(row.user_id)] = []);
        list.push({ invitationId: String(row.id), purpose: row.purpose, expiresAt: Number(row.expires_at) });
      }
      return invitations;
    });
  }
}
