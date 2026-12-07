import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ClassSection } from '@plataforma/domain';
import { withMtFixture } from './helpers/mt-fixture.js';

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

test('HA09c-T07 / IM02a-T01: fila durable usa revision de oferta separada del gate tenant', { timeout: 180000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const [{ PgAcademicRepository, PgAuditRepository }, { PgRosterImportRepository }, { PgUserRepository }, { RosterImportApplier }] = await Promise.all([
      import('../dist/infrastructure/pg/index.js'),
      import('../dist/infrastructure/pg/roster-import.repo.js'),
      import('../dist/infrastructure/pg/user.repo.js'),
      import('../dist/application/roster-import-applier.js')
    ]);
    const { apiPool, assertTenantContext, tenants, actors, academic, schemaName, clock } = fixture;
    const tenantId = tenants.A;
    const suffix = crypto.randomBytes(6).toString('hex');
    const currentOfferingId = `im02a_cur_${suffix}`;
    const historyOfferingId = `im02a_old_${suffix}`;
    const currentSectionId = `im02a_sec_${suffix}`;
    const seatSectionId = `im02a_seat_${suffix}`;
    const teacherSectionId = `im02a_tch_${suffix}`;
    const now = clock.now();
    const userRepo = new PgUserRepository(apiPool);
    const auditRepo = new PgAuditRepository(apiPool);
    const academicRepo = new PgAcademicRepository(apiPool, auditRepo);
    const rosterRepo = new PgRosterImportRepository(apiPool);
    const applier = new RosterImportApplier(userRepo, academicRepo, rosterRepo, () => now);

    await assertTenantContext(tenantId, async client => {
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
        VALUES($1,'ACTIVE',7,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='ACTIVE',offering_revision=7,updated_at=EXCLUDED.updated_at`, [tenantId, now]);
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',8,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',7,$5,$6,$6)`,
        [currentOfferingId, tenantId, academic.subjectA, academic.periodA2, actors.adminA.id, now,
          historyOfferingId, academic.periodA1]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED',enrolled_count=0
        WHERE tenant_id=$1 AND id=$2`, [tenantId, academic.sectionA, historyOfferingId]);
      await client.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED')`,
        [`im02a_hist_${suffix}`, tenantId, actors.studentA.id, academic.subjectA, academic.sectionA, now, historyOfferingId]);
      await client.query(`UPDATE class_sections SET enrolled_count=1 WHERE tenant_id=$1 AND id=$2`, [tenantId, academic.sectionA]);
    });
    for (const [id, name, capacity] of [
      [currentSectionId, 'Reentry', 4], [seatSectionId, 'Last seat', 1], [teacherSectionId, 'Teacher assignment', 4]
    ]) {
      const section = ClassSection.create({ id, tenantId, subjectId: academic.subjectA, groupName: name,
        periodId: academic.periodA2, schedule: {}, teacherId: null, capacity, offeringId: currentOfferingId, scopeResolution: 'RESOLVED' });
      await academicRepo.withWriteTransaction(tenantId, unit => unit.saveSection(section, { expectedOfferingRevision: 7 }));
    }

    const createJob = async (rowNumber, email, name, role, actions, { jobOffering = currentOfferingId, jobRevision = 8 } = {}) => {
      const row = { rowNumber, email, name, outcome: 'READY', conflicts: [], expectedOfferingRevision: jobRevision, actions };
      const requestId = `im02a_${suffix}_${rowNumber}_${crypto.randomBytes(3).toString('hex')}`;
      return rosterRepo.createPreview({
        id: `im02a_job_${crypto.randomBytes(8).toString('hex')}`, tenantId, actorId: actors.adminA.id,
        requestId, requestSha256: digest(requestId), csvSha256: digest(`${email}:${rowNumber}`), optionsSha256: digest(jobOffering),
        offeringId: jobOffering, subjectId: academic.subjectA,
        periodId: jobOffering === historyOfferingId ? academic.periodA1 : academic.periodA2,
        offeringRevision: jobRevision,
        counts: { totalRows: 1, readyRows: 1, noOpRows: 0, conflictRows: 0,
          userCreates: actions.some(action => action.type === 'CREATE_USER') ? 1 : 0,
          enrollments: actions.some(action => action.type === 'ENROLL_STUDENT') ? 1 : 0,
          teacherAssignments: actions.some(action => action.type === 'ASSIGN_TEACHER') ? 1 : 0 },
        rows: [row], createdAt: now, expiresAt: now + 86_400_000, piiExpiresAt: now + 7 * 86_400_000
      });
    };
    const studentActions = (email, name, sectionId, revision = 8, create = true) => [
      ...(create ? [{ type: 'CREATE_USER', email, name, role: 'estudiante' }] : []),
      { type: 'ENROLL_STUDENT', email, role: 'estudiante', sectionId, expectedOfferingRevision: revision }
    ];
    const apply = (job, rowNumber = 2, actorId = actors.adminA.id) => applier.applyRowInTransaction(tenantId, job.id, rowNumber, actorId, `cor_${suffix}`);

    // A hard enrollment write failure after inserting the new user rolls the entire row back.
    const failEmail = `rollback-${suffix}@mt-a.test`;
    const failedJob = await createJob(2, failEmail, 'Rollback student', 'estudiante', studentActions(failEmail, 'Rollback student', currentSectionId));
    await assert.rejects(apply(failedJob, 2, actors.adminB.id), (error) => error?.status === 403,
      'el administrador de tenant B no puede aplicar un job del tenant A');
    const trigger = `im02a_reject_${suffix}`;
    const fn = `im02a_reject_fn_${suffix}`;
    await apiPool.query(`CREATE FUNCTION "${schemaName}"."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.offering_id = TG_ARGV[0] THEN RAISE EXCEPTION 'forced enrollment failure' USING ERRCODE='XX000'; END IF; RETURN NEW; END $$`);
    await apiPool.query(`CREATE TRIGGER "${trigger}" BEFORE INSERT ON "${schemaName}".enrollments
      FOR EACH ROW EXECUTE FUNCTION "${schemaName}"."${fn}"('${currentOfferingId}')`);
    await assert.rejects(apply(failedJob), /forced enrollment failure/);
    await apiPool.query(`DROP TRIGGER "${trigger}" ON "${schemaName}".enrollments; DROP FUNCTION "${schemaName}"."${fn}"()`);
    const rolledBack = await assertTenantContext(tenantId, async client => {
      const result = await client.query(`SELECT
        (SELECT count(*)::int FROM users WHERE tenant_id=$1 AND email=$2) AS users,
        (SELECT count(*)::int FROM enrollments WHERE tenant_id=$1 AND offering_id=$3) AS current_enrollments,
        (SELECT count(*)::int FROM audit_events WHERE tenant_id=$1 AND entity_id=$4) AS audits,
        (SELECT count(*)::int FROM roster_import_row_receipts WHERE tenant_id=$1 AND job_id=$4 AND row_number=2) AS receipts`,
        [tenantId, failEmail, currentOfferingId, failedJob.id]);
      return result.rows[0];
    });
    assert.deepEqual(rolledBack, { users: 0, current_enrollments: 0, audits: 0, receipts: 0 });

    // The preview's target offer is revision 8 while the tenant-level write gate remains revision 7.
    // This must not be mistaken for a stale tenant gate.
    const reentryEmail = actors.studentA.email;
    const reentryJob = await createJob(2, reentryEmail, 'MT Fixture studentA', 'estudiante', studentActions(reentryEmail, 'MT Fixture studentA', currentSectionId, 8, false));
    const reentryResult = await apply(reentryJob);
    assert.equal(reentryResult.status, 'APPLIED', 'la revision de oferta 8 no sustituye el CAS global del tenant en 7');
    assert.equal(reentryResult.resultCode, 'ENROLLMENT_CREATED');
    assert.equal((await apply(reentryJob)).replayed, true, 'el recibo hace idempotente el reintento');
    const reentryCount = await assertTenantContext(tenantId, async client => Number((await client.query(
      'SELECT count(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND student_id=$2 AND offering_id=$3 AND status=\'ACTIVE\'',
      [tenantId, actors.studentA.id, currentOfferingId])).rows[0].count));
    assert.equal(reentryCount, 1, 'el recursante conserva A y obtiene su matrícula en la oferta B');

    // Concurrent imports for the last seat serialize; the losing user's creation rolls back.
    const raceRows = await Promise.all(['race1', 'race2'].map(async tag => {
      const email = `${tag}-${suffix}@mt-a.test`;
      const job = await createJob(2, email, tag, 'estudiante', studentActions(email, tag, seatSectionId));
      return { email, job };
    }));
    const race = await Promise.all(raceRows.map(item => apply(item.job)));
    assert.equal(race.filter(result => result.status === 'APPLIED').length, 1);
    assert.equal(race.filter(result => result.status === 'CONFLICT').length, 1);
    const racePersisted = await assertTenantContext(tenantId, async client => {
      const result = await client.query(`SELECT
        (SELECT count(*)::int FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE') AS enrollments,
        (SELECT count(*)::int FROM users WHERE tenant_id=$1 AND email=ANY($3::text[])) AS users,
        (SELECT count(*)::int FROM roster_import_row_receipts WHERE tenant_id=$1 AND job_id=ANY($4::text[])) AS receipts`,
        [tenantId, seatSectionId, raceRows.map(item => item.email), raceRows.map(item => item.job.id)]);
      return result.rows[0];
    });
    assert.deepEqual(racePersisted, { enrollments: 1, users: 1, receipts: 2 });

    // A teacher is activated and assigned without a student enrollment.
    const teacherEmail = `new-teacher-${suffix}@mt-a.test`;
    const teacherJob = await createJob(2, teacherEmail, 'New Teacher', 'docente', [
      { type: 'CREATE_USER', email: teacherEmail, name: 'New Teacher', role: 'docente' },
      { type: 'ASSIGN_TEACHER', email: teacherEmail, role: 'docente', sectionId: teacherSectionId, expectedOfferingRevision: 8 }
    ]);
    assert.equal((await apply(teacherJob)).status, 'APPLIED');
    const teacherState = await assertTenantContext(tenantId, async client => {
      const result = await client.query(`SELECT u.id AS user_id,u.status AS user_status,s.teacher_id,
        (SELECT count(*)::int FROM enrollments e WHERE e.tenant_id=u.tenant_id AND e.student_id=u.id) AS enrollments
        FROM users u JOIN class_sections s ON s.tenant_id=u.tenant_id
        WHERE u.tenant_id=$1 AND u.email=$2 AND s.id=$3`, [tenantId, teacherEmail, teacherSectionId]);
      return result.rows[0];
    });
    assert.equal(teacherState.user_status, 'ACTIVE');
    assert.equal(teacherState.teacher_id, teacherState.user_id);
    assert.equal(teacherState.enrollments, 0);

    // Persisted action revisions must agree with the preview job before any write.
    const mismatchEmail = `revision-${suffix}@mt-a.test`;
    const mismatchJob = await createJob(2, mismatchEmail, 'Wrong Revision', 'estudiante', studentActions(mismatchEmail, 'Wrong Revision', currentSectionId, 9));
    const mismatch = await apply(mismatchJob);
    assert.equal(mismatch.status, 'CONFLICT');
    assert.equal(mismatch.resultCode, 'PREVIEW_REVISION_MISMATCH');
    const mismatchUserCount = await assertTenantContext(tenantId, async client => Number((await client.query(
      'SELECT count(*)::int AS count FROM users WHERE tenant_id=$1 AND email=$2', [tenantId, mismatchEmail])).rows[0].count));
    assert.equal(mismatchUserCount, 0);

    // A suspended gate rejects before user creation; the fixture's existing receipt is restored verbatim.
    const suspendedEmail = `suspended-${suffix}@mt-a.test`;
    const suspendedJob = await createJob(2, suspendedEmail, 'Suspended Student', 'estudiante', studentActions(suspendedEmail, 'Suspended Student', currentSectionId));
    const priorReceipt = await assertTenantContext(tenantId, async client => (await client.query(
      'SELECT readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1', [tenantId])).rows[0].readiness_receipt);
    await assertTenantContext(tenantId, client => client.query(`UPDATE academic_tenant_settings
      SET readiness_receipt=COALESCE(readiness_receipt,'{}'::jsonb) || '{"suspension":{"status":"SUSPENDED"}}'::jsonb
      WHERE tenant_id=$1`, [tenantId]));
    const suspended = await apply(suspendedJob);
    assert.equal(suspended.status, 'CONFLICT');
    const suspendedEffects = await assertTenantContext(tenantId, async client => (await client.query(`SELECT
      (SELECT count(*)::int FROM users WHERE tenant_id=$1 AND email=$2) AS users,
      (SELECT count(*)::int FROM enrollments e JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id WHERE u.tenant_id=$1 AND u.email=$2) AS enrollments`,
      [tenantId, suspendedEmail])).rows[0]);
    assert.deepEqual(suspendedEffects, { users: 0, enrollments: 0 });
    await assertTenantContext(tenantId, client => client.query('UPDATE academic_tenant_settings SET readiness_receipt=$2::jsonb WHERE tenant_id=$1',
      [tenantId, priorReceipt == null ? null : JSON.stringify(priorReceipt)]));

    // The offer revision can become stale after apply was queued; no partial user/enrollment may be created.
    const staleEmail = `stale-${suffix}@mt-a.test`;
    const staleJob = await createJob(2, staleEmail, 'Stale Offer Student', 'estudiante', studentActions(staleEmail, 'Stale Offer Student', currentSectionId));
    await assertTenantContext(tenantId, client => client.query('UPDATE subject_offerings SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [tenantId, currentOfferingId]));
    const stale = await apply(staleJob);
    assert.equal(stale.status, 'CONFLICT');
    const staleEffects = await assertTenantContext(tenantId, async client => (await client.query(`SELECT
      (SELECT count(*)::int FROM users WHERE tenant_id=$1 AND email=$2) AS users,
      (SELECT count(*)::int FROM enrollments e JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id WHERE u.tenant_id=$1 AND u.email=$2) AS enrollments`,
      [tenantId, staleEmail])).rows[0]);
    assert.deepEqual(staleEffects, { users: 0, enrollments: 0 });

    const foreignReceiptCount = await fixture.assertTenantContext(tenants.B, async client => Number((await client.query(
      'SELECT count(*)::int AS count FROM roster_import_row_receipts WHERE tenant_id=$1', [tenantId])).rows[0].count));
    assert.equal(foreignReceiptCount, 0, 'RLS impide que tenant B consulte recibos del tenant A');
  });
  assert.equal(cleanup.schemaDropped, true);
  assert.equal(cleanup.deletedFixtureTenants, 2);
  for (const residual of Object.values(cleanup.residuals)) {
    for (const count of Object.values(residual)) assert.equal(Number(count), 0, 'el teardown elimina filas del tenant fixture');
  }
});
