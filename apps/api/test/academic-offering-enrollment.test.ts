import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { ClassSection, Enrollment } from '@plataforma/domain';
import { PgAcademicRepository, PgAuditRepository } from '../dist/infrastructure/pg/index.js';

const TEST_URL = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const now = () => Date.now();

function audit(tenantId: string, actorId: string, action: string, entity: string, entityId: string) {
  return {
    id: `aud_ha03_${crypto.randomUUID()}`,
    tenantId,
    actorId,
    actorRole: 'admin' as const,
    action,
    entity,
    entityId,
    correlationId: `cor_ha03_${crypto.randomUUID()}`,
    timestamp: now(),
    metadata: {}
  };
}

test('HA03-T01: matrícula, sección, capacidad y auditoría comparten transacción y edición', { timeout: 180000 }, async () => {
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
  await withTestDb(async (pool, { schemaName }) => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const f = {
      tenant: `ha03_t_${suffix}`, otherTenant: `ha03_ot_${suffix}`,
      admin: `ha03_a_${suffix}`, teacher: `ha03_d_${suffix}`,
      students: Array.from({ length: 6 }, (_, i) => `ha03_s${i}_${suffix}`),
      faculty: `ha03_f_${suffix}`, subject: `ha03_sub_${suffix}`,
      periodA: `ha03_pa_${suffix}`, periodB: `ha03_pb_${suffix}`,
      otherFaculty: `ha03_of_${suffix}`, otherSubject: `ha03_os_${suffix}`, otherPeriod: `ha03_op_${suffix}`,
      offeringA: `ha03_oa_${suffix}`, offeringB: `ha03_ob_${suffix}`, otherOffering: `ha03_oo_${suffix}`,
      sectionA: `ha03_sec_a_${suffix}`, sectionA2: `ha03_sec_a2_${suffix}`, sectionA3: `ha03_sec_a3_${suffix}`,
      sectionB: `ha03_sec_b_${suffix}`, legacySection: `ha03_sec_l_${suffix}`
    };
    const timestamp = now();
    await pool.query(
      `INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,
      [f.tenant, `${f.tenant}.fixture.invalid`, timestamp, f.otherTenant, `${f.otherTenant}.fixture.invalid`]
    );
    for (const [id, tenantId, role] of [
      [f.admin, f.tenant, 'admin'], [f.teacher, f.tenant, 'docente'],
      ...f.students.map(id => [id, f.tenant, 'estudiante']),
      [`ha03_other_admin_${suffix}`, f.otherTenant, 'admin']
    ]) {
      await pool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`,
        [id, tenantId, `${id}@fixture.invalid`, role, timestamp]
      );
    }
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)',
      [f.faculty, f.tenant, f.otherFaculty, f.otherTenant]);
    await pool.query(
      `INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
       ($1,$3,'Period A',false,$5,$6),($2,$3,'Period B',false,$5,$6),($4,$7,'Other Period',false,$5,$6)`,
      [f.periodA, f.periodB, f.tenant, f.otherPeriod, timestamp, timestamp + 86400000, f.otherTenant]
    );
    await pool.query(
      `INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES
       ($1,$2,$3,'HA03-A','Materia A',3),($4,$5,$6,'HA03-B','Materia B',3)`,
      [f.subject, f.tenant, f.faculty, f.otherSubject, f.otherTenant, f.otherFaculty]
    );
    await pool.query(
      `INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'LEGACY',7,$2),($3,'ACTIVE',7,$2)`,
      [f.tenant, timestamp, f.otherTenant]
    );
    await pool.query(
      `INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
       ($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6),($9,$10,$11,$12,'ACTIVE',1,$13,$6,$6)`,
      [f.offeringA, f.tenant, f.subject, f.periodA, f.admin, timestamp, f.offeringB, f.periodB,
        f.otherOffering, f.otherTenant, f.otherSubject, f.otherPeriod, `ha03_other_admin_${suffix}`]
    );
    await pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count)
       VALUES($1,$2,$3,'Legacy',$4,'{}',$5,3,0)`, [f.legacySection, f.tenant, f.subject, f.periodA, f.teacher]
    );

    const auditRepo = new PgAuditRepository(pool);
    const repo = new PgAcademicRepository(pool, auditRepo);
    const section = (id: string, offeringId: string, periodId: string, capacity: number) =>
      new ClassSection(id, f.tenant, f.subject, id, periodId, {}, f.teacher, capacity, 0, offeringId, 'RESOLVED');
    const enroll = (id: string, studentId: string, sectionId: string | null, offeringId: string | null) =>
      new Enrollment(id, f.tenant, studentId, f.subject, sectionId, sectionId ? 'ACTIVE' : 'PENDING_GROUP', now(), null,
        offeringId, offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE');
    const legacyEnrollment = enroll(`ha03_legacy_${suffix}`, f.students[4], f.legacySection, null);
    await repo.withWriteTransaction(f.tenant, async tx => {
      await tx.saveEnrollment(legacyEnrollment);
      await tx.appendAudit(audit(f.tenant, f.admin, 'INSCRIBIR_ESTUDIANTE', 'enrollment', legacyEnrollment.id));
    });
    await pool.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE' WHERE tenant_id=$1", [f.tenant]);
    for (const [item, offeringId, periodId, capacity] of [
      [f.sectionA, f.offeringA, f.periodA, 1], [f.sectionA2, f.offeringA, f.periodA, 3],
      [f.sectionA3, f.offeringA, f.periodA, 3], [f.sectionB, f.offeringB, f.periodB, 3]
    ] as const) {
      await repo.withWriteTransaction(f.tenant, async tx => {
        await tx.saveSection(section(item, offeringId, periodId, capacity), { expectedOfferingRevision: 7 });
        await tx.appendAudit(audit(f.tenant, f.admin, 'CREAR_SECCION', 'class_section', item));
      });
    }
    assert.equal((await repo.withWriteTransaction(f.tenant, tx => tx.findSectionById(f.sectionA)))?.offeringId, f.offeringA);
    const otherSection = `ha03_foreign_section_${suffix}`;
    await pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
       VALUES($1,$2,$3,'Other',$4,'{}',NULL,2,0,$5,'RESOLVED')`,
      [otherSection, f.otherTenant, f.otherSubject, f.otherPeriod, f.otherOffering]
    );
    assert.equal(await repo.withWriteTransaction(f.tenant, tx => tx.findSectionById(otherSection)), null, 'el identificador de otro tenant no se filtra');

    const concurrent = await Promise.allSettled(f.students.slice(0, 2).map((studentId, index) =>
      repo.withWriteTransaction(f.tenant, async tx => {
        const enrollment = enroll(`ha03_concurrent_${index}_${suffix}`, studentId, f.sectionA, f.offeringA);
        await tx.saveEnrollment(enrollment, { expectedOfferingRevision: 7 });
        await tx.appendAudit(audit(f.tenant, f.admin, 'INSCRIBIR_ESTUDIANTE', 'enrollment', enrollment.id));
      })
    ));
    assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1, 'un solo estudiante recibe el último cupo');
    const rejected = concurrent.find(result => result.status === 'rejected') as any;
    assert.equal((rejected.reason as any).code, 'SECTION_CAPACITY_CONFLICT');
    assert.equal(Number((await pool.query('SELECT count(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status=$3', [f.tenant, f.sectionA, 'ACTIVE'])).rows[0].count), 1);
    assert.equal(Number((await pool.query('SELECT enrolled_count FROM class_sections WHERE tenant_id=$1 AND id=$2', [f.tenant, f.sectionA])).rows[0].enrolled_count), 1);

    const triggerName = `ha03_fail_audit_${suffix}`;
    const fnName = `ha03_reject_audit_${suffix}`;
    await pool.query(`CREATE FUNCTION "${schemaName}"."${fnName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='HA03_FAIL_AUDIT' THEN RAISE EXCEPTION 'forced test audit failure'; END IF; RETURN NEW; END $$;`);
    await pool.query(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON "${schemaName}".audit_events FOR EACH ROW EXECUTE FUNCTION "${schemaName}"."${fnName}"();`);
    const rollbackEnrollment = enroll(`ha03_rollback_${suffix}`, f.students[2], f.sectionA2, f.offeringA);
    await assert.rejects(repo.withWriteTransaction(f.tenant, async tx => {
      await tx.saveEnrollment(rollbackEnrollment, { expectedOfferingRevision: 7 });
      await tx.appendAudit(audit(f.tenant, f.admin, 'HA03_FAIL_AUDIT', 'enrollment', rollbackEnrollment.id));
    }), /forced test audit failure/);
    await pool.query(`DROP TRIGGER "${triggerName}" ON "${schemaName}".audit_events; DROP FUNCTION "${schemaName}"."${fnName}"();`);
    assert.equal(Number((await pool.query('SELECT count(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND id=$2', [f.tenant, rollbackEnrollment.id])).rows[0].count), 0, 'el fallo de auditoría revierte la matrícula');
    assert.equal(Number((await pool.query('SELECT enrolled_count FROM class_sections WHERE tenant_id=$1 AND id=$2', [f.tenant, f.sectionA2])).rows[0].enrolled_count), 0, 'el contador también revierte');
    assert.equal(Number((await pool.query('SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1 AND action=$2', [f.tenant, 'HA03_FAIL_AUDIT'])).rows[0].count), 0);

    const scopedEnrollment = enroll(`ha03_move_${suffix}`, f.students[3], f.sectionA2, f.offeringA);
    await repo.withWriteTransaction(f.tenant, async tx => {
      await tx.saveEnrollment(scopedEnrollment, { expectedOfferingRevision: 7 });
      await tx.appendAudit(audit(f.tenant, f.admin, 'INSCRIBIR_ESTUDIANTE', 'enrollment', scopedEnrollment.id));
    });
    await assert.rejects(repo.withWriteTransaction(f.tenant, tx => tx.assignEnrollmentSection(scopedEnrollment.id, f.sectionB, { expectedOfferingRevision: 7 })),
      (error: any) => error?.code === 'ACADEMIC_CONTEXT_REQUIRED');
    assert.equal((await repo.withWriteTransaction(f.tenant, tx => tx.assignEnrollmentSection(scopedEnrollment.id, f.sectionA3, { expectedOfferingRevision: 7 })))?.sectionId, f.sectionA3,
      'se permite la transferencia dentro de la misma edición');

    await assert.rejects(repo.withWriteTransaction(f.tenant, tx => tx.assignEnrollmentSection(legacyEnrollment.id, f.sectionA2, { expectedOfferingRevision: 7 })),
      (error: any) => error?.code === 'ACADEMIC_CONTEXT_REQUIRED');
    await assert.rejects(repo.withWriteTransaction(f.tenant, tx => tx.saveEnrollment(enroll(`ha03_missing_context_${suffix}`, f.students[5], f.sectionA2, null))),
      (error: any) => error?.code === 'ACADEMIC_CONTEXT_REQUIRED');
  }, { testUrl: TEST_URL });
});

test('HA05c0-T01: una matrícula por edición permite períodos distintos y conserva el gate antes de HA09c', { timeout: 180000 }, async () => {
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
  await withTestDb(async pool => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const f = {
      tenant: `ha05c0_t_${suffix}`, admin: `ha05c0_a_${suffix}`, student: `ha05c0_s_${suffix}`,
      raceStudent: `ha05c0_rs_${suffix}`, otherTenant: `ha05c0_ot_${suffix}`, otherAdmin: `ha05c0_oa_${suffix}`,
      faculty: `ha05c0_f_${suffix}`, subject: `ha05c0_sub_${suffix}`,
      otherFaculty: `ha05c0_of_${suffix}`, otherSubject: `ha05c0_os_${suffix}`,
      periodA: `ha05c0_pa_${suffix}`, periodB: `ha05c0_pb_${suffix}`,
      otherPeriod: `ha05c0_op_${suffix}`, offerA: `ha05c0_o1_${suffix}`, offerB: `ha05c0_o2_${suffix}`,
      otherOffer: `ha05c0_oo_${suffix}`
    };
    const timestamp = now();
    await pool.query('INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)',
      [f.tenant, `${f.tenant}.fixture.invalid`, timestamp, f.otherTenant, `${f.otherTenant}.fixture.invalid`]);
    await pool.query(
      `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
       ($1,$3,$4,$1,'admin','local','ACTIVE',$5),($2,$3,$6,$2,'estudiante','local','ACTIVE',$5),
       ($7,$8,$9,$7,'estudiante','local','ACTIVE',$5),($10,$11,$12,$10,'admin','local','ACTIVE',$5)`,
      [f.admin, f.student, f.tenant, `${f.admin}@fixture.invalid`, timestamp, `${f.student}@fixture.invalid`,
        f.raceStudent, f.tenant, `${f.raceStudent}@fixture.invalid`, f.otherAdmin, f.otherTenant, `${f.otherAdmin}@fixture.invalid`]
    );
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)',
      [f.faculty, f.tenant, f.otherFaculty, f.otherTenant]);
    await pool.query(
      `INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
       ($1,$3,'Periodo A',false,$5,$6),($2,$3,'Periodo B',false,$5,$6),($4,$7,'Periodo ajeno',false,$5,$6)`,
      [f.periodA, f.periodB, f.tenant, f.otherPeriod, timestamp, timestamp + 86400000, f.otherTenant]
    );
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3),($4,$5,$6,$4,$4,3)',
      [f.subject, f.tenant, f.faculty, f.otherSubject, f.otherTenant, f.otherFaculty]);
    await pool.query("INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',3,$2)",
      [f.tenant, timestamp]);
    await pool.query("INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',3,$2)",
      [f.otherTenant, timestamp]);
    await pool.query(
      `INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
       ($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6),
       ($9,$10,$11,$12,'ACTIVE',1,$13,$6,$6)`,
      [f.offerA, f.tenant, f.subject, f.periodA, f.admin, timestamp, f.offerB, f.periodB,
        f.otherOffer, f.otherTenant, f.otherSubject, f.otherPeriod, f.otherAdmin]
    );

    const repository = new PgAcademicRepository(pool, new PgAuditRepository(pool));
    const enrollment = (id: string, offeringId: string | null) => new Enrollment(
      id, f.tenant, f.student, f.subject, null, 'ACTIVE', now(), null,
      offeringId, offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE'
    );
    const save = (value: Enrollment, expectedOfferingRevision?: number) => repository.withWriteTransaction(f.tenant,
      tx => tx.saveEnrollment(value, { expectedOfferingRevision }));
    await save(enrollment(`ha05c0_ea_${suffix}`, f.offerA), 3);
    await save(enrollment(`ha05c0_eb_${suffix}`, f.offerB), 3);
    assert.equal(Number((await pool.query('SELECT count(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3',
      [f.tenant, f.student, f.subject])).rows[0].count), 2, 'el mismo estudiante cursa la materia en dos ediciones independientes');
    await assert.rejects(save(enrollment(`ha05c0_dup_${suffix}`, f.offerA), 3),
      (error: any) => error?.code === 'ENROLLMENT_DUPLICATE');
    await assert.rejects(save(enrollment(`ha05c0_foreign_${suffix}`, f.otherOffer), 3),
      (error: any) => error?.code === 'ACADEMIC_REFERENCE_INVALID');
    await assert.rejects(save(enrollment(`ha05c0_legacy_active_${suffix}`, null)),
      (error: any) => error?.code === 'ACADEMIC_CONTEXT_REQUIRED');

    const raced = await Promise.allSettled([0, 1].map(index => save(
      new Enrollment(`ha05c0_race_${index}_${suffix}`, f.tenant, f.raceStudent, f.subject, null, 'ACTIVE', now(), null, f.offerA, 'RESOLVED'), 3
    )));
    assert.equal(raced.filter(result => result.status === 'fulfilled').length, 1, 'la unicidad del mismo offering se conserva bajo concurrencia');
    const raceFailure = raced.find(result => result.status === 'rejected') as PromiseRejectedResult;
    assert.equal((raceFailure.reason as any)?.code, 'ENROLLMENT_DUPLICATE');

    await pool.query("UPDATE academic_tenant_settings SET offering_mode='PREPARING' WHERE tenant_id=$1", [f.tenant]);
    await assert.rejects(save(enrollment(`ha05c0_scoped_preparing_${suffix}`, f.offerA), 3),
      (error: any) => error?.code === 'OFFERING_NOT_ACTIVE');
  }, { testUrl: TEST_URL });
});
