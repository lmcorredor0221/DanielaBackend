import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedCohortFixture } from './helpers/cohort-fixture.js';
import { CohortCalibrationService } from '../dist/application/evaluation/cohort-calibration.service.js';
import { composePublishedGrade } from '../dist/application/evaluation/published-grade-composition.js';
import { DEFAULT_COHORT_POLICY, PgCohortPolicyRepository } from '../dist/infrastructure/pg/cohort-policy.repo.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const principal = (f: any) => ({ tenantId: f.tenant, userId: f.teacher, role: 'docente' });

async function updatePolicy(pool: any, f: any, expectedRevision: number, allowDecreaseOnRevert: boolean) {
  return new PgCohortPolicyRepository(pool).append({
    tenantId: f.tenant,
    actorId: f.admin,
    actorRole: 'admin',
    expectedRevision,
    policy: { ...DEFAULT_COHORT_POLICY, calibrationEnabled: true, allowDecreaseOnRevert },
    correlationId: `cor_gc06_${crypto.randomUUID()}`
  });
}

async function apply(pool: any, f: any, service: CohortCalibrationService, delta: string) {
  const actor = principal(f);
  const assignmentId = f.assignments[0].assignmentId;
  const preview = await service.preview(actor as any, f.section, {
    assignmentId,
    parameters: { mode: 'POSITIVE_DELTA', delta }
  });
  return service.apply(actor as any, f.section, {
    assignmentId,
    parameters: { mode: 'POSITIVE_DELTA', delta },
    expectedSnapshotHash: preview.snapshotHash,
    policyRevision: preview.policyRevision,
    reason: 'Ajuste sintético para prueba de reversión.',
    requestKey: `gc06_apply_${crypto.randomUUID()}`
  });
}

async function activeIncrements(pool: any, f: any, gradeId: string) {
  const { rows } = await pool.query(`SELECT COALESCE(c.reverts_id,c.id) AS "calibrationId",
      SUM(i.calibration_delta)::text AS "appliedDelta"
    FROM cohort_calibration_items i
    JOIN cohort_calibrations c ON c.tenant_id=i.tenant_id AND c.id=i.calibration_id
    WHERE i.tenant_id=$1 AND i.grade_id=$2
    GROUP BY COALESCE(c.reverts_id,c.id)
    HAVING SUM(i.calibration_delta)<>0
    ORDER BY COALESCE(c.reverts_id,c.id)`, [f.tenant, gradeId]);
  return rows.map((row: any) => ({ calibrationId: row.calibrationId, appliedDelta: String(row.appliedDelta) }));
}

test('GC06: default policy previews a decrease and rejects it without writes', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    await updatePolicy(pool, f, 0, false);
    const service = new CohortCalibrationService(pool);
    const applied = await apply(pool, f, service, '0.5');
    const preview = await service.revertPreview(principal(f) as any, applied.calibration.id);
    assert.equal(preview.status, 'REVERSION_WOULD_DECREASE');
    assert.ok(preview.decreaseCount > 0);
    const before = {
      headers: (await pool.query("SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1 AND kind='REVERT'", [f.tenant])).rows[0].n,
      revisions: (await pool.query('SELECT count(*)::int AS n FROM grade_revisions WHERE tenant_id=$1', [f.tenant])).rows[0].n,
      audits: (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_REVERTED'", [f.tenant])).rows[0].n,
      outbox: (await pool.query('SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1', [f.tenant])).rows[0].n
    };
    await assert.rejects(() => service.revert(principal(f) as any, applied.calibration.id, {
      expectedSnapshotHash: preview.snapshotHash,
      policyRevision: preview.policyRevision,
      reason: 'Intento de reversión bajo política predeterminada.',
      requestKey: `gc06_revert_blocked_${crypto.randomUUID()}`
    }), error => (error as any).code === 'REVERSION_WOULD_DECREASE' && (error as any).status === 409);
    assert.deepEqual({
      headers: (await pool.query("SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1 AND kind='REVERT'", [f.tenant])).rows[0].n,
      revisions: (await pool.query('SELECT count(*)::int AS n FROM grade_revisions WHERE tenant_id=$1', [f.tenant])).rows[0].n,
      audits: (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_REVERTED'", [f.tenant])).rows[0].n,
      outbox: (await pool.query('SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1', [f.tenant])).rows[0].n
    }, before);
  });
});

