import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { PgAcademicRepository } from '../dist/infrastructure/pg/academic.repo.js';
import { PgAuditRepository } from '../dist/infrastructure/pg/audit.repo.js';
import { AcademicPeriod, ClassSection, Enrollment, SubjectOffering } from '@plataforma/domain';
import { applyBackfillPlan, createBackfillPlan } from '../../../scripts/backfill-academic-offerings.mjs';

const TEST_URL = process.env.TEST_DATABASE_URL;
const MIGRATION = '0110_mt_subject_offerings.sql';
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db/migrations');

async function applyPreOfferingSchema(pool) {
  const files = fs.readdirSync(migrationsDir)
    .filter(name => name.endsWith('.sql') && name < MIGRATION)
    .sort();
  assert.ok(files.length > 0);
  for (const file of files) await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
}

async function applyCurrentSchemaAfterOfferingMigration(pool) {
  const files = fs.readdirSync(migrationsDir)
    .filter(name => name.endsWith('.sql') && name > MIGRATION)
    .sort();
  for (const file of files) await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
}

function fixtureIds(suffix) {
  return {
    tenantA: `ha01a_ta_${suffix}`,
    tenantB: `ha01a_tb_${suffix}`,
    facultyA: `ha01a_fa_${suffix}`,
    facultyB: `ha01a_fb_${suffix}`,
    subjectA: `ha01a_sa_${suffix}`,
    subjectB: `ha01a_sb_${suffix}`,
    periodA: `ha01a_pa_${suffix}`,
    periodB: `ha01a_pb_${suffix}`,
    teacherA: `ha01a_da_${suffix}`,
    teacherB: `ha01a_db_${suffix}`,
    studentLegacy: `ha01a_sl_${suffix}`,
    studentScoped: `ha01a_ss_${suffix}`,
    studentInvalid: `ha01a_si_${suffix}`,
    legacySection: `ha01a_lsec_${suffix}`,
    legacyEnrollment: `ha01a_len_${suffix}`,
    offeringA: `ha01a_oa_${suffix}`,
    offeringB: `ha01a_ob_${suffix}`
  };
}

async function seedLegacy(pool, f) {
  const now = Date.now();
  for (const tenant of [f.tenantA, f.tenantB]) {
    await pool.query(
      'INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)',
      [tenant, `${tenant}.fixture.invalid`, now]
    );
  }
  for (const [id, tenant, role] of [
    [f.teacherA, f.tenantA, 'docente'],
    [f.teacherB, f.tenantB, 'docente'],
    [f.studentLegacy, f.tenantA, 'estudiante'],
    [f.studentScoped, f.tenantA, 'estudiante'],
    [f.studentInvalid, f.tenantA, 'estudiante']
  ]) {
    await pool.query(
      "INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)",
      [id, tenant, `${id}@fixture.invalid`, role, now]
    );
  }
  await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)', [f.facultyA, f.tenantA, f.facultyB, f.tenantB]);
  await pool.query(
    'INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,false,$3,$4),($5,$6,$5,false,$3,$4)',
    [f.periodA, f.tenantA, now, now + 86400000, f.periodB, f.tenantB]
  );
  await pool.query(
    'INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3),($4,$5,$6,$4,$4,3)',
    [f.subjectA, f.tenantA, f.facultyA, f.subjectB, f.tenantB, f.facultyB]
  );
  await pool.query('INSERT INTO academic_tenant_settings(tenant_id,updated_at) VALUES($1,$2)', [f.tenantA, now]);
  await pool.query(
    "INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count) VALUES($1,$2,$3,'Legacy',$4,'{}',$5,30,1)",
    [f.legacySection, f.tenantA, f.subjectA, f.periodA, f.teacherA]
  );
  await pool.query(
    "INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",
    [f.legacyEnrollment, f.tenantA, f.studentLegacy, f.subjectA, f.legacySection, now]
  );
  return now;
}

