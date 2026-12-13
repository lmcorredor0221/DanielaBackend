import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitUntil(check, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error(message);
}

test('AP-05-04 conserva outbox pausado y reanuda sin retries; un tenant distinto sigue procesando', async () => {
  const prior = {
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    nodeEnv: process.env.NODE_ENV
  };
  try {
    await withTestDb(async (pool, { schemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';

      const [{ OutboxWorker }, handlers] = await Promise.all([
        import('../dist/jobs/outbox-worker.js'),
        import('../dist/jobs/handlers.js')
      ]);
      const suffix = crypto.randomBytes(4).toString('hex');
      const tenantA = `ap05_jobs_a_${suffix}`;
      const tenantB = `ap05_jobs_b_${suffix}`;
      const now = Date.now();
      for (const [tenantId, status] of [[tenantA, 'SUSPENDED'], [tenantB, 'ACTIVE']]) {
        await pool.query(
          `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
           VALUES($1,$1,$1,'',$2,'{}','{}',$3,$3);`, [tenantId, status, now]
        );
      }

      const pendingA = `event_a_${suffix}`;
      const pendingB = `event_b_${suffix}`;
      for (const [tenantId, id] of [[tenantA, pendingA], [tenantB, pendingB]]) {
        await pool.query(
          `INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
           VALUES($1,$2,'ap05_pause_fixture',$3,'PENDING',$4);`,
          [id, tenantId, { marker: id }, now]
        );
      }

      const sends = [];
      const boss = {
        async send(queue, data, options) { sends.push({ queue, data, options }); return options.id; },
        async getJobById() { return null; }
      };
      const workerA = new OutboxWorker(pool, boss, {
        tenantId: tenantA, eventTypes: ['ap05_pause_fixture'], queuePrefix: 'ap05_', batchSize: 10
      });
      const workerB = new OutboxWorker(pool, boss, {
        tenantId: tenantB, eventTypes: ['ap05_pause_fixture'], queuePrefix: 'ap05_', batchSize: 10
      });

      let aState;
      for (const inactiveStatus of ['SUSPENDED', 'ARCHIVED', 'PILOT', 'PROVISIONING']) {
        await pool.query('UPDATE tenants SET status=$2 WHERE id=$1;', [tenantA, inactiveStatus]);
        assert.equal(await workerA.processBatch(), 0, `${inactiveStatus} no publica eventos`);
        aState = (await pool.query(
          'SELECT status,retry_count FROM outbox_events WHERE tenant_id=$1 AND id=$2;', [tenantA, pendingA]
        )).rows[0];
        assert.equal(aState.status, 'PENDING');
        assert.equal(aState.retry_count, 0);
      }
      assert.equal(await workerB.processBatch(), 1, 'B sigue publicando durante la pausa de A');
      assert.equal(sends.length, 1);
      assert.equal(sends[0].data.tenantId, tenantB);
      assert.deepEqual(sends[0].options.group, { id: tenantB });

      await pool.query("UPDATE tenants SET status='ACTIVE' WHERE id=$1;", [tenantA]);
      assert.equal(await workerA.processBatch(), 1, 'la reactivación publica el pendiente una sola vez');
      aState = (await pool.query(
        'SELECT status,retry_count FROM outbox_events WHERE tenant_id=$1 AND id=$2;', [tenantA, pendingA]
      )).rows[0];
      assert.equal(aState.status, 'PUBLISHED');
      assert.equal(aState.retry_count, 0);
      assert.equal(sends.filter(entry => entry.data.eventId === pendingA).length, 1);

      const { PgBoss } = await import('pg-boss');
      const eventType = `ap05_pause_${suffix}`;
      const queuePrefix = `ap05_${suffix}_`;
      const queue = `${queuePrefix}${eventType}`;
      const jobA = crypto.randomUUID();
      const jobB = crypto.randomUUID();
      const started = [];
      let resolveA;
      let resolveB;
      const doneA = new Promise(resolve => { resolveA = resolve; });
      const doneB = new Promise(resolve => { resolveB = resolve; });
      let realBoss;
      try {
        realBoss = new PgBoss({ connectionString: scopedUrl.href, schema: schemaName, schedule: false });
        realBoss.on('error', () => {});
        await realBoss.start();
        await realBoss.createQueue(queue);
        handlers.registerHandler(eventType, async data => {
          started.push(data.tenantId);
          if (data.tenantId === tenantA) resolveA();
          if (data.tenantId === tenantB) resolveB();
          return { success: true, tenantId: data.tenantId };
        });

        // Dispatch A while ACTIVE, then suspend it before a worker claims it.
        assert.ok(await realBoss.send(queue, { tenantId: tenantA, eventId: pendingA }, {
          id: jobA, group: { id: tenantA }, retryLimit: 5
        }));
        await pool.query("UPDATE tenants SET status='SUSPENDED' WHERE id=$1;", [tenantA]);
        assert.ok(await realBoss.send(queue, { tenantId: tenantB, eventId: pendingB }, {
          id: jobB, group: { id: tenantB }, retryLimit: 5
        }));

        await handlers.registerBossWorkers(realBoss, {
          eventTypes: [eventType], queuePrefix, pool, availabilityPollIntervalMs: 30, localConcurrency: 2
        });
        await Promise.race([doneB, wait(10_000).then(() => { throw new Error('B no terminó durante la pausa de A'); })]);
        await waitUntil(async () => {
          const row = (await pool.query(`SELECT state,retry_count FROM "${schemaName}".job WHERE id=$1;`, [jobA])).rows[0];
          return row?.state === 'active' && row.retry_count === 0;
        }, 'PgBoss debe conservar A activo y sin retries durante la pausa');
        assert.deepEqual(started, [tenantB], 'el handler de A no inicia y B sí termina');
        assert.equal((await realBoss.getJobById(queue, jobA)).retryCount, 0);

        await pool.query("UPDATE tenants SET status='ACTIVE' WHERE id=$1;", [tenantA]);
        await Promise.race([doneA, wait(10_000).then(() => { throw new Error('A no se reanudó al reactivar el tenant'); })]);
        // doneA fires inside the handler, before PgBoss persists the completion.
        await waitUntil(async () => (await realBoss.getJobById(queue, jobA))?.state === 'completed',
          'PgBoss debe confirmar la finalización del trabajo reanudado');
        assert.deepEqual(started, [tenantB, tenantA]);
        const jobRow = (await pool.query(`SELECT state,retry_count FROM "${schemaName}".job WHERE id=$1;`, [jobA])).rows[0];
        assert.equal(jobRow.state, 'completed');
        assert.equal(jobRow.retry_count, 0);
      } finally {
        await pool.query("UPDATE tenants SET status='ACTIVE' WHERE id=$1;", [tenantA]);
        if (realBoss) await realBoss.stop();
      }
    });
  } finally {
    for (const [key, value] of [['DATABASE_URL', prior.databaseUrl], ['TEST_DATABASE_URL', prior.testDatabaseUrl], ['NODE_ENV', prior.nodeEnv]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
