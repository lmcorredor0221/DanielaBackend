import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { PgCohortCalibrationRepository, type CohortCalibrationRecord } from '../dist/infrastructure/pg/cohort-calibration.repo.js';
import { CohortPolicyRevisionConflict, DEFAULT_COHORT_POLICY, PgCohortPolicyRepository } from '../dist/infrastructure/pg/cohort-policy.repo.js';
import { can } from '@plataforma/domain';

const TEST_URL = process.env.TEST_DATABASE_URL;
const hash = () => crypto.createHash('sha256').update(crypto.randomUUID()).digest('hex');

function calibration(input: Partial<CohortCalibrationRecord> & Pick<CohortCalibrationRecord, 'tenantId' | 'id' | 'actorId' | 'sectionId' | 'assignmentId' | 'periodId'>): CohortCalibrationRecord {
  return {
    kind: 'APPLY', revertsId: null, mode: 'POSITIVE_DELTA', parameters: { mode: 'POSITIVE_DELTA', delta: '0.5' },
    reason: 'Ajuste de evaluación de cohorte por decisión docente.', policySnapshot: DEFAULT_COHORT_POLICY,
    cohortSnapshotHash: hash(), algorithmVersion: 'COHORT_CALIBRATION_V1', requestKey: crypto.randomUUID(), requestHash: hash(),
    createdAt: Date.now(), ...input
  };
}

async function seed(pool: any, suffix: string) {
  const now = Date.now();
  const result: any = {};
  for (const label of ['a', 'b']) {
    const tenant = `gc02_t_${label}_${suffix}`;
    const admin = `gc02_adm_${label}_${suffix}`;
    const student = `gc02_stu_${label}_${suffix}`;
    const faculty = `gc02_fac_${label}_${suffix}`;
    const period = `gc02_per_${label}_${suffix}`;
    const subject = `gc02_sub_${label}_${suffix}`;
    const section = `gc02_sec_${label}_${suffix}`;
    const workshop = `gc02_ws_${label}_${suffix}`;
    const assignment = `gc02_asg_${label}_${suffix}`;
    const session = `gc02_ses_${label}_${suffix}`;
    const grade = `gc02_grade_${label}_${suffix}`;
    const beforeRevision = `gc02_rev0_${label}_${suffix}`;
    const afterRevision = `gc02_rev1_${label}_${suffix}`;
    await pool.query(
      'INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)',
      [tenant, `${tenant}.invalid`, now]
    );
    await pool.query(
      "INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'admin','local','ACTIVE',$4),($5,$2,$6,$5,'estudiante','local','ACTIVE',$4)",
      [admin, tenant, `${admin}@fixture.invalid`, now, student, `${student}@fixture.invalid`]
    );
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)', [faculty, tenant]);
    await pool.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,false,$3,$4)', [period, tenant, now - 1000, now + 100000]);
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)', [subject, tenant, faculty]);
    await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule) VALUES($1,$2,$3,'A',$4,'{}')", [section, tenant, subject, period]);
    await pool.query('INSERT INTO workshops(id,tenant_id,subject_id,title) VALUES($1,$2,$3,$1)', [workshop, tenant, subject]);
    await pool.query("INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,due_date) VALUES($1,$2,$3,$4,1,$5)", [assignment, tenant, workshop, section, now + 50000]);
    await pool.query("INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,started_at,last_activity_at) VALUES($1,$2,$3,$4,1,$5,$5)", [session, tenant, student, assignment, now]);
    await pool.query("INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at) VALUES($1,$2,$3,$4,$5,2,true,$6)", [grade, tenant, assignment, student, section, now]);
    await pool.query(
      "INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at) VALUES($1,$2,$3,1,2,2,'{}','base',$4,$5),($1,$6,$3,2,2.5,2.5,'{}','cohort adjustment',$4,$5)",
      [tenant, beforeRevision, session, admin, now, afterRevision]
    );
    result[label] = { tenant, admin, student, section, period, assignment, session, grade, beforeRevision, afterRevision };
  }
  return result;
}

test('GC02: policy defaults, optimistic concurrency and audit remain tenant-scoped', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seed(pool, crypto.randomBytes(4).toString('hex'));
    const repo = new PgCohortPolicyRepository(pool);
    const [defaultA, defaultB] = await Promise.all([repo.latest(f.a.tenant), repo.latest(f.b.tenant)]);
    assert.equal(defaultA.revision, 0);
    assert.equal(defaultA.policy.calibrationEnabled, false);
    assert.equal(defaultA.policy.minCohortSize, 5);
    assert.equal(defaultA.policy.studentHistoryVisibility, 'OWN_SUMMARY');
    assert.equal(defaultB.revision, 0);

    const nextPolicy = { ...DEFAULT_COHORT_POLICY, calibrationEnabled: true };
    const results = await Promise.allSettled([
      repo.append({ tenantId: f.a.tenant, actorId: f.a.admin, actorRole: 'admin', expectedRevision: 0, policy: nextPolicy, correlationId: 'cor_gc02_race_a' }),
      repo.append({ tenantId: f.a.tenant, actorId: f.a.admin, actorRole: 'admin', expectedRevision: 0, policy: nextPolicy, correlationId: 'cor_gc02_race_b' })
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    assert.ok(rejected.reason instanceof CohortPolicyRevisionConflict);
    assert.equal((await repo.latest(f.a.tenant)).revision, 1);
    assert.equal((await repo.latest(f.b.tenant)).revision, 0);
    const audit = await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_POLICY_UPDATED'", [f.a.tenant]);
    assert.equal(audit.rows[0].n, 1);
    await assert.rejects(() => repo.append({ tenantId: f.a.tenant, actorId: f.a.admin, actorRole: 'admin', expectedRevision: 0, policy: nextPolicy, correlationId: 'cor_gc02_stale' }), CohortPolicyRevisionConflict);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND action='COHORT_POLICY_UPDATED'", [f.a.tenant])).rows[0].n, 1);
  });
});

