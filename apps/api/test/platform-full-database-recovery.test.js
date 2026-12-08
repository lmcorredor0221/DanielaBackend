import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bootstrapPlatformAdmin } = require('../dist/security/platform-bootstrap.service.js');
const EXPECTED_DATABASE = 'plataforma_test_disposable';
const PLATFORM_SCHEMA = 'platform_control';

function getLocalTool(tool) {
  const extension = process.platform === 'win32' ? '.exe' : '';
  const configuredPath = process.env.BASELINE_PG_BIN && path.join(process.env.BASELINE_PG_BIN, `${tool}${extension}`);
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  const windowsPath = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '18', 'bin', `${tool}.exe`);
  if (process.platform === 'win32' && fs.existsSync(windowsPath)) return windowsPath;
  return tool;
}

function pgToolEnv(parsedUrl) {
  return {
    ...process.env,
    PGHOST: parsedUrl.hostname,
    PGPORT: parsedUrl.port || '5432',
    PGUSER: decodeURIComponent(parsedUrl.username),
    PGPASSWORD: decodeURIComponent(parsedUrl.password),
    PGSSLMODE: parsedUrl.searchParams.get('sslmode') || 'prefer'
  };
}

test('AP-07-04 backup y restore PostgreSQL integral recuperan el plano platform_control en un destino desechable', {
  timeout: 240_000
}, async () => {
  const sourceUrl = process.env.TEST_DATABASE_URL;
  assert.ok(sourceUrl, 'TEST_DATABASE_URL es obligatoria; no hay fallback a DATABASE_URL');
  const parsed = new URL(sourceUrl);
  const sourceDb = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  assert.equal(sourceDb, EXPECTED_DATABASE, 'el test solo admite la base explícitamente desechable');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname), 'el test solo admite PostgreSQL local');

  const suffix = crypto.randomBytes(5).toString('hex');
  const targetDb = `plataforma_test_disposable_ap07_restore_${suffix}`;
  const username = `ap07_restore_${suffix}`;
  const password = `local-only-${crypto.randomBytes(24).toString('hex')}`;
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'daniela-ap07-04-'));
  const archivePath = path.join(tempDir, 'platform-full.dump');
  const source = new pg.Client({ connectionString: sourceUrl });
  let targetCreated = false;
  let principalId;
  let sourceConnected = false;

  try {
    await source.connect();
    sourceConnected = true;
    const permissions = await source.query(
      `SELECT r.rolcreatedb, r.rolsuper,
              EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS control_schema_exists,
              EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='tenants') AS tenants_exists
       FROM pg_roles r WHERE r.rolname = current_user`, [PLATFORM_SCHEMA]
    );
    assert.equal(permissions.rows[0]?.control_schema_exists, true, 'se aplicó la migración de control en el fixture');
    assert.equal(permissions.rows[0]?.tenants_exists, true, 'el esquema académico está presente en la base integral');
    assert.equal(permissions.rows[0]?.rolcreatedb, true, 'la credencial local de prueba debe crear su destino efímero');
    assert.equal(permissions.rows[0]?.rolsuper, true, 'el test de dump/restore integral requiere rol de prueba privilegiado, solo en la DB desechable');

    const dbNameCollision = await source.query('SELECT 1 FROM pg_database WHERE datname=$1', [targetDb]);
    assert.equal(dbNameCollision.rowCount, 0, 'el destino aleatorio no debe existir previamente');
    const tenantCount = Number((await source.query('SELECT count(*)::int AS count FROM public.tenants')).rows[0].count);
    const migrationCount = Number((await source.query('SELECT count(*)::int AS count FROM public.schema_migrations')).rows[0].count);

    const pool = new pg.Pool({ connectionString: sourceUrl, max: 1, application_name: 'ap07_full_restore_fixture' });
    try {
      const created = await bootstrapPlatformAdmin(pool, PLATFORM_SCHEMA, { action: 'create', username, password });
      principalId = created.principalId;
      assert.equal(created.status, 'CREATED');
    } finally {
      await pool.end();
    }

    const env = pgToolEnv(parsed);
    execFileSync(getLocalTool('pg_dump'), [
      '--format=custom', '--file', archivePath, '--dbname', sourceDb, '--host', parsed.hostname,
      '--port', parsed.port || '5432', '--username', decodeURIComponent(parsed.username)
    ], { env, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ok((await fs.promises.stat(archivePath)).size > 0, 'pg_dump produjo el archivo integral');

    await source.query(`CREATE DATABASE "${targetDb}" TEMPLATE template0`);
    targetCreated = true;
    execFileSync(getLocalTool('pg_restore'), [
      '--exit-on-error', '--dbname', targetDb, '--host', parsed.hostname, '--port', parsed.port || '5432',
      '--username', decodeURIComponent(parsed.username), archivePath
    ], { env, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] });

    const targetUrl = new URL(sourceUrl);
    targetUrl.pathname = `/${targetDb}`;
    const restored = new pg.Client({ connectionString: targetUrl.toString() });
    await restored.connect();
    try {
      const admin = await restored.query(
        `SELECT p.id,p.username,i.provider_type,i.password_hash
         FROM ${PLATFORM_SCHEMA}.principals p
         JOIN ${PLATFORM_SCHEMA}.identities i ON i.principal_id=p.id AND i.provider_type='LOCAL'
         WHERE lower(p.username)=lower($1)`, [username]
      );
      assert.equal(admin.rowCount, 1, 'se restauró la identidad global sintética');
      assert.equal(admin.rows[0].id, principalId);
      assert.match(admin.rows[0].password_hash, /^\$argon2id\$/, 'solo se restaura un hash Argon2id, nunca la contraseña');
      assert.notEqual(admin.rows[0].password_hash, password);
      const audit = await restored.query(
        `SELECT count(*)::int AS count FROM ${PLATFORM_SCHEMA}.audit_events WHERE entity='platform_auth' AND entity_id=$1`, [principalId]
      );
      assert.ok(audit.rows[0].count > 0, 'se restauró la traza de auditoría del bootstrap');
      const restoredTenantCount = Number((await restored.query('SELECT count(*)::int AS count FROM public.tenants')).rows[0].count);
      const restoredMigrationCount = Number((await restored.query('SELECT count(*)::int AS count FROM public.schema_migrations')).rows[0].count);
      assert.equal(restoredTenantCount, tenantCount, 'se conserva el catálogo institucional del origen');
      assert.equal(restoredMigrationCount, migrationCount, 'se conserva el ledger de migraciones');
      const access = await restored.query(
        `SELECT has_schema_privilege('platform_rw',$1,'USAGE') AS schema_usage,
                has_function_privilege('platform_rw',$2,'EXECUTE') AS catalog_execute,
                has_table_privilege('platform_rw',$3,'SELECT') AS principal_select`,
        [PLATFORM_SCHEMA,
          `${PLATFORM_SCHEMA}.platform_tenant_catalog(text,text,text,integer,integer)`,
          `${PLATFORM_SCHEMA}.principals`]
      );
      assert.equal(access.rows[0].schema_usage, true, 'la restauración conserva el acceso de lectura del rol runtime');
      assert.equal(access.rows[0].catalog_execute, true, 'la restauración conserva los grants limitados a las capacidades de consola');
      assert.equal(access.rows[0].principal_select, false, 'la restauración conserva la prohibición de lectura directa de identidades');
    } finally {
      await restored.end();
    }
  } finally {
    if (sourceConnected) {
      if (principalId) {
        await source.query(`DELETE FROM ${PLATFORM_SCHEMA}.audit_events WHERE entity='platform_auth' AND entity_id=$1`, [principalId]).catch(() => {});
        await source.query(`DELETE FROM ${PLATFORM_SCHEMA}.operations WHERE actor_id=$1`, [principalId]).catch(() => {});
        await source.query(`DELETE FROM ${PLATFORM_SCHEMA}.sessions WHERE principal_id=$1`, [principalId]).catch(() => {});
        await source.query(`DELETE FROM ${PLATFORM_SCHEMA}.identities WHERE principal_id=$1`, [principalId]).catch(() => {});
        await source.query(`DELETE FROM ${PLATFORM_SCHEMA}.principals WHERE id=$1`, [principalId]).catch(() => {});
      }
      if (targetCreated) {
        await source.query(`DROP DATABASE IF EXISTS "${targetDb}" WITH (FORCE)`).catch(() => {});
      }
      await source.end().catch(() => {});
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
});
