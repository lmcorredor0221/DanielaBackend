import type pg from 'pg';
import {
  AuthEmailDeliveryService,
  type AuthEmailDeliveryCleanupDiagnostics
} from './auth-email-delivery.service.js';

export interface AuthAccessRetentionDiagnostics {
  status: 'OK' | 'PARTIAL';
  flows: AuthEmailDeliveryCleanupDiagnostics;
  payloads: AuthEmailDeliveryCleanupDiagnostics;
  attempts: AuthEmailDeliveryCleanupDiagnostics;
}

function quoteAuthSchema(appSchema: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(appSchema) || `${appSchema}_auth_access`.length > 63) {
    throw new Error('AUTH_ACCESS_RETENTION_SCHEMA_UNAVAILABLE');
  }
  return `"${`${appSchema}_auth_access`.replace(/"/g, '""')}"`;
}

/** Coordinates the PA10a/PA10b cleanup capabilities and PA12 attempt-bucket purge. */
export class AuthAccessRetentionService {
  constructor(
    private readonly delivery: AuthEmailDeliveryService,
    private readonly clock: () => number = Date.now
  ) {}

  async purgeExpiredBatch(client: pg.PoolClient, appSchema: string, batchSize = 100): Promise<AuthAccessRetentionDiagnostics> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
      throw new Error('AUTH_ACCESS_RETENTION_BATCH_INVALID');
    }
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('AUTH_ACCESS_RETENTION_CLOCK_INVALID');
    const auth = quoteAuthSchema(appSchema);

    const email = await this.delivery.expire(client, now, batchSize, appSchema);
    const attempts = await client.query<{ result: unknown }>(
      `SELECT ${auth}.purge_expired_auth_access_attempts($1,$2) AS result`, [now, batchSize]
    );
    const result: AuthAccessRetentionDiagnostics = {
      status: 'OK',
      flows: AuthEmailDeliveryService.redactedDiagnostics(email.flows),
      payloads: AuthEmailDeliveryService.redactedDiagnostics(email.payloads),
      attempts: AuthEmailDeliveryService.redactedDiagnostics(attempts.rows[0]?.result)
    };
    if ([result.flows, result.payloads, result.attempts].some(item => item.status !== 'OK')) result.status = 'PARTIAL';
    return result;
  }
}
