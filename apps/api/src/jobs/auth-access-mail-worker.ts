import crypto from 'node:crypto';
import pg from 'pg';
import { AuthEmailDeliveryService } from '../application/auth/auth-email-delivery.service.js';
import { AuthMailTransport } from '../application/auth/auth-mail-transport.js';
import { AuthAccessRetentionService } from '../application/auth/auth-access-retention.service.js';
import { loadAuthEmailDeliveryWorkerConfig, type AuthMailTransportConfig } from '../config/auth-access-config.js';
import type { MailPort } from '../application/notifications/mail-adapter.js';

type ConfiguredAuthMailTransport = Extract<AuthMailTransportConfig, { status: 'configured' }>;
export interface AuthMailTransportRuntime extends MailPort {
  verifyTransport(): Promise<{ ready: boolean }>;
}

export interface AuthAccessMailWorkerRuntime {
  processBatch(): Promise<number>;
  stop(): Promise<void>;
}

export interface AuthAccessMailWorkerOptions {
  pool?: pg.Pool;
  pollIntervalMs?: number;
  batchSize?: number;
  leaseMs?: number;
  env?: Record<string, string | undefined>;
  log?: (event: string) => void;
  now?: () => number;
  transportFactory?: (config: ConfiguredAuthMailTransport) => AuthMailTransportRuntime;
}

/** The DB appends '_' and up to 32 delivery-id characters to this prefix. */
export function createAuthMailLeaseSeed(): string {
  const seed = `auth_${crypto.randomBytes(12).toString('hex')}`;
  if (seed.length + 1 + 32 > 64) throw new Error('AUTH_MAIL_WORKER_LEASE_ID_INVALID');
  return seed;
}

function validBoundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < minimum || selected > maximum) {
    throw new Error('AUTH_MAIL_WORKER_LIMIT_INVALID');
  }
  return selected;
}

/** Rejects broad, inherited, or unexpected database identities before SET ROLE. */
export async function setAuthMailExecutorRole(client: Pick<pg.PoolClient, 'query'>): Promise<string> {
  const identity = await client.query<{
    session_user: string; can_login: boolean; is_superuser: boolean; bypass_rls: boolean;
    can_create_db: boolean; can_create_role: boolean; inherits: boolean; member: boolean; direct_roles: string[];
  }>(`SELECT session_user, r.rolcanlogin AS can_login, r.rolsuper AS is_superuser,
      r.rolbypassrls AS bypass_rls, r.rolcreatedb AS can_create_db, r.rolcreaterole AS can_create_role,
      r.rolinherit AS inherits, pg_has_role(session_user,'auth_mail_executor','MEMBER') AS member,
      ARRAY(SELECT granted.rolname::text FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid
        WHERE m.member=r.oid ORDER BY granted.rolname) AS direct_roles
    FROM pg_roles r WHERE r.rolname=session_user`);
  const role = identity.rows[0];
  if (!role || role.session_user !== 'auth_mail_executor_login' || !role.can_login || role.is_superuser ||
      role.bypass_rls || role.can_create_db || role.can_create_role || role.inherits || !role.member ||
      role.direct_roles.length !== 1 || role.direct_roles[0] !== 'auth_mail_executor') {
    throw new Error('AUTH_MAIL_WORKER_DATABASE_ROLE_INVALID');
  }
  await client.query('SET ROLE auth_mail_executor');
  const effective = await client.query<{ current_user: string; app_schema: string | null }>(
    'SELECT current_user,current_schema() AS app_schema'
  );
  if (effective.rows[0]?.current_user !== 'auth_mail_executor') throw new Error('AUTH_MAIL_WORKER_SET_ROLE_FAILED');
  const appSchema = effective.rows[0]?.app_schema;
  if (!appSchema || !/^[a-z_][a-z0-9_]{0,62}$/.test(appSchema) || `${appSchema}_auth_access`.length > 63) {
    throw new Error('AUTH_MAIL_WORKER_SCHEMA_UNAVAILABLE');
  }
  return appSchema;
}

/**
 * Dedicated worker for pre-tenant authentication mail. It claims in a short
 * database operation, releases SQL locks before SMTP, then reconciles by lease
 * token. UNKNOWN outcomes are persisted and never automatically retried.
 */
