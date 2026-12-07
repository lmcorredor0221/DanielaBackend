import type pg from 'pg';
import type { AuditEventDto } from '@plataforma/contracts';
import { User } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { revokeUserSessions } from '../../security/sessions.js';
import { PgAuditRepository } from './audit.repo.js';

type InstitutionalRole = 'admin' | 'docente' | 'estudiante';

function lastActiveAdminError(): Error & { status: number; code: string } {
  return Object.assign(
    new Error('La institución debe conservar al menos un administrador activo.'),
    { status: 409, code: 'LAST_ACTIVE_ADMIN_REQUIRED' }
  );
}

export class PgUserAdministrationRepository {
  constructor(private readonly pool: pg.Pool, private readonly auditRepo: PgAuditRepository) {}

  async changeRole(input: {
    tenantId: string;
    userId: string;
    role: InstitutionalRole;
    audit: AuditEventDto;
  }): Promise<User | null> {
    return withTenant(this.pool, input.tenantId, async (client) => {
      await this.lockTenant(client, input.tenantId);
      const targetResult = await client.query(
        'SELECT * FROM users WHERE tenant_id = $1 AND id = $2 FOR UPDATE;',
        [input.tenantId, input.userId]
      );
      const target = targetResult.rows[0];
      if (!target) return null;

      if (target.status === 'ACTIVE' && target.role === 'admin' && input.role !== 'admin') {
        await this.assertAnotherActiveAdminExists(client, input.tenantId);
      }

      const update = await client.query(
        `UPDATE users SET role = $3 WHERE tenant_id = $1 AND id = $2 RETURNING *;`,
        [input.tenantId, input.userId, input.role]
      );
      if (target.role !== input.role) {
        await revokeUserSessions(client, { tenantId: input.tenantId, userId: input.userId });
      }
      await this.auditRepo.appendWithinTransaction(client, {
        ...input.audit,
        metadata: { ...(input.audit.metadata || {}), prevRole: target.role, newRole: input.role }
      });
      return this.toUser(update.rows[0]);
    });
  }

  async deactivate(input: {
    tenantId: string;
    userId: string;
    audit: AuditEventDto;
  }): Promise<User | null> {
    return withTenant(this.pool, input.tenantId, async (client) => {
      await this.lockTenant(client, input.tenantId);
      const targetResult = await client.query(
        'SELECT * FROM users WHERE tenant_id = $1 AND id = $2 FOR UPDATE;',
        [input.tenantId, input.userId]
      );
      const target = targetResult.rows[0];
      if (!target) return null;

      if (target.status === 'ACTIVE' && target.role === 'admin') {
        await this.assertAnotherActiveAdminExists(client, input.tenantId);
      }

      const update = await client.query(
        `UPDATE users SET status = 'INACTIVE' WHERE tenant_id = $1 AND id = $2 RETURNING *;`,
        [input.tenantId, input.userId]
      );
      await revokeUserSessions(client, { tenantId: input.tenantId, userId: input.userId });
      await this.auditRepo.appendWithinTransaction(client, {
        ...input.audit,
        metadata: { ...(input.audit.metadata || {}), previousRole: target.role, previousStatus: target.status }
      });
      return this.toUser(update.rows[0]);
    });
  }

  private async lockTenant(client: pg.PoolClient, tenantId: string): Promise<void> {
    // Todas las bajas/demoliciones usan la misma fila como mutex transaccional.
    const result = await client.query(
      'SELECT id FROM tenants WHERE id = $1 FOR NO KEY UPDATE;',
      [tenantId]
    );
    if (!result.rowCount) {
      throw Object.assign(new Error('Institución no encontrada.'), { status: 404, code: 'NOT_FOUND' });
    }
  }

  private async assertAnotherActiveAdminExists(client: pg.PoolClient, tenantId: string): Promise<void> {
    const result = await client.query(
      `SELECT count(*)::int AS count FROM users
       WHERE tenant_id = $1 AND role = 'admin' AND status = 'ACTIVE';`,
      [tenantId]
    );
    if (Number(result.rows[0]?.count || 0) <= 1) throw lastActiveAdminError();
  }

  private toUser(row: any): User {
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
}
