import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { withTestDb } from './helpers/db.js';
import { User } from '@plataforma/domain';

test('T055 - Orquestación de evaluación, revisión docente y notas', async () => {
  const originalEnv = { ...process.env };
  let closeDbPool;
  let providerServer;
  let aiService;
  let AiRuntime;
  let originalCreateAdapter;
  try {
  await withTestDb(async (_testPool, { schemaName }) => {
  const testUrl = process.env.TEST_DATABASE_URL;
  const scopedUrl = new URL(testUrl);
  scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: scopedUrl.toString(), TEST_DATABASE_URL: testUrl,
    AUTH_MODE: 'local', AI_MODE: 'live', ENABLE_DEMO_ENDPOINTS: 'false',
    OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', GEMINI_API_KEY: '', SMTP_HOST: '',
    JWT_SECRET: 'isolated_jwt_secret_for_evaluation_flow',
    SESSION_SECRET: 'isolated_session_secret_for_evaluation_flow',
    APP_KEK: 'c'.repeat(64), JWT_KEYRING: ''
  });
  const [{ app }, db, tokenModule, sessionModule, pgModule, aiModule, runtimeModule, { OpenAiProviderAdapter }] = await Promise.all([
    import('../dist/server.js'), import('../dist/db/pool.js'), import('../dist/security/tokens.js'),
    import('../dist/security/sessions.js'), import('../dist/infrastructure/pg/index.js'), import('../dist/services/ai.service.js'),
    import('../dist/services/ai-runtime.js'), import('@plataforma/ai-gateway')
  ]);
  const pool = db.getDbPool();
  closeDbPool = db.closeDbPool;
  const signAccessToken = tokenModule.signAccessToken;
  const createSession = sessionModule.createSession;
  const PgUserRepository = pgModule.PgUserRepository;
  aiService = aiModule.aiService;
  AiRuntime = runtimeModule.AiRuntime;
  const actualSchema = (await pool.query('SELECT current_schema() AS schema')).rows[0].schema;
  assert.equal(actualSchema, schemaName, 'La API debe conectarse al esquema desechable de esta prueba.');
  const userRepo = new PgUserRepository(pool);
  const now = Date.now();
  const suffix = crypto.randomBytes(5).toString('hex');
  const tenantId = `tt11_eval_${suffix}`;

  await pool.query(
    `INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
     VALUES ($1, 'TT11 Evaluation Fixture', $1, 'fixture.invalid', 'ACTIVE', $2, $2);`, [tenantId, now]
  );

  // 1. Sembrar Usuarios
  // Docente titular de la sección
  const teacherOwner = new User(
    `usr_doc_eval_owner_${suffix}`,
    tenantId,
    `doc_eval_owner_${suffix}@fixture.invalid`,
    'Docente Titular Eval',
    'docente',
    'local',
    'ACTIVE',
    now
  );
  // Docente de otra sección en el mismo tenant
  const teacherOtherSection = new User(
    `usr_doc_eval_other_${suffix}`,
    tenantId,
    `doc_eval_other_${suffix}@fixture.invalid`,
    'Docente Otra Sección',
    'docente',
    'local',
    'ACTIVE',
    now
  );
  // Estudiante evaluado
  const student = new User(
    `usr_est_eval_1_${suffix}`,
    tenantId,
    `est_eval_1_${suffix}@fixture.invalid`,
    'Estudiante Eval 1',
    'estudiante',
    'local',
    'ACTIVE',
    now
  );
  // Otro estudiante
  const studentOther = new User(
    `usr_est_eval_2_${suffix}`,
    tenantId,
    `est_eval_2_${suffix}@fixture.invalid`,
    'Estudiante Eval 2',
    'estudiante',
    'local',
    'ACTIVE',
    now
  );

  await userRepo.save(teacherOwner);
  await userRepo.save(teacherOtherSection);
  await userRepo.save(student);
  await userRepo.save(studentOther);

  // 2. Sembrar Periodo, Materia, Sección y Asignación
  const facultyId = `fac_eval_${suffix}`;
  const periodId = `prd_eval_${suffix}`;
  const subjectId = `sbj_eval_${suffix}`;
  const sectionOwnerId = `sec_eval_owner_${suffix}`;
  const sectionOtherId = `sec_eval_other_${suffix}`;
  const workshopId = `ws_eval_${suffix}`;
  const assignmentId = `asg_eval_${suffix}`;
  const sessionId = `ses_eval_${suffix}`;

  const facCode = `FC_${suffix}`;
  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad Ciencias Eval', $3)
     ON CONFLICT (tenant_id, code) DO NOTHING;`,
    [facultyId, tenantId, facCode]
  );

  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ($1, $2, $3, TRUE, $4, $5)
     ON CONFLICT (tenant_id, name) DO NOTHING;`,
    [periodId, tenantId, `P_${Date.now()}`, now - 100000, now + 10000000]
  );

  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, $4, 'Matemáticas Eval', 3)
     ON CONFLICT (id) DO NOTHING;`,
    [subjectId, tenantId, facultyId, `MAT_${Date.now()}`]
  );

  const competencyId = `cmp_eval_${suffix}`;
  await pool.query(
    `INSERT INTO competencies (id, tenant_id, subject_id, name, description)
     VALUES ($1, $2, $3, 'Operaciones con fracciones', 'Suma y justifica fracciones equivalentes');`,
    [competencyId, tenantId, subjectId]
  );

  // Sección titular asignada a teacherOwner
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, scope_resolution)
     VALUES ($1, $2, $3, 'G1', $4, '[]', $5, 'LEGACY_TEMPLATE')
     ON CONFLICT (id) DO NOTHING;`,
    [sectionOwnerId, tenantId, subjectId, periodId, teacherOwner.id]
  );
  await pool.query(`INSERT INTO section_teacher_assignments
    (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
    VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,
  [tenantId, `hta_${sectionOwnerId}`, sectionOwnerId, teacherOwner.id, now]);

  // Sección ajena asignada a teacherOtherSection
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, scope_resolution)
     VALUES ($1, $2, $3, 'G2', $4, '[]', $5, 'LEGACY_TEMPLATE')
     ON CONFLICT (id) DO NOTHING;`,
    [sectionOtherId, tenantId, subjectId, periodId, teacherOtherSection.id]
  );
  await pool.query(`INSERT INTO section_teacher_assignments
    (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
    VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,
  [tenantId, `hta_${sectionOtherId}`, sectionOtherId, teacherOtherSection.id, now]);

  // Versión inmutable 1 del taller con fases y rúbrica
  const workshopConfig = {
    title: 'Fracciones Equivalentes',
    phases: [
      {
        name: 'Suma de fracciones',
        items: [{
          id: `item_eval_${suffix}`,
          question: '¿Cuánto es 1/2 + 1/3?',
          expectedSolution: '5/6',
          competencyId
        }]
      }
    ],
    rubricCriteria: [
      { id: 'crit1', name: 'Planteamiento', weight: 40, description: 'Plantea adecuadamente' },
      { id: 'crit2', name: 'Autonomía', weight: 35, description: 'Resuelve con autonomía' },
      { id: 'crit3', name: 'Justificación', weight: 25, description: 'Explica su razonamiento' }
    ]
  };

  // Workshop base
  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
     VALUES ($1, $2, $3, 'Taller Fracciones Eval', 'PUBLISHED', 1, $4)
     ON CONFLICT (id) DO NOTHING;`,
    [workshopId, tenantId, subjectId, JSON.stringify(workshopConfig)]
  );

  await pool.query(
    `INSERT INTO workshop_versions (
       id, workshop_id, version_number, created_at, created_by_id, change_note,
       config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
     ) VALUES (
       $1, $2, 1, $3, $4, 'Publicación inicial para pruebas de evaluación',
       $5, $6, $7, $8, $9
     ) ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
    [
      `wv_${workshopId}_1`,
      workshopId,
      now,
      teacherOwner.id,
      JSON.stringify(workshopConfig),
      'Tutor prompt',
      'Evaluator prompt',
      tenantId,
      'hash_eval_v1'
    ]
  );

  // Asignación vinculada a la sección de teacherOwner
  await pool.query(
    `INSERT INTO workshop_assignments (
       id, tenant_id, workshop_id, section_id, published_version_number,
       weight, is_graded, eval_mode, min_confidence, due_date, status
     ) VALUES (
       $1, $2, $3, $4, 1,
       20, TRUE, 'Híbrida', 75, $5, 'PUBLISHED'
     ) ON CONFLICT DO NOTHING;`,
    [assignmentId, tenantId, workshopId, sectionOwnerId, now + 100000]
  );

  // Sesión completada y evidencia por fila, según el contrato actual del evaluador.
  const sessionLog = [
    { role: 'assistant', content: '¿Cuánto es 1/2 + 1/3?' },
    { role: 'student', content: 'El resultado es 5/6 porque busqué el común denominador 6.' }
  ];

  await pool.query(
    `INSERT INTO learning_sessions (
       id, tenant_id, student_id, assignment_id, workshop_version_number,
       current_phase_index, current_item_index, attempts_count, hints_count,
       total_attempts, total_hints, status, started_at, last_activity_at, log
     ) VALUES (
       $1, $2, $3, $4, 1,
       0, 0, 1, 0,
       1, 0, 'COMPLETED', $5, $5, $6
     ) ON CONFLICT DO NOTHING;`,
    [sessionId, tenantId, student.id, assignmentId, now, JSON.stringify(sessionLog)]
  );

  const studentResponse = 'El resultado es 5/6 porque busqué el común denominador 6.';
  const insertEvidence = async (id, targetSessionId, response) => pool.query(
    `INSERT INTO evidence_records (
       id, tenant_id, session_id, student_id, assignment_id, competency_id, activity_phase,
       student_response, help_received, tutor_intervention, outcome_after_intervention,
       attempts_count, is_independent, created_at, context
     ) VALUES ($1,$2,$3,$4,$5,$6,'Suma de fracciones',$7,'Sin ayudas','Pregunta inicial',
       'El estudiante entregó una respuesta',1,TRUE,$8,$9);`,
    [id, tenantId, targetSessionId, student.id, assignmentId, competencyId, response, now,
      JSON.stringify({ phaseIndex: 0, itemIndex: 0, workshopVersionNumber: 1, hintsUsed: 0, attempts: 1 })]
  );
  await insertEvidence(`ev_eval_${suffix}`, sessionId, studentResponse);

  const providerPlans = [
    { status: 200 },
    { status: 500 }
  ];
  const providerRequests = [];
  providerServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const plan = providerPlans.shift() || { status: 500 };
      providerRequests.push({ path: req.url, requestBody: raw, responseStatus: plan.status });
      if (plan.status !== 200) {
        res.writeHead(plan.status);
        res.end('CONTROLLED_EVALUATOR_FAILURE');
        return;
      }
      const quote = studentResponse;
      const criteriaAlignment = [
        ['crit1', 'Planteamiento'], ['crit2', 'Autonomía'], ['crit3', 'Justificación']
      ].map(([criterionId, criterionName]) => ({
        criterionId, criterionName, status: 'MET', rationale: 'La cita respalda el criterio.',
        verbatimQuote: quote, confidence: 95
      }));
      const reply = JSON.stringify({
        extractedClaims: [{ claimId: 'claim_1', verbatimQuote: quote, conceptualMeaning: 'Suma de fracciones con denominador común.' }],
        criteriaAlignment,
        detectedMisconceptions: []
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 31, completion_tokens: 17, total_tokens: 48 }
      }));
    });
  });
  providerServer.listen(0, '127.0.0.1');
  await once(providerServer, 'listening');
  const providerUrl = `http://127.0.0.1:${providerServer.address().port}`;
  originalCreateAdapter = aiService.createAdapter;
  aiService.createAdapter = () => new OpenAiProviderAdapter('tt11-fixture-key', 'gpt-4o-mini', `${providerUrl}/v1/chat/completions`);
  await seedTenantAiConfig(pool, tenantId, {
    activeProvider: 'openai', openaiApiKey: 'tt11-fixture-key', openaiModel: 'gpt-4o-mini',
    monthlyTokenLimit: 50000, tokensPerMinute: 5000000, monthlyBudgetUsd: 50000, forcePromptCache: false
  });
  AiRuntime.clearCache();

  // Servidor HTTP de prueba
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Tokens de autenticación
  const [teacherOwnerSession, teacherOtherSectionSession, studentSession, otherStudentSession] = await Promise.all(
    [teacherOwner.id, teacherOtherSection.id, student.id, studentOther.id].map(userId =>
      createSession(pool, { tenantId, userId, authMethod: 'LOCAL', authPolicyVersion: 1 })
    )
  );
  const teacherOwnerToken = await signAccessToken({
    sub: teacherOwner.id,
    tid: tenantId,
    role: 'docente',
    email: teacherOwner.email,
    sid: teacherOwnerSession.session.id
  });

  const teacherOtherSectionToken = await signAccessToken({
    sub: teacherOtherSection.id,
    tid: tenantId,
    role: 'docente',
    email: teacherOtherSection.email,
    sid: teacherOtherSectionSession.session.id
  });

  const studentToken = await signAccessToken({
    sub: student.id,
    tid: tenantId,
    role: 'estudiante',
    email: student.email,
    sid: studentSession.session.id
  });

  const otherStudentToken = await signAccessToken({
    sub: studentOther.id,
    tid: tenantId,
    role: 'estudiante',
    email: studentOther.email,
    sid: otherStudentSession.session.id
  });

  try {
    // -------------------------------------------------------------
    // Test 1: POST /api/v1/evaluator/evaluate
    // Debe evaluar usando la versión inmutable y log de BD (no cliente)
    // y persistir en final_evaluations y evaluation_runs en PENDING_REVIEW
    // -------------------------------------------------------------
    const evalRes = await fetch(`${baseUrl}/api/v1/evaluator/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOwnerToken}`
      },
      body: JSON.stringify({
        sessionId,
        assignmentId
      })
    });

    assert.strictEqual(evalRes.status, 200, 'POST /evaluate debe retornar 200');
    const evalData = await evalRes.json();
    assert.strictEqual(evalData.success, true);
    assert.ok(evalData.evaluationId, 'Debe devolver evaluationId');
    assert.strictEqual(evalData.status, 'PENDING_REVIEW', 'Modo Híbrido debe quedar en PENDING_REVIEW');

    const evalId = evalData.evaluationId;

    // Verificar en BD (final_evaluations y evaluation_runs)
    const checkDbEval = await pool.query(
      `SELECT * FROM final_evaluations WHERE id = $1 AND tenant_id = $2;`,
      [evalId, tenantId]
    );
    assert.strictEqual(checkDbEval.rowCount, 1, 'Debe existir en final_evaluations');
    assert.strictEqual(checkDbEval.rows[0].status, 'PENDING_REVIEW');
    assert.strictEqual(checkDbEval.rows[0].assignment_id, assignmentId);

    const checkDbRun = await pool.query(
      `SELECT * FROM evaluation_runs WHERE session_id = $1 AND tenant_id = $2;`,
      [sessionId, tenantId]
    );
    assert.ok(checkDbRun.rowCount > 0, 'Debe persistirse en evaluation_runs');

    // -------------------------------------------------------------
    // Test 2: Estudiante consulta evaluación antes de publicar => 404 (anti-IDOR y anti-spoiler)
    // -------------------------------------------------------------
    const studentEarlyRead = await fetch(`${baseUrl}/api/v1/evaluator/evaluations/${evalId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${studentToken}`
      }
    });
    assert.strictEqual(studentEarlyRead.status, 404, 'Estudiante no puede ver evaluación antes de estar PUBLISHED (404)');

    // -------------------------------------------------------------
    // Test 3: Docente de OTRA sección intenta modificar o aprobar => 404
    // -------------------------------------------------------------
    const otherTeacherApprove = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOtherSectionToken}`
      },
      body: JSON.stringify({ note: 'Intento ajeno' })
    });
    assert.strictEqual(otherTeacherApprove.status, 404, 'Docente no titular de la sección debe recibir 404');

    const otherTeacherModify = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/modify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOtherSectionToken}`
      },
      body: JSON.stringify({ level: 3, score: 4.8, note: 'Ajuste no autorizado' })
    });
    assert.strictEqual(otherTeacherModify.status, 404, 'Docente ajeno debe recibir 404');

    // -------------------------------------------------------------
    // Test 4: Docente titular MODIFICA la evaluación (nota 4.5, justificación obligatoria)
    // -------------------------------------------------------------
    // Sin nota obligatoria => 400
    const invalidModify = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/modify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOwnerToken}`
      },
      body: JSON.stringify({ level: 3, score: 4.5, note: '' })
    });
    assert.strictEqual(invalidModify.status, 400, 'Modificar sin nota/justificación debe ser 400');

    // Nota fuera de escala 0.0 - 5.0 => 400
    const outOfRangeModify = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/modify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOwnerToken}`
      },
      body: JSON.stringify({ level: 3, score: 6.0, note: 'Nota fuera de rango' })
    });
    assert.strictEqual(outOfRangeModify.status, 400, 'Nota > 5.0 debe ser 400');

    // Modificación válida
    const validModify = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/modify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOwnerToken}`
      },
      body: JSON.stringify({
        level: 3,
        score: 4.5,
        note: 'Excelente planteamiento formal y justificación clara.'
      })
    });
    assert.strictEqual(validModify.status, 200, 'Modificación válida debe retornar 200');
    const modifyData = await validModify.json();
    assert.strictEqual(modifyData.success, true);
    assert.strictEqual(modifyData.evaluation.status, 'MODIFIED');
    assert.strictEqual(modifyData.evaluation.finalScore, 4.5);
    assert.strictEqual(modifyData.evaluation.confirmedLevel, 3);

    // -------------------------------------------------------------
    // Test 5: Docente titular PUBLICA la evaluación
    // Persiste en grades y encola 'lti_sync' y 'notify' en outbox_events
    // -------------------------------------------------------------
    const publishRes = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${teacherOwnerToken}`
      }
    });
    assert.strictEqual(publishRes.status, 200, 'Publicar debe responder 200');
    const pubData = await publishRes.json();
    assert.strictEqual(pubData.success, true);
    assert.strictEqual(pubData.isPublished, true);
    assert.strictEqual(pubData.evaluation.status, 'PUBLISHED');

    // Verificar asentamiento en la tabla `grades`
    const gradeDb = await pool.query(
      `SELECT * FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3;`,
      [tenantId, student.id, assignmentId]
    );
    assert.strictEqual(gradeDb.rowCount, 1, 'Debe haberse asentado en grades');
    assert.strictEqual(Number(gradeDb.rows[0].score), 4.5);
    assert.strictEqual(gradeDb.rows[0].is_published, true);

    // Verificar encolamiento en `outbox_events` (lti_sync y notify)
    const outboxLti = await pool.query(
      `SELECT * FROM outbox_events WHERE tenant_id = $1 AND event_type = 'lti_sync' AND payload->>'evaluationId' = $2;`,
      [tenantId, evalId]
    );
    assert.strictEqual(outboxLti.rowCount, 1, 'Debe haberse encolado evento lti_sync en outbox_events');

    const outboxNotify = await pool.query(
      `SELECT * FROM outbox_events WHERE tenant_id = $1 AND event_type = 'notify' AND payload->>'evaluationId' = $2;`,
      [tenantId, evalId]
    );
    assert.strictEqual(outboxNotify.rowCount, 1, 'Debe haberse encolado evento notify en outbox_events');

    // -------------------------------------------------------------
    // Test 6: Idempotencia de publicación (doble publish no duplica ni falla)
    // -------------------------------------------------------------
    const doublePublishRes = await fetch(`${baseUrl}/api/v1/evaluator/reviews/${evalId}/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${teacherOwnerToken}`
      }
    });
    assert.strictEqual(doublePublishRes.status, 200, 'Doble publicación debe responder 200 (idempotente)');

    // -------------------------------------------------------------
    // Test 7: Lectura posterior a publicación
    // Estudiante titular puede leer su evaluación; otro estudiante recibe 404
    // -------------------------------------------------------------
    const studentPublishedRead = await fetch(`${baseUrl}/api/v1/evaluator/evaluations/${evalId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${studentToken}`
      }
    });
    assert.strictEqual(studentPublishedRead.status, 200, 'Estudiante titular puede consultar su evaluación publicada');
    const studentReadData = await studentPublishedRead.json();
    assert.strictEqual(studentReadData.evaluation.finalScore, 4.5);
    assert.strictEqual(studentReadData.evaluation.status, 'PUBLISHED');

    const otherStudentRead = await fetch(`${baseUrl}/api/v1/evaluator/evaluations/${evalId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${otherStudentToken}`
      }
    });
    assert.strictEqual(otherStudentRead.status, 404, 'Otro estudiante no puede ver la evaluación ajena (404 anti-IDOR)');

    // -------------------------------------------------------------
    // Test 8: Libro de calificaciones de la sección (GET /reviews/section/:sectionId)
    // Docente titular ve registros; docente ajeno recibe 404
    // -------------------------------------------------------------
    const ownerGradebook = await fetch(`${baseUrl}/api/v1/evaluator/reviews/section/${sectionOwnerId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${teacherOwnerToken}`
      }
    });
    assert.strictEqual(ownerGradebook.status, 200, 'Docente titular ve el libro de calificaciones de su sección');
    const gbData = await ownerGradebook.json();
    assert.strictEqual(gbData.success, true);
    assert.ok(Array.isArray(gbData.evaluations));
    assert.strictEqual(gbData.evaluations.length, 1);
    assert.strictEqual(gbData.evaluations[0].publishedGrade, 4.5);

    const otherTeacherGradebook = await fetch(`${baseUrl}/api/v1/evaluator/reviews/section/${sectionOwnerId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${teacherOtherSectionToken}`
      }
    });
    assert.strictEqual(otherTeacherGradebook.status, 404, 'Docente ajeno al consultar libro de otra sección recibe 404');

    // -------------------------------------------------------------
    // Test 9: Manejo fail-safe si ocurre error de IA => FAILED_TECHNICAL sin nota inventada
    // -------------------------------------------------------------
    const failSessionId = `ses_fail_${suffix}`;
    await pool.query(
      `INSERT INTO learning_sessions (
         id, tenant_id, student_id, assignment_id, workshop_version_number,
         current_phase_index, current_item_index, attempts_count, hints_count,
         total_attempts, total_hints, status, started_at, last_activity_at, log
       ) VALUES (
         $1, $2, $3, $4, 1,
         0, 0, 1, 0,
         1, 0, 'COMPLETED', $5, $5, '[]'
       ) ON CONFLICT DO NOTHING;`,
      [failSessionId, tenantId, student.id, assignmentId, now]
    );
    await insertEvidence(`ev_fail_${suffix}`, failSessionId, studentResponse);

    // El proveedor HTTP local devuelve 500 en esta segunda evaluación.
    const failEvalRes = await fetch(`${baseUrl}/api/v1/evaluator/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherOwnerToken}`
      },
      body: JSON.stringify({
        sessionId: failSessionId,
        assignmentId
      })
    });

    assert.strictEqual(failEvalRes.status, 200);
    const failData = await failEvalRes.json();
    assert.strictEqual(failData.success, true);
    assert.strictEqual(failData.status, 'FAILED_TECHNICAL');
    assert.strictEqual(failData.score, null, 'En fallo técnico la nota no debe inventarse');
    assert.deepEqual(
      providerRequests.map(request => request.responseStatus),
      [200, 500, 500, 500],
      'La primera evaluación debe completar y la segunda debe agotar los tres intentos locales del gateway.'
    );

  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await closeDbPool();
    closeDbPool = undefined;
    if (providerServer?.listening) {
      providerServer.closeAllConnections();
      await new Promise((resolve, reject) => providerServer.close(error => error ? reject(error) : resolve()));
      providerServer = undefined;
    }
  }
  });
  } finally {
    AiRuntime?.clearCache();
    if (aiService && originalCreateAdapter) aiService.createAdapter = originalCreateAdapter;
    if (providerServer?.listening) {
      providerServer.closeAllConnections();
      await new Promise((resolve, reject) => providerServer.close(error => error ? reject(error) : resolve()));
    }
    await closeDbPool?.();
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }
});
