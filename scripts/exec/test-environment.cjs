'use strict';
/**
 * scripts/exec/test-environment.cjs
 *
 * Utilidades para garantizar que las pruebas se ejecuten ÚNICAMENTE
 * sobre una base de datos PostgreSQL identificada como desechable,
 * impidiendo cualquier escritura o alteración en la base de datos de trabajo.
 */

const fs = require('node:fs');
const path = require('node:path');
const pg = require('pg');

const ROOT = path.resolve(__dirname, '../..');
const MIGRATIONS_DIR = path.resolve(ROOT, 'db/migrations');

// Nombre prohibido correspondiente a la base de datos de desarrollo/trabajo
const FORBIDDEN_WORKING_DB = 'plataforma_pedagogica';

/**
 * Determina si una URL de conexión corresponde a una base de datos identificada como desechable.
 * Para ser desechable:
 * 1. La URL debe ser válida.
 * 2. El nombre de la BD NO debe ser la BD de trabajo (plataforma_pedagogica).
 * 3. El nombre de la BD debe contener explícitamente 'test', 'disposable' o 'isolated'.
 *    IS_DISPOSABLE_TEST_DB puede seleccionar la URL, pero no convierte un nombre arbitrario en desechable.
 */
function isDisposableDatabase(connectionString) {
  if (!connectionString || typeof connectionString !== 'string') return false;

  try {
    const parsed = new URL(connectionString);
    const dbName = decodeURIComponent((parsed.pathname || '').replace(/^\//, '')).toLowerCase();

    if (!dbName) return false;
    if (dbName === FORBIDDEN_WORKING_DB.toLowerCase()) return false;
    if (parsed.hash) return false;
    const queryKeys = [...parsed.searchParams.keys()];
    if (queryKeys.length && (queryKeys.length !== 1 || queryKeys[0] !== 'options')) return false;
    if (queryKeys.length === 1) {
      const options = parsed.searchParams.getAll('options');
      if (options.length !== 1 || !/^-c\s+search_path=test_[a-z0-9_]+,public$/i.test(options[0] || '')) return false;
    }

    return /(test|disposable|isolated)/i.test(dbName);
  } catch {
    return false;
  }
}

/**
 * Valida de forma estricta que la base de datos sea desechable ANTES de ejecutar SQL.
 * Lanza un error inmediato si no lo es, impidiendo escrituras en la base de datos de trabajo.
 */
function assertDisposableDatabase(connectionString) {
  if (!connectionString) {
    throw new Error(
      'SEGURIDAD DE PRUEBAS: Destino no definido. Se requiere TEST_DATABASE_URL apuntando a una base de datos desechable.'
    );
  }

  if (!isDisposableDatabase(connectionString)) {
    let targetName = 'desconocida';
    try {
      const parsed = new URL(connectionString);
      targetName = (parsed.pathname || '').replace(/^\//, '');
    } catch {}

    throw new Error(
      `SEGURIDAD DE PRUEBAS: Operación bloqueada antes de SQL. ` +
      `La base de datos de destino "${targetName}" no está identificada como desechable. ` +
      `Cero writes permitidos en la base de datos de trabajo (${FORBIDDEN_WORKING_DB}).`
    );
  }
}

/** Strict target guard for test helpers that actually open a SQL connection. */
function assertIsolatedTestTarget(connectionString, expectedUrl = process.env.TEST_DATABASE_URL) {
  if (!expectedUrl || connectionString !== expectedUrl || process.env.DATABASE_URL !== expectedUrl) {
    throw new Error('SEGURIDAD DE PRUEBAS: DATABASE_URL, TEST_DATABASE_URL y el destino SQL deben ser idénticos.');
  }
  assertDisposableDatabase(connectionString);
  let parsed;
  try { parsed = new URL(connectionString); }
  catch { throw new Error('SEGURIDAD DE PRUEBAS: TEST_DATABASE_URL debe ser una URL PostgreSQL válida.'); }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(parsed.port || 5432);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('SEGURIDAD DE PRUEBAS: PostgreSQL debe estar limitado a loopback.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 5432) {
    throw new Error('SEGURIDAD DE PRUEBAS: el puerto PostgreSQL debe ser temporal y distinto de 5432.');
  }
  return connectionString;
}

/**
 * Obtiene la URL de la base de datos de pruebas garantizando que sea desechable.
 * Falla antes de conectar si no está configurada o si intenta usar la BD de trabajo.
 */
function getDisposableTestDbUrl() {
  const url = process.env.TEST_DATABASE_URL ||
    (process.env.IS_DISPOSABLE_TEST_DB === 'true' ? process.env.DATABASE_URL : null);

  return assertIsolatedTestTarget(url);
}

/**
 * Aprovisiona la base de datos de prueba desechable y el rol sin BYPASSRLS
 * a partir de una conexión de administración local.
 */
async function provisionTestDatabase(adminUrl, options = {}) {
  const testDbName = options.dbName || 'plataforma_test_disposable';
  const testRole = options.role || 'app_test_rw';
  const testPassword = options.password || 'test_secret_rw';

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  try {
    if (options.recreate) {
      await adminClient.query(`DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE);`);
    }

    // 1. Crear base de datos de prueba si no existe
    const dbRes = await adminClient.query(
      'SELECT 1 FROM pg_database WHERE datname = $1;',
      [testDbName]
    );

    if (dbRes.rows.length === 0) {
      // No se pueden parametrizar identificadores en CREATE DATABASE
      await adminClient.query(`CREATE DATABASE "${testDbName}";`);
    }

    // 2. Crear rol de prueba sin privilegios y sin BYPASSRLS
    const roleRes = await adminClient.query(
      'SELECT 1 FROM pg_roles WHERE rolname = $1;',
      [testRole]
    );

    if (roleRes.rows.length === 0) {
      await adminClient.query(
        `CREATE ROLE "${testRole}" WITH LOGIN PASSWORD '${testPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;`
      );
    } else {
      // Asegurar que NO tenga BYPASSRLS
      await adminClient.query(`ALTER ROLE "${testRole}" NOBYPASSRLS;`);
    }

    // Conceder privilegios sobre la base de datos de prueba
    await adminClient.query(`GRANT ALL PRIVILEGES ON DATABASE "${testDbName}" TO "${testRole}";`);

    // Construir URL resultante de prueba
    const adminParsed = new URL(adminUrl);
    adminParsed.pathname = `/${testDbName}`;
    const disposableUrl = adminParsed.toString();

    // URL usando el rol de aplicación sin BYPASSRLS
    const appParsed = new URL(adminUrl);
    appParsed.username = testRole;
    appParsed.password = testPassword;
    appParsed.pathname = `/${testDbName}`;
    const disposableAppUrl = appParsed.toString();

    return {
      disposableUrl,
      disposableAppUrl,
      testDbName,
      testRole
    };
  } finally {
    await adminClient.end();
  }
}

/**
 * Ejecuta todas las migraciones SQL mediante el runner oficial migrate-db.cjs
 * registrando en schema_migrations con checksums e idempotencia.
 */
async function applyMigrations(testUrl) {
  assertIsolatedTestTarget(testUrl);
  const { runMigrations } = require('../migrate-db.cjs');
  const res = await runMigrations(testUrl);
  return { applied: res.appliedCount, totalFiles: res.totalFiles };
}

/** Shared legacy API fixture; invoked only by the disposable test runner. */
async function seedBaselineTestTenant(testUrl) {
  assertIsolatedTestTarget(testUrl);
  const client = new pg.Client({ connectionString: testUrl });
  await client.connect();
  try {
    const now = Date.now();
    await client.query(`
      INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES('inst_andina','inst-andina','Institución Andina de prueba','andina.test','ACTIVE',$1,$1)
      ON CONFLICT(id) DO NOTHING
    `, [now]);
  } finally {
    await client.end();
  }
}

module.exports = {
  FORBIDDEN_WORKING_DB,
  isDisposableDatabase,
  assertDisposableDatabase,
  assertIsolatedTestTarget,
  getDisposableTestDbUrl,
  provisionTestDatabase,
  applyMigrations,
  seedBaselineTestTenant
};
