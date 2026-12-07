import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withMtFixture } from './helpers/mt-fixture.js';
import { EvaluationQueryService } from '../dist/application/evaluation/evaluation-query.js';
import { ReviseGradeUseCase } from '../dist/application/evaluation/revise-grade.js';
import { PgAcademicRepository } from '../dist/infrastructure/pg/academic.repo.js';
import { withTenant } from '../dist/db/tenant-context.js';

test('HA10b-T01: historial docente por intervalo, notas vinculadas a sesión, rectificación auditable y retiro lógico', { timeout: 180000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { apiPool, baseUrl, tenants, actors, tokens, academic, assertTenantContext } = fixture;
    const suffix = crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    const oldStart = now - 60_000, oldEnd = now - 40_000, currentStart = now - 20_000;
    const student = actors.studentA.id;
    const formerTeacher = `ha10b_former_${suffix}`;
    const grantOnlyTeacher = `ha10b_grant_${suffix}`;
    const competency = `ha10b_comp_${suffix}`;
    const workshop = `ha10b_ws_${suffix}`;
    const assignment = `ha10b_asg_${suffix}`;
    const oldSession = `ha10b_old_ses_${suffix}`;
    const currentSession = `ha10b_new_ses_${suffix}`;
    const oldEvaluation = `ha10b_old_eval_${suffix}`;
    const currentEvaluation = `ha10b_new_eval_${suffix}`;
    const currentGradeRevision = `ha10b_grade_rev_${suffix}`;
    const currentGrade = `ha10b_grade_${suffix}`;

    await assertTenantContext(tenants.A, async client => {
      for (const [id, role] of [[formerTeacher, 'docente'], [grantOnlyTeacher, 'docente']] as const) {
        await client.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
          VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`, [id, tenants.A, `${id}@fixture.invalid`, role, now]);
      }
      await client.query('UPDATE class_sections SET teacher_id=$3 WHERE tenant_id=$1 AND id=$2',
        [tenants.A, academic.sectionA, actors.teacherA.id]);
      await client.query('INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,$4)',
        [competency, tenants.A, academic.subjectA, `Competencia ${suffix}`]);
      await client.query(`INSERT INTO section_teacher_assignments
        (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,valid_to,created_at)
        VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$6,$7),
              ($1,$8,$3,$9,'CURRENT_ASSIGNMENT','SECTION_WRITE',$10,NULL,$7)`,
        [tenants.A, `hta_old_${suffix}`, academic.sectionA, formerTeacher, oldStart, oldEnd, now,
          `hta_current_${suffix}`, actors.teacherA.id, currentStart]);
      await client.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at)
        VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)`, [`ha10b_enr_${suffix}`, tenants.A, student, academic.subjectA, academic.sectionA, now]);
      await client.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
        VALUES($1,$2,$3,'HA10b fixture','PUBLISHED',1,'{}')`, [workshop, tenants.A, academic.subjectA]);
      await client.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,
          weight,is_graded,eval_mode,min_confidence,due_date,status)
        VALUES($1,$2,$3,$4,1,100,TRUE,'Híbrida',75,$5,'PUBLISHED')`,
        [assignment, tenants.A, workshop, academic.sectionA, now + 86_400_000]);
      await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,
          current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log)
        VALUES($1,$2,$3,$4,1,0,0,0,0,0,0,'COMPLETED',$5,$5,'[]'),
              ($6,$2,$3,$4,1,0,0,0,0,0,0,'COMPLETED',$7,$7,'[]')`,
        [oldSession, tenants.A, student, assignment, oldStart + 1_000, currentSession, now - 1_000]);
      await client.query(`INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,status,
          ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,created_at,decision,policy_version)
        VALUES($1,$2,$3,$4,$5,'PENDING_REVIEW',NULL,0,NULL,'Pendiente de revisión',$6,'PENDING_REVIEW','1.0.0'),
              ($7,$2,$3,$4,$8,'PUBLISHED',2,90,4.5,'Resultado publicado',$9,'APPROVED','1.0.0')`,
        [oldEvaluation, tenants.A, assignment, student, oldSession, oldStart + 2_000,
          currentEvaluation, currentSession, now - 500]);
      await client.query(`INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at)
        VALUES($1,$2,$3,1,4.5,4.5,'{}','Publicación fixture',$4,$5)`,
        [tenants.A, currentGradeRevision, currentSession, actors.teacherA.id, now - 400]);
      await client.query(`INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at,
          grade_revision_id,grade_revision,base_score,base_revision_id)
        VALUES($1,$2,$3,$4,$5,4.5,TRUE,$6,$7,1,4.5,$7)`,
        [currentGrade, tenants.A, assignment, student, academic.sectionA, now - 300, currentGradeRevision]);
      await client.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,
          activity_phase,student_response,help_received,tutor_intervention,outcome_after_intervention,created_at)
        VALUES($1,$2,$3,$4,$5,$6,'Fase histórica','respuesta conservada','Sin ayuda','Guía','Revisión pendiente',$7)`,
        [`ha10b_ev_${suffix}`, tenants.A, oldSession, student, assignment, competency, oldStart + 3_000]);
    });

    const queries = new EvaluationQueryService(apiPool);
    const oldTeacher = { tenantId: tenants.A, userId: formerTeacher, role: 'docente' };
    const currentTeacher = { tenantId: tenants.A, userId: actors.teacherA.id, role: 'docente' };
    const oldResults = await queries.sectionResults(oldTeacher, academic.sectionA);
    assert.equal(oldResults.students.length, 1, 'la matrícula inactiva o vigente sólo se incluye si tiene una sesión en el intervalo');
    assert.equal(oldResults.students[0].assignments[0].sessionId, oldSession);
    assert.equal(oldResults.students[0].assignments[0].evaluationId, oldEvaluation);
    assert.equal(oldResults.students[0].assignments[0].publishedGrade, null,
      'el docente histórico no recibe una nota cuyo grade_revision pertenece a otra sesión');
    assert.equal((await queries.sectionResults(currentTeacher, academic.sectionA)).students[0].assignments[0].sessionId, currentSession);
    await assert.rejects(() => queries.detail(oldTeacher, currentEvaluation), (error: any) => error.status === 404);
    await assert.rejects(() => queries.detail({ tenantId: tenants.B, userId: actors.adminB.id, role: 'admin' }, oldEvaluation),
      (error: any) => error.status === 404, 'RLS y tenant scope impiden consultar una evaluación ajena');

    const grantResponse = await fetch(`${baseUrl}/api/v1/academic/sections/${academic.sectionA}/historical-access`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.adminA}` },
      body: JSON.stringify({ teacherId: grantOnlyTeacher, validFrom: oldStart, validTo: oldEnd,
        reason: 'Revisión docente autorizada del período cerrado', expectedRevision: 0 })
    });
    assert.equal(grantResponse.status, 201);
    const grant = (await grantResponse.json() as any).grant;
    const grantTeacher = { tenantId: tenants.A, userId: grantOnlyTeacher, role: 'docente' };
    assert.equal((await queries.detail(grantTeacher, oldEvaluation)).id, oldEvaluation);
    const staleRevoke = await fetch(`${baseUrl}/api/v1/academic/sections/${academic.sectionA}/historical-access/${grant.id}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.adminA}` },
      body: JSON.stringify({ reason: 'Intento con revisión obsoleta', expectedRevision: 0 })
    });
    assert.equal(staleRevoke.status, 409, 'la concesión usa compare-and-swap');
    const revoke = await fetch(`${baseUrl}/api/v1/academic/sections/${academic.sectionA}/historical-access/${grant.id}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.adminA}` },
      body: JSON.stringify({ reason: 'Se cerró la revisión histórica', expectedRevision: 1 })
    });
    assert.equal(revoke.status, 200);
    await assert.rejects(() => queries.detail(grantTeacher, oldEvaluation), (error: any) => error.status === 404,
      'revocar quita el acceso incluso a eventos dentro del rango');
    const auditCount = await assertTenantContext(tenants.A, async client => Number((await client.query(`
      SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1 AND entity='section_teacher_assignment' AND entity_id=$2`,
      [tenants.A, grant.id])).rows[0].count));
    assert.equal(auditCount, 2, 'conceder y revocar quedan auditados en la misma transacción');

    const beforeEvidence = await assertTenantContext(tenants.A, async client => Number((await client.query(
      'SELECT count(*)::int AS count FROM evidence_records WHERE tenant_id=$1 AND session_id=$2', [tenants.A, oldSession])).rows[0].count));
    const revised = await new ReviseGradeUseCase(apiPool).execute({ tenantId: tenants.A, evaluationId: oldEvaluation,
      teacherId: formerTeacher, expectedRevision: 0, level: 2, score: 3.8,
      note: 'Rectificación docente trazable dentro del rango histórico' });
    assert.equal(revised.success, true);
    const afterReview = await assertTenantContext(tenants.A, async client => ({
      evidence: Number((await client.query('SELECT count(*)::int AS count FROM evidence_records WHERE tenant_id=$1 AND session_id=$2',
        [tenants.A, oldSession])).rows[0].count),
      reviews: Number((await client.query('SELECT count(*)::int AS count FROM evaluation_review_events WHERE tenant_id=$1 AND evaluation_id=$2',
        [tenants.A, oldEvaluation])).rows[0].count)
    }));
    assert.equal(afterReview.evidence, beforeEvidence, 'rectificar la nota no sobrescribe ni elimina evidencia original');
    assert.equal(afterReview.reviews, 1, 'la rectificación se agrega al historial de revisiones');
    // The shared tenant fixture removes its users before dropping the schema. Remove only
    // this test's review event after asserting it, because its actor FK intentionally RESTRICTs.
    const fixtureHistoryCleanup = await withTenant(apiPool, tenants.A, async client => {
      const matching = await client.query(
        'SELECT id,evaluation_id,actor_id FROM evaluation_review_events WHERE tenant_id=$1', [tenants.A]);
      const reviewEvents = await client.query('DELETE FROM evaluation_review_events WHERE tenant_id=$1', [tenants.A]);
      const grades = await client.query('DELETE FROM grades WHERE tenant_id=$1', [tenants.A]);
      const gradeRevisions = await client.query('DELETE FROM grade_revisions WHERE tenant_id=$1', [tenants.A]);
      return { matching: matching.rows, reviews: reviewEvents.rowCount, grades: grades.rowCount, gradeRevisions: gradeRevisions.rowCount };
    }, { setRole: false });
    assert.equal(fixtureHistoryCleanup.reviews, fixtureHistoryCleanup.matching.length);
    assert.ok(fixtureHistoryCleanup.reviews >= 1, 'the fixture cleanup accounts for the review actor foreign key');

    const academicRepo = new PgAcademicRepository(apiPool);
    const retiredSection = await academicRepo.deleteSection(tenants.A, academic.sectionA);
    assert.equal(retiredSection, true);
    const retiredSubject = await academicRepo.deleteSubject(tenants.A, academic.subjectA);
    assert.equal(retiredSubject, true);
    const retained = await assertTenantContext(tenants.A, async client => ({
      resource: (await client.query('SELECT s.retired_at AS subject_retired,c.retired_at AS section_retired FROM subjects s JOIN class_sections c ON c.tenant_id=s.tenant_id AND c.subject_id=s.id WHERE s.tenant_id=$1 AND s.id=$2',
        [tenants.A, academic.subjectA])).rows[0],
      enrollments: Number((await client.query('SELECT count(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND section_id=$2',
        [tenants.A, academic.sectionA])).rows[0].count),
      sessions: Number((await client.query('SELECT count(*)::int AS count FROM learning_sessions WHERE tenant_id=$1 AND assignment_id=$2',
        [tenants.A, assignment])).rows[0].count),
      history: Number((await client.query('SELECT count(*)::int AS count FROM section_teacher_assignments WHERE tenant_id=$1 AND section_id=$2',
        [tenants.A, academic.sectionA])).rows[0].count)
    }));
    assert.ok(Number(retained.resource.subject_retired) > 0 && Number(retained.resource.section_retired) > 0);
    assert.equal(retained.enrollments, 1);
    assert.equal(retained.sessions, 2);
    assert.equal(retained.history, 3, 'retiro conserva los dos intervalos y la concesión revocada');
  });
  assert.equal(cleanup?.schemaDropped, true, 'el esquema desechable se elimina al terminar');
});
