import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { config } from '../dist/config.js';
import { getBoss, stopBoss } from '../dist/jobs/boss.js';
import { assertDisposableDatabase } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

test('AP-10-02c - PgBoss opera en esquema propio con rol no privilegiado', { timeout: 60000 }, async () => {
  const databaseUrl = config.DATABASE_URL;
  assertDisposableDatabase(databaseUrl);
  const suffix = crypto.randomBytes(6).toString('hex');
  const role = `ap10_boss_${suffix}`;
  const schema = `ap10_broker_${suffix}`;
  const password = crypto.randomBytes(24).toString('hex');
  const roleUrl = new URL(databaseUrl);
  roleUrl.username = role;
  roleUrl.password = password;
  roleUrl.search = '';
  roleUrl.hash = '';
  const root = new pg.Client({ connectionString: databaseUrl });
  let rootConnected = false;
  const original = {
    url: config.PG_BOSS_DATABASE_URL,
    schema: config.PG_BOSS_SCHEMA,
    createSchema: config.PG_BOSS_CREATE_SCHEMA
  };
  let schemaCreated = false;

  try {
    await root.connect();
    rootConnected = true;
    await root.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
    await root.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
    schemaCreated = true;
    config.PG_BOSS_DATABASE_URL = roleUrl.href;
    config.PG_BOSS_SCHEMA = schema;
    config.PG_BOSS_CREATE_SCHEMA = false;

    const broker = getBoss();
    await broker.start();
    const queue = `ap10_queue_${suffix}`;
    await broker.createQueue(queue);
    const jobId = await broker.send(queue, { marker: suffix });
    assert.ok(jobId, 'broker debe persistir un job usando solo el esquema propio');

    const roleInfo = await root.query(
      `SELECT r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,
              n.nspowner=(SELECT oid FROM pg_roles WHERE rolname=$1) AS owns_schema,
              has_database_privilege($1,current_database(),'CREATE') AS database_create,
              has_schema_privilege($1,'public','CREATE') AS public_create
         FROM pg_roles r JOIN pg_namespace n ON n.nspname=$2 WHERE r.rolname=$1`,
      [role, schema]
    );
    assert.equal(roleInfo.rows.length, 1);
    assert.deepEqual(roleInfo.rows[0], {
      rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false,
      owns_schema: true, database_create: false, public_create: false
    });

    const brokerPool = new pg.Pool({ connectionString: roleUrl.href, max: 1 });
    try {
      const job = await brokerPool.query(`SELECT id,name,data FROM ${schema}.job WHERE id=$1`, [jobId]);
      assert.equal(job.rows.length, 1);
      assert.equal(job.rows[0].name, queue);
      assert.deepEqual(job.rows[0].data, { marker: suffix });
      await assert.rejects(brokerPool.query('SELECT id FROM public.tenants LIMIT 1'), { code: '42501' });
      await assert.rejects(brokerPool.query('SET ROLE app_rw'), { code: '42501' });
    } finally {
      await brokerPool.end();
    }

    const currentSchema = (await root.query('SELECT current_schema() AS schema')).rows[0].schema;
    await withAppRuntimeRole(databaseUrl, currentSchema, async ({ pool: appPool }) => {
      await assert.rejects(appPool.query(`SELECT id FROM ${schema}.job LIMIT 1`), { code: '42501' });
    });
  } finally {
    await stopBoss().catch(() => {});
    config.PG_BOSS_DATABASE_URL = original.url;
    config.PG_BOSS_SCHEMA = original.schema;
    config.PG_BOSS_CREATE_SCHEMA = original.createSchema;
    if (rootConnected && schemaCreated) await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    if (rootConnected) await root.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    await root.end().catch(() => {});
  }
});
