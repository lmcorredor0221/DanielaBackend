import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { AcademicOfferingAccessService } from '../dist/application/academic/subject-offering-access.service.js';

const TEST_URL = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';

function expectProblem(code: string) {
  return (error: any) => error?.code === code;
}

test('HA01b-T01: edición, asignación docente, tenant y CAS', { timeout: 180000 }, async () => {
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
  await withTestDb(async pool => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const ids = {
      tenantA: `ha01b_ta_${suffix}`, tenantB: `ha01b_tb_${suffix}`,
      adminA: `ha01b_aa_${suffix}`, teacherA: `ha01b_da_${suffix}`, adminB: `ha01b_ab_${suffix}`,
      facultyA: `ha01b_fa_${suffix}`, facultyB: `ha01b_fb_${suffix}`,
      subjectA: `ha01b_sa_${suffix}`, subjectB: `ha01b_sb_${suffix}`,
      periodA: `ha01b_pa_${suffix}`, periodB: `ha01b_pb_${suffix}`, periodTenantB: `ha01b_ptb_${suffix}`,
      sectionA: `ha01b_sec_${suffix}`
    };
    const now = Date.now();
    for (const [tenantId, domain] of [[ids.tenantA, 'a'], [ids.tenantB, 'b']] as const) {
      await pool.query(
        `INSERT INTO tenants(id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at)
         VALUES($1,$1,$1,$2,'MINORS_STRICT_LEY1581',true,'ACTIVE','{}','{}',$3,$3)`, [tenantId, `${domain}-${suffix}.fixture.invalid`, now]
      );
    }
    for (const [id, tenantId, role] of [
      [ids.adminA, ids.tenantA, 'admin'], [ids.teacherA, ids.tenantA, 'docente'], [ids.adminB, ids.tenantB, 'admin']
    ]) {
      await pool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`, [id, tenantId, `${id}@fixture.invalid`, role, now]
      );
    }
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)',
      [ids.facultyA, ids.tenantA, ids.facultyB, ids.tenantB]);
    await pool.query(
      `INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
       VALUES($1,$2,'Periodo A',false,$5,$6),($3,$4,'Periodo B',false,$5,$6),($7,$8,'Periodo Tenant B',false,$5,$6)`,
      [ids.periodA, ids.tenantA, ids.periodB, ids.tenantA, now, now + 86400000, ids.periodTenantB, ids.tenantB]
    );
    await pool.query(
      `INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits)
       VALUES($1,$2,$3,'HA01B-A','Materia A',3),($4,$5,$6,'HA01B-B','Materia B',3)`,
      [ids.subjectA, ids.tenantA, ids.facultyA, ids.subjectB, ids.tenantB, ids.facultyB]
    );
    await pool.query('INSERT INTO academic_tenant_settings(tenant_id,updated_at) VALUES($1,$2),($3,$2)', [ids.tenantA, now, ids.tenantB]);
    await pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count)
       VALUES($1,$2,$3,'Grupo A',$4,'{}',$5,30,0)`,
      [ids.sectionA, ids.tenantA, ids.subjectA, ids.periodA, ids.teacherA]
    );

    const service = new AcademicOfferingAccessService(pool);
    const adminA = { tenantId: ids.tenantA, userId: ids.adminA, role: 'admin' as const };
    const teacherA = { tenantId: ids.tenantA, userId: ids.teacherA, role: 'docente' as const };
    const adminB = { tenantId: ids.tenantB, userId: ids.adminB, role: 'admin' as const };

    assert.deepEqual(await service.capabilities(adminA), { offeringMode: 'LEGACY', offeringRevision: 0, canUseScopedResources: false });
    const legacyContext = await service.resolve(teacherA, { subjectId: ids.subjectA, periodId: ids.periodA });
    assert.equal(legacyContext.offering, null);
    assert.equal(legacyContext.mode, 'LEGACY');

    const offeringA = await service.create(adminA, { subjectId: ids.subjectA, periodId: ids.periodA });
    assert.equal(offeringA.status, 'PREPARING');
    assert.equal(offeringA.revision, 1);
    assert.equal((await service.resolve(teacherA, { offeringId: offeringA.id })).offering?.id, offeringA.id);
    await service.assertWriteAllowed(teacherA, { offeringId: offeringA.id }, 'PREPARING');

    const offeringB = await service.create(adminA, { subjectId: ids.subjectA, periodId: ids.periodB });
    await assert.rejects(() => service.resolve(teacherA, { offeringId: offeringB.id }), expectProblem('FORBIDDEN'));
    await assert.rejects(() => service.resolve(adminA, { offeringId: offeringB.id, subjectId: ids.subjectB }), expectProblem('ACADEMIC_CONTEXT_REQUIRED'));

    const crossTenant = await service.create(adminB, { subjectId: ids.subjectB, periodId: ids.periodTenantB });
    await assert.rejects(() => service.resolve(adminA, { offeringId: crossTenant.id }), expectProblem('NOT_FOUND'));

    await assert.rejects(() => service.create(adminA, { subjectId: ids.subjectA, periodId: ids.periodA }), expectProblem('ACADEMIC_OFFERING_DUPLICATE'));
    const closed = await service.updateStatus(teacherA, offeringA.id, { status: 'CLOSED', expectedRevision: 1 });
    assert.equal(closed.status, 'CLOSED');
    assert.equal(closed.revision, 2);
    await assert.rejects(() => service.updateStatus(adminA, offeringA.id, { status: 'ARCHIVED', expectedRevision: 1 }), expectProblem('ACADEMIC_OFFERING_REVISION_CONFLICT'));
    await assert.rejects(() => service.updateStatus(adminA, offeringA.id, { status: 'ACTIVE' as any, expectedRevision: 2 }), expectProblem('OFFERING_NOT_ACTIVE'));
    assert.equal((await service.capabilities(adminA)).offeringMode, 'LEGACY', 'el CRUD de oferta nunca activa el gate tenant');
    assert.equal((await service.list(teacherA, { subjectId: ids.subjectA })).some(item => item.id === offeringA.id), true);
  });
});
