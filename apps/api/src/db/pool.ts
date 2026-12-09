import pg from 'pg';
import { config } from '../config.js';
import { assertInstitutionalRuntimeRole } from './runtime-role.js';

let pool: pg.Pool | null = null;
let poolConnectionString: string | null = null;
let studentInteractionPool: pg.Pool | null = null;
let studentInteractionConnectionString: string | null = null;
const pendingPoolClosures: Promise<void>[] = [];
let isForcedDown = false;

function testTargetIdentity(value: string | undefined, label: string): { url: URL; identity: string } {
  if (!value) throw Object.assign(new Error(`Prueba bloqueada: falta ${label}; no se creó conexión PostgreSQL.`), { code: 'UNSAFE_TEST_DATABASE' });
  let url: URL;
  try { url = new URL(value); }
  catch { throw Object.assign(new Error(`Prueba bloqueada: ${label} no es una URL válida.`), { code: 'UNSAFE_TEST_DATABASE' }); }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(url.port || 5432);
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, '')).toLowerCase();
  const queryKeys = [...url.searchParams.keys()];
  const safeScopedSearchPath = queryKeys.length === 1 && queryKeys[0] === 'options' &&
    url.searchParams.getAll('options').length === 1 &&
    /^-c\s+search_path=test_[a-z0-9_]+,public$/i.test(url.searchParams.get('options') || '');

  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '::1'].includes(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || port === 5432 ||
      !dbName || dbName === 'plataforma_pedagogica' || !/(test|disposable|isolated)/i.test(dbName) ||
      url.hash || (url.search && !safeScopedSearchPath)) {
    throw Object.assign(new Error(`Prueba bloqueada antes de conectar: ${label} no apunta al clúster PostgreSQL local desechable.`), { code: 'UNSAFE_TEST_DATABASE' });
  }

  // Credentials and search_path may vary for least-privilege fixtures; the
  // host, dynamic port, and database must remain the same target.
  return { url, identity: `${url.protocol}//${host}:${port}/${dbName}` };
}

function effectiveConnectionString(): string {
  return process.env.NODE_ENV === 'test'
    ? process.env.DATABASE_URL || config.DATABASE_URL
    : config.DATABASE_URL;
}

function assertTestDatabaseBoundary(connectionString: string): void {
  if (process.env.NODE_ENV !== 'test') return;
  const expected = testTargetIdentity(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL');
  const actual = testTargetIdentity(connectionString, 'DATABASE_URL');
  if (expected.identity !== actual.identity) {
    throw Object.assign(new Error('Prueba bloqueada antes de conectar: DATABASE_URL y TEST_DATABASE_URL señalan clústeres distintos.'), { code: 'UNSAFE_TEST_DATABASE' });
  }
}

export function setDatabaseDownForTesting(down: boolean): void {
  isForcedDown = down;
}

export function getDbPool(): pg.Pool {
  const connectionString = effectiveConnectionString();
  assertTestDatabaseBoundary(connectionString);
  if (isForcedDown) {
    return {
      query: async () => {
        throw new Error('Connection refused: database is down or unreachable');
      },
      end: async () => {}
    } as any;
  }

  if (pool && poolConnectionString !== connectionString) {
    if (process.env.NODE_ENV !== 'test') return pool;
    const stalePool = pool;
    pool = null;
    poolConnectionString = null;
    pendingPoolClosures.push(stalePool.end().catch(error => {
      console.error('[db:pool] No se pudo cerrar el pool de pruebas anterior:', error.message);
    }));
  }
  if (pool) return pool;

  pool = new pg.Pool({
    connectionString,
    max: config.DB_POOL_MAX,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    application_name: 'daniela-api'
  });
  poolConnectionString = connectionString;

  pool.on('error', (err: any) => {
    const code = typeof err.code === 'string' && /^[A-Z0-9_]{1,10}$/.test(err.code) ? err.code : 'POOL_CLIENT_ERROR';
    console.error(JSON.stringify({ event: 'db_idle_client_error', code }));
  });

  return pool;
}

/**
 * A small reserved pool records student-interaction receipts before AI work.
 * It prevents requests holding the main pool while waiting for a second
 * connection from deadlocking the whole pool under concurrent turns.
 */
export function getStudentInteractionPool(sourcePool?: pg.Pool): pg.Pool {
  const source = sourcePool || getDbPool();
  if (process.env.NODE_ENV === 'test' || isForcedDown) return source;
  const sourceConnectionString = source === pool
    ? poolConnectionString
    : (source as unknown as { options?: { connectionString?: string } }).options?.connectionString || null;
  if (!sourceConnectionString) return source;
  if (studentInteractionPool && studentInteractionConnectionString !== sourceConnectionString) {
    const stale = studentInteractionPool;
    studentInteractionPool = null;
    studentInteractionConnectionString = null;
    pendingPoolClosures.push(stale.end().catch(() => {}));
  }
  if (!studentInteractionPool) {
    studentInteractionPool = new pg.Pool({
      connectionString: sourceConnectionString,
      max: config.STUDENT_INTERACTION_POOL_MAX,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
      application_name: 'daniela-student-interaction'
    });
    studentInteractionConnectionString = sourceConnectionString;
    studentInteractionPool.on('error', (err: any) => {
      const code = typeof err.code === 'string' && /^[A-Z0-9_]{1,10}$/.test(err.code) ? err.code : 'POOL_CLIENT_ERROR';
      console.error(JSON.stringify({ event: 'student_interaction_pool_error', code }));
    });
  }
  return studentInteractionPool;
}

/**
 * Verify the effective institutional login before advertising readiness when
 * an explicit application URL is configured. Legacy local DATABASE_URL is
 * intentionally transitional until its service role is provisioned.
 */
export async function assertConfiguredAppRuntimeRole(poolOverride?: pg.Pool): Promise<void> {
  if (!config.APP_DATABASE_URL && config.NODE_ENV !== 'production') return;
  await assertInstitutionalRuntimeRole(poolOverride || getDbPool());
}

export async function closeDbPool(): Promise<void> {
  if (studentInteractionPool) {
    const current = studentInteractionPool;
    studentInteractionPool = null;
    studentInteractionConnectionString = null;
    await current.end();
  }
  if (pool) {
    const current = pool;
    pool = null;
    poolConnectionString = null;
    await current.end();
  }
  if (pendingPoolClosures.length) await Promise.all(pendingPoolClosures.splice(0));
}
