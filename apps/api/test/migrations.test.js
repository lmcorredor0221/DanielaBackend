import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertDisposableDatabase, withTestDb } from './helpers/db.js';

const require = createRequire(import.meta.url);
const { runMigrations, calculateChecksum, isApprovedChecksumTransition } = require('../../../scripts/migrate-db.cjs');
const TEST_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));

function assertExactLocalTarget() {
  const url = new URL(TEST_URL);
  assert.equal(url.protocol, 'postgres:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(url.port && url.port !== '5432', 'El arnés debe asignar un puerto PostgreSQL temporal.');
  assert.equal(url.pathname, '/plataforma_test_disposable');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  assertDisposableDatabase(TEST_URL);
}

function scopedUrl(connectionString, schemaName) {
  assert.match(schemaName, /^test_\d+_[a-f0-9]+$/);
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schemaName},public`);
  return url.toString();
}

test('TT12-L3 checksums are stable across LF/CRLF while still detecting SQL changes', () => {
  const sql='CREATE TABLE checksum_probe (id integer PRIMARY KEY);\n-- stable content\n';
  assert.equal(calculateChecksum(sql),calculateChecksum(sql.replace(/\n/g,'\r\n')));
  assert.notEqual(calculateChecksum(sql),calculateChecksum(sql.replace('stable content','changed content')));
});

test('only the reviewed 0133 historical checksum transition is accepted', () => {
  assert.equal(isApprovedChecksumTransition(
    '0133_mt_institutional_outbox_dispatch',
    'a2af4d8260aebbd3cbc180228d40eae009d3cf707be38c48e1358ff542f110c7',
    'abf36f36ea12a54d03accdab4411aacf481aba978408ed363d4474e2ca4ae196'
  ), true);
  assert.equal(isApprovedChecksumTransition(
    '0133_mt_institutional_outbox_dispatch',
    'a2af4d8260aebbd3cbc180228d40eae009d3cf707be38c48e1358ff542f110c7',
    'changed'
  ), false);
  assert.equal(isApprovedChecksumTransition('0132_other_migration', 'old', 'new'), false);
});

async function assertSchemaRemoved(schemaName) {
  const client = new pg.Client({ connectionString: TEST_URL, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const result = await client.query('SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS exists', [schemaName]);
    assert.equal(result.rows[0].exists, false, `temporary schema ${schemaName} must be removed`);
  } finally {
    await client.end();
  }
}

async function publicRelations(pool) {
  return (await pool.query(`
    SELECT c.relname, c.relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','S','v','m','f')
    ORDER BY c.relname, c.relkind
  `)).rows;
}

test('TT12-L3 installs 0001→current through the real runner inside a disposable schema and reruns idempotently', { timeout: 180000 }, async () => {
  assertExactLocalTarget();
  const files = (await readdir(MIGRATIONS_DIR)).filter(name => name.endsWith('.sql')).sort();
  assert.ok(files.length > 0);

  const fixture = await withTestDb(async (pool, { schemaName, testUrl }) => {
    const beforePublic = await publicRelations(pool);
    const migrationUrl = scopedUrl(testUrl, schemaName);

    const first = await runMigrations(migrationUrl);
    assert.equal(first.totalFiles, files.length);
    assert.equal(first.appliedCount, files.length, 'a fresh schema must apply every checked-in migration once');

    const applied = (await pool.query('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
    assert.deepEqual(applied.map(row => row.version), files.map(name => name.replace(/\.sql$/, '')));
    for (let index = 0; index < files.length; index += 1) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, files[index]), 'utf8');
      assert.equal(applied[index].checksum, calculateChecksum(sql), `${files[index]} ledger checksum`);
    }

    const expectedTables = [
      'tenants', 'schema_migrations', 'workshops', 'workshop_versions',
      'workshop_item_results', 'evaluation_review_events', 'ai_calls'
    ];
    const present = (await pool.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) ORDER BY c.relname`,
      [schemaName, expectedTables]
    )).rows.map(row => row.relname);
    assert.deepEqual(present, [...expectedTables].sort(), 'fresh install tables belong to the temporary schema');
    const usageColumns = (await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema=$1 AND ((table_name='ai_calls' AND column_name=ANY($2::text[]))
       OR (table_name='authoring_operations' AND column_name=ANY($3::text[])))
       ORDER BY table_name, column_name`,
      [schemaName, ['request_id', 'correlation_id', 'workflow_id', 'usage_stage', 'usage_source', 'call_status'], ['usage_status', 'usage_source']]
    )).rows;
    assert.equal(usageColumns.length, 8, '0022 attribution columns are installed on existing tables');
    assert.deepEqual(await publicRelations(pool), beforePublic, 'migration runner must not create relations in public');

    const second = await runMigrations(migrationUrl);
    assert.equal(second.totalFiles, files.length);
    assert.equal(second.appliedCount, 0, 'a repeat install must apply no migration twice');
    return schemaName;
  }, { testUrl: TEST_URL, migrate: false });

  assert.equal(fixture.skipped, false);
  await assertSchemaRemoved(fixture.schemaName);
});

test('TT12-L3 runner rejects checksum drift and rolls back an injected failing migration', { timeout: 60000 }, async () => {
  assertExactLocalTarget();
  let migrationsDir;
  try {
    const fixture = await withTestDb(async (pool, { schemaName, testUrl }) => {
      migrationsDir = await mkdtemp(path.join(os.tmpdir(), 'tt12-migration-fixture-'));
      const tempRoot = await realpath(os.tmpdir());
      const realFixture = await realpath(migrationsDir);
      const relative = path.relative(tempRoot, realFixture);
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'temporary migrations stay under OS temp root');

      const migrationUrl = scopedUrl(testUrl, schemaName);
      const initial = 'CREATE TABLE tt12_runner_probe (id integer PRIMARY KEY);';
      const changed = 'CREATE TABLE tt12_runner_probe (id integer PRIMARY KEY, note text);';
      await writeFile(path.join(migrationsDir, '0001_probe.sql'), initial, 'utf8');

      const first = await runMigrations(migrationUrl, { migrationsDir });
      assert.equal(first.appliedCount, 1);
      assert.equal((await pool.query("SELECT to_regclass($1) AS relation", [`${schemaName}.tt12_runner_probe`])).rows[0].relation, 'tt12_runner_probe');

      await writeFile(path.join(migrationsDir, '0001_probe.sql'), changed, 'utf8');
      await assert.rejects(runMigrations(migrationUrl, { migrationsDir }), /DISCREPANCIA DE CHECKSUM/);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM schema_migrations')).rows[0].count, 1);

      await writeFile(path.join(migrationsDir, '0001_probe.sql'), initial, 'utf8');
      await writeFile(path.join(migrationsDir, '0002_failure.sql'), 'CREATE TABLE tt12_rollback_probe (id integer); SELECT 1 / 0;', 'utf8');
      await assert.rejects(runMigrations(migrationUrl, { migrationsDir }), /Falló la migración 0002_failure\.sql/);

      const rollbackTable = await pool.query("SELECT to_regclass($1) AS relation", [`${schemaName}.tt12_rollback_probe`]);
      assert.equal(rollbackTable.rows[0].relation, null, 'DDL from a failed migration must roll back');
      const ledger = (await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows;
      assert.deepEqual(ledger, [{ version: '0001_probe' }], 'failed migration must not be recorded as applied');
      return schemaName;
    }, { testUrl: TEST_URL, migrate: false });

    assert.equal(fixture.skipped, false);
    await assertSchemaRemoved(fixture.schemaName);
  } finally {
    if (migrationsDir) {
      const tempRoot = await realpath(os.tmpdir());
      const realFixture = await realpath(migrationsDir);
      const relative = path.relative(tempRoot, realFixture);
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'cleanup path stays under OS temp root');
      await rm(realFixture, { recursive: true, force: true });
      await assert.rejects(access(realFixture), { code: 'ENOENT' }, 'temporary migration fixture must be removed');
    }
  }
});
