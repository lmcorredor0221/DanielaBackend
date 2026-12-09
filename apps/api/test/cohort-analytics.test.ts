import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedCohortFixture } from './helpers/cohort-fixture.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { CohortAnalyticsService } from '../dist/application/analytics/cohort-analytics.service.js';
import { AcademicOfferingAccessService } from '../dist/application/academic/subject-offering-access.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const actor = (f: any, role: string, userId = f.teacher) => ({ tenantId: f.tenant, userId, role });

test('GC03: official cohort selects one current published revision, partitions pending states, and hashes deterministically', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    const service = new CohortAnalyticsService(pool);
    const assignmentId = f.assignments[0].assignmentId;
    const first = await service.section(actor(f, 'docente'), f.section, assignmentId);
    const second = await service.section(actor(f, 'admin', f.admin), f.section, assignmentId);
    assert.equal(first.counts.eligibleCount, 11);
    assert.equal(first.counts.officialIncludedCount, 6);
    assert.equal(first.counts.pendingReviewCount, 1);
    assert.equal(first.counts.unpublishedCount, 1);
    assert.equal(first.counts.notStartedCount, 1);
    assert.equal(first.counts.publishedWithRevisionPendingCount, 1);
    assert.equal(first.counts.retiredWithPublishedGradeCount, 1);
    assert.equal(first.counts.integrityExcludedCount, 1);
    assert.equal(first.statistics?.n, 6);
    assert.deepEqual(first.histogram?.reduce((total, bin) => total + bin.count, 0), 6);
    assert.equal(first.normalReference?.length, 101);
    assert.equal(first.snapshotHash, second.snapshotHash);
    assert.equal(JSON.stringify(second).includes(f.student), false, 'aggregate admin DTO must not include student identifiers');

    const priorHash = first.snapshotHash;
    await pool.query('UPDATE grades SET score=4.5 WHERE tenant_id=$1 AND id=$2', [f.tenant, f.grades[0].gradeId]);
    await pool.query('UPDATE grade_revisions SET published_score=4.5 WHERE tenant_id=$1 AND id=$2', [f.tenant, f.grades[0].gradeRevisionId]);
    const changed = await service.section(actor(f, 'docente'), f.section, assignmentId);
    assert.notEqual(changed.snapshotHash, priorHash);

    await pool.query('INSERT INTO tenant_analytics_thresholds(tenant_id,min_k_anonymity,updated_at) VALUES($1,7,$2) ON CONFLICT(tenant_id) DO UPDATE SET min_k_anonymity=7,updated_at=EXCLUDED.updated_at', [f.tenant, Date.now()]);
    const suppressed = await service.section(actor(f, 'docente'), f.section, assignmentId);
    assert.equal(suppressed.suppression.isSuppressed, true);
    assert.ok(Object.values(suppressed.counts).every(value => value === null), 'suppressed JSON must not expose exact counts');
    assert.equal(suppressed.statistics, null);
    assert.equal(suppressed.histogram, null);
    assert.equal(suppressed.normalReference, null);
    assert.equal(JSON.stringify(suppressed).includes(f.student), false);
  });
});

test('GC03: authorization denies students, former teachers, superadmins and cross-tenant section IDs', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const a = await seedCohortFixture(pool);
    const b = await seedCohortFixture(pool);
    const service = new CohortAnalyticsService(pool);
    const assignmentId = a.assignments[0].assignmentId;
    await assert.rejects(() => service.section(actor(a, 'estudiante', a.student), a.section, assignmentId), error => (error as any).status === 403);
    await assert.rejects(() => service.section(actor(a, 'docente', a.formerTeacher), a.section, assignmentId), error => (error as any).status === 404);
    await assert.rejects(() => service.section({ ...actor(a, 'admin', a.admin), isSuperAdmin: true }, a.section, assignmentId), error => (error as any).status === 403);
    await assert.rejects(() => service.section(actor(a, 'admin', a.admin), b.section, b.assignments[0].assignmentId), error => (error as any).status === 404);
    await assert.rejects(() => service.section(actor(a, 'admin', a.admin), a.section, crypto.randomUUID()), error => (error as any).status === 404);
  });
});

test('GC03: period write guard rejects a closed LEGACY section and allows an active one', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seedCohortFixture(pool);
    const access = new AcademicOfferingAccessService(pool);
    await pool.query("UPDATE academic_periods SET lifecycle_status='CLOSED' WHERE tenant_id=$1 AND id=$2", [f.tenant, f.periodId]);
    await assert.rejects(() => withTenant(pool, f.tenant, client => access.assertGradeWritePeriodOpenInTransaction(client, f.tenant, f.section)), error => (error as any).code === 'ACADEMIC_PERIOD_CLOSED');
    await pool.query("UPDATE academic_periods SET lifecycle_status='ACTIVE' WHERE tenant_id=$1 AND id=$2", [f.tenant, f.periodId]);
    const periodId = await withTenant(pool, f.tenant, client => access.assertGradeWritePeriodOpenInTransaction(client, f.tenant, f.section));
    assert.equal(periodId, f.periodId);
  });
});