test('GC06: revert removes only its ledger delta after a capped publication and retains later calibrations', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    let policy = await updatePolicy(pool, f, 0, false);
    const service = new CohortCalibrationService(pool);
    const first = await apply(pool, f, service, '0.5');
    const second = await apply(pool, f, service, '0.2');

    // Simulate a later official publication: the non-calibration score rises to 4.7,
    // while both active increments remain, so the displayed score is capped at 5.0.
    const grade = f.grades[3];
    const current = (await pool.query(`SELECT g.score::text AS score,g.grade_revision,g.grade_revision_id,
      gr.snapshot,gr.session_id FROM grades g JOIN grade_revisions gr
        ON gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id AND gr.revision=g.grade_revision
      WHERE g.tenant_id=$1 AND g.id=$2`, [f.tenant, grade.gradeId])).rows[0];
    const active = await activeIncrements(pool, f, grade.gradeId);
    const composition = composePublishedGrade({
      nonCalibrationPublishedScore: '4.7',
      nonCalibrationSourceRevision: 'synthetic-publication-after-two-calibrations',
      activeCalibrationIncrements: active,
      scaleMax: 5,
      decimals: 1
    });
    assert.equal(Number(composition.effectivePublishedScore), 5);
    const revisionId = `grev_gc06_pub_${crypto.randomUUID()}`;
    const nextRevision = Number(current.grade_revision) + 1;
    const snapshot = {
      reviewRevision: 1,
      sourceSessionRevision: 1,
      exactEffectiveScore: '4.7',
      publishedScore: composition.effectivePublishedScore,
      ...composition
    };
    await pool.query(`INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at)
      VALUES($1,$2,$3,$4,'4.7',$5,$6,'Synthetic later publication',$7,$8)`,
    [f.tenant, revisionId, current.session_id, nextRevision, composition.effectivePublishedScore, JSON.stringify(snapshot), f.teacher, Date.now()]);
    await pool.query('UPDATE grades SET score=$3,grade_revision_id=$4,grade_revision=$5,published_at=$6 WHERE tenant_id=$1 AND id=$2',
      [f.tenant, grade.gradeId, composition.effectivePublishedScore, revisionId, nextRevision, Date.now()]);

    policy = await updatePolicy(pool, f, policy.revision, true);
    const preview = await service.revertPreview(principal(f) as any, first.calibration.id);
    assert.equal(preview.status, 'READY');
    const targetImpact = preview.impacts.find((item: any) => item.gradeId === grade.gradeId);
    assert.equal(Number(targetImpact.beforeScore), 5);
    assert.equal(targetImpact.afterScore, '4.9');
    assert.equal(targetImpact.appliedDelta, '-0.1');
    const result = await service.revert(principal(f) as any, first.calibration.id, {
      expectedSnapshotHash: preview.snapshotHash,
      policyRevision: preview.policyRevision,
      reason: 'Revertir solo el primer ajuste conservando publicación y segundo ajuste.',
      requestKey: `gc06_revert_${crypto.randomUUID()}`
    });
    assert.equal(result.status, 'REVERTED');
    assert.equal(result.calibration.revertsId, first.calibration.id);
    assert.equal(result.affectedCount, first.affectedCount);
    const ledgerItem = (await pool.query(`SELECT applied_delta::text AS visible,calibration_delta::text AS ledger
      FROM cohort_calibration_items WHERE tenant_id=$1 AND calibration_id=$2 AND grade_id=$3`,
    [f.tenant, result.calibration.id, grade.gradeId])).rows[0];
    assert.equal(Number(ledgerItem.visible), -0.1);
    assert.equal(Number(ledgerItem.ledger), -0.5);
    const remaining = await activeIncrements(pool, f, grade.gradeId);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].calibrationId, second.calibration.id);
    assert.equal(Number(remaining[0].appliedDelta), 0.2);
    const projected = (await pool.query('SELECT score::text AS score FROM grades WHERE tenant_id=$1 AND id=$2', [f.tenant, grade.gradeId])).rows[0].score;
    assert.equal(Number(projected), 4.9);
    const replay = await service.revert(principal(f) as any, first.calibration.id, {
      expectedSnapshotHash: preview.snapshotHash,
      policyRevision: preview.policyRevision,
      reason: 'Revertir solo el primer ajuste conservando publicación y segundo ajuste.',
      requestKey: result.calibration.requestKey
    });
    assert.equal(replay.replayed, true);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1 AND kind='REVERT' AND reverts_id=$2", [f.tenant, first.calibration.id])).rows[0].n, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_CALIBRATION_REVERTED'", [f.tenant])).rows[0].n, 1);
  });
});

