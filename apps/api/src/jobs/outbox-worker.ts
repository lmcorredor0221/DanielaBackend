import type pg from 'pg';
import { createHash } from 'node:crypto';

export interface BossClient {
  send(queue: string, data: any, options?: any): Promise<string | null>;
  getJobById?(queue: string, id: string): Promise<{ data: any } | null>;
}

function eventJobId(tenantId: string, eventId: string): string {
  const hex = createHash('sha256').update(JSON.stringify([tenantId, eventId])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface OutboxWorkerOptions {
  batchSize?: number;
  maxRetries?: number;
  pollIntervalMs?: number;
  tenantId?:string;
  eventTypes?:string[];
  queuePrefix?:string;
}

async function setWorkerTenant(client: pg.PoolClient, tenantId: string): Promise<void> {
  if (!tenantId) throw new Error('OUTBOX_TENANT_SCOPE_REQUIRED');
  const currentPath = await client.query("SELECT current_setting('search_path') AS value");
  await client.query('SET LOCAL ROLE app_rw');
  if (typeof currentPath.rows?.[0]?.value === 'string') {
    await client.query("SELECT set_config('search_path',$1,true)", [currentPath.rows[0].value]);
  }
  await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenantId]);
}

export class OutboxWorker {
  private isRunning = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pool: pg.Pool,
    private readonly boss: BossClient,
    private readonly options: OutboxWorkerOptions = {}
  ) {}

  /**
   * Procesa un lote de eventos pendientes.
   * Stable queue identity closes the send/commit crash gap while the job is
   * retained. Consumers also deduplicate persisted effects after queue expiry.
   */
  async processBatch(): Promise<number> {
    const batchSize = this.options.batchSize ?? 10;
    const maxRetries = Math.max(1, Math.min(10, this.options.maxRetries ?? 3));

    // 1. Obtener candidatos pendientes
    const client = await this.pool.connect();
    let eventsToProcess: Array<{
      id: string;
      tenant_id: string;
      event_type: string;
      payload: any;
      retry_count: number;
    }> = [];

    try {
      if(!this.options.tenantId) throw new Error('OUTBOX_TENANT_SCOPE_REQUIRED');
      await client.query('BEGIN');
      await setWorkerTenant(client,this.options.tenantId);
      const clauses=["status='PENDING'", "EXISTS (SELECT 1 FROM tenants t WHERE t.id=outbox_events.tenant_id AND t.status='ACTIVE')"];const params:any[]=[];
      if(this.options.tenantId){params.push(this.options.tenantId);clauses.push(`tenant_id=$${params.length}`);}
      if(this.options.eventTypes?.length){params.push(this.options.eventTypes);clauses.push(`event_type=ANY($${params.length}::text[])`);}
      params.push(batchSize);
      const res = await client.query(
        `SELECT id, tenant_id, event_type, payload, retry_count FROM outbox_events WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC LIMIT $${params.length};`,params);
      eventsToProcess = res.rows;
      await client.query('COMMIT');
    } finally {
      try { await client.query('ROLLBACK'); } catch { /* transaction already committed */ }
      client.release();
    }

    if (eventsToProcess.length === 0) {
      return 0;
    }

    let processedCount = 0;

    for (const row of eventsToProcess) {
      const itemClient = await this.pool.connect();
      let inTransaction = false;
      try {
        await itemClient.query('BEGIN;');
        inTransaction = true;
        await setWorkerTenant(itemClient, row.tenant_id);

        // Serialize publication with the platform status transition. A paused
        // event stays PENDING and does not consume an outbox retry.
        const tenantStatus = await itemClient.query(
          'SELECT status FROM tenants WHERE id = $1 FOR SHARE;',
          [row.tenant_id]
        );
        if (tenantStatus.rows[0]?.status !== 'ACTIVE') {
          await itemClient.query('COMMIT;');
          inTransaction = false;
          continue;
        }

        // Bloquear y re-verificar que sigue PENDING
        const lockRes = await itemClient.query(
          `SELECT id, tenant_id, event_type, payload, retry_count, created_at
           FROM outbox_events
           WHERE tenant_id = $1 AND id = $2 AND status = 'PENDING'
           FOR UPDATE SKIP LOCKED;`,
          [row.tenant_id, row.id]
        );

        if (lockRes.rows.length === 0) {
          await itemClient.query('COMMIT;');
          inTransaction = false;
          continue; // Ya fue tomado por otro worker o publicado
        }

        const locked = lockRes.rows[0];
        try {
          const payload = typeof locked.payload === 'string' ? JSON.parse(locked.payload) : locked.payload;
          const jobId = eventJobId(locked.tenant_id, locked.id);
          const sent = await this.boss.send(
            `${this.options.queuePrefix||''}${locked.event_type}`,
            {
              ...payload,
              eventId: locked.id,
              tenantId: locked.tenant_id,
              ...(locked.event_type === 'notify' ? { eventCreatedAt: Number(locked.created_at) } : {})
            },
            {
              id: jobId,
              // Lease contention must not exhaust deliveries before a long PDF
              // finishes. Actual extraction failures have their own two-retry cap.
              retryLimit: ['document_ingestion','knowledge_embedding','curriculum_import'].includes(locked.event_type)?12:maxRetries,
              ...(['document_ingestion','knowledge_embedding','curriculum_import'].includes(locked.event_type)?{expireInSeconds:1500}:{}),
              retryDelay: 5,
              retryBackoff: true,
              group: { id: locked.tenant_id }
            }
          );
          if (sent === null) {
            const existing = await this.boss.getJobById?.(`${this.options.queuePrefix||''}${locked.event_type}`, jobId);
            if (!existing || existing.data?.eventId !== locked.id || existing.data?.tenantId !== locked.tenant_id) {
              throw new Error('OUTBOX_ENQUEUE_NOT_CONFIRMED');
            }
          }
        } catch (publishErr: any) {
          const newRetries = (locked.retry_count || 0) + 1;
          const status = newRetries >= maxRetries ? 'FAILED' : 'PENDING';

          await itemClient.query(
            `UPDATE outbox_events
             SET status = $1, retry_count = $2, last_error = $3
             WHERE tenant_id = $4 AND id = $5;`,
            [status, newRetries, publishErr.message || String(publishErr), locked.tenant_id, locked.id]
          );

          await itemClient.query('COMMIT;');
          inTransaction = false;
          throw publishErr;
        }
        // DB acknowledgement errors must rollback, never consume a send retry
        // or overwrite an uncertain commit with a fabricated publish failure.
        await itemClient.query(
          `UPDATE outbox_events SET status = 'PUBLISHED', processed_at = $1
           WHERE tenant_id = $2 AND id = $3;`, [Date.now(), locked.tenant_id, locked.id]
        );
        await itemClient.query('COMMIT;');
        inTransaction = false;
        processedCount++;
      } catch (err) {
        if (inTransaction) {
          try { await itemClient.query('ROLLBACK;'); } catch { /* connection may be gone */ }
        }
        throw err;
      } finally {
        itemClient.release();
      }
    }

    return processedCount;
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    const interval = this.options.pollIntervalMs ?? 5000;

    const poll = async () => {
      if (!this.isRunning) return;
      try {
        await this.processBatch();
      } catch (err: any) {
        console.error('[outbox-worker] Error procesando batch:', err.message);
      } finally {
        if (this.isRunning) {
          this.timer = setTimeout(poll, interval);
        }
      }
    };

    this.timer = setTimeout(poll, 100);
  }

  stop(): void {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
