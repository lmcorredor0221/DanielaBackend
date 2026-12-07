import type pg from 'pg';
import type { AuditRepository } from '@plataforma/domain';
import type { AuditEventDto } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';

export class PgAuditRepository implements AuditRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): AuditEventDto {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      actorId: row.actor_id,
      actorRole: row.actor_role,
      action: row.action,
      entity: row.entity,
      entityId: row.entity_id,
      correlationId: row.correlation_id,
      timestamp: Number(row.timestamp),
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {})
    };
  }

  async append(event: AuditEventDto): Promise<void> {
    await withTenant(this.pool, event.tenantId, async (client) => {
      await this.appendWithinTransaction(client, event);
    });
  }

  /** Inserta auditoría en la transacción de una mutación que debe confirmarse atómicamente. */
  async appendWithinTransaction(client: pg.PoolClient, event: AuditEventDto): Promise<void> {
    await client.query(
      `INSERT INTO audit_events (
        id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
      [
        event.id,
        event.tenantId,
        event.actorId,
        event.actorRole,
        event.action,
        event.entity,
        event.entityId,
        event.correlationId,
        event.timestamp,
        JSON.stringify(event.metadata || {})
      ]
    );
  }

  async listByTenant(tenantId: string, limit = 50): Promise<AuditEventDto[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM audit_events WHERE tenant_id = $1 ORDER BY timestamp DESC LIMIT $2;',
        [tenantId, limit]
      );
      return res.rows.map(r => this.fromRow(r));
    });
  }
}
