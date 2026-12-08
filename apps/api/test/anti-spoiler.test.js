import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User, toStudentView } from '@plataforma/domain';

test('T053 - Vista de estudiante sin soluciones (Anti-Spoiler)', async () => {
  const pool = getDbPool();
  const userRepo = new PgUserRepository(pool);
  const now = Date.now();
  const tenantId = 'inst_andina';

  // 1. Sembrar Usuarios (Estudiante Matriculado y Estudiante No Matriculado)
  const studentEnrolled = new User(
    'usr_est_spoiler_in',
    tenantId,
    'est_in@andina.edu',
    'Estudiante Matriculado',
    'estudiante',
    'local',
    'ACTIVE',
    now
  );
  const studentNotEnrolled = new User(
    'usr_est_spoiler_out',
    tenantId,
    'est_out@andina.edu',
    'Estudiante No Matriculado',
    'estudiante',
    'local',
    'ACTIVE',
    now
  );
  const teacher = new User(
    'usr_doc_spoiler',
    tenantId,
    'prof_spoiler@andina.edu',
    'Profesor Titular',
    'docente',
    'local',
    'ACTIVE',
    now
  );

  await userRepo.save(studentEnrolled);
  await userRepo.save(studentNotEnrolled);
  await userRepo.save(teacher);

  // 2. Sembrar Materia, Periodo y Secciones
  const facultyId = 'fac_spoiler_gen';
  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad Ciencias Básicas', 'FCB')
     ON CONFLICT (id) DO NOTHING;`,
    [facultyId, tenantId]
  );

  const periodId = 'per_spoiler_2026';
  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ($1, $2, '2026-SPOILER', TRUE, $3, $4)
     ON CONFLICT (tenant_id, name) DO NOTHING;`,
    [periodId, tenantId, now - 50000, now + 5000000]
  );

  const subjectId = 'sub_mat_spoiler';
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, 'MAT-SPOILER', 'Matemáticas Discretas', 3)
     ON CONFLICT (id) DO NOTHING;`,
    [subjectId, tenantId, facultyId]
  );

  const sectionActiveId = 'sec_spoiler_act';
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G1', $4, '[]', $5)
     ON CONFLICT (id) DO NOTHING;`,
    [sectionActiveId, tenantId, subjectId, periodId, teacher.id]
  );

  // Matricular únicamente a studentEnrolled en la sección
  const enrollmentId = `enr_sp_${Date.now()}`;
  await pool.query(
    `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
     ON CONFLICT (tenant_id, student_id, subject_id) WHERE offering_id IS NULL DO UPDATE SET section_id = EXCLUDED.section_id, status = 'ACTIVE';`,
    [enrollmentId, tenantId, studentEnrolled.id, subjectId, sectionActiveId, now]
  );

  // 3. Crear Taller con tokens sensibles de solución
  const SECRET_TOKENS = {
    expectedRegex: 'SOLUCION_SECRETA_MATRIZ_INVERSA_XYZ_999',
    expectText: 'RESPUESTA_EXPECT_DIRECTA_TOP_SECRET',
    explanation: 'EXPLICACION_PASO_A_PASO_CONFIDENCIAL_123',
    sampleAnswer: 'SAMPLE_ANSWER_SOLUCION_MODELO_OFICIAL',
    unreleasedHint: 'PISTA_3_SPOILER_TOTAL_DE_LA_RESPUESTA',
    tutorPrompt: 'TUTOR_PROMPT_SPEC_INTERNO_CONFIDENCIAL',
    evaluatorPrompt: 'EVALUATOR_PROMPT_SPEC_INTERNO_CONFIDENCIAL'
  };
  const PUBLIC_CASE_TEXT = 'CASO_PUBLICO: Una tienda observa cambios en sus ventas y revisa evidencia antes de concluir.';

  const workshopId = `ws_sp_${Date.now()}`;
  const sensitiveConfig = {
    objective: 'Dominar la resolución de sistemas de ecuaciones lineales',
    evalMode: 'Híbrida',
    rubricCriteria: [{ id: 'c1', name: 'Precisión', weight: 100 }],
    hintsPolicy: 'progressive',
    phases: [
      {
        name: 'Fase 1: Planteamiento y Determinante',
        items: [
          {
            question: '¿Cuál es el valor del determinante de la matriz identidad de orden 3?',
            scenario: PUBLIC_CASE_TEXT,
            expectedAnswerRegexes: [SECRET_TOKENS.expectedRegex, '^1$'],
            expect: [SECRET_TOKENS.expectText],
            explanation: SECRET_TOKENS.explanation,
            sampleAnswer: SECRET_TOKENS.sampleAnswer,
            hints: [
              'Recuerda las propiedades de la diagonal principal.',
              'Multiplica los elementos de la diagonal.',
              SECRET_TOKENS.unreleasedHint
            ]
          }
        ]
      }
    ]
  };

  // Guardar en tabla workshops
  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
     VALUES ($1, $2, $3, 'Taller Álgebra Lineal Anti-Spoiler', 'PUBLISHED', 1, $4)
     ON CONFLICT (id) DO NOTHING;`,
    [workshopId, tenantId, subjectId, JSON.stringify(sensitiveConfig)]
  );

  // Guardar versión inmutable en workshop_versions con prompts y config sensible
  const contentHash = crypto.createHash('sha256').update(JSON.stringify(sensitiveConfig)).digest('hex');
  await pool.query(
    `INSERT INTO workshop_versions (
      id, workshop_id, version_number, created_at, created_by_id, change_note,
      config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
    ) VALUES ($1, $2, 1, $3, $4, 'Versión de prueba anti-spoiler', $5, $6, $7, $8, $9)
    ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
    [
      `wv_${workshopId}_1`,
      workshopId,
      now,
      teacher.id,
      JSON.stringify(sensitiveConfig),
      SECRET_TOKENS.tutorPrompt,
      SECRET_TOKENS.evaluatorPrompt,
      tenantId,
      contentHash
    ]
  );

  // Asignar publicado a la sección
  const assignmentPublishedId = `asg_sp_pub_${Date.now()}`;
  await pool.query(
    `INSERT INTO workshop_assignments (
      id, tenant_id, workshop_id, section_id, published_version_number, weight,
      is_graded, eval_mode, min_confidence, due_date, status
    ) VALUES ($1, $2, $3, $4, 1, 100, TRUE, 'Híbrida', 75, $5, 'PUBLISHED');`,
    [assignmentPublishedId, tenantId, workshopId, sectionActiveId, now + 7 * 86400000]
  );

  // Asignar en borrador (DRAFT) para prueba de no visibilidad
  const workshopDraftId = `ws_sp_draft_${Date.now()}`;
  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
     VALUES ($1, $2, $3, 'Taller Álgebra Lineal Borrador', 'DRAFT', 1, $4)
     ON CONFLICT (id) DO NOTHING;`,
    [workshopDraftId, tenantId, subjectId, JSON.stringify(sensitiveConfig)]
  );

  const assignmentDraftId = `asg_sp_draft_${Date.now()}`;
  await pool.query(
    `INSERT INTO workshop_assignments (
      id, tenant_id, workshop_id, section_id, published_version_number, weight,
      is_graded, eval_mode, min_confidence, due_date, status
    ) VALUES ($1, $2, $3, $4, 1, 100, TRUE, 'Híbrida', 75, $5, 'DRAFT');`,
    [assignmentDraftId, tenantId, workshopDraftId, sectionActiveId, now + 7 * 86400000]
  );

  // 4. Firmar Tokens JWT
  const tokenEnrolled = await issueTestAccessToken(pool, {
    sub: studentEnrolled.id,
    tid: tenantId,
    role: 'estudiante',
    email: studentEnrolled.email
  });
  const tokenNotEnrolled = await issueTestAccessToken(pool, {
    sub: studentNotEnrolled.id,
    tid: tenantId,
    role: 'estudiante',
    email: studentNotEnrolled.email
  });

  // 5. Iniciar Servidor HTTP
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // =========================================================================
    // Prueba Unitaria de Función de Dominio `toStudentView`
    // =========================================================================
    const viewNoSession = toStudentView(
      { id: workshopId, title: 'Taller Anti-Spoiler', subjectId, config: sensitiveConfig },
      { id: assignmentPublishedId, publishedVersionNumber: 1, dueDate: now, isGraded: true },
      null
    );

    const serializedDomainView = JSON.stringify(viewNoSession);
    for (const [key, token] of Object.entries(SECRET_TOKENS)) {
      assert.equal(
        serializedDomainView.includes(token),
        false,
        `toStudentView no debe contener el token sensible ${key}: ${token}`
      );
    }
    assert.equal(viewNoSession.phases[0].items[0].unlockedHints.length, 0);
    assert.equal(viewNoSession.phases[0].items[0].totalHintsAvailable, 3);
    assert.equal(viewNoSession.phases[0].items[0].scenario, PUBLIC_CASE_TEXT);

    // =========================================================================
    // Caso A: Estudiante matriculado lista sus asignaciones publicadas
    // =========================================================================
    const resList = await fetch(`${baseUrl}/api/v1/student/assignments`, {
      headers: { Authorization: `Bearer ${tokenEnrolled}` }
    });
    assert.equal(resList.status, 200);
    const dataList = await resList.json();
    assert.equal(dataList.success, true);
    assert.ok(dataList.assignments.some((a) => a.assignment_id === assignmentPublishedId));
    assert.ok(!dataList.assignments.some((a) => a.assignment_id === assignmentDraftId), 'No debe listar asignaciones DRAFT');

    // =========================================================================
    // Caso B: Estudiante matriculado accede a taller publicado => 200 OK y 0 SPOILERS
    // =========================================================================
    const resGet = await fetch(`${baseUrl}/api/v1/student/assignments/${assignmentPublishedId}`, {
      headers: { Authorization: `Bearer ${tokenEnrolled}` }
    });
    assert.equal(resGet.status, 200);
    const rawBodyText = await resGet.text();
    const dataGet = JSON.parse(rawBodyText);
    assert.equal(dataGet.success, true);
    assert.equal(dataGet.workshop.workshopId, workshopId);
    assert.equal(dataGet.workshop.phases[0].items[0].totalHintsAvailable, 3);
    assert.equal(dataGet.workshop.phases[0].items[0].unlockedHints.length, 0);
    assert.equal(dataGet.workshop.phases[0].items[0].scenario, PUBLIC_CASE_TEXT);
    assert.ok(rawBodyText.includes(PUBLIC_CASE_TEXT), 'El caso publicado debe estar disponible para el estudiante.');

    // Búsqueda exhaustiva de tokens sensibles en la respuesta serializada
    for (const [key, token] of Object.entries(SECRET_TOKENS)) {
      assert.equal(
        rawBodyText.includes(token),
        false,
        `Respuesta HTTP de estudiante contiene token de solución [${key}]: ${token}`
      );
    }

    // =========================================================================
    // Caso C: Con sesión activa y 1 pista desbloqueada, solo expone esa pista
    // =========================================================================
    const sessionId = `ses_sp_${Date.now()}`;
    await pool.query(
      `INSERT INTO learning_sessions (
        id, tenant_id, student_id, assignment_id, workshop_version_number,
        current_phase_index, current_item_index, attempts_count, hints_count,
        total_attempts, total_hints, status, started_at, last_activity_at
      ) VALUES ($1, $2, $3, $4, 1, 0, 0, 1, 1, 1, 1, 'ACTIVE', $5, $5);`,
      [sessionId, tenantId, studentEnrolled.id, assignmentPublishedId, now]
    );

    const resGetWithHints = await fetch(`${baseUrl}/api/v1/student/assignments/${assignmentPublishedId}`, {
      headers: { Authorization: `Bearer ${tokenEnrolled}` }
    });
    assert.equal(resGetWithHints.status, 200);
    const dataWithHints = await resGetWithHints.json();
    const unlocked = dataWithHints.workshop.phases[0].items[0].unlockedHints;
    assert.equal(unlocked.length, 1);
    assert.equal(unlocked[0], 'Recuerda las propiedades de la diagonal principal.');
    assert.equal(
      JSON.stringify(dataWithHints).includes(SECRET_TOKENS.unreleasedHint),
      false,
      'Pistas no liberadas no deben aparecer'
    );

    // =========================================================================
    // Caso D: La aplicación oculta la existencia de asignaciones ajenas => 404 Not Found
    // =========================================================================
    const resForbidden = await fetch(`${baseUrl}/api/v1/student/assignments/${assignmentPublishedId}`, {
      headers: { Authorization: `Bearer ${tokenNotEnrolled}` }
    });
    assert.equal(resForbidden.status, 404, 'Estudiante no matriculado no debe poder descubrir asignaciones ajenas.');
    const dataForbidden = await resForbidden.json();
    assert.equal(dataForbidden.code, 'NOT_FOUND');

    // =========================================================================
    // Caso E: Acceso a taller asignado en estado DRAFT => 404 Not Found
    // =========================================================================
    const resDraft = await fetch(`${baseUrl}/api/v1/student/assignments/${assignmentDraftId}`, {
      headers: { Authorization: `Bearer ${tokenEnrolled}` }
    });
    assert.equal(resDraft.status, 404, 'Taller no publicado debe responder 404 Not Found');
  } finally {
    server.close();
    await closeDbPool();
  }
});
