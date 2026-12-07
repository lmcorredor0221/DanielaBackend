import pg from 'pg';
import { config } from '../config.js';
import { assertInstitutionalRuntimeRole } from './runtime-role.js';

let pool: pg.Pool | null = null;
let isForcedDown = false;

function assertTestDatabaseBoundary(): void {
  if (process.env.NODE_ENV !== 'test') return;
  const parse = (value: string | undefined, label: string): {url:URL;identity:string} => {
    if (!value) throw Object.assign(new Error(`Prueba bloqueada: falta ${label}; no se creó conexión PostgreSQL.`), { code: 'UNSAFE_TEST_DATABASE' });
    let url: URL;
    try { url = new URL(value); } catch { throw Object.assign(new Error(`Prueba bloqueada: ${label} no es una URL válida.`), { code: 'UNSAFE_TEST_DATABASE' }); }
    const dbName = decodeURIComponent(url.pathname.replace(/^\//, '')).toLowerCase();
    const queryKeys=[...url.searchParams.keys()];
    const safeScopedSearchPath=queryKeys.length===1&&queryKeys[0]==='options'&&url.searchParams.getAll('options').length===1&&
      /^-c\s+search_path=test_[a-z0-9_]+,public$/i.test(url.searchParams.get('options')||'');
    if (!dbName || dbName === 'plataforma_pedagogica' || url.hash || (url.search && !safeScopedSearchPath) ||
      !/(test|disposable|isolated)/i.test(dbName)) {
      throw Object.assign(new Error(`Prueba bloqueada antes de conectar: ${label} no apunta a una base local desechable.`), { code: 'UNSAFE_TEST_DATABASE' });
    }
    const identityUrl=new URL(url.href);identityUrl.search='';identityUrl.hash='';
    return {url,identity:identityUrl.href};
  };
  const expected = parse(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL');
  const actual = parse(config.DATABASE_URL, 'DATABASE_URL');
  if (expected.identity !== actual.identity) {
    throw Object.assign(new Error('Prueba bloqueada antes de conectar: el pool API no usa exactamente TEST_DATABASE_URL.'), { code: 'UNSAFE_TEST_DATABASE' });
  }
}

export function setDatabaseDownForTesting(down: boolean): void {
  isForcedDown = down;
}

export function getDbPool(): pg.Pool {
  assertTestDatabaseBoundary();
  if (isForcedDown) {
    return {
      query: async () => {
        throw new Error('Connection refused: database is down or unreachable');
      },
      end: async () => {}
    } as any;
  }

  if (pool) return pool;

  pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000
  });

  pool.on('error', (err) => {
    console.error('[db:pool] Error inesperado en cliente inactivo del pool:', err.message);
  });

  return pool;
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
  if (pool) {
    await pool.end();
    pool = null;
  }
}
