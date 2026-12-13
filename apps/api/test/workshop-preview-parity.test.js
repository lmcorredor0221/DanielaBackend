import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { AuthoringContextService } from '../dist/application/authoring/context.service.js';
import { PgAcademicRepository } from '../dist/infrastructure/pg/academic.repo.js';
import { AuthoringPreviewService } from '../dist/application/authoring/preview.service.js';
import { PgAssessmentPolicyRepository } from '../dist/infrastructure/pg/assessment-policy.repo.js';
import { PgItemResultRepository } from '../dist/infrastructure/pg/item-result.repo.js';
import { PgWorkshopRepository } from '../dist/infrastructure/pg/workshop.repo.js';
import { PgAssignmentRepository } from '../dist/infrastructure/pg/assignment.repo.js';
import { executeQuestionWorkshopTurn } from '../dist/application/question-workshop-turn.js';
import { createTutorRuntime } from '../dist/application/tutor-runtime.js';
import { resolveAssessmentPolicy } from '@plataforma/contracts';
import { pedagogicalWelcomeFacts, pedagogicalWelcomeSourceHash, pedagogicalWelcomeText } from '@plataforma/domain';
import { saveControlledPedagogicalReview } from './helpers/controlled-authoring-review.js';

test('CT14 - Paridad exacta entre vista previa aislada y sesión publicada (QUESTION_HELP_V1), invalidación por edición y cero efectos académicos', async () => {
  await withTestDb(async (pool) => {
  const tenantId = 'inst_andina';
  const now = Date.now();
  const teacherId = `usr_doc_ct14_${now}`;
  const studentId = `usr_est_ct14_${now}`;
  const subjectId = `sub_cal_ct14_${now}`;
  const periodId = `per_ct14_${now}`;
  const sectionId = `sec_ct14_${now}`;
  const competencyId = `comp_ct14_${now}`;
  const objectiveId = `obj_ct14_${now}`;
  const conceptId = `cpt_ct14_${now}`;

  const actorTeacher = { tenantId, userId: teacherId, role: 'docente', isSuperAdmin: true };

  await pool.query(
    `INSERT INTO tenants (id, slug, name, domain, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT (id) DO NOTHING`,
    [tenantId, `andina-ct14-${now}`, 'Universidad Andina CT14', `ct14-${now}.test`, now]
  );

    // 1. Sembrar catálogo académico y política institucional QUESTION_HELP_V1
    await withTenant(pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO faculties (id, tenant_id, code, name)
         VALUES ('fac_ciencias', $1, 'CIEN', 'Facultad de Ciencias')
         ON CONFLICT (id) DO NOTHING;`,
        [tenantId]
      );

      await client.query(
        `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
         VALUES ($1, $2, $3, 'Docente CT14', 'docente', 'local', 'ACTIVE', $4),
                ($5, $2, $6, 'Estudiante CT14', 'estudiante', 'local', 'ACTIVE', $4)
         ON CONFLICT (id) DO NOTHING;`,
        [teacherId, tenantId, `${teacherId}@andina.edu`, now, studentId, `${studentId}@andina.edu`]
      );

      await client.query(
        `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
         VALUES ($1, $2, $3, TRUE, $4, $5)
         ON CONFLICT (id) DO NOTHING;`,
        [periodId, tenantId, `2026-CT14-${now}`, now - 100000, now + 10000000]
      );

      await client.query(
        `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, tutor_config, grade_level)
         VALUES ($1, $2, 'fac_ciencias', $3, 'Cálculo Diferencial CT14', 4, '{"knowledgeMode":"HYBRID","gradeLevel":"Semestre 1"}', 'Semestre 1')
         ON CONFLICT (id) DO NOTHING;`,
        [subjectId, tenantId, `CAL_CT14_${now}`]
      );

      await client.query(
        `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
         VALUES ($1, $2, $3, 'G1', $4, '{"days":["Lunes"]}', $5)
         ON CONFLICT (id) DO NOTHING;`,
        [sectionId, tenantId, subjectId, periodId, teacherId]
      );

      await client.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
         ON CONFLICT (id) DO NOTHING;`,
        [`enr_ct14_${now}`, tenantId, studentId, subjectId, sectionId, now]
      );

      await client.query(
        `INSERT INTO competencies (id, tenant_id, subject_id, name, description)
         VALUES ($1, $2, $3, 'Derivación simbólica', 'Reglas de derivación')
         ON CONFLICT (id) DO NOTHING;`,
        [competencyId, tenantId, subjectId]
      );

      await client.query(
        `INSERT INTO learning_objectives (id, tenant_id, subject_id, text)
         VALUES ($1, $2, $3, 'Calcular derivadas polinómicas')
         ON CONFLICT (id) DO NOTHING;`,
        [objectiveId, tenantId, subjectId]
      );

      await client.query(
        `INSERT INTO concepts (id, tenant_id, subject_id, name, description)
         VALUES ($1, $2, $3, 'Regla de la potencia', 'd/dx(x^n) = n*x^(n-1)')
         ON CONFLICT (id) DO NOTHING;`,
        [conceptId, tenantId, subjectId]
      );
      await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,objectiveId,competencyId]);
      await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,competencyId,conceptId]);
    });

    const policyRepo = new PgAssessmentPolicyRepository(pool);
    const latestPolicy = await policyRepo.latest(tenantId);
    if (!latestPolicy) {
      await policyRepo.append(tenantId, teacherId, 0, {
        schemaVersion: 1,
        kind: 'QUESTION_HELP_V1',
        helpFactorsBps: [10000, 8000, 6000, 4000],
        scaleMax: 5,
        decimals: 1,
        rounding: 'HALF_UP',
        allowAutomaticEvaluation: false,
        allowAutomaticPublication: false,
        minConfidence: 75,
        delegation: {
          helpFactors: true,
          minFactorBps: 2000,
          maxFactorBps: 9000,
          minConfidence: true
        }
      });
    }

    const draftService = new AuthoringDraftService(pool);
    const runtime = createTutorRuntime(pool);
    const previewService = new AuthoringPreviewService(pool, runtime);

    const workshopConfig = {
      schemaVersion: 2,
      creationMode: 'MANUAL',
      scoringPolicy: 'QUESTION_HELP_V1',
      hintGenerationMode: 'TEACHER',
      maxHints: 3,
      academicContext: { subjectId, gradeLevel: 'Semestre 1' },
      rubricCriteria: [{ id: 'crit1', name: 'Derivación exacta', weight: 100 }],
      phases: [
        {
          name: 'Fase 1: Regla de la Potencia',
          supportPlan:{questionIds:['item_math_1'],plan:{type:'TABLE',trigger:'ON_REQUEST',title:'Organiza los datos',content:'Separa la expresión del resultado que buscas.',rows:['Expresión','Operación pendiente'],columns:['Elemento','Dato'],altText:'Tabla para registrar datos del ejercicio.',reviewed:true}},
          items: [
            {
              id: 'item_math_1',
              question: 'Calcula la derivada de f(x) = x^3',
              expectedSolution: '3*x^2',
              mathVerification: {
                kind: 'DERIVATIVE',
                sourceExpression: 'x^3',
                expectedExpression: '3*x^2'
              },
              hints: [
                'Aplica la regla de la potencia n*x^(n-1) con n = 3.',
                'El exponente disminuye de 3 a 2.',
                'Multiplica por el exponente original 3.'
              ],
              maxPoints: 10,
              curriculum: {
                competencyIds: [competencyId],
                learningObjectiveIds: [objectiveId],
                conceptIds: [conceptId],
                criterionIds: ['crit1']
              }
            },
            {
              id: 'item_math_2',
              question: 'Calcula la derivada de g(x) = 5*x^2',
              expectedSolution: '10*x',
              mathVerification: {
                kind: 'DERIVATIVE',
                sourceExpression: '5*x^2',
                expectedExpression: '10*x'
              },
              hints: [
                'Deriva x^2 como 2*x y multiplica por la constante 5.',
                'El producto 5 * 2 da el coeficiente lineal.',
                'Expresa el término en función de x.'
              ],
              maxPoints: 10,
              curriculum: {
                competencyIds: [competencyId],
                learningObjectiveIds: [objectiveId],
                conceptIds: [conceptId],
                criterionIds: ['crit1']
              }
            }
          ]
        }
      ]
    };

    const draft = await draftService.create(actorTeacher, {
      subjectId,
      title: 'Taller Paridad Preview CT14',
      config: workshopConfig,
      publication: {
        targetSectionIds: [sectionId],
        dueDate: now + 86400000,
        weight: 0,
        isGraded: false,
        evalMode: 'Híbrida'
      }
    });

    assert.equal(draft.contextSnapshot.subject.grade_level, 'Semestre 1', 'el snapshot usa el nivel del catálogo');
    await pool.query("UPDATE subjects SET tutor_config=tutor_config || '{\"gradeLevel\":\"Nivel antiguo\"}'::jsonb WHERE id=$1", [subjectId]);
    const context = await new AuthoringContextService(pool).resolveAuthorizedContext(actorTeacher, subjectId);
    assert.equal(context.gradeLevel, 'Semestre 1', 'autoría prioriza el catálogo y no el nivel antiguo del tutor');
    const academic = new PgAcademicRepository(pool);
    const originalSubject = await academic.findSubjectById(tenantId, subjectId);
    await academic.updateSubject({...originalSubject,gradeLevel:null}, {preserveGradeLevel:true});
    assert.equal((await academic.findSubjectById(tenantId,subjectId)).gradeLevel, 'Semestre 1', 'editar con un cliente antiguo no borra el nivel');
    await pool.query('UPDATE subjects SET grade_level=NULL WHERE id=$1', [subjectId]);
    await assert.rejects(draftService.review(actorTeacher, draft.id, draft.revision), error =>
      error.status === 422 && /no tiene nivel académico/.test(error.message));
    assert.equal((await draftService.get(actorTeacher, draft.id)).revision, draft.revision, 'una revisión fallida no cambia el borrador');
    await pool.query("UPDATE subjects SET grade_level='Semestre 3' WHERE id=$1", [subjectId]);
    await assert.rejects(draftService.review(actorTeacher, draft.id, draft.revision), error =>
      error.status === 422 && /Semestre 1/.test(error.message) && /Semestre 3/.test(error.message));
    await pool.query("UPDATE subjects SET grade_level='Semestre 1' WHERE id=$1", [subjectId]);

    // =========================================================================
    // Paso 1: Ejecutar secuencia en Vista Previa Aislada (AuthoringPreviewService)
    // =========================================================================
    const prvStart = await previewService.startPreview(actorTeacher, draft.id, draft.revision);
    assert.equal(prvStart.origin, 'SERVER_PREVIEW_SANDBOX');
    assert.equal(prvStart.scoringPolicy, 'QUESTION_HELP_V1');
    assert.equal(prvStart.currentItem.itemId, 'item_math_1');
    assert.equal(prvStart.currentItem.supportPlan.title,'Organiza los datos','el apoyo de fase llega a la pregunta seleccionada de vista previa');

    // Turno 1 en Preview: respuesta correcta directa en item_math_1 (sin pistas -> 100% de 10 = 10 pts)
    const prvTurn1 = await previewService.executeTurn(actorTeacher, prvStart.previewId, {
      intent: 'SUBMIT_ANSWER',
      itemId: 'item_math_1',
      expectedRevision: 1,
      studentMessage: '3*x^2'
    });
    assert.equal(prvTurn1.interventionType, 'confirm_independent');
    assert.equal(prvTurn1.itemResults[0].status, 'CORRECT');
    assert.equal(prvTurn1.itemResults[0].points, 10);
    assert.equal(prvTurn1.currentItem.itemId, 'item_math_2');
    assert.equal(prvTurn1.currentItem.supportPlan,undefined,'el apoyo de fase no se filtra a preguntas que no se seleccionaron');

    // Turno 2 en Preview: pedir ayuda nivel 1 en item_math_2 (factor 80%)
    const prvTurn2 = await previewService.executeTurn(actorTeacher, prvStart.previewId, {
      intent: 'REQUEST_HELP',
      itemId: 'item_math_2',
      expectedRevision: 1
    });
    assert.equal(prvTurn2.interventionType, 'gradual_hint');
    assert.equal(prvTurn2.currentItem.status, 'AWAITING_ASSISTED_RESPONSE');
    assert.equal(prvTurn2.currentItem.highestDeliveredLevel, 1);

    // Turno 3 en Preview: responder correctamente item_math_2 tras 1 ayuda (80% de 10 = 8 pts)
    const prvTurn3 = await previewService.executeTurn(actorTeacher, prvStart.previewId, {
      intent: 'SUBMIT_ANSWER',
      itemId: 'item_math_2',
      expectedRevision: prvTurn2.currentItem.revision,
      studentMessage: '10*x'
    });
    assert.equal(prvTurn3.interventionType, 'confirm_assisted');
    assert.equal(prvTurn3.status, 'COMPLETED');
    assert.equal(prvTurn3.itemResults[1].status, 'CORRECT');
    assert.equal(prvTurn3.itemResults[1].points, 8);
    assert.equal(prvTurn3.workshopScore.subtotalPoints, 18);
    assert.equal(prvTurn3.workshopScore.totalMaxPoints, 20);
    assert.equal(prvTurn3.workshopScore.publishedGrade, 4.5);

    // =========================================================================
    // Paso 2: Verificar que la preview NO contaminó tablas académicas ni aprobó el borrador
    // =========================================================================
    const draftAfterPreview = await draftService.get(actorTeacher, draft.id);
    assert.equal(draftAfterPreview.status, 'DRAFT', 'Una simulación exitosa jamás aprueba automáticamente el borrador');

    await withTenant(pool, tenantId, async (client) => {
      const sesCnt = await client.query('SELECT count(*)::int AS cnt FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, prvStart.previewId]);
      const evCnt = await client.query('SELECT count(*)::int AS cnt FROM evidence_records WHERE tenant_id = $1 AND session_id = $2', [tenantId, prvStart.previewId]);
      assert.equal(sesCnt.rows[0].cnt, 0, 'Preview no debe insertar en learning_sessions');
      assert.equal(evCnt.rows[0].cnt, 0, 'Preview no debe insertar en evidence_records');
    });

    // =========================================================================
    // Paso 3: Invalidación de preview al editar el borrador
    // =========================================================================
    const prvToInvalidate = await previewService.startPreview(actorTeacher, draft.id, draft.revision);
    const updatedDraft = await draftService.update(actorTeacher, draft.id, {
      subjectId,
      title: 'Taller Paridad Preview CT14 (Editado)',
      expectedRevision: draft.revision,
      config: workshopConfig,
      publication: draft.publication
    });

    await assert.rejects(
      previewService.executeTurn(actorTeacher, prvToInvalidate.previewId, {
        intent: 'SUBMIT_ANSWER',
        itemId: 'item_math_1',
        expectedRevision: 1,
        studentMessage: '3*x^2'
      }),
      (err) => err.status === 409 && err.code === 'PREVIEW_INVALIDATED_BY_DRAFT_EDIT'
    );

    // =========================================================================
    // Paso 4: Revisar, aprobar, publicar y comprobar paridad 1:1 con sesión publicada
    // =========================================================================
    const publishPolicySnapshot=await policyRepo.latest(tenantId);
    const effectivePublishPolicy=resolveAssessmentPolicy(publishPolicySnapshot).policy;
    const welcomeFacts=pedagogicalWelcomeFacts('Taller Paridad Preview CT14 (Editado)',workshopConfig,effectivePublishPolicy);
    const welcomeOpening='En este taller practicarás cómo aplicar reglas de derivación con claridad.';
    const welcomeConfig={...workshopConfig,pedagogicalWelcome:{schemaVersion:2,
      sourceHash:pedagogicalWelcomeSourceHash('Taller Paridad Preview CT14 (Editado)',workshopConfig,effectivePublishPolicy),
      text:pedagogicalWelcomeText(welcomeOpening,welcomeFacts),opening:welcomeOpening,publicRules:welcomeFacts.publicRules,
      generatedAt:now,provider:'fixture',model:'test',promptVersion:'test',inputTokens:0,outputTokens:0}};
    const readyDraft=await draftService.update(actorTeacher,draft.id,{subjectId,title:'Taller Paridad Preview CT14 (Editado)',
      expectedRevision:updatedDraft.revision,config:welcomeConfig,publication:updatedDraft.publication});
    const controlledReview=await saveControlledPedagogicalReview(draftService,actorTeacher,readyDraft);
    assert.ok(controlledReview.requests.length>0,'la revisión usa el ejecutor determinístico de prueba');
    const reviewed = controlledReview.reviewed;
    const approved = await draftService.approve(actorTeacher, draft.id, reviewed.revision, reviewed.contentHash);
    const published = await draftService.publish(actorTeacher, draft.id, approved.revision);
    const assignmentId = published.assignments[0].id;
    const persistedDetail=await new PgWorkshopRepository(pool).findById(tenantId,published.workshopId);
    const persistedAssignments=await new PgAssignmentRepository(pool).listByWorkshop(tenantId,published.workshopId);
    assert.equal(persistedDetail.status,'PUBLISHED');
    assert.equal(persistedDetail.versions.length,1,'el repositorio de detalle debe cargar el historial publicado');
    assert.equal(persistedAssignments.length,1,'el detalle debe cargar sus asignaciones');

    // Iniciar sesión real para el estudiante y ejecutar exactamente las mismas 3 jugadas
    const sessionId = `ses_ct14_${now}`;
    const realTurns = await withTenant(pool, tenantId, async (client) => {
      const policySnap = await PgAssessmentPolicyRepository.latest(client, tenantId);
      await client.query(
        `INSERT INTO learning_sessions (
          id, tenant_id, student_id, assignment_id, workshop_version_number,
          status, current_phase_index, current_item_index, attempts_count, hints_count,
          total_attempts, total_hints, version, scoring_policy, policy_snapshot, log, started_at, last_activity_at
        ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', 0, 0, 0, 0, 0, 0, 1, 'QUESTION_HELP_V1', $5, '[]', $6, $6)`,
        [sessionId, tenantId, studentId, assignmentId, JSON.stringify(policySnap), now]
      );

      const workshopId = published.workshopId || published.workshop?.id;
      await PgItemResultRepository.initialize(client, tenantId, sessionId, workshopId, 1, now);

      const loadSession = async () => (await client.query('SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, sessionId])).rows[0];

      const t1 = await executeQuestionWorkshopTurn(
        client,
        await loadSession(),
        {
          tenantId,
          studentId,
          userRole: 'estudiante',
          sessionId,
          intent: 'SUBMIT_ANSWER',
          itemId: 'item_math_1',
          expectedRevision: 1,
          studentMessage: '3*x^2',
          idempotencyKey: `idem_1_${now}`
        },
        runtime,
        pool
      );

      const t2 = await executeQuestionWorkshopTurn(
        client,
        await loadSession(),
        {
          tenantId,
          studentId,
          userRole: 'estudiante',
          sessionId,
          intent: 'REQUEST_HELP',
          itemId: 'item_math_2',
          expectedRevision: 1,
          studentMessage: '',
          idempotencyKey: `idem_2_${now}`
        },
        runtime,
        pool
      );

      const t3 = await executeQuestionWorkshopTurn(
        client,
        await loadSession(),
        {
          tenantId,
          studentId,
          userRole: 'estudiante',
          sessionId,
          intent: 'SUBMIT_ANSWER',
          itemId: 'item_math_2',
          expectedRevision: t2.currentItemResult.revision,
          studentMessage: '10*x',
          idempotencyKey: `idem_3_${now}`
        },
        runtime,
        pool
      );

      return { t1, t2, t3 };
    });

    // Comprobar paridad exacta entre Preview y Sesión Publicada
    assert.equal(realTurns.t1.interventionType, prvTurn1.interventionType);
    assert.equal(realTurns.t2.interventionType, prvTurn2.interventionType);
    assert.equal(realTurns.t3.interventionType, prvTurn3.interventionType);
    assert.equal(realTurns.t3.sessionStats.status, prvTurn3.sessionStats.status);
    assert.equal(Number(realTurns.t3.itemResults[0].points), Number(prvTurn3.itemResults[0].points));
    assert.equal(Number(realTurns.t3.itemResults[1].points), Number(prvTurn3.itemResults[1].points));
    assert.equal(realTurns.t3.itemResults[1].highestDeliveredLevel, prvTurn3.itemResults[1].highestDeliveredLevel);

    // Reopening the full editor must resume saved work and leave published sessions intact.
    const publishedId=published.workshopId||published.workshop?.id;
    const snapshot=async()=>{
      const result={};
      for(const table of ['workshops','workshop_versions','workshop_assignments','learning_sessions','workshop_item_responses','authoring_preview_sessions']) {
        result[table]=(await pool.query(`SELECT * FROM ${table} WHERE tenant_id=$1 ORDER BY id`,[tenantId])).rows;
      }
      result.originalDraft=await draftService.get(actorTeacher,draft.id);
      return result;
    };
    const beforeEdit=await snapshot();
    const [editA,editB]=await Promise.all([1,2].map(()=>draftService.fromPublished(actorTeacher,publishedId,1,true)));
    assert.equal(editA.id,editB.id,'simultaneous editor opens reuse one draft');
    assert.notEqual(editA.id,draft.id);
    assert.deepEqual(editA.config.phases,beforeEdit.workshop_versions.find(v=>v.workshop_id===publishedId).config.phases);
    assert.deepEqual(editA.publication.targetSectionIds,[sectionId]);
    assert.equal(editA.publication.isGraded,beforeEdit.originalDraft.publication.isGraded);
    const edited=await draftService.update(actorTeacher,editA.id,{title:'Cambios conservados al reabrir',subjectId,config:editA.config,publication:editA.publication,expectedRevision:editA.revision});
    const reopened=await draftService.fromPublished(actorTeacher,publishedId,1,true);
    assert.equal(reopened.id,edited.id);
    assert.equal(reopened.title,edited.title);
    assert.equal(reopened.revision,edited.revision);
    assert.deepEqual(await snapshot(),beforeEdit,'published versions, answers, hints, sessions and original draft are unchanged');
  }, { migrate: true });
});