test('HA05c0-T02: migración conserva matrículas y habilita unicidad por edición sin abrir tenant PREPARING', { timeout: 180000 }, async t => {
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
  await withTestDb(async (pool, context) => {
    await applyPreOfferingSchema(pool);
    const suffix = crypto.randomBytes(4).toString('hex');
    const f = fixtureIds(suffix);
    const now = await seedLegacy(pool, f);
    const studentB = `ha05c0_student_b_${suffix}`;
    await pool.query(
      "INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'estudiante','local','ACTIVE',$4)",
      [studentB, f.tenantB, `${studentB}@fixture.invalid`, now]
    );

    const transitionFiles = fs.readdirSync(migrationsDir)
      .filter(name => name.endsWith('.sql') && name >= '0110_mt_subject_offerings.sql' && name < '0120_mt_enrollment_scoped_expansion.sql')
      .sort();
    assert.deepEqual(transitionFiles, [
      '0110_mt_subject_offerings.sql', '0111_mt_identity_claims_policy.sql', '0112_mt_oidc_link_flow.sql',
      '0113_mt_roster_import_jobs.sql', '0114_mt_roster_import_row_receipts.sql', '0115_mt_roster_import_job_lifecycle.sql',
      '0116_mt_roster_import_receipt_retention.sql', '0117_mt_roster_import_operation_receipts.sql',
      '0118_mt_curriculum_offering_scope.sql', '0119_mt_workshop_offering_scope.sql'
    ], 'el upgrade se ejecuta sobre el prefijo real del esquema');
    for (const file of transitionFiles) await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));

    const before = (await pool.query('SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution FROM enrollments ORDER BY id')).rows;
    const migrationSql = fs.readFileSync(path.join(migrationsDir, '0120_mt_enrollment_scoped_expansion.sql'), 'utf8');
    const rollbackClient = await pool.connect();
    try {
      await rollbackClient.query('BEGIN');
      await rollbackClient.query(migrationSql);
      assert.equal((await rollbackClient.query("SELECT 1 FROM pg_constraint WHERE conname='uq_enrollment_student_subject' AND connamespace=current_schema()::regnamespace")).rowCount, 0,
        'la ejecución dentro de la transacción alcanza el punto de corte');
      await rollbackClient.query('ROLLBACK');
    } catch (error) {
      await rollbackClient.query('ROLLBACK');
      throw error;
    } finally {
      rollbackClient.release();
    }
    assert.equal((await pool.query("SELECT 1 FROM pg_constraint WHERE conname='uq_enrollment_student_subject' AND connamespace=current_schema()::regnamespace")).rowCount, 1,
      'rollback restaura la unicidad global antes de cualquier activación');
    assert.equal((await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname=current_schema() AND indexname='enrollments_tenant_student_offering_subject_ha05c0_uq'")).rowCount, 0,
      'rollback elimina el índice scoped creado dentro de la transacción');
    assert.deepEqual((await pool.query('SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution FROM enrollments ORDER BY id')).rows, before);

    await pool.query(migrationSql);
    const after = (await pool.query('SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution FROM enrollments ORDER BY id')).rows;
    assert.deepEqual(after, before, 'no se borra ni reescribe la matrícula existente');
    assert.equal((await pool.query("SELECT 1 FROM pg_constraint WHERE conname='uq_enrollment_student_subject' AND connamespace=current_schema()::regnamespace")).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname=current_schema() AND indexname='enrollments_tenant_student_offering_subject_ha05c0_uq'")).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname=current_schema() AND indexname='enrollments_tenant_student_subject_legacy_ha05c0_uq'")).rowCount, 1);
    assert.equal((await pool.query("SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1", [f.tenantA])).rows[0].offering_mode, 'LEGACY',
      'la migración deja offering_mode sin activar');

    const periodA2 = `ha05c0_pa2_${suffix}`;
    await pool.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,false,$3,$4)',
      [periodA2, f.tenantA, now, now + 86400000]);
    await pool.query(
      "INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6)",
      [f.offeringA, f.tenantA, f.subjectA, f.periodA, f.teacherA, now, f.offeringB, periodA2]
    );
    await pool.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE' WHERE tenant_id=$1", [f.tenantA]);
    const scopedInsert = (id: string, student: string, subject: string, offering: string) => pool.query(
      "INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution) VALUES($1,$2,$3,$4,NULL,'ACTIVE',$5,$6,'RESOLVED')",
      [id, f.tenantA, student, subject, now, offering]
    );
    await scopedInsert(`ha05c0_scope_a_${suffix}`, f.studentScoped, f.subjectA, f.offeringA);
    await scopedInsert(`ha05c0_scope_b_${suffix}`, f.studentScoped, f.subjectA, f.offeringB);
    await assert.rejects(scopedInsert(`ha05c0_scope_dup_${suffix}`, f.studentScoped, f.subjectA, f.offeringA),
      (error: any) => error?.code === '23505');
    await assert.rejects(pool.query(
      "INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution) VALUES($1,$2,$3,$4,NULL,'ACTIVE',$5,NULL,'LEGACY_TEMPLATE')",
      [`ha05c0_active_legacy_${suffix}`, f.tenantA, f.studentInvalid, f.subjectA, now]
    ), (error: any) => error?.code === '23514' && error?.constraint === 'enrollments_active_offering_required_ha05c0');

    await pool.query("INSERT INTO academic_tenant_settings(tenant_id,offering_mode,updated_at) VALUES($1,'PREPARING',$2)", [f.tenantB, now]);
    await assert.rejects(pool.query(
      "INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution) VALUES($1,$2,$3,$4,NULL,'ACTIVE',$5,$6,'RESOLVED')",
      [`ha05c0_preparing_scoped_${suffix}`, f.tenantB, studentB, f.subjectB, now, `ha05c0_not_ready_${suffix}`]
    ), (error: any) => error?.code === '23514' && error?.constraint === 'enrollments_offering_mode_required_ha05c0');
    await pool.query(
      "INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,NULL,'ACTIVE',$5)",
      [`ha05c0_preparing_legacy_${suffix}`, f.tenantB, studentB, f.subjectB, now]
    );
    await assert.rejects(pool.query(
      "INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,NULL,'ACTIVE',$5)",
      [`ha05c0_preparing_legacy_dup_${suffix}`, f.tenantB, studentB, f.subjectB, now]
    ), (error: any) => error?.code === '23505');

    t.diagnostic(`Schema efímero ${context.schemaName}: migración de upgrade conservó la fila legacy, amplió unicidad por edición y mantuvo admissions cerradas en PREPARING.`);
  }, { testUrl: TEST_URL, migrate: false });
});

