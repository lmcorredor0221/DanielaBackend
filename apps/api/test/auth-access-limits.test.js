import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { AuthAccessLimits, AuthAccessLimitUnavailableError, normalizeRateKey } from '../dist/security/auth-access-limits.js';
import { loadAuthAccessConfig } from '../dist/config/auth-access-config.js';

const testUrl = process.env.TEST_DATABASE_URL || 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const key = Buffer.alloc(32, 7);

test('PA04-T01 - counters durables, concurrentes y aislados por purpose sin retener identificadores', async () => {
  const fixture = await withTestDb(async (_rootPool, { schemaName, testUrl: disposableUrl }) => {
    const root = new pg.Pool({ connectionString: disposableUrl, max: 3 });
    try {
      const schema = `${schemaName}_auth_access`;
      const roleResult = await root.query(
        `SELECT r.rolcanlogin,r.rolbypassrls,pg_has_role('app_rw','auth_access_capability','MEMBER') AS runtime_has_capability
         FROM pg_roles r WHERE r.rolname='auth_access_capability'`
      );
      assert.equal(roleResult.rows[0]?.rolcanlogin, false);
      assert.equal(roleResult.rows[0]?.rolbypassrls, false);
      assert.equal(roleResult.rows[0]?.runtime_has_capability, false);

      const loaded = loadAuthAccessConfig({
        AUTH_ACCESS_DISCOVERY_ENABLED: 'false',
        AUTH_ACCESS_HMAC_KEYS_JSON: JSON.stringify({ k1: key.toString('hex') }),
        AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: 'k1',
        AUTH_ACCESS_LIMITS_JSON: JSON.stringify({ emailPerHour: 3, verifyPerFlow: 5 })
      });
      const now = 1_798_000_000_000;
      await withAppRuntimeRole(disposableUrl, schemaName, async ({ pool, databaseUrl }) => {
        const limiter = new AuthAccessLimits(pool, loaded, () => now);
        const responses = await Promise.all(Array.from({ length: 8 }, () => limiter.consume('EMAIL_PER_HOUR', '  Teacher@Example.Invalid ')));
        assert.equal(responses.filter(result => result.allowed).length, 3, 'limite simultáneo no debe perder incrementos');
        assert.ok(responses.every(result => result.resetAt === now + 3_600_000));

        const restartedPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
        try {
          const restartedFacade = new AuthAccessLimits(restartedPool, loaded, () => now + 1);
          const afterRestart = await restartedFacade.consume('EMAIL_PER_HOUR', 'teacher@example.invalid');
          assert.equal(afterRestart.allowed, false, 'nuevo pool y facade no reinician el contador persistido');
          assert.equal(afterRestart.count, 4);
        } finally { await restartedPool.end(); }

        const failedFlow = await Promise.all(Array.from({ length: 6 }, () => limiter.consume('FLOW_VERIFY', 'flow-fixture-42')));
        assert.equal(failedFlow.filter(result => result.allowed).length, 5);
        assert.equal(failedFlow.filter(result => !result.allowed).length, 1);

        await assert.rejects(pool.query(`SELECT * FROM "${schema}".auth_access_attempts`), /permission denied|row-level security|permiso denegado|seguridad a nivel/i);
        const rows = await root.query(`SELECT purpose,bucket_hash,hit_count FROM "${schema}".auth_access_attempts ORDER BY purpose`);
        assert.equal(rows.rows.length, 2);
        assert.ok(rows.rows.every(row => /^[a-f0-9]{64}$/.test(row.bucket_hash)));
        assert.ok(!JSON.stringify(rows.rows).includes('teacher@example.invalid'));
        assert.ok(!JSON.stringify(rows.rows).includes('flow-fixture-42'));
      });
    } finally {
      await root.end();
    }
  });
  const check = new pg.Client({ connectionString: testUrl });
  try {
    await check.connect();
    const result = await check.query('SELECT to_regnamespace($1) AS app_schema,to_regnamespace($2) AS auth_schema',
      [fixture.schemaName, `${fixture.schemaName}_auth_access`]);
    assert.equal(result.rows[0]?.app_schema, null, 'el helper elimina el schema fixture');
    assert.equal(result.rows[0]?.auth_schema, null, 'el helper elimina su namespace auth-access');
  } finally { await check.end(); }
});

test('PA04-T01 - storage indisponible falla cerrado con 503 y conserva limites reales en test', async () => {
  const config = loadAuthAccessConfig({
    NODE_ENV: 'test',
    AUTH_ACCESS_HMAC_KEYS_JSON: JSON.stringify({ test: key.toString('hex') }),
    AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: 'test'
  });
  assert.equal(config.limits.ipPerMinute, 20);
  assert.equal(config.limits.emailPerHour, 5);
  const unavailable = new AuthAccessLimits({ connect: async () => { throw new Error('db unavailable'); } }, config, () => 1000);
  await assert.rejects(unavailable.consume('EMAIL_PER_HOUR', 'alice@example.invalid'), error =>
    error instanceof AuthAccessLimitUnavailableError && error.code === 'AUTH_ACCESS_LIMIT_UNAVAILABLE' && error.statusCode === 503
  );
});

test('PA04-T01 - configuración exige orígenes y HMAC explícitos al habilitar descubrimiento', () => {
  assert.equal(loadAuthAccessConfig({}).discoveryEnabled, false);
  assert.throws(() => loadAuthAccessConfig({ AUTH_ACCESS_DISCOVERY_ENABLED: 'true' }), /explicit public origins/);
  assert.throws(() => loadAuthAccessConfig({
    AUTH_ACCESS_DISCOVERY_ENABLED: 'true', PUBLIC_AUTH_ORIGIN: 'http://example.invalid',
    AUTH_ACCESS_HMAC_KEYS_JSON: JSON.stringify({ k1: key.toString('hex') }), AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: 'k1'
  }), /HTTPS origins/);
  assert.throws(() => loadAuthAccessConfig({ AUTH_ACCESS_LIMITS_JSON: JSON.stringify({ emailPerHour: 500 }) }), /safe ceiling/);
  assert.deepEqual(loadAuthAccessConfig({ PUBLIC_AUTH_ORIGIN: 'https://demo.example.edu,https://demo.example.edu' }).publicAuthOrigins,
    ['https://demo.example.edu']);
});

test('PA04-T01 - normalización conserva identidad de correo sin registrar secretos ni dominio en texto claro', () => {
  assert.equal(normalizeRateKey('EMAIL_PER_HOUR', ' Alice+pilot@Example.Invalid '), 'alice+pilot@example.invalid');
  assert.equal(normalizeRateKey('IP_PER_MINUTE', ' 127.0.0.1 '), '127.0.0.1');
  const digest = crypto.createHmac('sha256', key).update('k1\0EMAIL_PER_HOUR\0alice@example.invalid').digest('hex');
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.ok(!digest.includes('alice') && !digest.includes('example.invalid'));
});
