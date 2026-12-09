import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedCohortFixture } from './helpers/cohort-fixture.js';
import { CohortCalibrationService } from '../dist/application/evaluation/cohort-calibration.service.js';
import { DEFAULT_COHORT_POLICY, PgCohortPolicyRepository } from '../dist/infrastructure/pg/cohort-policy.repo.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const principal = (f: any, role = 'docente', userId = f.teacher) => ({ tenantId: f.tenant, userId, role });

test('GC06: concurrent duplicate reverts return one durable receipt and never create two compensations', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    const policies = new PgCohortPolicyRepository(pool);
    await policies.append({
      tenantId: f.tenant,
      actorId: f.admin,
      actorRole: 'admin',
      expectedRevision: 0,
      policy: { ...DEFAULT_COHORT_POLICY, calibrationEnabled: true, allowDecreaseOnRevert: true },
      correlationId: `cor_gc06_concurrency_${crypto.randomUUID()}`
    });
    const service = new CohortCalibrationService(pool);
    const assignmentId = f.assignments[0].assignmentId;
    const applyPreview = await service.preview(principal(f) as any, f.section, {
      assignmentId,
      parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    });
    const applied = await service.apply(principal(f) as any, f.section, {
      assignmentId,
      parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
      expectedSnapshotHash: applyPreview.snapshotHash,
      policyRevision: applyPreview.policyRevision,
      reason: 'Calibración sintética para concurrencia.',
      requestKey: `gc06_apply_${crypto.randomUUID()}`
    });
    const preview = await service.revertPreview(principal(f) as any, applied.calibration.id);
    const request = {
      expectedSnapshotHash: preview.snapshotHash,
      policyRevision: preview.policyRevision,
      reason: 'Reversión concurrente con clave idempotente.',
      requestKey: `gc06_concurrent_revert_${crypto.randomUUID()}`
    };
    const outcomes = await Promise.allSettled([
      service.revert(principal(f) as any, applied.calibration.id, request),
      service.revert(principal(f) as any, applied.calibration.id, request)
    ]);
    assert.ok(outcomes.every(outcome => outcome.status === 'fulfilled'), JSON.stringify(outcomes));
    const results = outcomes.map(outcome => (outcome as PromiseFulfilledResult<any>).value);
    assert.equal(results.filter(result => result.replayed === false).length, 1);
    assert.equal(results.filter(result => result.replayed === true).length, 1);
    assert.equal(results[0].calibration.id, results[1].calibration.id);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1 AND kind='REVERT' AND reverts_id=$2", [f.tenant, applied.calibration.id])).rows[0].n, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_REVERTED'", [f.tenant])).rows[0].n, 1);

    const history = await service.history(principal(f) as any, f.section, { assignmentId, limit: 10 });
    assert.equal(history.items.length, 2);
    assert.ok(history.items.some((item: any) => item.id === results[0].calibration.id));
    const firstPage = await service.history(principal(f) as any, f.section, { assignmentId, limit: 1 });
    assert.ok(firstPage.nextCursor);
    const secondPage = await service.history(principal(f) as any, f.section, {
      assignmentId, limit: 1, cursor: firstPage.nextCursor
    });
    assert.equal(secondPage.items.length, 1);
    assert.notEqual(firstPage.items[0].id, secondPage.items[0].id);
    const ownReceipt = await service.history(principal(f) as any, f.section, {
      assignmentId, limit: 10, requestKey: request.requestKey
    });
    assert.equal(ownReceipt.receipt.calibration.id, results[0].calibration.id);
    await assert.rejects(() => service.history(principal(f, 'docente', f.formerTeacher) as any, f.section, {
      assignmentId, limit: 10, requestKey: request.requestKey
    }), error => (error as any).code === 'NOT_FOUND');
    const adminHistory = await service.history(principal(f, 'admin', f.admin) as any, f.section, { assignmentId, limit: 10 });
    assert.ok(adminHistory.items.length >= 2);
    assert.ok(adminHistory.items.every((item: any) => !('actorId' in item) && !('reason' in item) && !('requestKey' in item)));

    await assert.rejects(() => service.revert(principal(f) as any, applied.calibration.id, {
      ...request,
      requestKey: `gc06_second_revert_${crypto.randomUUID()}`
    }), error => (error as any).code === 'CALIBRATION_ALREADY_REVERTED' && (error as any).status === 409);
  });
});

