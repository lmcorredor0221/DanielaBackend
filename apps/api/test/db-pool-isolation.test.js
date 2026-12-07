import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';

test('API pool follows the active test schema, rotates safely, and rejects the persistent PostgreSQL port', async () => {
  const envKeys = ['NODE_ENV', 'DATABASE_URL', 'APP_DATABASE_URL', 'TEST_DATABASE_URL'];
  const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  let poolModule;

  try {
    await withTestDb(async (_fixturePool, { schemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.NODE_ENV = 'test';
      process.env.TEST_DATABASE_URL = testUrl;
      process.env.DATABASE_URL = scopedUrl.href;
      // A stale app alias must not override the schema-scoped test URL.
      process.env.APP_DATABASE_URL = testUrl;
      poolModule = await import('../src/db/pool.ts');

      let pool = poolModule.getDbPool();
      assert.equal((await pool.query('SELECT current_schema() AS schema')).rows[0].schema, schemaName);

      const blocked = new URL(testUrl);
      blocked.port = '5432';
      process.env.DATABASE_URL = blocked.href;
      assert.throws(() => poolModule.getDbPool(), error => error?.code === 'UNSAFE_TEST_DATABASE');

      process.env.DATABASE_URL = testUrl;
      pool = poolModule.getDbPool();
      assert.equal((await pool.query('SELECT current_schema() AS schema')).rows[0].schema, 'public',
        'the cached pool must be recreated when the schema-scoped URL changes');
    });
  } finally {
    await poolModule?.closeDbPool();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
