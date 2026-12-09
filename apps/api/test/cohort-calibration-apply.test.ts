import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedCohortFixture } from './helpers/cohort-fixture.js';
import { CohortCalibrationService } from '../dist/application/evaluation/cohort-calibration.service.js';
import { DEFAULT_COHORT_POLICY, PgCohortPolicyRepository } from '../dist/infrastructure/pg/cohort-policy.repo.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const principal = (f: any, role = 'docente', userId = f.teacher) => ({ tenantId: f.tenant, userId, role });
const policyOn = async (pool: any, f: any) => new PgCohortPolicyRepository(pool).append({
  tenantId: f.tenant,
  actorId: f.admin,
  actorRole: 'admin',
  expectedRevision: 0,
  policy: { ...DEFAULT_COHORT_POLICY, calibrationEnabled: true },
  correlationId: `cor_gc05_${crypto.randomUUID()}`
});

test('GC05: preview is read-only; apply atomically versions only changed grades and replay returns its receipt', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    await policyOn(pool, f);
    const service = new CohortCalibrationService(pool);
    const actor = principal(f);
    const assignmentId = f.assignments[0].assignmentId;
    const preview = await service.preview(actor as any, f.section, {
      assignmentId,
      parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    });
    assert.equal(preview.status, 'READY');
    assert.equal(preview.impacts.length, 6);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1', [f.tenant])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1', [f.tenant])).rows[0].n, 0);

    const request = {
      assignmentId,
      parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
      expectedSnapshotHash: preview.snapshotHash,
      policyRevision: preview.policyRevision,
      reason: 'Ajuste de cohorte aprobado por el docente.',
      requestKey: `gc05_${crypto.randomUUID()}`
    };
    const applied = await service.apply(actor as any, f.section, request);
    assert.equal(applied.status, 'APPLIED');
    assert.equal(applied.replayed, false);
    assert.equal(applied.affectedCount, 5, 'La nota en el máximo no debe crear revisión ni evento.');
    assert.ok(applied.items.every((item: any) => Number(item.afterScore) >= Number(item.beforeScore)));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cohort_calibration_items WHERE tenant_id=$1 AND calibration_id=$2', [f.tenant, applied.calibration.id])).rows[0].n, 5);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_APPLIED'", [f.tenant])).rows[0].n, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND event_type IN ('lti_sync','notify')", [f.tenant])).rows[0].n, 10);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cohort_calibration_items WHERE tenant_id=$1 AND student_id=ANY($2::varchar[])', [f.tenant, [f.pendingStudent, f.unpublishedStudent, f.integrityStudent]])).rows[0].n, 0,
      'Pendientes, sin publicar e inconsistentes quedan intactos.');
    const unchanged = await pool.query('SELECT score::text AS score,grade_revision FROM grades WHERE tenant_id=$1 AND id=$2', [f.tenant, f.grades[4].gradeId]);
    assert.equal(Number(unchanged.rows[0].score), 5);
    assert.equal(Number(unchanged.rows[0].grade_revision), 1);

    const beforeReplay = {
      grades: (await pool.query('SELECT count(*)::int AS n FROM grade_revisions WHERE tenant_id=$1', [f.tenant])).rows[0].n,
      outbox: (await pool.query('SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1', [f.tenant])).rows[0].n,
      audit: (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_APPLIED'", [f.tenant])).rows[0].n
    };
    const replay = await service.apply(actor as any, f.section, request);
    assert.equal(replay.replayed, true);
    assert.equal(replay.calibration.id, applied.calibration.id);
    assert.deepEqual({
      grades: (await pool.query('SELECT count(*)::int AS n FROM grade_revisions WHERE tenant_id=$1', [f.tenant])).rows[0].n,
      outbox: (await pool.query('SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1', [f.tenant])).rows[0].n,
      audit: (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_APPLIED'", [f.tenant])).rows[0].n
    }, beforeReplay);
    await assert.rejects(() => service.apply(actor as any, f.section, { ...request, reason: 'Solicitud con otro motivo.' }),
      error => (error as any).code === 'IDEMPOTENCY_CONFLICT' && (error as any).status === 409);
  });
});

