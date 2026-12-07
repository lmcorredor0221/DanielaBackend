import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';

test('AP-06-04 migra jobs legacy queued con API pública y deja los active para lease recovery', async () => {
  const prior = {
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    nodeEnv: process.env.NODE_ENV
  };
  try {
    await withTestDb(async (_pool, { schemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';

      const { PgBoss } = await import('pg-boss');
      const suffix = crypto.randomBytes(5).toString('hex');
      const queue = `ap06_legacy_${suffix}`;
      const activeQueue = `ap06_active_${suffix}`;
      const tenantId = `ap06_tenant_${suffix}`;
      const legacyQueuedId = crypto.randomUUID();
      const legacyActiveId = crypto.randomUUID();
      const queuedPayload = { tenantId, eventId: `evt_queued_${suffix}`, checkpoint: { revision: 4 } };
      const activePayload = { tenantId, eventId: `evt_active_${suffix}`, checkpoint: { revision: 7 } };
      let boss;
      try {
        boss = new PgBoss({ connectionString: scopedUrl.href, schema: schemaName, schedule: false, supervise: false });
        boss.on('error', () => {});
        await boss.start();
        await boss.createQueue(queue);
        await boss.createQueue(activeQueue);

        // A queued pre-change job can be enriched in place without changing payload or identity.
        assert.ok(await boss.send(queue, queuedPayload, { id: legacyQueuedId, retryLimit: 3 }));
        const beforeQueued = (await boss.findJobs(queue, { id: legacyQueuedId }))[0];
        assert.equal(beforeQueued.groupId, null);
        assert.equal(beforeQueued.state, 'created');
        const queuedUpdate = await boss.update(queue, undefined, { id: legacyQueuedId, group: { id: tenantId } });
        assert.equal(queuedUpdate.updated, 1);
        const afterQueued = (await boss.findJobs(queue, { id: legacyQueuedId }))[0];
        assert.equal(afterQueued.groupId, tenantId);
        assert.equal(afterQueued.id, legacyQueuedId);
        assert.deepEqual(afterQueued.data, queuedPayload);

        // Active jobs are not editable through update(); do not cancel/re-send a handler in flight.
        assert.ok(await boss.send(activeQueue, activePayload, {
          id: legacyActiveId, retryLimit: 3, retryDelay: 1, expireInSeconds: 1
        }));
        const [claimed] = await boss.fetch(activeQueue, { batchSize: 1, includeMetadata: true });
        assert.equal(claimed?.id, legacyActiveId);
        const activeUpdate = await boss.update(activeQueue, undefined, {
          id: legacyActiveId, group: { id: tenantId }
        });
        assert.equal(activeUpdate.updated, 0);
        assert.equal((await boss.findJobs(activeQueue, { id: legacyActiveId }))[0].state, 'active');

        // Simulate the old worker process disappearing: PgBoss lease supervision returns the job to
        // retry. Only then may the migration annotate it; event/payload identity remains unchanged.
        await new Promise(resolve => setTimeout(resolve, 1200));
        await boss.supervise(activeQueue);
        const recovered = (await boss.findJobs(activeQueue, { id: legacyActiveId }))[0];
        assert.equal(recovered.state, 'retry');
        assert.equal(recovered.groupId, null);
        const retryUpdate = await boss.update(activeQueue, undefined, {
          id: legacyActiveId, group: { id: tenantId }
        });
        assert.equal(retryUpdate.updated, 1);
        const normalizedRetry = (await boss.findJobs(activeQueue, { id: legacyActiveId }))[0];
        assert.equal(normalizedRetry.groupId, tenantId);
        assert.equal(normalizedRetry.id, legacyActiveId);
        assert.deepEqual(normalizedRetry.data, activePayload);

        console.log(JSON.stringify({
          lot: 'AP-06-04', queuedBackfill: 'PASS', activeJobUpdate: 'NO_OP',
          leaseRecoveryThenBackfill: 'PASS', dataAndEventIdentity: 'PRESERVED',
          apiOnly: true, schemaName
        }));
      } finally {
        if (boss) await boss.stop();
      }
    });
  } finally {
    for (const [key, value] of [['DATABASE_URL', prior.databaseUrl], ['TEST_DATABASE_URL', prior.testDatabaseUrl], ['NODE_ENV', prior.nodeEnv]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
