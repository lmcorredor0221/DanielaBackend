import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withMtFixture } from './helpers/mt-fixture.js';

test('HA09b-T01: matrículas, notas, dominio y tutor aislados por oferta', { timeout: 180000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { apiPool, baseUrl, tenants, tokens, actors, academic, assertTenantContext } = fixture;
    const suffix = crypto.randomBytes(5).toString('hex');
    const now = Date.now();
    const offeringA = `ha09b_oa_${suffix}`, offeringB = `ha09b_ob_${suffix}`;
    const sectionB = `ha09b_sb_${suffix}`, enrollmentA = `ha09b_ea_${suffix}`, enrollmentB = `ha09b_eb_${suffix}`;
    const tutorA = `ha09b_ta_${suffix}`, tutorB = `ha09b_tb_${suffix}`;
    const competencyA = `ha09b_ca_${suffix}`, competencyB = `ha09b_cb_${suffix}`;
    const workshopA = `ha09b_wa_${suffix}`, workshopB = `ha09b_wb_${suffix}`;
    const assignmentA = `ha09b_aa_${suffix}`, assignmentB = `ha09b_ab_${suffix}`;
    const studentHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.studentA}` };

    await assertTenantContext(tenants.A, async client => {
      await client.query(`UPDATE academic_periods SET lifecycle_status='ACTIVE' WHERE tenant_id=$1 AND id=ANY($2::varchar[])`,
        [tenants.A, [academic.periodA1, academic.periodA2]]);
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
        VALUES($1,'ACTIVE',1,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='ACTIVE',offering_revision=academic_tenant_settings.offering_revision+1,updated_at=EXCLUDED.updated_at`, [tenants.A, now]);
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6)`,
        [offeringA, tenants.A, academic.subjectA, academic.periodA1, actors.adminA.id, now, offeringB, academic.periodA2]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED',teacher_id=$4
        WHERE tenant_id=$1 AND id=$2`, [tenants.A, academic.sectionA, offeringA, actors.teacherA.id]);
      await client.query(`INSERT INTO class_sections(id,tenant_id,subject_id,period_id,group_name,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,'Grupo B','{}',$5,30,1,$6,'RESOLVED')`,
        [sectionB, tenants.A, academic.subjectA, academic.periodA2, actors.teacherA.id, offeringB]);
      await client.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED'),($8,$2,$3,$4,$9,'ACTIVE',$6,$10,'RESOLVED')`,
        [enrollmentA, tenants.A, actors.studentA.id, academic.subjectA, academic.sectionA, now, offeringA,
          enrollmentB, sectionB, offeringB]);
      await client.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
        VALUES($1,$2,$3,'Competencia HA09b A','Sólo oferta A',$4,'RESOLVED'),($5,$2,$3,'Competencia HA09b B','Sólo oferta B',$6,'RESOLVED')`,
        [competencyA, tenants.A, academic.subjectA, offeringA, competencyB, offeringB]);

      const tutorConfig = { knowledgeMode: 'AI_ONLY', knowledgeSourceIds: [], objective: 'Consulta socrática', concepts: 'Conceptos de la edición', tutorRules: [], language: 'es' };
      for (const [profileId, offeringId] of [[tutorA, offeringA], [tutorB, offeringB]]) {
        await client.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,offering_id,scope_resolution)
          VALUES($1,$2,$3,'Daniela','ACTIVE',TRUE,1,$4,$5,$5,'SUBJECT','TEACHER','ALL_SUBJECT',$6,'RESOLVED')`,
          [profileId, tenants.A, academic.subjectA, actors.teacherA.id, now, offeringId]);
        await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
          VALUES($1,$2,$3,1,$4::jsonb,$5,$6)`,
          [tenants.A, academic.subjectA, profileId, JSON.stringify(tutorConfig), actors.teacherA.id, now]);
      }
      for (const [workshopId, assignmentId, sectionId, offeringId, suffixPart] of [
        [workshopA, assignmentA, academic.sectionA, offeringA, 'A'], [workshopB, assignmentB, sectionB, offeringB, 'B']
      ] as const) {
        await client.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config,offering_id,scope_resolution)
          VALUES($1,$2,$3,$4,'PUBLISHED',1,'{}'::jsonb,$5,'RESOLVED')`,
          [workshopId, tenants.A, academic.subjectA, `Taller HA09b ${suffixPart}`, offeringId]);
        await client.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
          VALUES($1,$2,$3,$4,1,50,TRUE,'Manual',75,$5,'PUBLISHED')`,
          [assignmentId, tenants.A, workshopId, sectionId, now + 86_400_000]);
        await client.query(`INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at)
          VALUES($1,$2,$3,$4,$5,$6,TRUE,$7)`,
          [`ha09b_g${suffixPart}_${suffix}`, tenants.A, assignmentId, actors.studentA.id, sectionId, suffixPart === 'A' ? 4.1 : 3.2, now]);
      }
    });

    const getStudent = (path: string, token = tokens.studentA) => fetch(baseUrl + path, { headers: { Authorization: `Bearer ${token}` } });
    const enrollmentsResponse = await getStudent('/api/v1/student/enrollments?studentId=' + encodeURIComponent(actors.adminA.id));
    assert.equal(enrollmentsResponse.status, 200);
    const enrollments = (await enrollmentsResponse.json()).enrollments;
    assert.deepEqual(enrollments.map((row: any) => row.enrollment_id).sort(), [enrollmentA, enrollmentB].sort(), 'ignora identidad enviada por query y devuelve sólo las dos matrículas del principal');
    assert.ok(enrollments.every((row: any) => row.subject_id === academic.subjectA && row.is_current));

    const assignmentsResponse = await getStudent('/api/v1/student/assignments');
    assert.equal(assignmentsResponse.status, 200);
    const assignments = (await assignmentsResponse.json()).assignments;
    const byAssignment = new Map(assignments.map((row: any) => [row.assignment_id, row]));
    assert.equal(byAssignment.get(assignmentA)?.offering_id, offeringA);
    assert.equal(byAssignment.get(assignmentB)?.offering_id, offeringB);
    assert.equal(byAssignment.get(assignmentA)?.period_id, academic.periodA1);
    assert.equal(byAssignment.get(assignmentB)?.period_id, academic.periodA2);
    assert.equal(byAssignment.get(assignmentA)?.enrollment_id, enrollmentA);

    const ambiguousProfile = await getStudent(`/api/v1/insight/student/${actors.studentA.id}?subjectId=${academic.subjectA}`);
    assert.equal(ambiguousProfile.status, 409, 'dos matrículas vigentes requieren selección explícita');
    assert.equal((await ambiguousProfile.json()).code, 'ACADEMIC_CONTEXT_REQUIRED');
    for (const [sectionId, expectedCompetency, assignmentId] of [
      [academic.sectionA, competencyA, assignmentA], [sectionB, competencyB, assignmentB]
    ] as const) {
      const profileResponse = await getStudent(`/api/v1/insight/student/${actors.studentA.id}?sectionId=${sectionId}&subjectId=${academic.subjectA}`);
      assert.equal(profileResponse.status, 200);
      const profile = (await profileResponse.json()).profile;
      assert.equal(profile.sectionId, sectionId);
      assert.deepEqual(profile.competencies.map((row: any) => row.competencyId), [expectedCompetency], 'fallback curricular limitado a materia y oferta elegidas');

      const pathwayResponse = await getStudent(`/api/v1/insight/pathway/${actors.studentA.id}?sectionId=${sectionId}`);
      assert.equal(pathwayResponse.status, 200);
      assert.ok((await pathwayResponse.json()).pathway.every((row: any) => row.assignmentId === assignmentId));

      const gradesResponse = await getStudent(`/api/v1/evaluator/my-grades?sectionId=${sectionId}`);
      assert.equal(gradesResponse.status, 200);
      const grades = (await gradesResponse.json()).grades;
      assert.equal(grades.length, 1);
      assert.equal(grades[0].assignmentId, assignmentId);
    }
    assert.equal((await getStudent(`/api/v1/insight/student/${actors.studentA.id}?sectionId=foreign-section&subjectId=${academic.subjectA}`)).status, 404);
    assert.equal((await getStudent(`/api/v1/insight/student/${actors.adminA.id}?sectionId=${academic.sectionA}&subjectId=${academic.subjectA}`)).status, 404, 'anti-IDOR por estudiante mantiene el perfil propio');
    assert.equal((await getStudent('/api/v1/evaluator/my-grades?sectionId=foreign-section')).status, 404, 'notas requieren matrícula propia en la sección');

    const tutorListResponse = await getStudent('/api/v1/tutor/subjects');
    assert.equal(tutorListResponse.status, 200);
    const tutorRows = (await tutorListResponse.json()).subjects;
    assert.deepEqual(tutorRows.map((row: any) => row.offeringId).sort(), [offeringA, offeringB].sort());
    const tutorChoices = await getStudent(`/api/v1/tutor/subjects/${academic.subjectA}/tutors?offeringId=${offeringA}`);
    assert.equal(tutorChoices.status, 200);
    assert.deepEqual((await tutorChoices.json()).tutors.map((row: any) => row.id), [tutorA]);
    const startConversation = await fetch(`${baseUrl}/api/v1/tutor/subjects/${academic.subjectA}/conversations`, {
      method: 'POST', headers: studentHeaders, body: JSON.stringify({ tutorId: tutorA, offeringId: offeringA })
    });
    assert.equal(startConversation.status, 201);
    const conversation = await startConversation.json();
    assert.equal(conversation.offeringId, offeringA);

    await assertTenantContext(tenants.A, async client => {
      await client.query(`UPDATE subject_offerings SET status='CLOSED' WHERE tenant_id=$1 AND id=$2`, [tenants.A, offeringA]);
      await client.query(`UPDATE enrollments SET status='INACTIVE' WHERE tenant_id=$1 AND id=$2`, [tenants.A, enrollmentA]);
    });
    const oldHistory = await getStudent(`/api/v1/tutor/subjects/${academic.subjectA}/messages?conversationId=${conversation.conversationId}&offeringId=${offeringA}`);
    assert.equal(oldHistory.status, 200, 'conversación propia existente sigue disponible para lectura tras cerrar su matrícula');
    assert.equal((await oldHistory.json()).offeringId, offeringA);
    const oldTutorList = await getStudent(`/api/v1/tutor/subjects/${academic.subjectA}/tutors?offeringId=${offeringA}`);
    assert.equal(oldTutorList.status, 404, 'edición cerrada no habilita selección de tutor para nuevas acciones');
    const rejectedTurn = await fetch(`${baseUrl}/api/v1/tutor/subject/chat`, {
      method: 'POST', headers: studentHeaders,
      body: JSON.stringify({ subjectId: academic.subjectA, offeringId: offeringA, conversationId: conversation.conversationId,
        tutorId: tutorA, requestId: `ha09b_turn_${suffix}`, studentMessage: 'No debe abrir un turno nuevo' })
    });
    assert.equal(rejectedTurn.status, 404, 'oferta cerrada no admite turno');
    const turnCount = await assertTenantContext(tenants.A, async client =>
      (await client.query(`SELECT count(*)::int AS count FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND scope_id=$3`,
        [tenants.A, actors.studentA.id, offeringA])).rows[0].count);
    assert.equal(turnCount, 0, 'el rechazo no crea operación de tutor ni alcanza proveedor');
    assert.equal((await getStudent(`/api/v1/tutor/subjects/${academic.subjectA}/tutors?offeringId=${offeringB}`)).status, 200);
  });
  assert.ok(cleanup?.schemaDropped, 'el fixture desechable eliminó el esquema y los tenants de prueba');
});