export async function startAuthAccessMailWorker(options: AuthAccessMailWorkerOptions = {}): Promise<AuthAccessMailWorkerRuntime> {
  const env = options.env ?? process.env;
  const config = loadAuthEmailDeliveryWorkerConfig(env);
  if (!config.enabled || !config.databaseUrl ||
      (config.sendEnabled && (config.mail.status !== 'configured' || !config.activeKeyId))) {
    throw new Error('AUTH_MAIL_WORKER_NOT_CONFIGURED');
  }
  const pool = options.pool ?? new pg.Pool({ connectionString: config.databaseUrl, max: 3, connectionTimeoutMillis: 4000,
    idleTimeoutMillis: 10000, statement_timeout: 10000, application_name: 'daniela-auth-mail-worker' });
  const pollIntervalMs = validBoundedInteger(options.pollIntervalMs, 2000, 250, 30000);
  const batchSize = validBoundedInteger(options.batchSize, 20, 1, 100);
  const leaseMs = validBoundedInteger(options.leaseMs, 30000, 1000, 120000);
  const log = options.log ?? (() => {});
  const transport = config.sendEnabled && config.mail.status === 'configured'
    ? (options.transportFactory?.(config.mail) ?? new AuthMailTransport(config.mail))
    : null;
  const service = new AuthEmailDeliveryService(config.activeKeyId
    ? { activeKeyId: config.activeKeyId, keys: config.keyring }
    : null);
  const retention = new AuthAccessRetentionService(service, options.now);
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<number> | null = null;

  const executeAsWorker = async <T>(fn: (client: pg.PoolClient, appSchema: string) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      const appSchema = await setAuthMailExecutorRole(client);
      return await fn(client, appSchema);
    } finally {
      client.release();
    }
  };

  // SMTP is touched only in explicit send mode. Retention-only startup checks its DB capability only.
  try {
    if (transport) {
      const ready = await transport.verifyTransport();
      if (!ready.ready) throw new Error('AUTH_MAIL_WORKER_TRANSPORT_NOT_READY');
    }
    await executeAsWorker(async client => { await client.query('SELECT 1'); });
  } catch (error) {
    if (!options.pool) await pool.end().catch(() => {});
    throw error instanceof Error && error.message.startsWith('AUTH_MAIL_WORKER_')
      ? error
      : new Error('AUTH_MAIL_WORKER_STARTUP_FAILED');
  }

  const processBatch = async (): Promise<number> => {
    if (stopped) return 0;
    if (running) return running;
    running = (async () => {
      let deliveriesCount = 0;
      if (config.sendEnabled && transport && config.mail.status === 'configured') {
        const leaseSeed = createAuthMailLeaseSeed();
        const deliveries = await executeAsWorker((client, appSchema) => service.claimBatch(client, {
          now: (options.now ?? Date.now)(), batchSize, leaseId: leaseSeed, leaseMs
        }, appSchema));
        deliveriesCount = deliveries.length;
        for (const delivery of deliveries) {
          const result = await service.deliver(delivery, transport, config.mail.from, (options.now ?? Date.now)());
          await executeAsWorker((client, appSchema) => service.reconcile(client, delivery, result, (options.now ?? Date.now)(), appSchema));
        }
      }
      const retentionResult = await executeAsWorker((client, appSchema) => retention.purgeExpiredBatch(client, appSchema, Math.min(batchSize, 100)));
      if (retentionResult.status !== 'OK') throw new Error('AUTH_ACCESS_RETENTION_PARTIAL');
      return deliveriesCount;
    })().finally(() => { running = null; });
    return running;
  };

  const tick = () => {
    void processBatch().catch(() => log('auth_mail_worker_batch_failed'));
  };
  timer = setInterval(tick, pollIntervalMs);
  timer.unref?.();
  log(config.sendEnabled ? 'auth_mail_worker_ready' : 'auth_access_retention_worker_ready');

  return {
    processBatch,
    stop: async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (running) await running.catch(() => {});
      if (!options.pool) await pool.end();
      log('auth_mail_worker_stopped');
    }
  };
}