test('GC02: append-only ledger enforces RLS, tenant-safe FKs, request idempotency and one reversal', { timeout: 180000 }, async () => {
  assert.ok(TEST_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    const f = await seed(pool, crypto.randomBytes(4).toString('hex'));
    const repo = new PgCohortCalibrationRepository(pool);
    const a = calibration({ tenantId: f.a.tenant, id: `gc02_cal_a_${crypto.randomUUID()}`, actorId: f.a.admin, sectionId: f.a.section, assignmentId: f.a.assignment, periodId: f.a.period });
    const b = calibration({ tenantId: f.b.tenant, id: `gc02_cal_b_${crypto.randomUUID()}`, actorId: f.b.admin, sectionId: f.b.section, assignmentId: f.b.assignment, periodId: f.b.period });
    await withTenant(pool, f.a.tenant, client => repo.appendWithinTransaction(client, a));
    await withTenant(pool, f.b.tenant, client => repo.appendWithinTransaction(client, b));

    const hiddenB = await withTenant(pool, f.a.tenant, async client => (await client.query('SELECT id FROM cohort_calibrations WHERE tenant_id=$1', [f.b.tenant])).rows);
    assert.deepEqual(hiddenB, []);
    await assert.rejects(() => withTenant(pool, f.a.tenant, client => repo.appendWithinTransaction(client, { ...b, id: `gc02_cross_${crypto.randomUUID()}` })), error => (error as any).code === '42501');

    const item = {
      tenantId: f.a.tenant, calibrationId: a.id, calibrationKind: 'APPLY' as const, gradeId: f.a.grade,
      studentId: f.a.student, sessionId: f.a.session, beforeRevisionId: f.a.beforeRevision,
      afterRevisionId: f.a.afterRevision, beforeScore: '2.0000', afterScore: '2.5000', appliedDelta: '0.5000'
    };
    await withTenant(pool, f.a.tenant, client => repo.appendItemWithinTransaction(client, item));
    const visibleAItems = await repo.listItems(f.a.tenant, a.id);
    assert.equal(visibleAItems.length, 1);
    assert.equal((await repo.listItems(f.b.tenant, a.id)).length, 0);

    await assert.rejects(() => withTenant(pool, f.a.tenant, client => client.query('UPDATE cohort_calibrations SET reason=$2 WHERE tenant_id=$1 AND id=$3', [f.a.tenant, 'changed', a.id])), error => (error as any).code === '42501');
    await assert.rejects(() => withTenant(pool, f.a.tenant, client => client.query('DELETE FROM cohort_calibration_items WHERE tenant_id=$1 AND calibration_id=$2', [f.a.tenant, a.id])), error => (error as any).code === '42501');
    assert.equal((await repo.findById(f.a.tenant, a.id)).id, a.id);

    const duplicateKey = { ...a, id: `gc02_dup_${crypto.randomUUID()}` };
    await assert.rejects(() => withTenant(pool, f.a.tenant, client => repo.appendWithinTransaction(client, duplicateKey)), error => (error as any).code === '23505');
    const revert = { ...a, id: `gc02_revert_${crypto.randomUUID()}`, kind: 'REVERT' as const, revertsId: a.id, requestKey: crypto.randomUUID(), requestHash: hash() };
    await withTenant(pool, f.a.tenant, client => repo.appendWithinTransaction(client, revert));
    await assert.rejects(() => withTenant(pool, f.a.tenant, client => repo.appendWithinTransaction(client, { ...revert, id: `gc02_revert2_${crypto.randomUUID()}`, requestKey: crypto.randomUUID() })), error => (error as any).code === '23505');
    await assert.rejects(() => withTenant(pool, f.a.tenant, client => client.query('DELETE FROM grades WHERE tenant_id=$1 AND id=$2', [f.a.tenant, f.a.grade])), error => (error as any).code === '23001');
  });
});

test('GC02: cohort RBAC is explicit by institutional role', () => {
  const tenantId = 'tenant_gc02';
  assert.equal(can({ userId: 'admin', tenantId, role: 'admin' }, 'cohort:policy:manage'), true);
  assert.equal(can({ userId: 'teacher', tenantId, role: 'docente' }, 'cohort:policy:manage'), false);
  assert.equal(can({ userId: 'student', tenantId, role: 'estudiante' }, 'cohort:policy:manage'), false);
  assert.equal(can({ userId: 'teacher', tenantId, role: 'docente' }, 'cohort:calibrate'), true);
  assert.equal(can({ userId: 'admin', tenantId, role: 'admin' }, 'cohort:calibrate'), false);
});
