import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { AcademicOfferingAccessService } from '../dist/application/academic/subject-offering-access.service.js';

const TEST_URL = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';

test('HA05c-T01: acceso académico histórico requiere sesión válida y bloquea nuevas interacciones', { timeout: 180000 }, async () => {
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
  await withTestDb(async pool => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const f = {
      tenant: `ha05c_t_${suffix}`, student: `ha05c_s_${suffix}`, teacher: `ha05c_d_${suffix}`,
      faculty: `ha05c_f_${suffix}`, subject: `ha05c_sub_${suffix}`, period: `ha05c_p_${suffix}`,
      offering: `ha05c_o_${suffix}`, section: `ha05c_sec_${suffix}`, enrollment: `ha05c_e_${suffix}`,
      workshop: `ha05c_w_${suffix}`, version: `ha05c_wv_${suffix}`, assignment: `ha05c_a_${suffix}`,
      session: `ha05c_ls_${suffix}`
    };
    const now = Date.now();
    await pool.query(
      `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
       VALUES($1,$1,$1,$2,'ACTIVE',$3,$3)`, [f.tenant, `${f.tenant}.fixture.invalid`, now]
    );
    for (const [id, role] of [[f.student, 'estudiante'], [f.teacher, 'docente']]) {
      await pool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`, [id, f.tenant, `${id}@fixture.invalid`, role, now]
      );
    }
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)', [f.faculty, f.tenant]);
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)', [f.subject, f.tenant, f.faculty]);
    await pool.query(
      `INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date,lifecycle_status)
       VALUES($1,$2,'HA05c período',false,$3,$4,'ACTIVE')`, [f.period, f.tenant, now, now + 86400000]
    );
    await pool.query("INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)", [f.tenant, now]);
    await pool.query(
      `INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`, [f.offering, f.tenant, f.subject, f.period, f.teacher, now]
    );
    await pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
       VALUES($1,$2,$3,'HA05c',$4,'{}',$5,30,1,$6,'RESOLVED')`, [f.section, f.tenant, f.subject, f.period, f.teacher, f.offering]
    );
    await pool.query(
      `INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution)
       VALUES($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED')`, [f.enrollment, f.tenant, f.student, f.subject, f.section, now, f.offering]
    );
    const config = { title: 'Snapshot HA05c', objective: 'Versión inmutable de prueba', competencyIds: [], rubricCriteria: [], phases: [{ name: 'Fase', items: [{ id: 'q1', question: 'Consulta histórica', hints: [] }] }] };
    await pool.query(
      `INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
       VALUES($1,$2,$3,$4,'PUBLISHED',1,$5)`, [f.workshop, f.tenant, f.subject, config.title, JSON.stringify(config)]
    );
    await pool.query(
      `INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash)
       VALUES($1,$2,1,$3,$4,'fixture',$5,'tutor','evaluator',$6,$7)`, [f.version, f.workshop, now, f.teacher, JSON.stringify(config), f.tenant, crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex')]
    );
    await pool.query(
      `INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
       VALUES($1,$2,$3,$4,1,10,true,'Manual',75,$5,'PUBLISHED')`, [f.assignment, f.tenant, f.workshop, f.section, now + 86400000]
    );

    const access = new AcademicOfferingAccessService(pool);
    const check = (action: 'READ' | 'START' | 'TURN' | 'PAUSE' | 'RESUME' | 'RESTART') =>
      withTenant(pool, f.tenant, client => access.assertStudentAssignmentAllowedInTransaction(client, {
        tenantId: f.tenant, studentId: f.student, assignmentId: f.assignment, action
      }));
    await check('READ'); // una oferta activa acepta enrollment válido sin sesión previa.
    await pool.query("UPDATE subject_offerings SET status='CLOSED',revision=revision+1,updated_at=$2 WHERE tenant_id=$1 AND id=$3", [f.tenant, now + 1, f.offering]);
    await assert.rejects(() => check('READ'), error => (error as any)?.code === 'NOT_FOUND', 'matrícula sola no habilita lectura cerrada');
    await assert.rejects(() => check('START'), error => (error as any)?.code === 'OFFERING_NOT_ACTIVE');

    await pool.query(
      `INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at,log)
       VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5,'[]')`, [f.session, f.tenant, f.student, f.assignment, now]
    );
    await check('READ'); // la sesión histórica autoriza sólo su snapshot.
    await check('PAUSE'); // recuperación/pausa histórica sigue permitida.
    for (const action of ['START', 'TURN', 'RESUME', 'RESTART'] as const) {
      await assert.rejects(() => check(action), error => (error as any)?.code === 'OFFERING_NOT_ACTIVE', `${action} debe permanecer bloqueada`);
    }
  });
});
