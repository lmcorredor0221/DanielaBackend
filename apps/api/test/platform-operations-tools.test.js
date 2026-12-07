import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { assertPlatformDbRole } from '../dist/db/platform-pool.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { startWorker } from '../dist/worker.js';

const require = createRequire(import.meta.url);
const { assertSafeTarget, inspectWorkerBacklog } = require('../../../ops/platform-worker-preflight.cjs');
const { buildSmokeTargets, runHttpSmoke } = require('../../../ops/platform-http-smoke.cjs');
const TEST_URL = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';

test('AP-07-02 preflight PgBoss solo lectura clasifica backlog y falla cerrado', { timeout: 120_000 }, async () => {
  assert.throws(() => assertSafeTarget('postgres://user:password@127.0.0.1:5432/plataforma_pedagogica'), /solo permite plataforma_test_disposable/);
  assert.equal(assertSafeTarget(TEST_URL).database, 'plataforma_test_disposable');
  await withTestDb(async (_pool, { schemaName, testUrl }) => {
    const { PgBoss } = await import('pg-boss');
    const queue = 'ap07_event';
    const activeQueue = 'ap07_active_event';
    const unknownQueue = 'ap07_unhandled';
    const tenantId = `tenant_ap07_${crypto.randomBytes(4).toString('hex')}`;
    const validId = crypto.randomUUID();
    const legacyId = crypto.randomUUID();
    const invalidId = crypto.randomUUID();
    const unknownId = crypto.randomUUID();
    const activeId = crypto.randomUUID();
    let writer;
    let reader;
    try {
      writer = new PgBoss({ connectionString: testUrl, schema: schemaName, schedule: false, supervise: false,
        registerInstance: false, useListenNotify: false, openTelemetry: { enabled: false } });
      writer.on('error', () => {});
      await writer.start();
      for (const name of [queue, activeQueue, unknownQueue]) await writer.createQueue(name);
      await writer.send(queue, { tenantId, eventId: `evt_${validId}` }, { id: validId, group: { id: tenantId } });

      reader = new PgBoss({ connectionString: testUrl, schema: schemaName, schedule: false, supervise: false,
        migrate: false, createSchema: false, registerInstance: false, useListenNotify: false,
        openTelemetry: { enabled: false }, options: '-c default_transaction_read_only=on -c statement_timeout=10000' });
      reader.on('error', () => {});
      await reader.start();
      const clean = await inspectWorkerBacklog(reader, { eventTypes: ['event', 'active_event'], queuePrefix: 'ap07_' });
      assert.equal(clean.status, 'REVIEW_REQUIRED');
      assert.equal(clean.readOnly, true);
      assert.equal(clean.queuedJobsInspected, 1);
      assert.ok(clean.findings.some(item => item.code === 'ACTIVE_STATE_NOT_ENUMERABLE'));
      await reader.stop({ graceful: false });
      reader = null;

      await writer.send(queue, { tenantId, eventId: `evt_${legacyId}` }, { id: legacyId });
      await writer.send(queue, { eventId: `evt_${invalidId}` }, { id: invalidId });
      await writer.send(unknownQueue, { tenantId, eventId: `evt_${unknownId}` }, { id: unknownId });
      await writer.send(activeQueue, { tenantId, eventId: `evt_${activeId}` }, { id: activeId, group: { id: tenantId } });
      const claimed = await writer.fetch(activeQueue, { batchSize: 1, includeMetadata: true });
      assert.equal(claimed[0]?.id, activeId);

      reader = new PgBoss({ connectionString: testUrl, schema: schemaName, schedule: false, supervise: false,
        migrate: false, createSchema: false, registerInstance: false, useListenNotify: false,
        openTelemetry: { enabled: false }, options: '-c default_transaction_read_only=on -c statement_timeout=10000' });
      reader.on('error', () => {});
      await reader.start();
      const blocked = await inspectWorkerBacklog(reader, { eventTypes: ['event', 'active_event'], queuePrefix: 'ap07_' });
      const codes = blocked.findings.map(item => item.code);
      assert.equal(blocked.status, 'BLOCKED');
      assert.ok(codes.includes('LEGACY_JOB_WITHOUT_TENANT_GROUP'));
      assert.ok(codes.includes('UNROUTABLE_JOB_PAYLOAD'));
      assert.ok(codes.includes('QUEUE_WITHOUT_REGISTERED_HANDLER'), JSON.stringify(blocked));
      assert.ok(codes.includes('ACTIVE_STATE_NOT_ENUMERABLE'));
      assert.ok(blocked.findings.every(item => !JSON.stringify(item).includes(tenantId) && !JSON.stringify(item).includes(`evt_${validId}`)),
        'preflight reports must omit payload contents and tenant/event identifiers');

      const stillQueued = await writer.findJobs(queue, { id: legacyId });
      const stillActive = await writer.findJobs(activeQueue, { id: activeId });
      assert.equal(stillQueued[0]?.groupId, null, 'preflight does not normalize/mutate legacy queue rows');
      assert.equal(stillActive[0]?.state, 'active', 'preflight never claims or changes active jobs');
      assert.ok((await writer.findJobs(queue, { id: invalidId })).length === 1, 'preflight leaves invalid payloads for operator decision');

      const cli = spawnSync(process.execPath, ['ops/platform-worker-preflight.cjs'], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PGBOSS_PREFLIGHT_DATABASE_URL: testUrl, PGBOSS_PREFLIGHT_SCHEMA: schemaName, OUTBOX_QUEUE_PREFIX: 'ap07_' }
      });
      assert.equal(cli.status, 2, cli.stderr);
      const cliReport = JSON.parse(cli.stdout);
      assert.equal(cliReport.status, 'BLOCKED');
      assert.equal(cliReport.target.localDisposable, true);
      assert.doesNotMatch(cli.stdout, /usrventas|postgres:\/\//, 'CLI output cannot disclose the connection string');
    } finally {
      if (reader) await reader.stop({ graceful: false }).catch(() => {});
      if (writer) await writer.stop({ graceful: false }).catch(() => {});
    }
  }, { testUrl: TEST_URL });
});

