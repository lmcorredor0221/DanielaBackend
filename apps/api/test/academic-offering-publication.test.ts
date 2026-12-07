import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { AcademicOfferingAccessService } from '../dist/application/academic/subject-offering-access.service.js';

const TEST_URL = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const expectCode = (code: string) => (error: any) => error?.code === code;

test('HA05b-T02: el borrador aprobado no publica en PREPARING y exige sección de la oferta ACTIVE', { timeout: 180000 }, async () => {
  assert.equal(process.env.TEST_DATABASE_URL, TEST_URL);
  assert.equal(process.env.DATABASE_URL, TEST_URL);
  assert.equal(process.env.AI_MODE, 'simulated');
  await withTestDb(async pool => {
    const suffix = crypto.randomBytes(5).toString('hex'), now = Date.now();
    const f = {
      tenant: `ha05b_t_${suffix}`, teacher: `ha05b_d_${suffix}`, faculty: `ha05b_f_${suffix}`, subject: `ha05b_s_${suffix}`,
      periodA: `ha05b_pa_${suffix}`, periodB: `ha05b_pb_${suffix}`, offeringA: `ha05b_oa_${suffix}`, offeringB: `ha05b_ob_${suffix}`,
      sectionA: `ha05b_sa_${suffix}`, sectionB: `ha05b_sb_${suffix}`
    };
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at)
      VALUES($1,$1,$1,$2,'MINORS_STRICT_LEY1581',true,'ACTIVE','{}','{}',$3,$3)`, [f.tenant, `${f.tenant}.fixture.invalid`, now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Docente HA05b','docente','local','ACTIVE',$4)`,
      [f.teacher, f.tenant, `${f.teacher}@fixture.invalid`, now]);
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)', [f.faculty, f.tenant]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
      ($1,$3,'Periodo A',true,$4,$5),($2,$3,'Periodo B',false,$4,$5)`, [f.periodA, f.periodB, f.tenant, now - 86400000, now + 86400000]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config,grade_level)
      VALUES($1,$2,$3,'HA05B','Materia fixture',3,'{"knowledgeMode":"AI_ONLY"}','Pregrado')`, [f.subject, f.tenant, f.faculty]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'PREPARING',1,$2)`, [f.tenant, now]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,'PREPARING',1,$5,$6,$6),($7,$2,$3,$8,'PREPARING',1,$5,$6,$6)`,
      [f.offeringA, f.tenant, f.subject, f.periodA, f.teacher, now, f.offeringB, f.periodB]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
      VALUES($1,$2,$3,'Grupo A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'Grupo B',$8,'{}',$5,30,0,$9,'RESOLVED')`,
      [f.sectionA, f.tenant, f.subject, f.periodA, f.teacher, f.offeringA, f.sectionB, f.periodB, f.offeringB]);

    const actor = { tenantId: f.tenant, userId: f.teacher, role: 'docente' };
    const drafts = new AuthoringDraftService(pool);
    const config = { schemaVersion: 2, creationMode: 'MANUAL', objective: 'Explicar una relación matemática.', knowledgeMode: 'AI_ONLY', knowledgeSourceIds: [],
      rubricCriteria: [{ id: 'criterion', name: 'Razonamiento', weight: 100, desc: 'Justifica cada paso.' }],
      phases: [{ name: 'Fase 1', items: [{ id: 'question_1', question: '¿Cómo justificas el resultado?', hints: ['Identifica los datos.', 'Explica la relación.', 'Comprueba el resultado.'] }] }] };
    const draft = await drafts.create(actor, { subjectId: f.subject, offeringId: f.offeringA, title: 'Taller de prueba', config,
      publication: { targetSectionIds: [f.sectionA], dueDate: now + 86400000, weight: 100, isGraded: true, evalMode: 'Híbrida' } });
    const approvalHash = 'b'.repeat(64);
    await pool.query("UPDATE workshop_drafts SET status='APPROVED',content_hash=$3 WHERE tenant_id=$1 AND id=$2", [f.tenant, draft.id, approvalHash]);
    await pool.query(`INSERT INTO workshop_approvals(tenant_id,draft_id,draft_revision,content_hash,approved_by_id,approved_at) VALUES($1,$2,1,$3,$4,$5)`,
      [f.tenant, draft.id, approvalHash, f.teacher, now]);
    await assert.rejects(() => drafts.publish(actor, draft.id, 1), expectCode('ACADEMIC_PUBLICATION_DISABLED'));
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM workshops WHERE tenant_id=$1', [f.tenant])).rows[0].count, 0,
      'el bloqueo de PREPARING ocurre antes de crear o modificar talleres');

    await pool.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE',offering_revision=2 WHERE tenant_id=$1", [f.tenant]);
    await pool.query("UPDATE subject_offerings SET status='ACTIVE' WHERE tenant_id=$1", [f.tenant]);
    const access = new AcademicOfferingAccessService(pool);
    const principal = { tenantId: f.tenant, userId: f.teacher, role: 'docente' as const };
    await withTenant(pool, f.tenant, client => access.assertPublicationAllowedInTransaction(client, principal,
      { subjectId: f.subject, offeringId: f.offeringA, sectionIds: [f.sectionA] }));
    await withTenant(pool, f.tenant, client => assert.rejects(() => access.assertPublicationAllowedInTransaction(client, principal,
      { subjectId: f.subject, offeringId: f.offeringA, sectionIds: [f.sectionB] }), expectCode('ACADEMIC_SECTION_OFFERING_MISMATCH')));
    await pool.query("UPDATE academic_tenant_settings SET offering_mode='LEGACY' WHERE tenant_id=$1", [f.tenant]);
    await withTenant(pool, f.tenant, client => access.assertPublicationAllowedInTransaction(client, principal, { subjectId: f.subject }));
  });
});
