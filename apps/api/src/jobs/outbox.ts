import type pg from 'pg';
import crypto from 'node:crypto';
import { withTenant } from '../db/tenant-context.js';

export interface OutboxEvent {
  id?: string;
  tenantId: string;
  eventType: string;
  payload: Record<string, any>;
  status?: 'PENDING' | 'PUBLISHED' | 'FAILED';
  createdAt?: number;
}

export class OutboxService {
  /**
   * Agrega un evento a outbox_events dentro de la transacción provista (o pool).
   */
  static async add(
    clientOrPool: pg.PoolClient | pg.Pool,
    event: OutboxEvent
  ): Promise<string> {
    const id = event.id || `evt_${crypto.randomUUID()}`;
    const createdAt = event.createdAt || Date.now();
    const status = event.status || 'PENDING';

    await clientOrPool.query(
      `INSERT INTO outbox_events (
        id, tenant_id, event_type, payload, status, created_at, retry_count
      ) VALUES ($1, $2, $3, $4, $5, $6, 0);`,
      [
        id,
        event.tenantId,
        event.eventType,
        JSON.stringify(event.payload),
        status,
        createdAt
      ]
    );

    return id;
  }

  /**
   * Recupera eventos pendientes de un tenant específico
   */
  static async getPendingByTenant(
    pool: pg.Pool,
    tenantId: string,
    limit: number = 50
  ): Promise<OutboxEvent[]> {
    return withTenant(pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, tenant_id, event_type, payload, status, created_at
         FROM outbox_events
         WHERE tenant_id = $1 AND status = 'PENDING'
         ORDER BY created_at ASC
         LIMIT $2;`,
        [tenantId, limit]
      );

      return res.rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        eventType: r.event_type,
        payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
        status: r.status,
        createdAt: Number(r.created_at)
      }));
    });
  }
}
