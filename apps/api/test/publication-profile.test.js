import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import { reviewFixture } from './helpers/authoring-review-fixture.js';
import { withLocalAuthoringReviewProvider } from './helpers/local-authoring-review-provider.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { PgAssessmentPolicyRepository } from '../dist/infrastructure/pg/assessment-policy.repo.js';
import { PgItemResultRepository } from '../dist/infrastructure/pg/item-result.repo.js';
import { PgProfileRepository } from '../dist/infrastructure/pg/profile.repo.js';
import { PgRemediationRepository } from '../dist/infrastructure/pg/remediation.repo.js';
import { executeQuestionWorkshopTurn } from '../dist/application/question-workshop-turn.js';
import { TutorRuntime } from '../dist/application/tutor-runtime.js';
import { EvaluateEvidenceUseCase } from '../dist/application/evaluation/evaluate-evidence.js';
import { TeacherReviewUseCase } from '../dist/application/evaluation/teacher-review.js';
import { PublishEvaluationUseCase } from '../dist/application/evaluation/publish-evaluation.js';
import { ReviseGradeUseCase } from '../dist/application/evaluation/revise-grade.js';
import { UpdateLearningProfileFromPublicationUseCase } from '../dist/application/evaluation/update-learning-profile.js';
import { RemediationTutorService } from '../dist/application/remediation/context.js';
import { CreateRemediationPlanUseCase } from '../dist/application/remediation/create-plan.js';
import { aiService } from '../dist/services/ai.service.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';

