import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2EHarness } from './fixtures/harness.js';

test.describe('U44: Docente: bandeja, revisión y seguimiento reales', () => {
  let harness, traceDirectory, previousMathTraceDir;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let teacherId;
  let otherTeacherId;
  let studentId;
  let sectionId;
  let assignmentId;
  let workshopId;
  let teacherCookie;
  let otherTeacherCookie;
  let studentCookie;

  test.beforeAll(async () => {
    previousMathTraceDir = process.env.MATH_TRACE_DIR;
    traceDirectory = await mkdtemp(path.join(os.tmpdir(), 'daniela-u44-math-traces-'));
    process.env.MATH_TRACE_DIR = traceDirectory;
    harness = new E2EHarness();
    await harness.start();

    teacherId = `usr_doc_u44_${Date.now()}`;
    otherTeacherId = `usr_doc_other_u44_${Date.now()}`;
    studentId = `usr_est_u44_${Date.now()}`;
    const facultyId = `fac_u44_${Date.now()}`;
    const periodId = `prd_u44_${Date.now()}`;
    const subjectId = `sbj_u44_${Date.now()}`;
    sectionId = `sec_u44_${Date.now()}`;
    workshopId = `ws_u44_${Date.now()}`;
    assignmentId = `asg_u44_${Date.now()}`;

    // Sembrar usuarios
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Docente Titular U44', 'docente', 'local', 'ACTIVE', $4),
              ($5, $2, $6, 'Docente Ajeno U44', 'docente', 'local', 'ACTIVE', $4),
              ($7, $2, $8, 'Estudiante U44', 'estudiante', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [
        teacherId, tenantId, `${teacherId}@andina.edu`, now,
        otherTeacherId, `${otherTeacherId}@andina.edu`,
        studentId, `${studentId}@andina.edu`
      ]
    );

    // Sembrar entidades académicas
    await harness.pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, 'Facultad Ciencias U44', $3) ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `FC_U44_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `P_U44_${Date.now()}`, now - 100000, now + 10000000]
    );

    await harness.pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
       VALUES ($1, $2, $3, $4, 'Química Cuántica U44', 3) ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `QUI_U44_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
       VALUES ($1, $2, $3, 'G1', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
      [sectionId, tenantId, subjectId, periodId, teacherId]
    );

    await harness.pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT (id) DO NOTHING;`,
      [`enr_${studentId}`, tenantId, studentId, subjectId, sectionId, now]
    );

    // Taller y asignación
    const wsCfg = {
      title: 'Taller Orbitales Moleculares U44',
      objective: 'Modelado cuántico',
      rubricCriteria: [{ id: 'c1', name: 'Planteamiento', weight: 100, description: 'Ecuación Schrödinger' }],
      phases: []
    };

    await harness.pool.query(
      `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
       VALUES ($1, $2, $3, 'Taller Cuántica U44', 'PUBLISHED', 1, $4) ON CONFLICT (id) DO NOTHING;`,
      [workshopId, tenantId, subjectId, JSON.stringify(wsCfg)]
    );

    await harness.pool.query(
      `INSERT INTO workshop_versions (
         id, workshop_id, version_number, created_at, created_by_id, change_note,
         config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
       ) VALUES ($1, $2, 1, $3, $4, 'v1', $5, 'tutor', 'evaluator', $6, 'hash_u44')
       ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
      [`wv_${workshopId}_1`, workshopId, now, teacherId, JSON.stringify(wsCfg), tenantId]
    );

    await harness.pool.query(
      `INSERT INTO workshop_assignments (
         id, tenant_id, workshop_id, section_id, published_version_number,
         weight, is_graded, eval_mode, min_confidence, due_date, status
       ) VALUES ($1, $2, $3, $4, 1, 25, TRUE, 'Híbrida', 75, $5, 'PUBLISHED')
       ON CONFLICT (id) DO NOTHING;`,
      [assignmentId, tenantId, workshopId, sectionId, now + 1000000]
    );

    // Tokens y cookies
    const teacherToken = await harness.createSessionToken({tenantId,userId:teacherId,email:teacherId+'@andina.edu',role:'docente'});
    const otherTeacherToken = await harness.createSessionToken({tenantId,userId:otherTeacherId,email:otherTeacherId+'@andina.edu',role:'docente'});
    const studentToken = await harness.createSessionToken({tenantId,userId:studentId,email:studentId+'@andina.edu',role:'estudiante'});
    await harness.pool.query(`INSERT INTO section_teacher_assignments
      (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
      VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5) ON CONFLICT DO NOTHING`,
      [tenantId,'grant_'+sectionId,sectionId,teacherId,now-60000]);

    teacherCookie = {
      name: 'at',
      value: teacherToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    otherTeacherCookie = {
      name: 'at',
      value: otherTeacherToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    studentCookie = {
      name: 'at',
      value: studentToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };
  });

  test.afterAll(async () => {
    await harness.stop();
    if(previousMathTraceDir===undefined)delete process.env.MATH_TRACE_DIR;else process.env.MATH_TRACE_DIR=previousMathTraceDir;
    await rm(traceDirectory,{recursive:true,force:true});
  });

  test('AC0: Docente ve evidencia exacta del alumno y propone corrección auditada; alumno ve la misma nota tras recargar ambos', async ({ browser }) => {
    // 1. Sembrar sesión previa y evaluación en estado PENDING_REVIEW
    const sessionId = `ses_u44_${Date.now()}`;
    await harness.pool.query(
      `INSERT INTO learning_sessions (
         id, tenant_id, student_id, assignment_id, workshop_version_number,
         current_phase_index, current_item_index, attempts_count, hints_count,
         total_attempts, total_hints, status, started_at, last_activity_at, log
       ) VALUES ($1, $2, $3, $4, 1, 1, 0, 1, 0, 1, 0, 'COMPLETED', $5, $5, '[]')
       ON CONFLICT (id) DO NOTHING;`,
      [sessionId, tenantId, studentId, assignmentId, now]
    );

    const evalId = `eval_u44_${Date.now()}`;
    await harness.pool.query(
      `INSERT INTO final_evaluations (
         id, tenant_id, assignment_id, student_id, session_id, eval_mode,
         status, ai_proposed_level, ai_confidence, ai_suggested_score, ai_rationale, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'Híbrida',
         'PENDING_REVIEW', 2, 70, 3.8, 'Propuesta automática preliminar', $6
       ) ON CONFLICT (tenant_id, session_id) DO NOTHING;`,
      [evalId, tenantId, assignmentId, studentId, sessionId, now]
    );

    // 2. Docente abre bandeja y modifica nota con justificación obligatoria
    const teacherCtx = await browser.newContext();
    await teacherCtx.addCookies([teacherCookie]);
    const teacherPage = await teacherCtx.newPage();

    await teacherPage.goto(`${harness.webUrl}/#/login`);
    await teacherPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const modifyRes = await teacherPage.evaluate(async (data) => {
      // Modificar evaluación a 4.6 con nivel 3 y nota auditada
      const mod = await window.App.api.post(`/api/v1/evaluator/reviews/${encodeURIComponent(data.evalId)}/modify`, {
        expectedRevision: 0,
        level: 3,
        score: 4.6,
        note: 'Excelente demostración cuántica con justificación completa'
      });
      // Publicar oficialmente
      const pub = await window.App.api.post(`/api/v1/evaluator/reviews/${encodeURIComponent(data.evalId)}/publish`, { expectedRevision: mod.evaluation.revision });
      return { mod, pub };
    }, { evalId });

    expect(modifyRes.mod.success, 'Modificación docente debe responder 200').toBe(true);
    expect(modifyRes.pub.success, 'Publicación de nota debe responder 200').toBe(true);

    // Verificar en BD disposable
    const dbCheck = await harness.pool.query(
      'SELECT final_score, confirmed_level, status, teacher_note FROM final_evaluations WHERE id = $1;',
      [evalId]
    );
    expect(Number(dbCheck.rows[0].final_score)).toBe(4.6);
    expect(dbCheck.rows[0].status).toBe('PUBLISHED');
    expect(dbCheck.rows[0].teacher_note).toContain('Excelente demostración');

    await teacherCtx.close();

    // 3. Alumno consulta sus notas en perfil: debe coincidir exactamente con 4.6
    const studentCtx = await browser.newContext();
    await studentCtx.addCookies([studentCookie]);
    const studentPage = await studentCtx.newPage();

    await studentPage.goto(`${harness.webUrl}/#/login`);
    await studentPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const myGradesRes = await studentPage.evaluate(async () => {
      return await window.App.api.get('/api/v1/evaluator/my-grades');
    });

    expect(myGradesRes.success).toBe(true);
    const pubGrade = myGradesRes.grades.find(g => g.assignmentId === assignmentId);
    expect(pubGrade, 'La calificación publicada debe estar visible para el alumno').toBeTruthy();
    expect(pubGrade.finalScore, 'Nota debe ser exactamente 4.6').toBe(4.6);

    await studentCtx.close();
  });

  test('AC1: Propuesta NULL se presenta como fallo/revisión, sin 3.5 por defecto', async ({ browser }) => {
    // Sembrar evaluación con FAILED_TECHNICAL y score nulo
    const failSessionId = `ses_fail_${Date.now()}`;
    await harness.pool.query(
      `INSERT INTO learning_sessions (
         id, tenant_id, student_id, assignment_id, workshop_version_number,
         current_phase_index, current_item_index, attempts_count, hints_count,
         total_attempts, total_hints, status, started_at, last_activity_at, log
       ) VALUES ($1, $2, $3, $4, 1, 1, 0, 1, 0, 1, 0, 'COMPLETED', $5, $5, '[]')
       ON CONFLICT (id) DO NOTHING;`,
      [failSessionId, tenantId, studentId, assignmentId, now]
    );

    const failEvalId = `eval_fail_${Date.now()}`;
    await harness.pool.query(
      `INSERT INTO final_evaluations (
         id, tenant_id, assignment_id, student_id, session_id, eval_mode,
         status, ai_proposed_level, ai_confidence, ai_suggested_score, ai_rationale, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'Híbrida',
         'FAILED_TECHNICAL', NULL, 0, NULL, 'Timeout en LLM de evaluación', $6
       ) ON CONFLICT (tenant_id, session_id) DO NOTHING;`,
      [failEvalId, tenantId, assignmentId, studentId, failSessionId, now]
    );

    const teacherCtx = await browser.newContext();
    await teacherCtx.addCookies([teacherCookie]);
    const teacherPage = await teacherCtx.newPage();

    await teacherPage.goto(`${harness.webUrl}/#/login`);
    await teacherPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const secReviews = await teacherPage.evaluate(async (secId) => {
      return await window.App.api.get(`/api/v1/evaluator/reviews/section/${encodeURIComponent(secId)}`);
    }, sectionId);

    expect(secReviews.success).toBe(true);
    const failItem = secReviews.evaluations.find(e => e.id === failEvalId);
    expect(failItem, 'La evaluación fallida debe figurar en la sección').toBeTruthy();
    expect(failItem.status, 'Debe reportar FAILED_TECHNICAL').toBe('FAILED_TECHNICAL');
    expect(failItem.aiSuggestedScore, 'Un fallo técnico conserva score nulo').toBeNull();

    await teacherCtx.close();
  });

  test('AC2: Editar pesos no cambia notas publicadas sin operación versionada autorizada; docente ajeno no ve bandeja', async ({ browser }) => {
    // 1. Docente ajeno intenta acceder a las revisiones de la sección del titular: debe recibir 404 (anti-IDOR)
    const otherCtx = await browser.newContext();
    await otherCtx.addCookies([otherTeacherCookie]);
    const otherPage = await otherCtx.newPage();

    await otherPage.goto(`${harness.webUrl}/#/login`);
    await otherPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    let idorBlocked = false;
    try {
      await otherPage.evaluate(async (secId) => {
        return await window.App.api.get(`/api/v1/evaluator/reviews/section/${encodeURIComponent(secId)}`);
      }, sectionId);
    } catch {
      idorBlocked = true;
    }

    expect(idorBlocked, 'Docente ajeno debe ser bloqueado con 404 / 403').toBe(true);
    await otherCtx.close();

    // 2. Modificar peso de asignación en BD: la nota ya publicada del estudiante no debe alterarse
    const gradeBefore = await harness.pool.query(
      'SELECT score FROM grades WHERE tenant_id = $1 AND assignment_id = $2 AND student_id = $3;',
      [tenantId, assignmentId, studentId]
    );
    const originalScore = Number(gradeBefore.rows[0].score);

    // Cambiar peso de asignación de 25% a 30%
    await harness.pool.query(
      'UPDATE workshop_assignments SET weight = 30 WHERE tenant_id = $1 AND id = $2;',
      [tenantId, assignmentId]
    );

    const gradeAfter = await harness.pool.query(
      'SELECT score FROM grades WHERE tenant_id = $1 AND assignment_id = $2 AND student_id = $3;',
      [tenantId, assignmentId, studentId]
    );
    expect(Number(gradeAfter.rows[0].score), 'La nota publicada del estudiante debe permanecer inalterada').toBe(originalScore);
  });
});
