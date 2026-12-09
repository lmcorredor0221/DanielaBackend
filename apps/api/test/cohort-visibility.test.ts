import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedCohortFixture } from './helpers/cohort-fixture.js';
import { EvaluationQueryService } from '../dist/application/evaluation/evaluation-query.js';
import { CohortAnalyticsService } from '../dist/application/analytics/cohort-analytics.service.js';
import { CohortCalibrationService } from '../dist/application/evaluation/cohort-calibration.service.js';
import { DEFAULT_COHORT_POLICY, PgCohortPolicyRepository } from '../dist/infrastructure/pg/cohort-policy.repo.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const actor = (f: any, role: string, userId = f.teacher, isSuperAdmin = false) => ({ tenantId: f.tenant, userId, role, isSuperAdmin });

test('GC09: published grade and calibration attribution stay consistent across teacher, student and institutional views', { timeout: 240000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    const policy = new PgCohortPolicyRepository(pool);
    const policySnapshot = await policy.append({
      tenantId: f.tenant, actorId: f.admin, actorRole: 'admin', expectedRevision: 0,
      policy: { ...DEFAULT_COHORT_POLICY, calibrationEnabled: true, minCohortSize: 5 },
      correlationId: `gc09_policy_${crypto.randomUUID()}`
    });
    const assignmentId = f.assignments[0].assignmentId;
    const apply = new CohortCalibrationService(pool);
    const preview = await apply.preview(actor(f, 'docente') as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' }
    });
    const receipt = await apply.apply(actor(f, 'docente') as any, f.section, {
      assignmentId, parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
      expectedSnapshotHash: preview.snapshotHash, policyRevision: policySnapshot.revision,
      reason: 'Ajuste docente documentado para prueba GC09.', requestKey: `gc09_${crypto.randomUUID()}`
    });
    assert.equal(receipt.status, 'APPLIED');

    const query = new EvaluationQueryService(pool);
    // The fixture's first student intentionally gets a later mismatched session;
    // use an unambiguous published grade so this test targets cohort attribution.
    const studentId = f.publishedStudents[1];
    const grade = f.grades[1];
    const session = (await pool.query('SELECT session_id FROM grade_revisions WHERE tenant_id=$1 AND id=$2', [f.tenant, grade.gradeRevisionId])).rows[0];
    const ledgerRows = await pool.query(`SELECT i.grade_id,i.applied_delta,i.calibration_delta,c.kind,c.reverts_id
      FROM cohort_calibration_items i JOIN cohort_calibrations c ON c.tenant_id=i.tenant_id AND c.id=i.calibration_id
      WHERE i.tenant_id=$1 AND i.student_id=$2`, [f.tenant, studentId]);
    assert.ok(ledgerRows.rowCount > 0, `apply receipt ${receipt.calibration.id} should have a student ledger row`);
    const teacherSection = await query.sectionResults(actor(f, 'docente') as any, f.section);
    const groupGrade = teacherSection.students.find((row: any) => row.id === studentId).assignments.find((row: any) => row.assignmentId === assignmentId);
    assert.equal(groupGrade.publishedGrade, 2.5, `section DTO: ${JSON.stringify(groupGrade)}`);
    const teacherList = await query.section(actor(f, 'docente') as any, f.section);
    const teacherDetail = await query.detail(actor(f, 'docente') as any, grade.evalId);
    const studentDetail = await query.detail(actor(f, 'estudiante', studentId) as any, grade.evalId);
    const studentStatus = await query.status(actor(f, 'estudiante', studentId) as any, session.session_id);
    const studentGrades = await query.myGrades(actor(f, 'estudiante', studentId) as any, f.section);
    const rowCalibration = (row: any) => row.calibration;
    const visibleCalibrations = [
      ['teacher section results', groupGrade.calibration],
      ['teacher evaluation list', rowCalibration(teacherList.find((row: any) => row.id === grade.evalId))],
      ['teacher evaluation detail', teacherDetail.calibration],
      ['student evaluation detail', studentDetail.calibration],
      ['student session status', studentStatus.calibration],
      ['student grade list', studentGrades.find((row: any) => row.assignmentId === assignmentId).calibration]
    ];
    for (const [label, calibration] of visibleCalibrations) {
      assert.deepEqual(calibration, { adjusted: true, activeAdjustmentCount: 1, activeDeltaExact: '0.5000' }, label);
    }
    assert.equal(groupGrade.baseScore, 2);
    assert.equal(groupGrade.publishedGrade, 2.5);
    assert.equal(studentDetail.baseScore, 2);
    assert.equal(studentDetail.finalScore, 2.5);
    assert.equal(studentGrades.find((row: any) => row.assignmentId === assignmentId).baseScore, 2);

    const analytics = new CohortAnalyticsService(pool);
    const summary = await analytics.tenantCalibrationSummary(actor(f, 'admin', f.admin) as any);
    assert.equal(summary.periods.length, 1);
    assert.equal(summary.periods[0].participantCount, 5);
    assert.equal(summary.periods[0].activeStudents, 5);
    assert.equal(summary.periods[0].appliedOperations, 1);
    const safeSummary = JSON.stringify(summary);
    assert.equal(safeSummary.includes(f.student), false);
    assert.equal(safeSummary.includes('Ajuste docente documentado'), false);
    await assert.rejects(() => analytics.tenantCalibrationSummary(actor(f, 'admin', f.admin, true) as any),
      (error: any) => error.status === 403 && error.code === 'FORBIDDEN');

    await pool.query(`INSERT INTO tenant_analytics_thresholds(tenant_id,min_k_anonymity,updated_at)
      VALUES($1,7,$2) ON CONFLICT(tenant_id) DO UPDATE SET min_k_anonymity=7,updated_at=EXCLUDED.updated_at`, [f.tenant, Date.now()]);
    const suppressed = await analytics.tenantCalibrationSummary(actor(f, 'admin', f.admin) as any);
    assert.equal(suppressed.periods[0].isSuppressed, true);
    assert.deepEqual([suppressed.periods[0].participantCount, suppressed.periods[0].activeStudents,
      suppressed.periods[0].appliedOperations, suppressed.periods[0].revertedOperations], [null, null, null, null]);
  });
});