test('AP-07-02 HTTP smoke usa solo GET, cubre readiness real y no infiere destinos', async () => {
  assert.deepEqual(buildSmokeTargets({}), []);
  assert.deepEqual(buildSmokeTargets({ DANIELA_PLATFORM_SMOKE_URL: 'http://127.0.0.1:3201' }).map(item => item.name), ['platformApi']);
  const requests = [];
  const readyReport = await runHttpSmoke([{ name: 'platformApi', baseUrl: 'http://127.0.0.1:4200', paths: ['/healthz', '/readyz'] }], {
    fetchImpl: async (url, options) => {
      requests.push({ path: new URL(url).pathname, method: options.method, headers: options.headers });
      return new Response(new URL(url).pathname === '/readyz' ? JSON.stringify({ status: 'READY' }) : 'OK', { status: 200 });
    }
  });
  assert.equal(readyReport.status, 'PASS');
  assert.ok(requests.every(item => item.method === 'GET'));
  assert.ok(requests.every(item => !Object.keys(item.headers).some(header => /authorization|cookie/i.test(header))));
  const notReady = await runHttpSmoke([{ name: 'worker', baseUrl: 'http://127.0.0.1:4201', paths: ['/readyz'] }], {
    fetchImpl: async () => new Response(JSON.stringify({ status: 'NOT_READY' }), { status: 200 })
  });
  assert.equal(notReady.status, 'FAIL', 'HTTP 200 with NOT_READY must fail the smoke');

  await withTestDb(async (_ownerPool, { platformSchemaName, testUrl }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool, connectionString }) => {
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1', PLATFORM_COOKIE_SECURE: 'false' });
      await assertPlatformDbRole(pool, platformSchemaName);
      const app = createPlatformApp(pool, config);
      const server = app.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
      try {
        const address = server.address();
        const report = await runHttpSmoke([{ name: 'platformApi', baseUrl: `http://127.0.0.1:${address.port}`, paths: ['/healthz', '/readyz'] }]);
        assert.equal(report.status, 'PASS');
        assert.deepEqual(report.checks.map(item => item.path), ['/healthz', '/readyz']);
        assert.equal(report.checks[1].serviceStatus, 'READY');
      } finally {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
      }

      const priorWorkerTenant = process.env.OUTBOX_TENANT_ID;
      const priorWorkerEvents = process.env.OUTBOX_EVENT_TYPES;
      process.env.OUTBOX_TENANT_ID = `ap07_smoke_${crypto.randomBytes(4).toString('hex')}`;
      process.env.OUTBOX_EVENT_TYPES = 'ap07_smoke_no_events';
      let worker;
      const bossClient = { on() {}, async start() {}, async createQueue() {}, async work() {}, async stop() {} };
      try {
        worker = await startWorker({ pool, bossClient, pollIntervalMs: 250, port: 0 });
        const report = await runHttpSmoke([{ name: 'worker', baseUrl: `http://127.0.0.1:${worker.port}`, paths: ['/healthz', '/readyz'] }]);
        assert.equal(report.status, 'PASS');
        assert.equal(report.checks[1].serviceStatus, 'READY');
      } finally {
        if (worker) await worker.stop();
        if (priorWorkerTenant === undefined) delete process.env.OUTBOX_TENANT_ID; else process.env.OUTBOX_TENANT_ID = priorWorkerTenant;
        if (priorWorkerEvents === undefined) delete process.env.OUTBOX_EVENT_TYPES; else process.env.OUTBOX_EVENT_TYPES = priorWorkerEvents;
      }
    });
  }, { testUrl: TEST_URL });
});

test('AP-07-03 arranque y bootstrap de plataforma fallan cerrados sin configuración global explícita', () => {
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: TEST_URL, JWT_SECRET: 'institution-secret-that-is-not-platform' };
  for (const name of ['PLATFORM_DATABASE_URL', 'PLATFORM_JWT_SECRET', 'PLATFORM_BOOTSTRAP_USERNAME', 'PLATFORM_BOOTSTRAP_PASSWORD']) {
    delete env[name];
  }

  const start = spawnSync(process.execPath, ['scripts/platform-local.cjs'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 15_000, env
  });
  assert.equal(start.status, 1);
  assert.match(start.stderr, /no se usa el pool ni el secreto institucional como fallback/);

  const bootstrap = spawnSync(process.execPath, ['scripts/bootstrap-platform-admin.cjs'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 15_000,
    env: { ...env, PLATFORM_DATABASE_URL: TEST_URL, PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex') }
  });
  assert.equal(bootstrap.status, 1);
  assert.match(bootstrap.stderr, /Define PLATFORM_BOOTSTRAP_USERNAME y PLATFORM_BOOTSTRAP_PASSWORD/);
  assert.doesNotMatch(bootstrap.stderr, /postgres:|usrventas|password=/i);
});