test('GC05: stale snapshot and disabled policy do not write; only the assigned teacher may preview/apply', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    const service = new CohortCalibrationService(pool);
    const assignmentId = f.assignments[0].assignmentId;
    await assert.rejects(() => service.preview(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    }), error => (error as any).code === 'CALIBRATION_DISABLED');
    await policyOn(pool, f);
    await assert.rejects(() => service.preview(principal(f, 'admin', f.admin) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    }), error => (error as any).code === 'FORBIDDEN');

    const preview = await service.preview(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    });
    const policies = new PgCohortPolicyRepository(pool);
    await policies.append({
      tenantId: f.tenant,
      actorId: f.admin,
      actorRole: 'admin',
      expectedRevision: preview.policyRevision,
      policy: { ...DEFAULT_COHORT_POLICY, calibrationEnabled: true, maxOperationSize: 900 },
      correlationId: `cor_gc05_stale_policy_${crypto.randomUUID()}`
    });
    await assert.rejects(() => service.apply(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
      expectedSnapshotHash: preview.snapshotHash, policyRevision: preview.policyRevision,
      reason: 'La previsualización anterior quedó obsoleta.', requestKey: `gc05_policy_${crypto.randomUUID()}`
    }), error => (error as any).code === 'POLICY_REVISION_CONFLICT' && (error as any).status === 409);

    const freshPreview = await service.preview(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    });
    await pool.query('UPDATE grades SET score=score+0.1 WHERE tenant_id=$1 AND id=$2', [f.tenant, f.grades[0].gradeId]);
    await assert.rejects(() => service.apply(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
      expectedSnapshotHash: freshPreview.snapshotHash, policyRevision: freshPreview.policyRevision,
      reason: 'Ajuste previamente aprobado.', requestKey: `gc05_stale_${crypto.randomUUID()}`
    }), error => (error as any).code === 'COHORT_CHANGED' && (error as any).status === 409);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1', [f.tenant])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_APPLIED'", [f.tenant])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND id LIKE 'out_cal_%'", [f.tenant])).rows[0].n, 0);
  });
});

test('GC05: an injected revision failure rolls back ledger, projections, audit, and outbox together', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    await policyOn(pool, f);
    const service = new CohortCalibrationService(pool);
    const assignmentId = f.assignments[0].assignmentId;
    const preview = await service.preview(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    });
    await pool.query(`CREATE FUNCTION gc05_reject_calibration_revision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.reason LIKE 'Calibración de cohorte %' THEN RAISE EXCEPTION 'GC05 injected failure' USING ERRCODE='P0001'; END IF;
        RETURN NEW;
      END $$`);
    await pool.query(`CREATE TRIGGER gc05_reject_calibration_revision BEFORE INSERT ON grade_revisions
      FOR EACH ROW EXECUTE FUNCTION gc05_reject_calibration_revision()`);
    await assert.rejects(() => service.apply(principal(f) as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
      expectedSnapshotHash: preview.snapshotHash, policyRevision: preview.policyRevision,
      reason: 'Ajuste sometido a prueba atómica.', requestKey: `gc05_rollback_${crypto.randomUUID()}`
    }), /GC05 injected failure/);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1', [f.tenant])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cohort_calibration_items WHERE tenant_id=$1', [f.tenant])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_APPLIED'", [f.tenant])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND id LIKE 'out_cal_%'", [f.tenant])).rows[0].n, 0);
    const unchanged = await pool.query('SELECT count(*)::int AS n FROM grades WHERE tenant_id=$1 AND score<>base_score', [f.tenant]);
    assert.equal(unchanged.rows[0].n, 0);
  });
});
