import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';

test('authoring_operations RLS policy is installed in the current schema, even when public has a homonym', async () => {
  await withTestDb(async (pool, { schemaName }) => {
    const policy = await pool.query(
      `SELECT policyname, schemaname, tablename
       FROM pg_policies
       WHERE schemaname = $1 AND tablename = 'authoring_operations' AND policyname = 'tenant_isolation'`,
      [schemaName]
    );
    assert.equal(policy.rowCount, 1, `expected tenant_isolation in ${schemaName}`);

    const table = await pool.query(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = 'authoring_operations'`,
      [schemaName]
    );
    assert.equal(table.rowCount, 1);
    assert.equal(table.rows[0].relrowsecurity, true);
    assert.equal(table.rows[0].relforcerowsecurity, true);
  }, { migrate: true });
});
