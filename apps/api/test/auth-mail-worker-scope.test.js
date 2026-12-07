import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { createAuthMailLeaseSeed, setAuthMailExecutorRole } from '../dist/jobs/auth-access-mail-worker.js';

test('PA10b-T02: sólo el principal dedicado puede asumir la capability de correo', async () => {
  const calls = [];
  const rejectedClient = { async query(sql) {
    calls.push(sql);
    if (sql.startsWith('SELECT session_user')) return { rows: [{ session_user: 'app_login', app_schema: 'public', can_login: true,
      is_superuser: false, bypass_rls: false, can_create_db: false, can_create_role: false, inherits: false,
      member: false, direct_roles: ['app_rw'] }] };
    throw new Error(`Unexpected query ${sql}`);
  } };
  await assert.rejects(setAuthMailExecutorRole(rejectedClient), /AUTH_MAIL_WORKER_DATABASE_ROLE_INVALID/);
  assert.equal(calls.some(sql => sql === 'SET ROLE auth_mail_executor'), false);

  await withTestDb(async (ownerPool, { schemaName, testUrl }) => {
    const authSchema = `"${schemaName}_auth_access"`;
    const appSchemaAccess = await ownerPool.query(`SELECT
      has_schema_privilege('auth_mail_executor',$1,'USAGE') AS namespace_usage,
      has_table_privilege('auth_mail_executor',$2,'SELECT') AS can_read_users,
      has_table_privilege('auth_mail_executor',$2,'INSERT') AS can_insert_users,
      has_table_privilege('auth_mail_executor',$2,'UPDATE') AS can_update_users,
      has_table_privilege('auth_mail_executor',$2,'DELETE') AS can_delete_users`,
    [schemaName, `"${schemaName}".users`]);
    assert.deepEqual(appSchemaAccess.rows[0], {
      namespace_usage: true, can_read_users: false, can_insert_users: false, can_update_users: false, can_delete_users: false
    }, 'the worker needs namespace lookup only; it must not access application tables');
    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      await assert.rejects(pool.query(`SELECT * FROM ${authSchema}.claim_auth_email_delivery(1,1,'lease_fixture_1234',1000)`),
        /permission denied|permiso denegado/i, 'app_rw cannot claim mail deliveries');
    });

    const worker = await ownerPool.connect();
    try {
      await worker.query('BEGIN');
      await worker.query('SET LOCAL ROLE auth_mail_executor');
      let index = 0;
      for (const query of [
        `SELECT * FROM ${authSchema}.email_flows`,
        `SELECT * FROM ${authSchema}.email_deliveries`,
        'SELECT id,email FROM users',
        'SELECT * FROM auth_sessions',
        'SELECT * FROM tenant_ai_configs'
      ]) {
        const savepoint = `permission_check_${index++}`;
        await worker.query(`SAVEPOINT ${savepoint}`);
        await assert.rejects(worker.query(query), /permission denied|permiso denegado|relation .* does not exist/i,
          `auth mail capability must not read ${query}`);
        await worker.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await worker.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
      await worker.query('ROLLBACK');
    } finally { worker.release(); }
  });
});

test('PA13-T05: el worker interpreta la membresía PostgreSQL como text[] y sólo acepta el principal esperado', async () => {
  const leaseSeed = createAuthMailLeaseSeed();
  assert.match(leaseSeed, /^auth_[a-f0-9]{24}$/);
  assert.ok(leaseSeed.length + 1 + 32 <= 64, 'el prefijo y sufijo máximo caben en varchar(64)');

  const calls = [];
  const validClient = { async query(sql) {
    calls.push(sql);
    if (sql.startsWith('SELECT session_user')) {
      assert.match(sql, /granted\.rolname::text/, 'name[] debe convertirse a text[] para node-postgres');
      assert.doesNotMatch(sql, /current_schema\(\)/, 'el schema no se resuelve antes de SET ROLE');
      return { rows: [{ session_user: 'auth_mail_executor_login', can_login: true,
        is_superuser: false, bypass_rls: false, can_create_db: false, can_create_role: false, inherits: false,
        member: true, direct_roles: ['auth_mail_executor'] }] };
    }
    if (sql === 'SET ROLE auth_mail_executor') return { rows: [] };
    if (sql === 'SELECT current_user,current_schema() AS app_schema') {
      return { rows: [{ current_user: 'auth_mail_executor', app_schema: 'test_scope' }] };
    }
    throw new Error(`Unexpected query ${sql}`);
  } };

  assert.equal(await setAuthMailExecutorRole(validClient), 'test_scope');
  assert.equal(calls.indexOf('SET ROLE auth_mail_executor') < calls.indexOf('SELECT current_user,current_schema() AS app_schema'), true);

  const unexpectedClient = { async query(sql) {
    if (sql.startsWith('SELECT session_user')) return { rows: [{ session_user: 'auth_mail_executor_login', can_login: true,
      is_superuser: false, bypass_rls: false, can_create_db: false, can_create_role: false, inherits: false,
      member: true, direct_roles: ['auth_mail_executor', 'app_rw'] }] };
    throw new Error(`Unexpected query ${sql}`);
  } };
  await assert.rejects(setAuthMailExecutorRole(unexpectedClient), /AUTH_MAIL_WORKER_DATABASE_ROLE_INVALID/);
});
