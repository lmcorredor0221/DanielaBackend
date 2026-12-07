import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { withMtFixture } from './helpers/mt-fixture.js';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');

test('IM02b-T01: worker recuperable, lote máximo 100, fencing, cancelación, retención y aislamiento', { timeout: 600000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const [{ RosterImportService }, { PgRosterImportRepository }, { withTenant }] = await Promise.all([
      import('../dist/application/roster-import.service.js'),
      import('../dist/infrastructure/pg/roster-import.repo.js'),
      import('../dist/db/tenant-context.js')
    ]);
    const { apiPool, tenants, actors, academic, assertTenantContext, setFixtureTenantStatus } = fixture;
    const tenantId = tenants.A;
    const suffix = crypto.randomBytes(6).toString('hex');
    const offeringId = `im02b_off_${suffix}`;
    const now = Date.now();
    await assertTenantContext(tenantId, async client => {
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
        VALUES($1,'ACTIVE',7,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='ACTIVE',offering_revision=7,updated_at=EXCLUDED.updated_at`, [tenantId, now]);
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',7,$5,$6,$6)`,
        [offeringId, tenantId, academic.subjectA, academic.periodA1, actors.adminA.id, now]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED'
        WHERE tenant_id=$1 AND id=$2`, [tenantId, academic.sectionA, offeringId]);
    });

    const repository = new PgRosterImportRepository(apiPool);
    const rowCalls = [];
    const fakeApplier = {
      async applyRowInTransaction(tid, jobId, rowNumber, _actorId, _correlationId, fence) {
        rowCalls.push({ jobId, rowNumber });
        return withTenant(apiPool, tid, async client => {
          const claimed = await repository.claimRowInTransaction(client, tid, jobId, rowNumber, Date.now(), fence);
          if (claimed.receipt) return { status: claimed.receipt.status, rowNumber, replayed: true };
          await repository.commitReceiptInTransaction(client, {
            tenantId: tid, jobId, rowNumber, status: 'NOOP', resultCode: 'TEST_IDEMPOTENT_NOOP', completedAt: Date.now()
          }, fence);
          return { status: 'NOOP', rowNumber, replayed: false };
        });
      }
    };
    const service = new RosterImportService(apiPool, fakeApplier);
    const batchDurationsMs = [];
    const memoryStart = process.memoryUsage();
    let peakRssBytes = memoryStart.rss;
    let peakHeapUsedBytes = memoryStart.heapUsed;
    const runMeasuredBatch = async eventId => {
      const startedAt = performance.now();
      const result = await service.runQueuedBatch({ tenantId, jobId: large.id, eventId });
      batchDurationsMs.push(performance.now() - startedAt);
      const memory = process.memoryUsage();
      peakRssBytes = Math.max(peakRssBytes, memory.rss);
      peakHeapUsedBytes = Math.max(peakHeapUsedBytes, memory.heapUsed);
      return result;
    };

    const makePreview = async (tag, rowCount = 1) => {
      const jobId = `im02b_${tag}_${crypto.randomBytes(5).toString('hex')}`;
      const requestId = `im02b_req_${tag}_${crypto.randomBytes(4).toString('hex')}`;
      const rows = Array.from({ length: rowCount }, (_, index) => ({
        rowNumber: index + 2, email: `im02b-${tag}-${index}@mt-a.test`, name: `IM02b ${tag} ${index}`,
        outcome: 'CONFLICT', actions: [], conflicts: [{ code: 'TEST_ROW', message: 'Conflicto de fixture' }]
      }));
      return repository.createPreview({
        id: jobId, tenantId, actorId: actors.adminA.id, requestId, requestSha256: digest(requestId),
        csvSha256: digest(`${tag}:csv`), optionsSha256: digest(`${tag}:options`), offeringId,
        subjectId: academic.subjectA, periodId: academic.periodA1, offeringRevision: 7,
        counts: { totalRows: rowCount, readyRows: 0, noOpRows: 0, conflictRows: rowCount, userCreates: 0, enrollments: 0, teacherAssignments: 0 },
        rows, createdAt: Date.now(), expiresAt: Date.now() + 86_400_000, piiExpiresAt: Date.now() + 7 * 86_400_000
      });
    };
    const receiptCounts = async jobId => assertTenantContext(tenantId, async client => Number((await client.query(
      'SELECT count(*)::int AS n FROM roster_import_row_receipts WHERE tenant_id=$1 AND job_id=$2', [tenantId, jobId])).rows[0].n));
    const expirePreview = async jobId => assertTenantContext(tenantId, client => client.query(
      `UPDATE roster_import_jobs SET created_at=$3::bigint-2,expires_at=$3::bigint-1 WHERE tenant_id=$1 AND id=$2`,
      [tenantId, jobId, Date.now()]));
    const expirePii = async jobId => assertTenantContext(tenantId, client => client.query(
      `UPDATE roster_import_jobs SET created_at=$3::bigint-3,expires_at=$3::bigint-2,pii_expires_at=$3::bigint-1 WHERE tenant_id=$1 AND id=$2`,
      [tenantId, jobId, Date.now()]));

    // 5,000-row run. Each service invocation commits at most 100 receipts; replay is derived from durable receipts.
    const large = await makePreview('large', 5000);
    assert.equal((await service.apply(tenantId, actors.adminA.id, large.id, 7)).status, 'QUEUED');
    assert.equal((await service.apply(tenantId, actors.adminA.id, large.id, 7)).status, 'QUEUED');
    let state = await runMeasuredBatch('evt_test_large');
    assert.equal(state.job.status, 'PARTIAL');
    assert.equal(state.counts.pendingRows, 4900);
    assert.equal(rowCalls.filter(row => row.jobId === large.id).length, 100);
    let batches = 1;
    while (state.job.status === 'PARTIAL') {
      const previous = state.counts.pendingRows;
      state = await runMeasuredBatch(`evt_test_large_${batches}`);
      assert.ok(previous - state.counts.pendingRows <= 100, 'cada entrega procesa como máximo cien filas');
      batches++;
    }
    assert.equal(state.job.status, 'COMPLETED');
    assert.equal(batches, 50);
    assert.equal(state.counts.totalRows, 5000);
    assert.equal(state.counts.noOpRows, 5000);
    assert.equal(state.counts.pendingRows, 0);
    assert.equal(await receiptCounts(large.id), 5000);
    assert.equal(new Set(rowCalls.filter(row => row.jobId === large.id).map(row => row.rowNumber)).size, 5000);
    assert.equal((await service.apply(tenantId, actors.adminA.id, large.id, 7)).status, 'COMPLETED', 'apply repetido no reabre el job terminado');
    const foreign = await repository.getExecution(tenants.B, large.id);
    assert.equal(foreign, null, 'tenant B no puede inspeccionar ni reclamar el job de A');
    const sortedBatchDurations = [...batchDurationsMs].sort((a,b)=>a-b);
    const nearestRank = percentile => sortedBatchDurations[Math.max(0,Math.ceil(percentile*sortedBatchDurations.length)-1)];
    const totalBatchMs = batchDurationsMs.reduce((sum,value)=>sum+value,0);
    const measurement={
      rows:5000,batches:batchDurationsMs.length,maxRowsPerBatch:100,applier:'NOOP fixture; no user writes',
      batchLatencyMs:{p50:Number(nearestRank(0.5).toFixed(3)),p95:Number(nearestRank(0.95).toFixed(3)),samples:batchDurationsMs.length},
      rowsPerSecond:Number((5000/(totalBatchMs/1000)).toFixed(2)),
      sampledMemoryBytes:{rssAtStart:memoryStart.rss,heapUsedAtStart:memoryStart.heapUsed,peakRss:peakRssBytes,peakHeapUsed:peakHeapUsedBytes},
      host:{node:process.version,platform:os.platform(),arch:os.arch(),logicalCpus:os.cpus().length,cpuModel:os.cpus()[0]?.model||'unknown'}
    };
    console.log('MT99_PERF '+JSON.stringify(measurement));
    if (process.env.MT99_PERF_OUTPUT) {
      const output=path.resolve(process.env.MT99_PERF_OUTPUT);
      const evidenceRoot=path.resolve('docs/plans/administracion-plataforma/2026-12-03/evidence/MT/MT99')+path.sep;
      if(!output.startsWith(evidenceRoot))throw new Error('MT99_PERF_OUTPUT must stay inside MT99 evidence.');
      fs.writeFileSync(output,JSON.stringify(measurement,null,2)+'\n','utf8');
    }

    // Two consumers may race for a delivery, but the job lease and row receipts allow only one committed result.
    const concurrent = await makePreview('concurrent', 8);
    await service.apply(tenantId, actors.adminA.id, concurrent.id, 7);
    const concurrentResults = await Promise.all([
      service.runQueuedBatch({ tenantId, jobId: concurrent.id, eventId: 'evt_race_a' }),
      service.runQueuedBatch({ tenantId, jobId: concurrent.id, eventId: 'evt_race_b' })
    ]);
    assert.ok(concurrentResults.some(result => result.job.status === 'COMPLETED'));
    assert.equal(await receiptCounts(concurrent.id), 8);

    // A stale worker cannot write after its lease has been replaced by a higher fencing generation.
    const fenced = await makePreview('fenced', 1);
    await service.apply(tenantId, actors.adminA.id, fenced.id, 7);
    const workerOld = await repository.claimJob(tenantId, fenced.id, 'im02b-old-worker', Date.now(), 30_000);
    const workerNew = await repository.claimJob(tenantId, fenced.id, 'im02b-new-worker', Date.now() + 30_001, 30_000);
    assert.equal(workerOld.claimed, true);
    assert.equal(workerNew.claimed, true);
    await assert.rejects(fakeApplier.applyRowInTransaction(tenantId, fenced.id, 2, actors.adminA.id, 'old', {
      leaseGeneration: workerOld.leaseGeneration, leaseOwner: workerOld.leaseOwner
    }), error => error?.code === 'STALE_LEASE');
    assert.equal(await receiptCounts(fenced.id), 0);

    // Cancellation after a committed batch preserves those receipts and prevents later batches.
    const cancel = await makePreview('cancel', 102);
    await service.apply(tenantId, actors.adminA.id, cancel.id, 7);
    const partial = await service.runQueuedBatch({ tenantId, jobId: cancel.id, eventId: 'evt_cancel' });
    assert.equal(partial.job.status, 'PARTIAL');
    assert.equal(partial.counts.noOpRows, 100);
    assert.equal((await service.cancel(tenantId, actors.adminA.id, cancel.id)).status, 'CANCELLED');
    const cancelled = await service.runQueuedBatch({ tenantId, jobId: cancel.id, eventId: 'evt_cancel_pending' });
    assert.equal(cancelled.job.status, 'CANCELLED');
    assert.equal(cancelled.counts.pendingRows, 2);
    assert.equal(await receiptCounts(cancel.id), 100);

    // Actor revocation is terminal and creates no additional row effects.
    const revoked = await makePreview('revoked', 1);
    await service.apply(tenantId, actors.adminA.id, revoked.id, 7);
    await assertTenantContext(tenantId, client => client.query(`UPDATE users SET role='docente' WHERE tenant_id=$1 AND id=$2`, [tenantId, actors.adminA.id]));
    const revokedResult = await service.runQueuedBatch({ tenantId, jobId: revoked.id, eventId: 'evt_revoked' });
    await assertTenantContext(tenantId, client => client.query(`UPDATE users SET role='admin' WHERE tenant_id=$1 AND id=$2`, [tenantId, actors.adminA.id]));
    assert.equal(revokedResult.job.status, 'FAILED');
    assert.equal(revokedResult.job.failureCode, 'ACTOR_REVOKED');
    assert.equal(await receiptCounts(revoked.id), 0);

    // A suspended tenant keeps its queued job without applying rows until reactivated.
    const suspended = await makePreview('suspended', 1);
    await service.apply(tenantId, actors.adminA.id, suspended.id, 7);
    await setFixtureTenantStatus(tenantId, 'SUSPENDED');
    const paused = await service.runQueuedBatch({ tenantId, jobId: suspended.id, eventId: 'evt_suspended' });
    await setFixtureTenantStatus(tenantId, 'ACTIVE');
    assert.equal(paused.job.status, 'QUEUED');
    assert.equal(await receiptCounts(suspended.id), 0);

    // Preview expiry affects only unstarted previews; an accepted job continues after 24 hours.
    const expiredPreview = await makePreview('preview_expiry', 1);
    await expirePreview(expiredPreview.id);
    assert.equal((await service.get(tenantId, expiredPreview.id)).status, 'EXPIRED');
    const queuedExpiredPreview = await makePreview('queued_expiry', 1);
    await service.apply(tenantId, actors.adminA.id, queuedExpiredPreview.id, 7);
    await expirePreview(queuedExpiredPreview.id);
    assert.equal((await service.runQueuedBatch({ tenantId, jobId: queuedExpiredPreview.id })).job.status, 'COMPLETED');

    // PII retention removes row details while preserving terminal status and idempotency receipts.
    const terminalRetention = await makePreview('retention_terminal', 2);
    await service.apply(tenantId, actors.adminA.id, terminalRetention.id, 7);
    assert.equal((await service.runQueuedBatch({ tenantId, jobId: terminalRetention.id })).job.status, 'COMPLETED');
    await expirePii(terminalRetention.id);
    assert.equal(await repository.purgeExpiredPii(tenantId), 2);
    assert.equal((await repository.getExecution(tenantId, terminalRetention.id)).status, 'COMPLETED');
    assert.equal(await receiptCounts(terminalRetention.id), 2);
    await assert.rejects(repository.errorRows(tenantId, terminalRetention.id), error => error?.code === 'PII_PURGED');

    // At the seven-day PII boundary, active work is fenced and expired; terminal results and receipts are retained.
    const retentionActive = await makePreview('retention_active', 2);
    await service.apply(tenantId, actors.adminA.id, retentionActive.id, 7);
    await expirePii(retentionActive.id);
    assert.equal(await repository.purgeExpiredPii(tenantId), 2);
    assert.equal((await repository.getExecution(tenantId, retentionActive.id)).status, 'EXPIRED');
    assert.equal(await receiptCounts(retentionActive.id), 0);

    await assertTenantContext(tenantId, async client => {
      const events = await client.query(`SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND event_type='roster_import' AND payload->>'jobId'=$2`, [tenantId, large.id]);
      const terminalRows = await client.query(`SELECT count(*)::int AS n FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2`, [tenantId, concurrent.id]);
      assert.equal(Number(events.rows[0].n), 50, 'un solo evento inicial más 49 continuaciones, sin duplicar apply');
      assert.equal(Number(terminalRows.rows[0].n), 8);
    });
  });
  assert.equal(cleanup.schemaDropped, true);
  assert.equal(cleanup.deletedFixtureTenants, 2);
  for (const residual of Object.values(cleanup.residuals)) {
    for (const count of Object.values(residual)) assert.equal(Number(count), 0, 'el teardown elimina los tenants fixture');
  }
});
