import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { PgProfileRepository } from '../dist/infrastructure/pg/profile.repo.js';
import { User, LearningProfile } from '@plataforma/domain';

test('T057 - Analíticas de aprendizaje, ruta adaptativa e insight desde BD con k-anonimato', async () => {
  let server;
  try {
    const pool = getDbPool();
    const userRepo = new PgUserRepository(pool);
    const profileRepo = new PgProfileRepository(pool);
    const now = Date.now();
    const runId = `${now}_${Math.random().toString(36).slice(2, 6)}`;
    const tenantId = 'inst_andina';

    // 1. Sembrar Usuarios
    const teacher1 = new User(
      `usr_doc_ins_1_${runId}`,
      tenantId,
      `doc_ins_1_${runId}@andina.edu`,
      'Docente Titular Sec 1',
      'docente',
      'local',
      'ACTIVE',
      now
    );
    const teacher2 = new User(
      `usr_doc_ins_2_${runId}`,
      tenantId,
      `doc_ins_2_${runId}@andina.edu`,
      'Docente Sec 2',
      'docente',
      'local',
      'ACTIVE',
      now
    );
    const adminUser = new User(
      `usr_adm_ins_1_${runId}`,
      tenantId,
      `adm_ins_1_${runId}@andina.edu`,
      'Admin Institucional',
      'admin',
      'local',
      'ACTIVE',
      now
    );
    const student1 = new User(
      `usr_est_ins_1_${runId}`,
      tenantId,
      `est_ins_1_${runId}@andina.edu`,
      'Estudiante Insight 1',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );
    const student2 = new User(
      `usr_est_ins_2_${runId}`,
      tenantId,
      `est_ins_2_${runId}@andina.edu`,
      'Estudiante Insight 2',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );
    const studentSm1 = new User(
      `usr_est_ins_sm1_${runId}`,
      tenantId,
      `est_sm1_${runId}@andina.edu`,
      'Estudiante Small 1',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );
    const studentSm2 = new User(
      `usr_est_ins_sm2_${runId}`,
      tenantId,
      `est_sm2_${runId}@andina.edu`,
      'Estudiante Small 2',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );

    await userRepo.save(teacher1);
    await userRepo.save(teacher2);
    await userRepo.save(adminUser);
    await userRepo.save(student1);
    await userRepo.save(student2);
    await userRepo.save(studentSm1);
    await userRepo.save(studentSm2);

    // Sembrar 4 estudiantes adicionales en sec_1 para alcanzar k >= 5
    const extraStudents = [];
    for (let i = 3; i <= 6; i++) {
      const extraSt = new User(
        `usr_est_ins_${i}_${runId}`,
        tenantId,
        `est_ins_${i}_${runId}@andina.edu`,
        `Estudiante Extra ${i}`,
        'estudiante',
        'local',
        'ACTIVE',
        now
      );
      await userRepo.save(extraSt);
      extraStudents.push(extraSt);
    }

  // 2. Sembrar Periodo, Facultad, Materia, Secciones
  const facultyId = `fac_ins_${Date.now()}`;
  const periodId = `per_ins_${Date.now()}`;
  const subjectId = `sub_ins_${Date.now()}`;
  const subjectSmallId = `sub_small_${Date.now()}`;
  const section1Id = `sec_ins_1_${Date.now()}`;
  const section2Id = `sec_ins_2_${Date.now()}`;
  const sectionSmallId = `sec_ins_small_${Date.now()}`;

  await pool.query(
    `INSERT INTO faculties (id, tenant_id, code, name) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING;`,
    [facultyId, tenantId, `FAC_${Date.now()}`, 'Facultad de Ciencias']
  );
  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT DO NOTHING;`,
    [periodId, tenantId, `PER_${Date.now()}`, now, now + 1000000]
  );
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, $4, $5, 4) ON CONFLICT DO NOTHING;`,
    [subjectId, tenantId, facultyId, `MAT_${Date.now()}`, 'Matemáticas Discretas']
  );
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, $4, $5, 2) ON CONFLICT DO NOTHING;`,
    [subjectSmallId, tenantId, facultyId, `MAT_SM_${Date.now()}`, 'Seminario Pequeño']
  );

  // Seccion 1 a cargo de teacher1
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, capacity)
     VALUES ($1, $2, $3, 'Grupo 101', $4, '[]', $5, 30) ON CONFLICT DO NOTHING;`,
    [section1Id, tenantId, subjectId, periodId, teacher1.id]
  );

  // Seccion 2 a cargo de teacher2
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, capacity)
     VALUES ($1, $2, $3, 'Grupo 102', $4, '[]', $5, 30) ON CONFLICT DO NOTHING;`,
    [section2Id, tenantId, subjectId, periodId, teacher2.id]
  );

  // Seccion pequeña (solo 2 estudiantes) para probar k < 5
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, capacity)
     VALUES ($1, $2, $3, 'Grupo Pequeño', $4, '[]', $5, 10) ON CONFLICT DO NOTHING;`,
    [sectionSmallId, tenantId, subjectSmallId, periodId, teacher1.id]
  );

  // 3. Matricular estudiantes en seccion 1 (total: student1 + student2 + 4 extra = 6 estudiantes => k >= 5)
  for (const st of [student1, student2, ...extraStudents]) {
    await pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, section_id, subject_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT DO NOTHING;`,
      [crypto.randomUUID(), tenantId, st.id, section1Id, subjectId, now]
    );
  }

  // Matricular solo 2 estudiantes en sectionSmallId (k < 5)
  await pool.query(
    `INSERT INTO enrollments (id, tenant_id, student_id, section_id, subject_id, status, enrolled_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT DO NOTHING;`,
    [crypto.randomUUID(), tenantId, studentSm1.id, sectionSmallId, subjectSmallId, now]
  );
  await pool.query(
    `INSERT INTO enrollments (id, tenant_id, student_id, section_id, subject_id, status, enrolled_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT DO NOTHING;`,
    [crypto.randomUUID(), tenantId, studentSm2.id, sectionSmallId, subjectSmallId, now]
  );

  // 4. Competencias y Talleres asignados
  const compId1 = `cmp_${Date.now()}_1`;
  const compId2 = `cmp_${Date.now()}_2`;
  await pool.query(
    `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
     VALUES ($1, $2, $3, 'COMP_LOGIC', 'Lógica Proposicional', 'Deducción formal') ON CONFLICT DO NOTHING;`,
    [compId1, tenantId, subjectId]
  );
  await pool.query(
    `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
     VALUES ($1, $2, $3, 'COMP_SETS', 'Teoría de Conjuntos', 'Operaciones con conjuntos') ON CONFLICT DO NOTHING;`,
    [compId2, tenantId, subjectId]
  );

  const workshopId1 = `ws_ins_${Date.now()}_1`;
  const workshopConfig = {
    title: 'Taller de Lógica Básica',
    compIds: [compId1]
  };
  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, config)
     VALUES ($1, $2, $3, 'Taller de Lógica Básica', 'PUBLISHED', $4) ON CONFLICT DO NOTHING;`,
    [workshopId1, tenantId, subjectId, JSON.stringify(workshopConfig)]
  );
  await pool.query(
    `INSERT INTO workshop_versions (
       id, workshop_id, version_number, created_at, created_by_id, change_note,
       config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
     ) VALUES (
       $1, $2, 1, $3, $4, 'Versión 1',
       $5, 'Tutor', 'Eval', $6, 'hash_ws1'
     ) ON CONFLICT DO NOTHING;`,
    [`wv_${workshopId1}_1`, workshopId1, now, teacher1.id, JSON.stringify(workshopConfig), tenantId]
  );

  const asgId1 = `asg_ins_${Date.now()}_1`;
  await pool.query(
    `INSERT INTO workshop_assignments (
       id, tenant_id, workshop_id, section_id, published_version_number,
       weight, is_graded, eval_mode, min_confidence, due_date, status
     ) VALUES (
       $1, $2, $3, $4, 1,
       20, FALSE, 'Formativo', 75, $5, 'PUBLISHED'
     ) ON CONFLICT DO NOTHING;`,
    [asgId1, tenantId, workshopId1, section1Id, now + 100000]
  );

  // 5. Sembrar Perfil formativo inicial en BD para student1:
  // Nivel 1 en compId1 con 3 evidencias asistidas y 0 independientes (alta dependencia de pistas)
  const profile1 = LearningProfile.create({
    id: `prof_${student1.id}_${section1Id}`,
    tenantId,
    studentId: student1.id,
    subjectId,
    sectionId: section1Id,
    competencies: [
      { id: compId1, code: 'COMP_LOGIC', name: 'Lógica Proposicional' },
      { id: compId2, code: 'COMP_SETS', name: 'Teoría de Conjuntos' }
    ]
  });

  // Aplicar 3 evaluaciones asistidas
  for (let i = 0; i < 3; i++) {
    profile1.applyEvaluation({
      evaluation: {
        id: `eval_init_${i}`,
        assignmentId: asgId1,
        studentId: student1.id,
        aiProposedLevel: 1,
        aiSuggestedScore: 60,
        confirmedLevel: 1,
        finalScore: 60,
        status: 'PUBLISHED',
        reviewedById: teacher1.id,
        tenantId,
        feedback: 'Requiere soporte continuo'
      },
      competencyId: compId1,
      competencyCode: 'COMP_LOGIC',
      competencyName: 'Lógica Proposicional',
      independenceMode: 'ASSISTED'
    });
  }
  await profileRepo.saveProfile(profile1);

  // Servidor HTTP
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Tokens JWT
  const student1Token = await issueTestAccessToken(pool, {
    sub: student1.id,
    tid: tenantId,
    role: 'estudiante',
    email: student1.email
  });

  const student2Token = await issueTestAccessToken(pool, {
    sub: student2.id,
    tid: tenantId,
    role: 'estudiante',
    email: student2.email
  });

  const teacher1Token = await issueTestAccessToken(pool, {
    sub: teacher1.id,
    tid: tenantId,
    role: 'docente',
    email: teacher1.email
  });

  const teacher2Token = await issueTestAccessToken(pool, {
    sub: teacher2.id,
    tid: tenantId,
    role: 'docente',
    email: teacher2.email
  });

  const adminToken = await issueTestAccessToken(pool, {
    sub: adminUser.id,
    tid: tenantId,
    role: 'admin',
    email: adminUser.email
  });

  // -----------------------------------------------------------------
  // TEST 1: Estudiante consulta su propio perfil y ruta (GET /student/:id)
    // -----------------------------------------------------------------
    const selfRes = await fetch(`${baseUrl}/api/v1/insight/student/${student1.id}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(selfRes.status, 200, 'Estudiante debe poder consultar su propio perfil');
    const selfData = await selfRes.json();
    assert.equal(selfData.success, true);
    assert.equal(selfData.profile.studentId, student1.id);
    assert.ok(selfData.insight, 'Debe incluir análisis del insight');
    assert.equal(selfData.insight.studentId, student1.id);
    assert.ok(
      selfData.insight.observedStruggles.some((s) => s.includes('dependencia de pistas')),
      'Debe detectar alta dependencia de pistas cuando solo hay evidencias asistidas'
    );
    assert.ok(selfData.pathway.length > 0, 'Debe calcular la ruta adaptativa');

    const summaryRes = await fetch(`${baseUrl}/api/v1/insight/student/${student1.id}?sectionId=${section1Id}&subjectId=${subjectId}&view=summary`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(summaryRes.status, 200, 'El resumen debe poder cargarse al entrar directamente al perfil');
    const summaryData = await summaryRes.json();
    assert.ok(summaryData.profile.summary, 'El perfil debe devolver contadores agregados');
    assert.equal(Object.hasOwn(summaryData, 'pathway'), false, 'El resumen no debe calcular ni enviar la ruta');
    assert.equal(Object.hasOwn(summaryData, 'remediationPlans'), false, 'Los planes se consultan en su endpoint paginado');

    const dashboardRes = await fetch(`${baseUrl}/api/v1/academic/dashboard-summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(dashboardRes.status, 200, 'El panel administrativo debe leer los conteos compactos');
    const dashboardData = await dashboardRes.json();
    assert.ok(dashboardData.summary.subjects >= 1);
    assert.ok(dashboardData.summary.sections >= 1);

    const planFixtures = [1, 2].map(index => ({ sessionId: `ses_pg_${runId}_${index}`, planId: `rem_pg_${runId}_${index}` }));
    for (const [index, fixture] of planFixtures.entries()) {
      await pool.query(`INSERT INTO learning_sessions
        (id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at,log)
        VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5,'[]')`,
        [fixture.sessionId, tenantId, student1.id, asgId1, now + index]);
      await pool.query(`INSERT INTO remediation_plans
        (tenant_id,id,student_id,subject_id,source_session_id,source_revision,status,gaps,policy_snapshot,created_at)
        VALUES($1,$2,$3,$4,$5,1,'ACTIVE','[]','{}',$6)`,
        [tenantId, fixture.planId, student1.id, subjectId, fixture.sessionId, now + index]);
    }
    const firstPlanPage = await fetch(`${baseUrl}/api/v1/remediation/plans?${new URLSearchParams({ sectionId: section1Id, subjectId, limit: '1' })}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(firstPlanPage.status, 200);
    const firstPlans = await firstPlanPage.json();
    assert.equal(firstPlans.plans.length, 1);
    assert.equal(firstPlans.page.hasMore, true, 'El endpoint debe limitar la primera página de planes');
    const secondPlanPage = await fetch(`${baseUrl}/api/v1/remediation/plans?${new URLSearchParams({ sectionId: section1Id, subjectId, limit: '1', cursor: firstPlans.page.nextCursor })}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(secondPlanPage.status, 200);
    const secondPlans = await secondPlanPage.json();
    assert.equal(secondPlans.plans.length, 1);
    assert.notEqual(secondPlans.plans[0].id, firstPlans.plans[0].id, 'El cursor no debe repetir planes');
    assert.equal(secondPlans.page.hasMore, false);

    // -----------------------------------------------------------------
    // TEST 2: Anti-IDOR: Estudiante intenta consultar perfil de otro estudiante
    // -----------------------------------------------------------------
    const idorRes = await fetch(`${baseUrl}/api/v1/insight/student/${student2.id}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(idorRes.status, 404, 'Consulta a otro estudiante debe responder 404 anti-IDOR');

    // -----------------------------------------------------------------
    // TEST 3: Docente titular consulta estudiante de su sección
    // -----------------------------------------------------------------
    const teacherOwnRes = await fetch(`${baseUrl}/api/v1/insight/student/${student1.id}`, {
      headers: { Authorization: `Bearer ${teacher1Token}` }
    });
    assert.equal(teacherOwnRes.status, 200, 'Docente titular debe poder consultar estudiantes de su sección');
    const teacherOwnData = await teacherOwnRes.json();
    assert.equal(teacherOwnData.profile.studentId, student1.id);

    // -----------------------------------------------------------------
    // TEST 4: Anti-IDOR Docente: Docente de otra sección consulta estudiante ajeno
    // -----------------------------------------------------------------
    const teacherOtherRes = await fetch(`${baseUrl}/api/v1/insight/student/${student1.id}`, {
      headers: { Authorization: `Bearer ${teacher2Token}` }
    });
    assert.equal(teacherOtherRes.status, 404, 'Docente de otra sección debe recibir 404 anti-IDOR');

    // -----------------------------------------------------------------
    // TEST 5: Admin rechazado individualmente (403 FORBIDDEN)
    // -----------------------------------------------------------------
    const adminIndivRes = await fetch(`${baseUrl}/api/v1/insight/student/${student1.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminIndivRes.status, 403, 'Administrador individualmente debe ser rechazado con 403');
    const adminIndivData = await adminIndivRes.json();
    assert.ok(adminIndivData.error.includes('administradores solo pueden consultar métricas agregadas'));

    // -----------------------------------------------------------------
    // TEST 6: El insight cambia dinámicamente al registrar evidencias independientes
    // -----------------------------------------------------------------
    // Se registra evidencia independiente nivel 3
    profile1.applyEvaluation({
      evaluation: {
        id: `eval_indep_99`,
        assignmentId: asgId1,
        studentId: student1.id,
        aiProposedLevel: 3,
        aiSuggestedScore: 95,
        confirmedLevel: 3,
        finalScore: 95,
        status: 'PUBLISHED',
        reviewedById: teacher1.id,
        tenantId,
        feedback: 'Dominio autónomo y sólido'
      },
      competencyId: compId1,
      competencyCode: 'COMP_LOGIC',
      competencyName: 'Lógica Proposicional',
      independenceMode: 'INDEPENDENT'
    });
    await profileRepo.saveProfile(profile1);

    const updatedRes = await fetch(`${baseUrl}/api/v1/insight/student/${student1.id}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(updatedRes.status, 200);
    const updatedData = await updatedRes.json();
    assert.equal(
      updatedData.insight.observedStruggles.some((s) => s.includes('dependencia de pistas')),
      false,
      'Al incorporar evidencia independiente, la alerta de andamiaje excesivo debe desaparecer'
    );
    assert.ok(
      updatedData.insight.dropoutRiskPercentage < selfData.insight.dropoutRiskPercentage,
      'El riesgo de deserción debe reducirse tras evidenciar maestría independiente'
    );

    // -----------------------------------------------------------------
    // TEST 7: GET /pathway/:studentId
    // -----------------------------------------------------------------
    const pathwayRes = await fetch(`${baseUrl}/api/v1/insight/pathway/${student1.id}?sectionId=${section1Id}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(pathwayRes.status, 200, 'Estudiante debe poder consultar su ruta');
    const pathwayData = await pathwayRes.json();
    assert.equal(pathwayData.success, true);
    assert.ok(Array.isArray(pathwayData.pathway));
    assert.deepEqual(pathwayData.pathway, updatedData.pathway, 'La ruta dedicada y la ruta incluida en insight deben aplicar las mismas reglas de progreso');

    const pathwayIdorRes = await fetch(`${baseUrl}/api/v1/insight/pathway/${student2.id}`, {
      headers: { Authorization: `Bearer ${student1Token}` }
    });
    assert.equal(pathwayIdorRes.status, 404, 'Consulta de ruta ajena debe retornar 404 anti-IDOR');

    const pathwayAdminRes = await fetch(`${baseUrl}/api/v1/insight/pathway/${student1.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(pathwayAdminRes.status, 403, 'Admin debe recibir 403 en ruta individual');

    // -----------------------------------------------------------------
    // TEST 8: GET /cohort/section/:sectionId con k-anonimato (k >= 5)
    // -----------------------------------------------------------------
    // 8a. Sección pequeña (2 alumnos < 5) => isSuppressed: true
    const smallCohortRes = await fetch(`${baseUrl}/api/v1/insight/cohort/section/${sectionSmallId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(smallCohortRes.status, 200);
    const smallCohortData = await smallCohortRes.json();
    assert.equal(smallCohortData.cohort.isSuppressed, true, 'Reporte debe ser suprimido cuando k < 5');
    assert.equal(smallCohortData.cohort.actualCount, 2);

    // 8b. Sección 1 (6 alumnos >= 5) => isSuppressed: false, kAnonymityPassed: true
    const cohortRes = await fetch(`${baseUrl}/api/v1/insight/cohort/section/${section1Id}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(cohortRes.status, 200);
    const cohortData = await cohortRes.json();
    assert.equal(cohortData.cohort.isSuppressed, false, 'Reporte no debe ser suprimido cuando k >= 5');
    assert.equal(cohortData.cohort.kAnonymityPassed, true);
    assert.equal(cohortData.cohort.enrolledCount, 6);
    assert.ok(typeof cohortData.cohort.averageMasteryPercentage === 'number');
  } catch (err) {
    console.error('TEST RUNTIME ERROR:', err);
    throw err;
  } finally {
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    await closeDbPool();
  }
});
