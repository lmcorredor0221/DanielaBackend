import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { User } from '@plataforma/domain';

test('T054 - Runtime de tutoría en servidor, persistencia e idempotencia', async t => {
  let failProvider=false;
  t.mock.method(AiRuntime,'dispatch',async request=>{if(failProvider)throw new Error('Controlled provider failure');const input=JSON.parse(request.input.prompt);return {status:'COMPLETED',modelMetadata:{provider:'fixture',model:'fixture'},output:{reply:JSON.stringify({reply:'Revisa la unidad: ¿cómo representarías las dos partes con un tamaño común?',action:input.requestHint?'gradual_hint':input.serverAction==='advance_phase'?'confirm_independent':'socratic_question',answerStatus:input.requestHint?'not_attempted':input.serverAction==='advance_phase'?'correct':'incorrect',sourceIds:[]})}}});
  const pool = getDbPool();
  const userRepo = new PgUserRepository(pool);
  const now = Date.now();
  const tenantId = 'inst_andina';

  // 1. Sembrar Usuarios (Estudiante Titular, Estudiante Ajeno, Docente Titular)
  const student1 = new User(
    'usr_est_tut_1',
    tenantId,
    'est_tut_1@andina.edu',
    'Estudiante Titular',
    'estudiante',
    'local',
    'ACTIVE',
    now
  );
  const studentOther = new User(
    'usr_est_tut_other',
    tenantId,
    'est_tut_other@andina.edu',
    'Estudiante Ajeno',
    'estudiante',
    'local',
    'ACTIVE',
    now
  );
  const teacher = new User(
    'usr_doc_tut_sec',
    tenantId,
    'prof_tut_sec@andina.edu',
    'Profesor Titular Sección',
    'docente',
    'local',
    'ACTIVE',
    now
  );

  await userRepo.save(student1);
  await userRepo.save(studentOther);
  await userRepo.save(teacher);

  // 2. Sembrar Infraestructura Académica
  const facultyId = 'fac_tut_ciencias';
  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad de Matemáticas', 'FM')
     ON CONFLICT (id) DO NOTHING;`,
    [facultyId, tenantId]
  );

  const periodId = 'per_tut_2026';
  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ($1, $2, '2026-TUT', TRUE, $3, $4)
     ON CONFLICT (tenant_id, name) DO NOTHING;`,
    [periodId, tenantId, now - 100000, now + 10000000]
  );

  const subjectId = 'sub_tut_fracc';
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, 'FRACC101', 'Aritmética y Fracciones', 3)
     ON CONFLICT (id) DO NOTHING;`,
    [subjectId, tenantId, facultyId]
  );

  const sectionId = 'sec_tut_fracc_g1';
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G1', $4, '[]', $5)
     ON CONFLICT (id) DO NOTHING;`,
    [sectionId, tenantId, subjectId, periodId, teacher.id]
  );

  // Matricular únicamente a student1 en sectionId
  await pool.query(
    `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
     ON CONFLICT (tenant_id, student_id, subject_id) WHERE offering_id IS NULL DO UPDATE SET section_id = EXCLUDED.section_id, status = 'ACTIVE';`,
    [`enr_tut_${Date.now()}`, tenantId, student1.id, subjectId, sectionId, now]
  );

  // 3. Crear y Publicar Taller
  const workshopId = `ws_tut_${Date.now()}`;
  const workshopConfig = {
    objective: 'Dominar la suma de fracciones heterogéneas',
    competencyIds: ['c_fracciones'],
    evalMode: 'Híbrida',
    rubricCriteria: [{ id: 'crit_proc', name: 'Procedimiento', weight: 100 }],
    hintsPolicy: 'progressive',
    phases: [
      {
        name: 'Fase 1: Planteamiento y Denominador Común',
        items: [
          {
            question: '¿Cuánto es 1/2 + 1/3 expresado como fracción irreducible?',
            expectedSolution: '5/6', mathVerification: {kind:'NUMERIC',expectedExpression:'5/6'},
            expectedAnswerRegexes: ['5/6', 'cinco sextos', '^.{20,}$'], // Contiene regex de longitud que debe ser ignorada
            hints: [
              'Encuentra el mínimo común múltiplo entre 2 y 3.',
              'Convierte 1/2 a 3/6 y 1/3 a 2/6.'
            ],
            explanation: '3/6 + 2/6 = 5/6'
          }
        ]
      },
      {
        name: 'Fase 2: Conclusión y Justificación',
        items: [
          {
            question: '¿Por qué no se suman directamente los denominadores?',
            expectedAnswerRegexes: ['partes iguales', 'mismo tama[nñ]o', 'unidad'],
            hints: ['Piensa en el tamaño de cada porción.'],
            explanation: 'Los denominadores representan el tamaño de las partes.'
          }
        ]
      }
    ]
  };

  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
     VALUES ($1, $2, $3, 'Taller Fracciones Socrático', 'PUBLISHED', 1, $4)
     ON CONFLICT (id) DO NOTHING;`,
    [workshopId, tenantId, subjectId, JSON.stringify(workshopConfig)]
  );

  const contentHash = crypto.createHash('sha256').update(JSON.stringify(workshopConfig)).digest('hex');
  await pool.query(
    `INSERT INTO workshop_versions (
      id, workshop_id, version_number, created_at, created_by_id, change_note,
      config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
    ) VALUES ($1, $2, 1, $3, $4, 'Publicación inicial para pruebas de tutor', $5, $6, $7, $8, $9)
    ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
    [
      `wv_${workshopId}_1`,
      workshopId,
      now,
      teacher.id,
      JSON.stringify(workshopConfig),
      'TutorPrompt: Fracciones',
      'EvaluatorPrompt: Fracciones',
      tenantId,
      contentHash
    ]
  );

  const assignmentId = `asg_tut_${Date.now()}`;
  await pool.query(
    `INSERT INTO workshop_assignments (
      id, tenant_id, workshop_id, section_id, published_version_number, weight,
      is_graded, eval_mode, min_confidence, due_date, status
    ) VALUES ($1, $2, $3, $4, 1, 100, TRUE, 'Híbrida', 75, $5, 'PUBLISHED')
    ON CONFLICT (tenant_id, workshop_id, section_id) DO UPDATE SET status = 'PUBLISHED';`,
    [assignmentId, tenantId, workshopId, sectionId, now + 7 * 86400000]
  );

  // 4. Firmar Tokens JWT
  const tokenStudent1 = await issueTestAccessToken(pool, {
    sub: student1.id,
    tid: tenantId,
    role: 'estudiante',
    email: student1.email
  });
  const tokenStudentOther = await issueTestAccessToken(pool, {
    sub: studentOther.id,
    tid: tenantId,
    role: 'estudiante',
    email: studentOther.email
  });
  const tokenTeacher = await issueTestAccessToken(pool, {
    sub: teacher.id,
    tid: tenantId,
    role: 'docente',
    email: teacher.email
  });

  // 5. Iniciar Servidor HTTP
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // =========================================================================
    // Caso 1: Inicio de sesión válido y control de matrícula
    // =========================================================================
    // La política de aislamiento oculta asignaciones no disponibles para evitar
    // revelar su existencia a estudiantes no inscritos.
    const resStartForbidden = await fetch(`${baseUrl}/api/v1/tutor/sessions/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudentOther}`
      },
      body: JSON.stringify({ assignmentId })
    });
    assert.equal(resStartForbidden.status, 404, 'Una asignación no disponible se oculta a estudiantes no inscritos');

    // Estudiante matriculado inicia sesión => 200 OK
    const resStartSuccess = await fetch(`${baseUrl}/api/v1/tutor/sessions/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`
      },
      body: JSON.stringify({ assignmentId })
    });
    assert.equal(resStartSuccess.status, 200);
    const dataStart = await resStartSuccess.json();
    assert.equal(dataStart.success, true);
    assert.ok(dataStart.sessionId.startsWith('ses_'));
    const sessionId = dataStart.sessionId;

    // Verificar en BD que la sesión existe en learning_sessions
    const sesDbRes = await pool.query(
      'SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2;',
      [tenantId, sessionId]
    );
    assert.equal(sesDbRes.rows.length, 1);
    assert.equal(sesDbRes.rows[0].student_id, student1.id);
    assert.equal(sesDbRes.rows[0].status, 'ACTIVE');

    // =========================================================================
    // Caso 2: No crear sesiones en /turn (sesión inexistente => 404)
    // =========================================================================
    const resTurnNoSession = await fetch(`${baseUrl}/api/v1/tutor/sessions/ses_fantasma_999/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`
      },
      body: JSON.stringify({ studentMessage: 'Hola' })
    });
    assert.equal(resTurnNoSession.status, 404, 'No se deben crear sesiones al vuelo en /turn');

    // =========================================================================
    // Caso 3: Sesión ajena => 404 Not Found (ocultamiento)
    // =========================================================================
    const resTurnOther = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudentOther}`
      },
      body: JSON.stringify({ studentMessage: 'Intento hackear sesión ajena' })
    });
    assert.equal(resTurnOther.status, 404, 'Estudiante ajeno no debe poder turnear en sesión (404)');

    const resGetOther = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${tokenStudentOther}` }
    });
    assert.equal(resGetOther.status, 404, 'Estudiante ajeno no debe poder leer sesión ajena (404)');

    // =========================================================================
    // Caso 4: Regla Anti-Longitud: texto irrelevante de 25 caracteres NO avanza
    // =========================================================================
    const irrelevant25Chars = 'texto basura largo 25 car'; // 25 caracteres exactos
    const resIrrelevant = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`
      },
      body: JSON.stringify({ studentMessage: irrelevant25Chars })
    });
    assert.equal(resIrrelevant.status, 200);
    const dataIrrelevant = await resIrrelevant.json();
    assert.equal(dataIrrelevant.sessionStats.currentPhaseIndex, 0, 'No debe avanzar de fase por longitud');
    assert.equal(dataIrrelevant.sessionStats.currentItemIndex, 0, 'No debe avanzar de ítem');
    assert.notEqual(dataIrrelevant.nextAction, 'advance_phase', 'No debe activar advance_phase');
    assert.equal(dataIrrelevant.sessionStats.attemptsCount, 1, 'Debe registrar 1 intento fallido');

    // =========================================================================
    // Caso 5: Idempotencia con Idempotency-Key
    // =========================================================================
    const idempKey = `idemp_${Date.now()}`;
    const studentAns1 = 'Pienso que da como 4/5 tal vez';

    // Primer envío con clave de idempotencia
    const resIdemp1 = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`,
        'x-idempotency-key': idempKey
      },
      body: JSON.stringify({ studentMessage: studentAns1 })
    });
    assert.equal(resIdemp1.status, 200);
    const dataIdemp1 = await resIdemp1.json();
    const attemptsAfterFirst = dataIdemp1.sessionStats.attemptsCount;

    // Reenvío exacto con la misma clave de idempotencia
    const resIdemp2 = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`,
        'x-idempotency-key': idempKey
      },
      body: JSON.stringify({ studentMessage: studentAns1 })
    });
    assert.equal(resIdemp2.status, 200);
    const dataIdemp2 = await resIdemp2.json();

    // Debe ser exactamente la misma respuesta y no haber incrementado intentos
    assert.equal(dataIdemp2.reply, dataIdemp1.reply);
    assert.equal(dataIdemp2.sessionStats.attemptsCount, attemptsAfterFirst, 'Reintento con misma clave no duplica intentos');

    // =========================================================================
    // Caso 6: Fallo de IA ⇒ 503 AI_UNAVAILABLE
    // =========================================================================
    failProvider=true;
    const resAiFail = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`
      },
      body: JSON.stringify({
        studentMessage: '¿Me puedes dar una explicación profunda de esto?',

      })
    });
    failProvider=false;
    assert.equal(resAiFail.status, 503, 'Fallo de IA debe responder 503');
    const errAi = await resAiFail.json();
    assert.equal(errAi.code, 'AI_UNAVAILABLE');

    // =========================================================================
    // Caso 6.5: Pista gradual y afectación de independencia
    // =========================================================================
    // La pista se solicita explícitamente: corregir una respuesta no consume ayuda.
    const resHintTurn = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/hint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`
      },
      body: JSON.stringify({})
    });
    const dataHint = await resHintTurn.json();
    assert.equal(resHintTurn.status, 200,JSON.stringify(dataHint));
        assert.ok(dataHint.sessionStats.hintsCount >= 1, 'Servidor debe registrar incremento de pista');
    assert.ok(dataHint.reply.includes('Pista de apoyo') || dataHint.interventionType === 'gradual_hint', 'Debe entregar pista');

    // =========================================================================
    // Caso 7: Acierto asistido avanza fase, genera evidencia y encola outbox
    // =========================================================================
    const resCorrect = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenStudent1}`
      },
      body: JSON.stringify({ studentMessage: '5/6' })
    });
    assert.equal(resCorrect.status, 200);
    const dataCorrect = await resCorrect.json();
    assert.equal(dataCorrect.nextAction, 'advance_phase', JSON.stringify(dataCorrect));
    assert.equal(dataCorrect.sessionStats.currentPhaseIndex, 1, 'Debe haber avanzado a Fase 2 (índice 1)');
    assert.ok(dataCorrect.evidenceCandidate, 'Debe generar candidato a evidencia');
    assert.equal(dataCorrect.evidenceCandidate.isIndependent, false, 'Uso de pistas debe marcar independencia en FALSE');

    // Verificar en BD: evidencia guardada en evidence_records
    const evDbRes = await pool.query(
      'SELECT * FROM evidence_records WHERE tenant_id = $1 AND session_id = $2;',
      [tenantId, sessionId]
    );
    assert.ok(evDbRes.rows.length >= 1, 'Debe haberse insertado en evidence_records');
    assert.equal(evDbRes.rows[0].student_id, student1.id);

    // Verificar en BD: evento outbox evaluate_evidence encolado
    const outboxRes = await pool.query(
      `SELECT * FROM outbox_events 
       WHERE tenant_id = $1 AND event_type = 'evaluate_evidence' AND payload->>'sessionId' = $2;`,
      [tenantId, sessionId]
    );
    assert.ok(outboxRes.rows.length >= 1, 'Debe haberse encolado evento evaluate_evidence en outbox_events');
    assert.equal(outboxRes.rows[0].status, 'PENDING');

    // =========================================================================
    // Caso 8: Consulta de sesión por Docente titular de la sección
    // =========================================================================
    const resGetTeacher = await fetch(`${baseUrl}/api/v1/tutor/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${tokenTeacher}` }
    });
    assert.equal(resGetTeacher.status, 200, 'Docente titular debe poder consultar la sesión de su sección');
    const dataTeacher = await resGetTeacher.json();
    assert.equal(dataTeacher.session.id, sessionId);
    assert.equal(dataTeacher.session.currentPhaseIndex, 1);
  } finally {
    server.close();
    await closeDbPool();
  }
});
