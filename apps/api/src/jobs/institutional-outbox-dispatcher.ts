import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { OutboxWorker, type BossClient } from './outbox-worker.js';

export const INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES = Object.freeze([
  'evaluate_evidence',
  'authoring_generation',
  'document_ingestion',
  'curriculum_import',
  'reinforcement_validation_ready',
  'roster_import',
  'academic_rollover',
  'knowledge_embedding'
]);

// Mail delivery is an explicit operational opt-in, never enabled by an upgrade.
export const INSTITUTIONAL_OUTBOX_EVENT_TYPES = Object.freeze([...INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES, 'notify']);

export interface InstitutionalOutboxOptions {
  controlSchema?: string;
  queuePrefix?: string;
  pollIntervalMs?: number;
  batchSizePerTenant?: number;
  maxTenantsPerScan?: number;
  eventTypes?: string[];
}

function quoteSchema(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(value)) throw new Error('Esquema de plataforma inválido.');
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Pages through eligible tenant IDs using a metadata-only DB capability, then
 * delegates every outbox read/publication to the existing tenant-scoped worker.
 */
export class InstitutionalOutboxDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private afterTenantId: string | null = null;
  private readonly control: string;
  private readonly eventTypes: string[];

  constructor(private readonly pool: pg.Pool, private readonly boss: BossClient, private readonly options: InstitutionalOutboxOptions = {}) {
    this.control = quoteSchema(options.controlSchema || process.env.PLATFORM_CONTROL_SCHEMA || 'platform_control');
    this.eventTypes = [...new Set(options.eventTypes || INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES)];
    if (!this.eventTypes.length || this.eventTypes.some(type => !INSTITUTIONAL_OUTBOX_EVENT_TYPES.includes(type as any))) {
      throw new Error('OUTBOX_EVENT_TYPES contiene tipos institucionales no permitidos.');
    }
  }

  async processBatch(): Promise<number> {
    const maxTenants = Math.max(1, Math.min(200, this.options.maxTenantsPerScan || 25));
    const result = await withTenant(this.pool, 'institutional_outbox_dispatcher', client => client.query(
      `SELECT ${this.control}.platform_tenants_with_pending_institutional_outbox($1::integer,$2::text,$3::text[]) AS tenant_ids`,
      [maxTenants, this.afterTenantId, this.eventTypes]
    ));
    const ids = (result.rows[0]?.tenant_ids || []).filter((id: unknown): id is string => typeof id === 'string' && Boolean(id));
    if (!ids.length) {
      this.afterTenantId = null;
      return 0;
    }
    this.afterTenantId = ids[ids.length - 1];
    let processed = 0;
    for (const tenantId of ids) {
      try {
        processed += await new OutboxWorker(this.pool, this.boss, {
          tenantId,
          eventTypes: this.eventTypes,
          queuePrefix: this.options.queuePrefix,
          batchSize: Math.max(1, Math.min(100, this.options.batchSizePerTenant || 10))
        }).processBatch();
      } catch (error: any) {
        const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'OUTBOX_TENANT_DISPATCH_FAILED';
        console.error(JSON.stringify({ event: 'institutional_outbox_tenant_dispatch_failed', tenantId, code }));
      }
    }
    return processed;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    const interval = Math.max(250, Math.min(30_000, this.options.pollIntervalMs || 3_000));
    const poll = async () => {
      if (this.stopped) return;
      try { await this.processBatch(); }
      catch (error: any) {
        const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'OUTBOX_DISPATCH_FAILED';
        console.error(JSON.stringify({ event: 'institutional_outbox_dispatch_failed', code }));
      } finally {
        if (!this.stopped) this.timer = setTimeout(poll, interval);
      }
    };
    this.timer = setTimeout(poll, 100);
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
