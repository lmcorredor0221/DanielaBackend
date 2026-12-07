import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';

export class TenantJobTenantNotFoundError extends Error {
  readonly code = 'TENANT_NOT_FOUND';
  readonly retryable = false;

  constructor() {
    super('TENANT_NOT_FOUND');
    this.name = 'TenantJobTenantNotFoundError';
  }
}

export interface TenantAvailabilityOptions {
  pollIntervalMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
}

const sleep = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

/**
 * Waits without failing the PgBoss attempt while a tenant is paused. The shared
 * row lock gives this decision a clear order relative to a platform status
 * transition: a worker either sees ACTIVE before the transition, or waits until
 * the tenant is activated again. The PgBoss job remains durable during waits.
 */
export async function waitForTenantActive(
  pool: pg.Pool,
  tenantId: string,
  options: TenantAvailabilityOptions = {}
): Promise<void> {
  if (!tenantId?.trim()) throw new Error('TENANT_JOB_SCOPE_REQUIRED');
  const pollIntervalMs = Math.max(25, Math.min(30_000, options.pollIntervalMs ?? 1_000));
  const wait = options.sleep ?? sleep;

  while (true) {
    const status = await withTenant(pool, tenantId, async client => {
      const result = await client.query(
        'SELECT status FROM tenants WHERE id = $1 FOR SHARE;',
        [tenantId]
      );
      return result.rows[0]?.status ?? null;
    });

    if (status === 'ACTIVE') return;
    if (status === null) throw new TenantJobTenantNotFoundError();
    await wait(pollIntervalMs);
  }
}
