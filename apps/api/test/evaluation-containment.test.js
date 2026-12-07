import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { EvaluateEvidenceUseCase } from '../dist/application/evaluation/evaluate-evidence.js';
import { TeacherReviewUseCase } from '../dist/application/evaluation/teacher-review.js';
import { PublishEvaluationUseCase } from '../dist/application/evaluation/publish-evaluation.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { ValidationError } from '@plataforma/domain';

test('S14 - Contención de propuestas sin evidencia y erradicación del fallback 3.5/conf80', async t => {
  t.mock.method(AiRuntime,'dispatch',async()=>({status:'COMPLETED',modelMetadata:{provider:'fixture',model:'fixture'},output:{reply:JSON.stringify({criteriaAlignment:['c1','c2'].map(criterionId=>({criterionId,status:'MISSING',confidence:99,rationale:'La respuesta trata de cine, no de ecuaciones.',verbatimQuote:''})),extractedClaims:[],detectedMisconceptions:[]})}}));
  await withTestDb(async (pool) => {
  const now = Date.now();
  const suffix = `${now}_${Math.random().toString(16).slice(2, 8)}`;
  const tenantId = `tnt_cont_${suffix}`;

  const teacherId = `doc_cont_${suffix}`;
  const studentId = `est_cont_${suffix}`;
  const subjectId = `sub_cont_${suffix}`;
  const sectionId = `sec_cont_${suffix}`;
  const workshopId = `ws_cont_${suffix}`;
  const assignmentId = `asg_cont_${suffix}`;
  const sessionOffTopicId = `ses_offtopic_${suffix}`;

    // 1. Sembrar estructura académica
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ($1, 'Tenant Containment', 'tnt-cont', 'cont.test', 'ACTIVE', $2, $2);
    `, [tenantId, now]);

    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES 
        ($1, $2, 'doc@cont.edu', 'Profesor Containment', 'TEACHER', 'ACTIVE', $3),
        ($4, $2, 'est@cont.edu', 'Estudiante Containment', 'STUDENT', 'ACTIVE', $3);
    `, [teacherId, tenantId, now, studentId]);

    await pool.query(`
      INSERT INTO faculties (id, tenant_id, code, name)
      VALUES ('fac_cont', $1, 'ING', 'Facultad de Ingeniería');
    `, [tenantId]);

    await pool.query(`
      INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
      VALUES ('per_cont', $1, '2026-CONT', TRUE, $2, $3);
    `, [tenantId, now - 50000, now + 500000]);

    await pool.query(`
      INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
      VALUES ($1, $2, 'fac_cont', 'MAT-CONT', 'Cálculo Avanzado', 3);
    `, [subjectId, tenantId]);
    const competencyId = `cmp_cont_${suffix}`;
    await pool.query(`
      INSERT INTO competencies (id, tenant_id, subject_id, name)
      VALUES ($1, $2, $3, 'Razonamiento diferencial');
    `, [competencyId, tenantId, subjectId]);

    await pool.query(`
      INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
      VALUES ($1, $2, $3, 'G1', 'per_cont', '[]', $4);
    `, [sectionId, tenantId, subjectId, teacherId]);

    await pool.query(`
      INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
      VALUES ('enr_cont', $1, $2, $3, $4, 'ACTIVE', $5);
    `, [tenantId, studentId, subjectId, sectionId, now]);

    // 2. Sembrar taller con rúbrica
    const workshopConfig = {
      title: 'Taller Ecuaciones Diferenciales',
      phases: [
        {
          name: 'Fase 1: Integración',
          items: [{
            id: 'item_cont_1',
            question: 'Resuelva la ecuación diferencial dy/dx = 2x',
            expectedSolution: 'y = x^2 + C',
            competencyId
          }]
        }
      ],
      rubricCriteria: [
        { id: 'c1', name: 'Procedimiento', weight: 60, description: 'Aplica separación de variables' },
        { id: 'c2', name: 'Resultado', weight: 40, description: 'Obtiene constante de integración' }
      ]
    };

    await pool.query(`
      INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
      VALUES ($1, $2, $3, 'Taller Ecuaciones Diferenciales', 'PUBLISHED', 1, $4);
    `, [workshopId, tenantId, subjectId, JSON.stringify(workshopConfig)]);

    await pool.query(`
      INSERT INTO workshop_versions (
        id, workshop_id, version_number, created_at, created_by_id, change_note,
        config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
      ) VALUES ($1, $2, 1, $3, $4, 'v1', $5, '', '', $6, 'hash_cont');
    `, [`wv_${workshopId}_1`, workshopId, now, teacherId, JSON.stringify(workshopConfig), tenantId]);

    await pool.query(`
      INSERT INTO workshop_assignments (
        id, tenant_id, workshop_id, section_id, published_version_number, weight,
        is_graded, eval_mode, min_confidence, due_date, status
      ) VALUES ($1, $2, $3, $4, 1, 100, TRUE, 'Híbrida', 75, $5, 'PUBLISHED');
    `, [assignmentId, tenantId, workshopId, sectionId, now + 86400000]);

    // 3. Sembrar Sesión con respuesta fuera de tema (off-topic / sin evidencia)
    const logOffTopic = [
      { role: 'student', content: 'Ayer fui al cine y compré palomitas de maíz' }
    ];
    await pool.query(`
      INSERT INTO learning_sessions (
        id, tenant_id, student_id, assignment_id, workshop_version_number,
        current_phase_index, current_item_index, attempts_count, hints_count,
        total_attempts, total_hints, status, started_at, last_activity_at, log
      ) VALUES ($1, $2, $3, $4, 1, 0, 0, 1, 0, 1, 0, 'COMPLETED', $5, $5, $6);
    `, [sessionOffTopicId, tenantId, studentId, assignmentId, now, JSON.stringify(logOffTopic)]);

    await pool.query(`
      INSERT INTO evidence_records (
        id, tenant_id, session_id, student_id, assignment_id, competency_id, activity_phase,
        student_response, help_received, tutor_intervention, outcome_after_intervention,
        attempts_count, is_independent, created_at, context
      ) VALUES ($1,$2,$3,$4,$5,$6,'Fase 1: Integración',$7,'Sin ayudas','Sin intervención','Sin evidencia pertinente',1,TRUE,$8,$9);
    `, [
      `ev_cont_${suffix}`, tenantId, sessionOffTopicId, studentId, assignmentId, competencyId,
      'Ayer fui al cine y compré palomitas de maíz', now,
      JSON.stringify({ phaseIndex: 0, itemIndex: 0, workshopVersionNumber: 1, hintsUsed: 0, attempts: 1 })
    ]);

    const evaluateUseCase = new EvaluateEvidenceUseCase(pool);
    const teacherReviewUseCase = new TeacherReviewUseCase(pool);
    const publishUseCase = new PublishEvaluationUseCase(pool);

    // =========================================================================
    // CASO 1: Respuesta fuera de tema NO genera nota 3.5 ni confianza 80
    // =========================================================================
    const resultOffTopic = await evaluateUseCase.execute({
      tenantId,
      userId: teacherId,
      sessionId: sessionOffTopicId
    });

    assert.equal(resultOffTopic.score, null, 'Score debe ser null ante respuesta fuera de tema');
    assert.equal(resultOffTopic.confidence, 0, 'Confianza debe ser exactamente 0 ante respuesta fuera de tema');
    assert.equal(resultOffTopic.proposal, undefined, 'No debe emitirse objeto proposal artificial');
    assert.equal(resultOffTopic.status, 'PENDING_REVIEW');

    // Verificar persistencia en base de datos: CERO notas 3.5 y CERO confianza 80
    const evalRow = await pool.query(
      `SELECT status, ai_proposed_level, ai_confidence, ai_suggested_score, final_score, decision, reasons
       FROM final_evaluations
       WHERE id = $1 AND tenant_id = $2;`,
      [resultOffTopic.evaluationId, tenantId]
    );

    assert.equal(evalRow.rows.length, 1);
    const row = evalRow.rows[0];
    assert.equal(row.ai_suggested_score, null, 'ai_suggested_score en BD debe ser estrictamente NULL');
    assert.equal(Number(row.ai_confidence), 0, 'ai_confidence en BD debe ser 0');
    assert.equal(row.final_score, null, 'final_score en BD debe ser NULL');
    assert.notEqual(Number(row.ai_suggested_score), 3.5, 'REGRESIÓN ERRADICADA: Prohibido fallback 3.5');
    assert.notEqual(Number(row.ai_confidence), 80, 'REGRESIÓN ERRADICADA: Prohibido fallback confianza 80');

    // Verificar en evaluation_runs
    const runRow = await pool.query(
      `SELECT confidence, suggested_score, proposal, decision, reasons
       FROM evaluation_runs
       WHERE session_id = $1 AND tenant_id = $2;`,
      [sessionOffTopicId, tenantId]
    );
    assert.equal(runRow.rows.length, 1);
    assert.equal(runRow.rows[0].decision, 'ESCALATED_TO_TEACHER');
    assert.ok(runRow.rows[0].reasons.includes('CRITERIA_MISSING_EVIDENCE'),JSON.stringify(runRow.rows[0]));
    assert.equal(Number(runRow.rows[0].confidence), 0);
    assert.equal(runRow.rows[0].suggested_score, null);
    assert.equal(runRow.rows[0].proposal, null);

    // =========================================================================
    // CASO 2: Intentar aprobar directamente sin propuesta válida debe ser RECHAZADO
    // =========================================================================
    await assert.rejects(
      async () => {
        await teacherReviewUseCase.approve({
          tenantId,
          evaluationId: resultOffTopic.evaluationId,
          teacherId,
          note: 'Aprobación indebida sin propuesta'
        });
      },
      (err) => {
        assert.ok(err instanceof ValidationError, 'Debe lanzar ValidationError');
        assert.ok(err.message.includes('sin propuesta'));
        return true;
      }
    );

    // Intentar publicar directamente tampoco debe ser posible
    await assert.rejects(
      async () => {
        await publishUseCase.execute({
          tenantId,
          evaluationId: resultOffTopic.evaluationId,
          teacherId
        });
      },
      (err) => {
        assert.ok(err instanceof ValidationError);
        return true;
      }
    );

    // =========================================================================
    // CASO 3: Calificación manual docente explícita (modify) salva y publica
    // =========================================================================
    const modifiedResult = await teacherReviewUseCase.modify({
      tenantId,
      evaluationId: resultOffTopic.evaluationId,
      teacherId,
      level: 2,
      score: 3.0,
      note: 'Evaluación manual docente: respuesta desalineada con el objetivo, se califica con nota mínima de recuperación.'
    });

    assert.equal(modifiedResult.evaluation.status, 'MODIFIED');
    assert.equal(modifiedResult.evaluation.finalScore, 3.0);
    assert.equal(modifiedResult.evaluation.confirmedLevel, 2);
    assert.equal(modifiedResult.evaluation.reviewedById, teacherId);
    assert.ok(modifiedResult.evaluation.teacherNote.includes('Evaluación manual docente'));

    // Ahora la publicación sí es permitida
    const publishResult = await publishUseCase.execute({
      tenantId,
      evaluationId: resultOffTopic.evaluationId,
      teacherId
    });

    assert.equal(publishResult.isPublished, true);
    assert.ok(publishResult.gradeId.startsWith('grd_'));

    // Verificar en tabla grades
    const gradeRow = await pool.query(
      `SELECT score, is_published FROM grades WHERE id = $1 AND tenant_id = $2;`,
      [publishResult.gradeId, tenantId]
    );
    assert.equal(Number(gradeRow.rows[0].score), 3.0);
    assert.equal(gradeRow.rows[0].is_published, true);

  });
});