test('HA01a-T01: migración aditiva, RLS, FK compuestas y mapper por edición', { timeout: 180000 }, async t => {
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
  await withTestDb(async pool => {
    await applyPreOfferingSchema(pool);
    assert.equal((await pool.query("SELECT to_regclass(format('%I.%I',current_schema(),'subject_offerings')) AS relation")).rows[0].relation, null, 'el esquema anterior no declara offerings');
    await pool.query(fs.readFileSync(path.join(migrationsDir, MIGRATION), 'utf8'));
    assert.equal(Number((await pool.query('SELECT count(*) FROM subject_offerings')).rows[0].count), 0, 'la migración no inventa offerings');
    assert.equal(Number((await pool.query('SELECT count(*) FROM enrollments')).rows[0].count), 0, 'la migración vacía no crea matrículas');
  }, { testUrl: TEST_URL, migrate: false });

  await withTestDb(async (pool, context) => {
    await applyPreOfferingSchema(pool);
    const suffix = crypto.randomBytes(4).toString('hex');
    const f = fixtureIds(suffix);
    const now = await seedLegacy(pool, f);
    const before = {
      periods: (await pool.query('SELECT id,tenant_id,name,current,start_date,end_date FROM academic_periods ORDER BY id')).rows,
      sections: (await pool.query('SELECT id,tenant_id,subject_id,group_name,period_id,capacity,enrolled_count FROM class_sections ORDER BY id')).rows,
      enrollments: (await pool.query('SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at FROM enrollments ORDER BY id')).rows
    };

    await pool.query(fs.readFileSync(path.join(migrationsDir, MIGRATION), 'utf8'));
    assert.deepEqual((await pool.query('SELECT id,tenant_id,name,current,start_date,end_date FROM academic_periods ORDER BY id')).rows, before.periods);
    assert.deepEqual((await pool.query('SELECT id,tenant_id,subject_id,group_name,period_id,capacity,enrolled_count FROM class_sections ORDER BY id')).rows, before.sections);
    assert.deepEqual((await pool.query('SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at FROM enrollments ORDER BY id')).rows, before.enrollments);
    assert.equal((await pool.query('SELECT offering_mode,offering_revision,readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1', [f.tenantA])).rows[0].offering_mode, 'LEGACY');
    assert.equal((await pool.query('SELECT scope_resolution,offering_id FROM class_sections WHERE id=$1', [f.legacySection])).rows[0].scope_resolution, 'LEGACY_TEMPLATE');

    // Keep the migration-under-test assertions above isolated to 0110, then
    // advance this disposable fixture to the current schema before exercising
    // the current repository (which reads section retirement/history fields).
    await applyCurrentSchemaAfterOfferingMigration(pool);

    const offerDto = { id: f.offeringA, tenantId: f.tenantA, subjectId: f.subjectA, periodId: f.periodA, sourceOfferingId: null, status: 'PREPARING', revision: 1, createdBy: f.teacherA, createdAt: now, updatedAt: now };
    assert.deepEqual(SubjectOffering.create(offerDto).toDto(), offerDto);
    await pool.query(
      "INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$8,$9,$10,'ACTIVE',1,$11,$6,$6)",
      [f.offeringA, f.tenantA, f.subjectA, f.periodA, f.teacherA, now, f.offeringB, f.tenantB, f.subjectB, f.periodB, f.teacherB]
    );

    await pool.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE',offering_revision=1 WHERE tenant_id=$1", [f.tenantA]);
    const auditRepo = new PgAuditRepository(pool);
    const repository = new PgAcademicRepository(pool, auditRepo);
    const period = new AcademicPeriod(`ha01a_newp_${suffix}`, f.tenantA, 'R2028', false, now, now + 86400000, 'CLOSED');
    await repository.savePeriod(period);
    assert.equal((await repository.findPeriodById(f.tenantA, period.id)).lifecycleStatus, 'CLOSED');

    const legacySection = await repository.findSectionById(f.tenantA, f.legacySection);
    assert.equal(legacySection.scopeResolution, 'LEGACY_TEMPLATE');
    const scopedSection = new ClassSection(`ha01a_sec_${suffix}`, f.tenantA, f.subjectA, 'Scoped', f.periodA, {}, f.teacherA, 30, 0, f.offeringA, 'RESOLVED');
    await repository.withWriteTransaction(f.tenantA, async tx => {
      await tx.saveSection(scopedSection, { expectedOfferingRevision: 1 });
      await tx.appendAudit({ id: `ha01a_aud_sec_${suffix}`, tenantId: f.tenantA, actorId: f.teacherA, actorRole: 'docente', action: 'CREAR_SECCION', entity: 'class_section', entityId: scopedSection.id, correlationId: `ha01a_cor_sec_${suffix}`, timestamp: now, metadata: {} });
    });
    const scopedEnrollment = new Enrollment(`ha01a_en_${suffix}`, f.tenantA, f.studentScoped, f.subjectA, scopedSection.id, 'ACTIVE', now, null, f.offeringA, 'RESOLVED');
    await repository.withWriteTransaction(f.tenantA, async tx => {
      await tx.saveEnrollment(scopedEnrollment, { expectedOfferingRevision: 1 });
      await tx.appendAudit({ id: `ha01a_aud_en_${suffix}`, tenantId: f.tenantA, actorId: f.teacherA, actorRole: 'docente', action: 'INSCRIBIR_ESTUDIANTE', entity: 'enrollment', entityId: scopedEnrollment.id, correlationId: `ha01a_cor_en_${suffix}`, timestamp: now, metadata: {} });
    });

    assert.equal((await repository.findSectionById(f.tenantA, scopedSection.id)).offeringId, f.offeringA);
    assert.equal((await repository.listSectionsBySubject(f.tenantA, f.subjectA)).length, 2);
    assert.deepEqual((await repository.listSectionsBySubject(f.tenantA, f.subjectA, { offeringId: null })).map(x => x.id), [f.legacySection]);
    assert.deepEqual((await repository.listSectionsBySubject(f.tenantA, f.subjectA, { offeringId: f.offeringA })).map(x => x.id), [scopedSection.id]);
    assert.deepEqual((await repository.listEnrollmentsByStudent(f.tenantA, f.studentLegacy, { offeringId: null })).map(x => x.id), [f.legacyEnrollment]);
    assert.deepEqual((await repository.listEnrollmentsByStudent(f.tenantA, f.studentScoped, { offeringId: f.offeringA })).map(x => x.offeringId), [f.offeringA]);

    await assert.rejects(
      repository.withWriteTransaction(f.tenantA, tx => tx.saveEnrollment(new Enrollment(`ha01a_bad_${suffix}`, f.tenantA, f.studentInvalid, f.subjectA, scopedSection.id, 'ACTIVE', now, null, f.offeringB, 'RESOLVED'), { expectedOfferingRevision: 1 })),
      error => error.code === 'ACADEMIC_REFERENCE_INVALID' || error.code === '23503'
    );
    await assert.rejects(
      pool.query("UPDATE class_sections SET scope_resolution='RESOLVED',offering_id=NULL WHERE id=$1", [f.legacySection]),
      error => error.code === '23514'
    );
    await assert.rejects(
      pool.query("INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'PREPARING',1,$5,$6,$6)", [`ha01a_wrong_${suffix}`, f.tenantA, f.subjectB, f.periodA, f.teacherA, now]),
      error => error.code === '23503'
    );

    const tenantAOffers = await withTenant(pool, f.tenantA, async client => (await client.query('SELECT id FROM subject_offerings ORDER BY id')).rows.map(row => row.id));
    assert.deepEqual(tenantAOffers, [f.offeringA]);
    await assert.rejects(withTenant(pool, f.tenantA, client => client.query(
      "INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'PREPARING',1,$5,$6,$6)",
      [`ha01a_rls_${suffix}`, f.tenantB, f.subjectB, f.periodB, f.teacherA, now]
    )), error => error.code === '42501');
    t.diagnostic(`Schema ${context.schemaName}: legacy snapshots conserved; filtros/round-trip y RLS tenant comprobados.`);
  }, { testUrl: TEST_URL, migrate: false });
});