test('TT07 - Perfil confirmado por publicación/revisión, plan automático de refuerzo, reconciliación y tutor individual acotado', async () => {
  const pool = getDbPool();
  const tenantId = 'inst_andina';
  const now = Date.now();
  const teacherId = `usr_doc_tt07_${now}`;
  const studentId = `usr_est_tt07_${now}`;
  const unevaluatedPeerId = `usr_est_tt07_peer_${now}`;
  const evaluatedPeerId = `usr_est_tt07_eval_peer_${now}`;
  const subjectId = `sub_fis_tt07_${now}`;
  const periodId = `per_tt07_${now}`;
  const sectionId = `sec_tt07_${now}`;

  const comp1Id = `comp_tt07_1_${now}`;
  const comp2Id = `comp_tt07_2_${now}`;
  const comp3Id = `comp_tt07_3_${now}`;
  const obj1Id = `obj_tt07_1_${now}`;
  const obj2Id = `obj_tt07_2_${now}`;
  const obj3Id = `obj_tt07_3_${now}`;
  const cpt1Id = `cpt_tt07_1_${now}`;
  const cpt2Id = `cpt_tt07_2_${now}`;
  const cpt3Id = `cpt_tt07_3_${now}`;

  const actorTeacher = { tenantId, userId: teacherId, role: 'docente', isSuperAdmin: true };
  const actorStudent = { tenantId, userId: studentId, role: 'estudiante' };

  try {
    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 50000000,
      tokensPerMinute: 5000000,
      monthlyBudgetUsd: 5000
    });

    await withTenant(pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO faculties (id, tenant_id, code, name)
         VALUES ('fac_ciencias', $1, 'CIEN', 'Facultad de Ciencias')
         ON CONFLICT (id) DO NOTHING;`,
        [tenantId]
      );

      await client.query(
        `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
         VALUES ($1, $2, $3, 'Docente TT07', 'docente', 'local', 'ACTIVE', $4),
                ($5, $2, $6, 'Estudiante TT07', 'estudiante', 'local', 'ACTIVE', $4),
                ($7, $2, $8, 'Estudiante TT07 sin evidencia', 'estudiante', 'local', 'ACTIVE', $4),
                ($9, $2, $10, 'Estudiante TT07 con brecha común', 'estudiante', 'local', 'ACTIVE', $4)
         ON CONFLICT (id) DO NOTHING;`,
        [teacherId, tenantId, `${teacherId}@andina.edu`, now, studentId, `${studentId}@andina.edu`,unevaluatedPeerId,`${unevaluatedPeerId}@andina.edu`,evaluatedPeerId,`${evaluatedPeerId}@andina.edu`]
      );

      await client.query(
        `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
         VALUES ($1, $2, $3, TRUE, $4, $5)
         ON CONFLICT (id) DO NOTHING;`,
        [periodId, tenantId, `2026-TT07-${now}`, now - 100000, now + 10000000]
      );

      await client.query(
        `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, tutor_config, grade_level)
         VALUES ($1, $2, 'fac_ciencias', $3, 'Mecánica Analítica TT07', 4, '{"knowledgeMode":"AI_ONLY","gradeLevel":"Semestre 3"}', 'Semestre 3')
         ON CONFLICT (id) DO NOTHING;`,
        [subjectId, tenantId, `MEC_TT07_${now}`]
      );

      await client.query(
        `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
         VALUES ($1, $2, $3, 'G1', $4, '{"days":["Miércoles"]}', $5)
         ON CONFLICT (id) DO NOTHING;`,
        [sectionId, tenantId, subjectId, periodId, teacherId]
      );

      await client.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6),($7,$2,$8,$4,$5,'ACTIVE',$6),($9,$2,$10,$4,$5,'ACTIVE',$6)
         ON CONFLICT (id) DO NOTHING;`,
        [`enr_tt07_${now}`, tenantId, studentId, subjectId, sectionId, now,`enr_tt07_peer_${now}`,unevaluatedPeerId,`enr_tt07_eval_peer_${now}`,evaluatedPeerId]
      );

      await client.query(
        `INSERT INTO subject_tutor_reinforcement_policies(tenant_id,subject_id,revision,config,updated_by,updated_at)
         VALUES($1,$2,1,$3::jsonb,$4,$5)
         ON CONFLICT(tenant_id,subject_id,offering_scope_key) DO UPDATE SET revision=EXCLUDED.revision,config=EXCLUDED.config,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
        [tenantId,subjectId,JSON.stringify({enabled:true,autoAssignConfirmedGaps:true,maxActivePerStudent:5,requireTeacherReview:false,shareProfileByScope:true,readinessThresholdBps:8000,minIndependentChecks:2,requireTransferCheck:true,cohortMinLearners:2,cohortMinPrevalenceBps:2000}),teacherId,now]
      );

      for (const [cid, oid, cpid, label] of [
        [comp1Id, obj1Id, cpt1Id, 'Cinemática'],
        [comp2Id, obj2Id, cpt2Id, 'Dinámica'],
        [comp3Id, obj3Id, cpt3Id, 'Energía']
      ]) {
        await client.query(
          `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING;`,
          [cid, tenantId, subjectId, label.toUpperCase(), `Competencia ${label}`, `Descripción ${label}`]
        );
        await client.query(
          `INSERT INTO learning_objectives (id, tenant_id, subject_id, text)
           VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING;`,
          [oid, tenantId, subjectId, `Objetivo ${label}`]
        );
        await client.query(
          `INSERT INTO concepts (id, tenant_id, subject_id, name, description)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING;`,
          [cpid, tenantId, subjectId, `Concepto ${label}`, `Descripción concepto ${label}`]
        );
        await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,oid,cid]);
        await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,cid,cpid]);
      }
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
    const runtime = new TutorRuntime({
      retrieve: async () => ({ retrieved: [], isBlockedByStrictDocs: false, refusalMessage: null }),
      dispatch: async (request) => {
        const prompt=JSON.parse(request.input.prompt);
        const assessment=prompt.formativeAssessment;
        return ({
        status: 'COMPLETED',
        modelMetadata: { provider: 'openai', modelId: 'gpt-4o-mini' },
        output: {
          reply: JSON.stringify({
            reply: assessment ? 'La regla de la potencia da 4x^3. Ahora comprueba si la misma idea se conserva en otra función.' : 'Para derivar x^4 aplica la regla de la potencia n*x^(n-1). ¿Cuál es el exponente n?',
            action: 'socratic_question',
            sourceIds: [],
            ...(assessment ? {check:{objectiveId:assessment.objectiveId,achievementBps:9000,independence:'INDEPENDENT',evidenceSummary:'Aplica la regla de la potencia y expresa el resultado.',isTransferCheck:/caso nuevo/i.test(prompt.studentMessage)}} : {})
          })
        }
      })}
    });
    const profileRepo = new PgProfileRepository(pool);
    const remediationRepo = new PgRemediationRepository(pool);

    const draft = await draftService.create(actorTeacher, {
      subjectId,
      title: 'Taller Tres Competencias TT07',
      config: {
        schemaVersion: 2,
        creationMode: 'MANUAL',
        scoringPolicy: 'QUESTION_HELP_V1',
        hintGenerationMode: 'TEACHER',
        maxHints: 3,
        academicContext: { subjectId, gradeLevel: 'Semestre 3' },
        rubricCriteria: [{ id: 'crit1', name: 'Resolución', weight: 100 }],
        phases: [
          {
            name: 'Fase Única',
            items: [
              {
                id: 'it_c1',
                question: 'Derivada de x^2',
                expectedSolution: '2*x',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^2', expectedExpression: '2*x' },
                hints: ['Pista 1', 'Pista 2', 'Pista 3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp1Id], learningObjectiveIds: [obj1Id], conceptIds: [cpt1Id], criterionIds: ['crit1'] }
              },
              {
                id: 'it_c2',
                question: 'Derivada de x^3',
                expectedSolution: '3*x^2',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2' },
                hints: ['Pista 1', 'Pista 2', 'Pista 3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp2Id], learningObjectiveIds: [obj2Id], conceptIds: [cpt2Id], criterionIds: ['crit1'] }
              },
              {
                id: 'it_c3',
                question: 'Derivada de x^4',
                expectedSolution: '4*x^3',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^4', expectedExpression: '4*x^3' },
                hints: ['Pista 1', 'Pista 2', 'Pista 3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp3Id], learningObjectiveIds: [obj3Id], conceptIds: [cpt3Id], criterionIds: ['crit1'] }
              }
            ]
          }
        ]
      },
      publication: {
        targetSectionIds: [sectionId],
        dueDate: now + 86400000,
        weight: 20,
        isGraded: true,
        evalMode: 'Híbrida'
      }
    });

    const reviewed = await reviewFixture(draftService, pool, actorTeacher, draft.id, draft.revision,
      run => withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime }, run));
    const approved = await draftService.approve(actorTeacher, draft.id, reviewed.revision, reviewed.contentHash);
    const published = await draftService.publish(actorTeacher, draft.id, approved.revision);
    const assignmentId = published.assignments[0].id;
    const workshopId = published.workshopId || published.workshop?.id;

    // =========================================================================
    // Paso 1: Ejecutar sesión hasta COMPLETED (it_c1 independiente, it_c2 1 ayuda, it_c3 agotado)
    // =========================================================================
    const sessionId = `ses_tt07_${now}`;
    await withTenant(pool, tenantId, async (client) => {
      const policySnap = await PgAssessmentPolicyRepository.latest(client, tenantId);
      await client.query(
        `INSERT INTO learning_sessions (
          id, tenant_id, student_id, assignment_id, workshop_version_number,
          status, current_phase_index, current_item_index, attempts_count, hints_count,
          total_attempts, total_hints, version, scoring_policy, policy_snapshot, log, started_at, last_activity_at
        ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', 0, 0, 0, 0, 0, 0, 1, 'QUESTION_HELP_V1', $5, '[]', $6, $6)`,
        [sessionId, tenantId, studentId, assignmentId, JSON.stringify(policySnap), now]
      );
      await PgItemResultRepository.initialize(client, tenantId, sessionId, workshopId, 1, now);

      const loadSes = async () => (await client.query('SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, sessionId])).rows[0];
      let stepIdx = 0;
      const turn = async (intent, itemId, expectedRevision, studentMessage = '') =>
        executeQuestionWorkshopTurn(
          client,
          await loadSes(),
          {
            tenantId,
            studentId,
            userRole: 'estudiante',
            sessionId,
            intent,
            itemId,
            expectedRevision,
            studentMessage,
            idempotencyKey: `idem_tt07_${now}_${++stepIdx}`
          },
          runtime,
          pool
        );

      // it_c1: respuesta correcta sin ayuda (INDEPENDENT)
      await turn('SUBMIT_ANSWER', 'it_c1', 1, '2*x');

      // it_c2: 1 ayuda + respuesta correcta (ASSISTED nivel 1)
      const h2 = await turn('REQUEST_HELP', 'it_c2', 1);
      await turn('SUBMIT_ANSWER', 'it_c2', h2.currentItemResult.revision, '3*x^2');

      // it_c3: fallo inicial + 3 ciclos de ayuda + 3 respuestas fallidas -> INCORRECT_EXHAUSTED
      let r3 = await turn('SUBMIT_ANSWER', 'it_c3', 1, 'x');
      for (let cycle = 1; cycle <= 3; cycle++) {
        r3 = await turn('REQUEST_HELP', 'it_c3', r3.currentItemResult.revision);
        r3 = await turn('SUBMIT_ANSWER', 'it_c3', r3.currentItemResult.revision, 'x');
      }
      assert.equal(r3.sessionStats.status, 'COMPLETED');
    });

    // Verificar que al cerrar la sesión se creó el plan de refuerzo ACTIVE apuntando SOLO a it_c3
    const initialPlans = await remediationRepo.listByStudent(tenantId, studentId, subjectId);
    assert.equal(initialPlans.length, 1, 'Debe crearse un único plan activo al cierre de sesión');
    const activePlan = initialPlans[0];
    assert.equal(activePlan.status, 'ACTIVE');
    assert.equal(activePlan.gaps.length, 1, 'Solo it_c3 es brecha confirmada (it_c2 fue logro asistido)');
    assert.equal(activePlan.gaps[0].sourceItemId, 'it_c3');
    assert.deepEqual(activePlan.gaps[0].competencyIds, [comp3Id]);

    // Un compañero tiene la misma brecha de energía y una brecha adicional.
    // Debe reutilizar el tutor (mismos recursos/política), manteniendo su alcance por asignación.
    const peerSessionId=`ses_tt07_peer_${now}`;
    await withTenant(pool,tenantId,async client=>{
      const source=(await client.query('SELECT policy_snapshot FROM learning_sessions WHERE tenant_id=$1 AND id=$2',[tenantId,sessionId])).rows[0];
      await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,
        current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,version,scoring_policy,policy_snapshot,log,started_at,last_activity_at)
        VALUES($1,$2,$3,$4,1,'COMPLETED',0,0,8,3,8,3,1,'QUESTION_HELP_V1',$5,'[]',$6,$6)`,
        [peerSessionId,tenantId,evaluatedPeerId,assignmentId,source.policy_snapshot,now]);
      await PgItemResultRepository.initialize(client,tenantId,peerSessionId,workshopId,1,now);
      await client.query(`INSERT INTO workshop_item_responses(tenant_id,id,session_id,item_id,cycle_index,idempotency_key,response,verification,created_at)
        SELECT tenant_id,'tt07_peer_resp_'||substr(md5(r.id||target.item_id),1,24),$2,target.item_id,r.cycle_index,
          'tt07_peer_'||r.id||'_'||target.item_id,r.response,r.verification,r.created_at
        FROM workshop_item_responses r CROSS JOIN (VALUES('it_c1','it_c1'),('it_c3','it_c2'),('it_c3','it_c3')) target(source_item_id,item_id)
        WHERE r.tenant_id=$1 AND r.session_id=$3 AND r.item_id=target.source_item_id`,[tenantId,peerSessionId,sessionId]);
      await client.query(`INSERT INTO workshop_help_deliveries(tenant_id,id,session_id,item_id,cycle_index,help_level,kind,actor_id,idempotency_key,content,delivered_at)
        SELECT tenant_id,'tt07_peer_help_'||substr(md5(h.id||target.item_id),1,24),$2,target.item_id,h.cycle_index,h.help_level,h.kind,$4,
          'tt07_peer_'||h.id||'_'||target.item_id,h.content,h.delivered_at
        FROM workshop_help_deliveries h CROSS JOIN (VALUES('it_c3','it_c2'),('it_c3','it_c3')) target(source_item_id,item_id)
        WHERE h.tenant_id=$1 AND h.session_id=$3 AND h.item_id=target.source_item_id`,[tenantId,peerSessionId,sessionId,evaluatedPeerId]);
      await client.query(`UPDATE workshop_item_results SET status=CASE item_id WHEN 'it_c1' THEN 'CORRECT' ELSE 'INCORRECT_EXHAUSTED' END,
        cycle_index=CASE item_id WHEN 'it_c1' THEN 0 ELSE 3 END,highest_delivered_level=CASE item_id WHEN 'it_c1' THEN 0 ELSE 3 END,
        revision=2,points=CASE item_id WHEN 'it_c1' THEN 10 ELSE 0 END,updated_at=$3 WHERE tenant_id=$1 AND session_id=$2`,
        [tenantId,peerSessionId,now]);
    });
    const peerPlan=await new CreateRemediationPlanUseCase(pool).execute(tenantId,peerSessionId);
    assert.equal(peerPlan?.gaps.length,2,'el segundo estudiante conserva dos brechas en su propio plan');
    const sharedAssignments=await withTenant(pool,tenantId,async client=>(await client.query(`SELECT student_id,profile_id,scope_snapshot FROM subject_tutor_assignments
      WHERE tenant_id=$1 AND source_plan_id=ANY($2::varchar[]) AND student_id=ANY($3::varchar[]) ORDER BY student_id`,
      [tenantId,[activePlan.id,peerPlan?.id],[studentId,evaluatedPeerId]])).rows);
    assert.equal(sharedAssignments.length,2);
    assert.equal(sharedAssignments[0].profile_id,sharedAssignments[1].profile_id,'dos estudiantes con necesidades parcialmente coincidentes reutilizan el mismo tutor');
    assert.notDeepEqual(sharedAssignments[0].scope_snapshot,sharedAssignments[1].scope_snapshot,'el alcance pedagógico permanece privado por asignación');

    // Verificar que COMPLETED (sin publicar nota) NO actualiza el perfil de maestría
    const profileBeforePublish = await profileRepo.findByStudentAndSection(tenantId, studentId, sectionId);
    assert.equal(profileBeforePublish, null, 'Sesión COMPLETED sin evaluación publicada no debe actualizar maestría');

    // =========================================================================
    // Paso 2: Evaluar, aprobar y publicar -> actualiza maestría con niveles trazables
    // =========================================================================
    const evalUseCase = new EvaluateEvidenceUseCase(pool);
    const evalRes = await evalUseCase.execute({
      tenantId,
      sessionId,
      assignmentId,
      userId: teacherId,
      isSuperAdmin: true
    });
    assert.ok(evalRes.evaluationId);

    const reviewUseCase = new TeacherReviewUseCase(pool);
    await reviewUseCase.approve({
      tenantId,
      evaluationId: evalRes.evaluationId,
      teacherId,
      userRole: 'docente',
      isSuperAdmin: true,
      expectedRevision: 0,
      note: 'Aprobado para publicación TT07'
    });

    const publishUseCase = new PublishEvaluationUseCase(pool);
    const pub1 = await publishUseCase.execute({
      tenantId,
      evaluationId: evalRes.evaluationId,
      teacherId,
      userRole: 'docente',
      isSuperAdmin: true,
      expectedRevision: 1
    });
    assert.equal(pub1.isPublished, true);
    assert.equal(pub1.gradeRevision, 1);

    const peerEval=await evalUseCase.execute({tenantId,sessionId:peerSessionId,assignmentId,userId:teacherId,isSuperAdmin:true});
    await reviewUseCase.approve({tenantId,evaluationId:peerEval.evaluationId,teacherId,userRole:'docente',isSuperAdmin:true,expectedRevision:0,note:'Publicación sintética de integración para validar cohorte compartida.'});
    const peerPublication=await publishUseCase.execute({tenantId,evaluationId:peerEval.evaluationId,teacherId,userRole:'docente',isSuperAdmin:true,expectedRevision:1});
    assert.equal(peerPublication.isPublished,true,'el compañero evaluado publica su nota sin fusionar su estado formativo');

    // Verificar perfil tras publicación 1: dos competencias con ayuda distinta conservan niveles trazables
    const profileAfterPub1 = await profileRepo.findByStudentAndSection(tenantId, studentId, sectionId);
    assert.ok(profileAfterPub1, 'Publicación debe crear/actualizar el perfil de aprendizaje');
    const dto1 = profileAfterPub1.toDto();
    const c1 = dto1.competencies.find((c) => c.competencyId === comp1Id);
    const c2 = dto1.competencies.find((c) => c.competencyId === comp2Id);
    const c3 = dto1.competencies.find((c) => c.competencyId === comp3Id);

    assert.equal(c1?.currentLevel, 3, 'comp1 sin ayuda debe tener nivel 3');
    assert.equal(c1?.independentEvidenceCount, 1);
    assert.equal(c2?.currentLevel, 2, 'comp2 con 1 ayuda debe tener nivel 2');
    assert.equal(c2?.assistedEvidenceCount, 1);
    assert.equal(c3?.currentLevel, 0, 'comp3 agotada debe tener nivel 0');

    // =========================================================================
    // Paso 3: Publicación doble / replay no duplica dominio ni conteos
    // =========================================================================
    const pubReplay = await publishUseCase.execute({
      tenantId,
      evaluationId: evalRes.evaluationId,
      teacherId,
      userRole: 'docente',
      isSuperAdmin: true,
      expectedRevision: 1
    });
    assert.equal(pubReplay.gradeRevision, 1);

    const updateProfileUseCase = new UpdateLearningProfileFromPublicationUseCase(pool);
    await updateProfileUseCase.execute({
      tenantId,
      evaluationId: evalRes.evaluationId,
      sessionId,
      assignmentId,
      studentId,
      sectionId,
      subjectId,
      gradeRevision: 1,
      scoringPolicy: 'QUESTION_HELP_V1'
    });

    const profileAfterReplay = await profileRepo.findByStudentAndSection(tenantId, studentId, sectionId);
    const dtoReplay = profileAfterReplay.toDto();
    assert.equal(dtoReplay.competencies.find((c) => c.competencyId === comp1Id)?.independentEvidenceCount, 1);
    assert.equal(dtoReplay.competencies.find((c) => c.competencyId === comp1Id)?.history.length, 1);

    // =========================================================================
    // Paso 4: Tutor individual de refuerzo acotado al plan activo
    // =========================================================================
    const remTutor = new RemediationTutorService(pool, runtime);

    // Rechaza competencia ajena a la brecha confirmada (comp1Id fue lograda, no es brecha)
    await assert.rejects(
      remTutor.executeTurn(actorStudent, activePlan.id, {
        studentMessage: 'Quiero practicar cinemática',
        competencyId: comp1Id
      }),
      (err) => err.code === 'REMEDIATION_SCOPE_VIOLATION' && err.status === 422
    );

    // Acepta consulta sobre la brecha confirmada (comp3Id) y persiste historial aislado
    const turnRem = await remTutor.executeTurn(actorStudent, activePlan.id, {
      studentMessage: 'La derivada de x^4 es 4x^3 por la regla de la potencia.',
      competencyId: comp3Id,
      learningObjectiveId: obj3Id,
      conceptId: cpt3Id
    });
    assert.equal(turnRem.success, true);
    assert.equal(turnRem.history.length, 2);
    assert.equal(turnRem.check?.objectiveId,obj3Id,'la comprobación formativa queda ligada al objetivo correcto');

    const transferTurn=await remTutor.executeTurn(actorStudent,activePlan.id,{
      studentMessage:'En un caso nuevo, para derivar x^5 multiplico por 5 y bajo el exponente: 5x^4.',
      competencyId:comp3Id,learningObjectiveId:obj3Id,conceptId:cpt3Id
    });
    assert.equal(transferTurn.check?.isTransferCheck,true,'la segunda respuesta comprueba transferencia en otro caso');
    const duplicateTransfer=await remTutor.executeTurn(actorStudent,activePlan.id,{
      studentMessage:'En un caso nuevo, para derivar x^5 multiplico por 5 y bajo el exponente: 5x^4.',
      competencyId:comp3Id,learningObjectiveId:obj3Id,conceptId:cpt3Id
    },`duplicate_transfer_${now}`);
    assert.ok(duplicateTransfer.check,'el tutor puede responder al reenvío sin duplicar el evento de aprendizaje');
    const readiness=await withTenant(pool,tenantId,async client=>({
      state:(await client.query('SELECT stage,comprehension_bps,independent_checks,transfer_passed,readiness_revision FROM subject_tutor_learning_states WHERE tenant_id=$1 AND assignment_id=(SELECT id FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND student_id=$3) AND objective_id=$4',[tenantId,activePlan.id,studentId,obj3Id])).rows[0],
      events:(await client.query("SELECT count(*)::int AS n FROM subject_tutor_progress_events WHERE tenant_id=$1 AND assignment_id=(SELECT id FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND student_id=$3) AND objective_id=$4 AND event_source='REINFORCEMENT_CHECK'",[tenantId,activePlan.id,studentId,obj3Id])).rows[0],
      outbox:(await client.query("SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND event_type='reinforcement_validation_ready' AND payload->>'planId'=$2",[tenantId,activePlan.id])).rows[0],
      cohort:(await client.query(`SELECT c.denominator_count,c.learner_count,c.status FROM subject_tutor_reinforcement_cohorts c
        JOIN subject_tutor_assignments a ON a.tenant_id=c.tenant_id AND a.cohort_id=c.id WHERE c.tenant_id=$1 AND a.source_plan_id=$2 AND a.student_id=$3 LIMIT 1`,[tenantId,activePlan.id,studentId])).rows[0],
      peerStage:(await client.query(`SELECT stage FROM subject_tutor_learning_states WHERE tenant_id=$1 AND assignment_id=(SELECT id FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND student_id=$3) AND objective_id=$4`,[tenantId,peerPlan.id,evaluatedPeerId,obj3Id])).rows[0]?.stage
    }));
    assert.equal(readiness.state.stage,'READY');
    assert.equal(readiness.peerStage,'DIAGNOSE','el progreso del primer estudiante no modifica el estado privado del compañero que comparte tutor');
    assert.equal(Number(readiness.state.independent_checks),2);
    assert.equal(readiness.state.transfer_passed,true);
    assert.equal(Number(readiness.state.readiness_revision),1);
    assert.equal(Number(readiness.events.n),2,'las comprobaciones formativas se registran sin tocar la evaluación académica');
    assert.equal(Number(readiness.outbox.n),1,'alcanzar el umbral encola una única validación individual');
    assert.equal(Number(readiness.cohort.denominator_count),2,'la prevalencia incluye los dos resultados publicados y excluye al estudiante matriculado sin evidencia');
    assert.equal(Number(readiness.cohort.learner_count),2);
    assert.equal(readiness.cohort.status,'ACTIVE','dos estudiantes con la misma brecha confirmada activan la cohorte del tutor compartido');

    // =========================================================================
    // Paso 5: Revisión docente de ítem agotado reconcilia plan y perfil sin borrar historia
    // =========================================================================
    const itemRowsBeforeRev = await withTenant(pool, tenantId, (client) =>
      PgItemResultRepository.list(client, tenantId, sessionId)
    );
    const it3Row = itemRowsBeforeRev.find((r) => r.item_id === 'it_c3');

    const reviseUseCase = new ReviseGradeUseCase(pool);
    const revRes = await reviseUseCase.execute({
      tenantId,
      evaluationId: evalRes.evaluationId,
      teacherId,
      userRole: 'docente',
      isSuperAdmin: true,
      expectedRevision: 1,
      note: 'Corrección docente: el estudiante demostró el paso algebraico en hoja anexa.',
      itemCorrections: [
        {
          itemId: 'it_c3',
          expectedRevision: Number(it3Row.revision),
          outcome: 'CORRECT',
          note: 'Demostró 4*x^3'
        }
      ]
    });
    assert.equal(revRes.success, true);

    // Re-evaluar, aprobar y publicar revisión 2
    await evalUseCase.execute({
      tenantId,
      sessionId,
      assignmentId,
      sessionRevision: revRes.sessionRevision,
      userId: teacherId,
      isSuperAdmin: true
    });

    const evalRowAfterReeval = await withTenant(pool, tenantId, async (client) => {
      const r = await client.query('SELECT review_revision FROM final_evaluations WHERE tenant_id = $1 AND id = $2', [
        tenantId,
        evalRes.evaluationId
      ]);
      return r.rows[0];
    });

    await reviewUseCase.approve({
      tenantId,
      evaluationId: evalRes.evaluationId,
      teacherId,
      userRole: 'docente',
      isSuperAdmin: true,
      expectedRevision: Number(evalRowAfterReeval.review_revision),
      note: 'Aprobada revisión 2'
    });

    const pub2 = await publishUseCase.execute({
      tenantId,
      evaluationId: evalRes.evaluationId,
      teacherId,
      userRole: 'docente',
      isSuperAdmin: true,
      expectedRevision: Number(evalRowAfterReeval.review_revision) + 1
    });
    assert.equal(pub2.gradeRevision, 2);

    // Verificar reconciliación del perfil: comp3 subió a nivel 1 y conserva los 2 registros en history
    const profileAfterPub2 = await profileRepo.findByStudentAndSection(tenantId, studentId, sectionId);
    const c3After = profileAfterPub2.toDto().competencies.find((c) => c.competencyId === comp3Id);
    assert.equal(c3After?.currentLevel, 1, 'comp3 corregida tras 3 ayudas sube a nivel 1');
    assert.equal(c3After?.history.length, 2, 'Conserva historial de revisión 1 y revisión 2 sin borrar historia');
    assert.equal(c3After?.assistedEvidenceCount, 1, 'Reconcilia conteo sin duplicar por revisión de la misma entrega');

    // Verificar reconciliación del plan: el plan ahora está COMPLETED (0 brechas) y conserva el historial del tutor
    const plansAfterRev = await remediationRepo.listByStudent(tenantId, studentId, subjectId);
    assert.equal(plansAfterRev.length, 1, 'El plan anterior quedó SUPERSEDED y solo queda vigente la nueva revisión');
    assert.equal(plansAfterRev[0].status, 'COMPLETED');
    assert.equal(plansAfterRev[0].gaps.length, 0);
    assert.equal(plansAfterRev[0].tutorHistory.length, 6, 'Conserva el historial completo del tutor tras reconciliar las comprobaciones formativas y su reenvío');

    // =========================================================================
    // Paso 6: Nota manual global sin mapeo confirmado por competencia no fabrica niveles
    // =========================================================================
    const compUnmappedId = `comp_tt07_unmapped_${now}`;
    await withTenant(pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
         VALUES ($1, $2, $3, 'UNMAPPED', 'Competencia Sin Mapeo', 'Sin evidencia en taller')
         ON CONFLICT (id) DO NOTHING;`,
        [compUnmappedId, tenantId, subjectId]
      );
    });

    const studentLegacyId = `usr_est_leg_${now}`;
    await withTenant(pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO users (id, tenant_id, name, email, role, created_at)
         VALUES ($1, $2, 'Estudiante Legacy TT07', $3, 'estudiante', $4)
         ON CONFLICT (id) DO NOTHING;`,
        [studentLegacyId, tenantId, `est.leg.${now}@andina.edu`, now]
      );
    });

    await updateProfileUseCase.execute({
      tenantId,
      evaluationId: `eval_legacy_${now}`,
      sessionId: `ses_legacy_${now}`,
      assignmentId,
      studentId: studentLegacyId,
      sectionId,
      subjectId,
      gradeRevision: 1,
      scoringPolicy: 'RUBRIC_LEGACY',
      confirmedLevel: 3,
      finalScore: 4.5,
      confirmedById: teacherId
    });

    const legacyProfile = await profileRepo.findByStudentAndSection(tenantId, studentLegacyId, sectionId);
    assert.ok(legacyProfile, 'Debe inicializar el perfil con competencias en estado pendiente');
    const unmappedComp = legacyProfile.toDto().competencies.find((c) => c.competencyId === compUnmappedId);
    assert.equal(unmappedComp?.status, 'INSUFFICIENT_EVIDENCE', 'Debe quedar pendiente con evidencia insuficiente');
    assert.notEqual(unmappedComp?.currentLevel, 3, 'Nota global sin mapeo confirmado no debe fabricar nivel 3 por competencia');
    assert.equal(unmappedComp?.lastAssessedAt, null, 'No debe registrar fecha de confirmación sin mapeo');
    assert.equal(unmappedComp?.history.length, 0, 'No debe registrar historial fabricado sin mapeo por competencia');
  } finally {
    await closeDbPool();
  }
});