test('HA02-T01: backfill estructural inequívoco, por lotes, reanudable y concurrente', { timeout: 180000 }, async t => {
  assert.equal(process.env.TEST_DATABASE_URL, TEST_URL);
  assert.equal(process.env.DATABASE_URL, TEST_URL);
  await withTestDb(async pool => {
    await applyPreOfferingSchema(pool);
    const suffix = crypto.randomBytes(4).toString('hex');
    const f = fixtureIds(suffix);
    const now = await seedLegacy(pool, f);
    const adminA = `ha02_admin_a_${suffix}`;
    const adminB = `ha02_admin_b_${suffix}`;
    const periodA2 = `ha02_period_a2_${suffix}`;
    const sectionA2 = `ha02_section_a2_${suffix}`;
    const enrollmentA2 = `ha02_enrollment_a2_${suffix}`;
    const enrollmentNoSection = `ha02_enrollment_unresolved_${suffix}`;
    const sectionB = `ha02_section_b_${suffix}`;
    await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'admin','local','ACTIVE',$4),($5,$6,$7,$5,'admin','local','ACTIVE',$4)", [adminA,f.tenantA,`${adminA}@fixture.invalid`,now,adminB,f.tenantB,`${adminB}@fixture.invalid`]);
    await pool.query('INSERT INTO academic_tenant_settings(tenant_id,updated_at) VALUES($1,$2)', [f.tenantB,now]);
    await pool.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,false,$3,$4)', [periodA2,f.tenantA,now,now+86400000]);
    await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count) VALUES($1,$2,$3,'Second period',$4,'{}',$5,30,1),($6,$7,$8,'Concurrent tenant',$9,'{}',$10,30,0)", [sectionA2,f.tenantA,f.subjectA,periodA2,f.teacherA,sectionB,f.tenantB,f.subjectB,f.periodB,f.teacherB]);
    const studentNoSection = `ha02_student_no_section_${suffix}`;
    await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'estudiante','local','ACTIVE',$4)", [studentNoSection,f.tenantA,`${studentNoSection}@fixture.invalid`,now]);
    await pool.query("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6),($7,$2,$8,$4,NULL,'ACTIVE',$6)", [enrollmentA2,f.tenantA,f.studentScoped,f.subjectA,sectionA2,now,enrollmentNoSection,studentNoSection]);
    await pool.query(fs.readFileSync(path.join(migrationsDir, MIGRATION), 'utf8'));

    const planA = await createBackfillPlan(pool, { tenantId: f.tenantA, actorId: adminA });
    assert.equal(planA.counts.sections, 2);
    assert.equal(planA.counts.enrollmentsMapped, 2);
    assert.equal(planA.counts.enrollmentsWithoutSection, 1);
    assert.equal(planA.applyAllowed, true);
    await assert.rejects(applyBackfillPlan(pool,planA,{allowedTenantId:f.tenantB,confirmHash:planA.planHash,expectedRevision:0}), error => error.code === 'ACADEMIC_BACKFILL_TENANT_NOT_ALLOWLISTED');
    await assert.rejects(applyBackfillPlan(pool,planA,{allowedTenantId:f.tenantA,confirmHash:'0'.repeat(64),expectedRevision:0}), error => error.code === 'ACADEMIC_BACKFILL_PLAN_HASH_MISMATCH');
    await assert.rejects(applyBackfillPlan(pool,planA,{allowedTenantId:f.tenantA,confirmHash:planA.planHash,expectedRevision:99}), error => error.code === 'ACADEMIC_BACKFILL_REVISION_CONFLICT');
    const beforeDryRun = await withTenant(pool,f.tenantA,async client => ({
      revision: (await client.query('SELECT offering_revision FROM academic_tenant_settings WHERE tenant_id=$1',[f.tenantA])).rows[0].offering_revision,
      offerings: Number((await client.query('SELECT count(*) FROM subject_offerings WHERE tenant_id=$1',[f.tenantA])).rows[0].count),
      sections: (await client.query('SELECT id,offering_id,scope_resolution FROM class_sections WHERE tenant_id=$1 ORDER BY id',[f.tenantA])).rows,
      enrollments: (await client.query('SELECT id,offering_id,scope_resolution FROM enrollments WHERE tenant_id=$1 ORDER BY id',[f.tenantA])).rows
    }));
    assert.equal(Number(beforeDryRun.revision),0);
    assert.equal(beforeDryRun.offerings,0);
    assert.ok(beforeDryRun.sections.every(row => row.offering_id === null && row.scope_resolution === 'LEGACY_TEMPLATE'));
    assert.ok(beforeDryRun.enrollments.every(row => row.offering_id === null && row.scope_resolution === 'LEGACY_TEMPLATE'));

    const interrupted = await applyBackfillPlan(pool,planA,{allowedTenantId:f.tenantA,confirmHash:planA.planHash,expectedRevision:0,batchSize:1,maxBatches:1});
    assert.equal(interrupted.complete,false,'simula una caída después del primer commit por lote');
    assert.equal(interrupted.processedBatches,1);
    assert.equal(interrupted.counts.offeringsCreated,1);
    const resumed = await applyBackfillPlan(pool,planA,{allowedTenantId:f.tenantA,confirmHash:planA.planHash,expectedRevision:interrupted.nextExpectedRevision,batchSize:1});
    assert.equal(resumed.complete,true);
    assert.equal(interrupted.counts.offeringsCreated + resumed.counts.offeringsCreated,2,'una edición estructural por cada uno de los dos períodos');
    assert.equal(interrupted.counts.sectionsResolved + resumed.counts.sectionsResolved,2);
    assert.equal(resumed.counts.enrollmentsResolved,2);
    assert.equal(resumed.counts.enrollmentsUnresolved,1);
    assert.equal(interrupted.processedBatches + resumed.processedBatches,6,'resume vuelve a inspeccionar de forma idempotente el primer lote confirmado antes de procesar las cuatro filas restantes');
    const retry = await applyBackfillPlan(pool,planA,{allowedTenantId:f.tenantA,confirmHash:planA.planHash,expectedRevision:resumed.nextExpectedRevision,batchSize:1});
    assert.equal(retry.complete,true);
    assert.deepEqual(retry.counts,{offeringsCreated:0,sectionsResolved:0,enrollmentsResolved:0,enrollmentsUnresolved:0});
    const finalA = await withTenant(pool,f.tenantA,async client => ({
      revision: Number((await client.query('SELECT offering_revision FROM academic_tenant_settings WHERE tenant_id=$1',[f.tenantA])).rows[0].offering_revision),
      offers: (await client.query('SELECT subject_id,period_id,status,academic_snapshot FROM subject_offerings WHERE tenant_id=$1 ORDER BY period_id',[f.tenantA])).rows,
      sections: (await client.query('SELECT id,period_id,offering_id,scope_resolution FROM class_sections WHERE tenant_id=$1 ORDER BY id',[f.tenantA])).rows,
      enrollments: (await client.query('SELECT id,section_id,offering_id,scope_resolution FROM enrollments WHERE tenant_id=$1 ORDER BY id',[f.tenantA])).rows
    }));
    assert.equal(finalA.offers.length,2,'una edición determinista por materia y período');
    assert.ok(finalA.offers.every(row => row.status === 'PREPARING' && row.academic_snapshot.provenance === 'STRUCTURAL_BACKFILL'));
    assert.equal(finalA.sections.filter(row => row.scope_resolution === 'RESOLVED').length,2);
    assert.equal(finalA.enrollments.find(row => row.id === enrollmentNoSection).scope_resolution,'UNRESOLVED');
    assert.ok(finalA.enrollments.filter(row => row.section_id).every(row => row.scope_resolution === 'RESOLVED'));
    assert.equal(retry.nextExpectedRevision,finalA.revision,'un reintento idempotente no incrementa la revisión');

    const planB = await createBackfillPlan(pool,{tenantId:f.tenantB,actorId:adminB});
    const attempts = await Promise.allSettled([1,2].map(() => applyBackfillPlan(pool,planB,{allowedTenantId:f.tenantB,confirmHash:planB.planHash,expectedRevision:0,batchSize:100})));
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length,1);
    const rejected = attempts.find(result => result.status === 'rejected');
    assert.equal(rejected.reason.code,'ACADEMIC_BACKFILL_REVISION_CONFLICT');
    const tenantBState = await withTenant(pool,f.tenantB,async client => ({
      offers:Number((await client.query('SELECT count(*) FROM subject_offerings WHERE tenant_id=$1',[f.tenantB])).rows[0].count),
      resolved:Number((await client.query("SELECT count(*) FROM class_sections WHERE tenant_id=$1 AND scope_resolution='RESOLVED'",[f.tenantB])).rows[0].count)
    }));
    assert.deepEqual(tenantBState,{offers:1,resolved:1},'la colisión concurrente no duplica edición ni mapping');
    t.diagnostic('Dry-run sin mutación; dos períodos resueltos; matrícula sin sección UNRESOLVED; crash/retry/concurrencia idempotentes en esquema efímero.');
  },{testUrl:TEST_URL,migrate:false});
});
