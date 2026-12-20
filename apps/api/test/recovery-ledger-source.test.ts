import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import { reviewFixture } from './helpers/authoring-review-fixture.js';
import { withLocalAuthoringReviewProvider } from './helpers/local-authoring-review-provider.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDbPool, closeDbPool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant-context.js';
import { PgAssessmentPolicyRepository } from '../src/infrastructure/pg/assessment-policy.repo.js';
import { PgItemResultRepository } from '../src/infrastructure/pg/item-result.repo.js';
import { PgRemediationRepository } from '../src/infrastructure/pg/remediation.repo.js';
import { PgRecoveryRepository } from '../src/infrastructure/pg/recovery.repo.js';
import { AuthoringDraftService } from '../src/application/authoring/draft-service.js';
import { TutorRuntime } from '../src/application/tutor-runtime.js';
import { executeQuestionWorkshopTurn } from '../src/application/question-workshop-turn.js';
import { GenerateRemediationWorkshopUseCase } from '../src/application/remediation/generate-workshop.js';
import { EvaluateEvidenceUseCase } from '../src/application/evaluation/evaluate-evidence.js';
import { TeacherReviewUseCase } from '../src/application/evaluation/teacher-review.js';
import { PublishEvaluationUseCase } from '../src/application/evaluation/publish-evaluation.js';
import {
  ApplyRecoveryUseCase,
  RevertRecoveryCreditUseCase
} from '../src/application/evaluation/apply-recovery.js';
import { aiService } from '../src/services/ai.service.js';
import { AiRuntime } from '../src/services/ai-runtime.js';

test('TT09 - Créditos de recuperación en ledger inmutable: ejemplo canónico (8 pts = 0.20 materia), base_score intacto, replay idempotente, rechazo sin confirmar, presupuestos concurrentes y reversión única', async () => {
  const pool = getDbPool();
  const tenantId = 'inst_andina';
  const now = Date.now();
  const teacherId = `usr_doc_tt09_${now}`;
  const studentId = `usr_est_tt09_${now}`;
  const subject1Id = `sub_tt09_1_${now}`;
  const subject2Id = `sub_tt09_2_${now}`;
  const periodId = `per_tt09_${now}`;
  const section1Id = `sec_tt09_1_${now}`;
  const section2Id = `sec_tt09_2_${now}`;

  const comp1Id = `comp_tt09_1_${now}`;
  const criterion = `criterion_tt09_${now}`;
  const obj1Id = `obj_tt09_1_${now}`;
  const cpt1Id = `cpt_tt09_1_${now}`;
  const comp2Id = `comp_tt09_2_${now}`;
  const obj2Id = `obj_tt09_2_${now}`;
  const cpt2Id = `cpt_tt09_2_${now}`;

  const actorTeacher = { tenantId, userId: teacherId, role: 'docente', isSuperAdmin: true };

  try {
    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 50000000,
      tokensPerMinute: 5000000,
      dailyTokensPerUser: 5000000,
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
        `INSERT INTO users (id, tenant_id, name, email, role, created_at)
         VALUES
           ($1, $3, 'Docente TT09', $4, 'docente', $6),
           ($2, $3, 'Estudiante TT09', $5, 'estudiante', $6)
         ON CONFLICT (id) DO NOTHING;`,
        [teacherId, studentId, tenantId, `doc.${now}@andina.edu`, `est.${now}@andina.edu`, now]
      );
      await client.query(
        `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
         VALUES ($1, $2, $3, true, $4, $5)
         ON CONFLICT (id) DO NOTHING;`,
        [periodId, tenantId, `2026-TT09-${now}`, now - 86400000, now + 86400000 * 90]
      );
      for (const [sid, sname, code] of [
        [subject1Id, 'Cálculo TT09', `CAL9_${now}`],
        [subject2Id, 'Física TT09', `FIS9_${now}`]
      ]) {
        await client.query(
          `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, grade_level, tutor_config)
           VALUES ($1, $2, 'fac_ciencias', $3, $4, 4, 'Semestre 3', $5)
           ON CONFLICT (id) DO NOTHING;`,
          [sid, tenantId, code, sname, JSON.stringify({ gradeLevel: 'Semestre 3', knowledgeMode: 'AI_ONLY' })]
        );
      }
      await client.query(
        `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
         VALUES
           ($1, $3, $4, 'G1', $6, '{"days":["Viernes"]}', $7),
           ($2, $3, $5, 'G1', $6, '{"days":["Lunes"]}', $7)
         ON CONFLICT (id) DO NOTHING;`,
        [section1Id, section2Id, tenantId, subject1Id, subject2Id, periodId, teacherId]
      );
      await client.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
         VALUES
           ($1, $3, $4, $5, $7, 'ACTIVE', $9),
           ($2, $3, $4, $6, $8, 'ACTIVE', $9)
         ON CONFLICT (id) DO NOTHING;`,
        [`enr1_${now}`, `enr2_${now}`, tenantId, studentId, subject1Id, subject2Id, section1Id, section2Id, now]
      );

      for (const [sid, cid, oid, cpid, label] of [
        [subject1Id, comp1Id, obj1Id, cpt1Id, 'Derivadas9'],
        [subject2Id, comp2Id, obj2Id, cpt2Id, 'Cinematica9']
      ]) {
        await client.query(
          `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING;`,
          [cid, tenantId, sid, label.toUpperCase(), `Competencia ${label}`, `Desc ${label}`]
        );
        await client.query(
          `INSERT INTO learning_objectives (id, tenant_id, subject_id, text)
           VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING;`,
          [oid, tenantId, sid, `Objetivo ${label}`]
        );
        await client.query(
          `INSERT INTO concepts (id, tenant_id, subject_id, name, description)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING;`,
          [cpid, tenantId, sid, `Concepto ${label}`, `Desc concepto ${label}`]
        );
        await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,sid,oid,cid]);
        await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,sid,cid,cpid]);
      }
    });

    await withTenant(pool,tenantId,async client=>{
      await client.query("INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text) VALUES($1,$2,$3,'Usa la regla de la potencia')",[criterion,tenantId,subject1Id]);
      await client.query("INSERT INTO criterion_competencies(tenant_id,subject_id,offering_scope_key,criterion_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)",[tenantId,subject1Id,criterion,comp1Id]);
    });
    const policyRepo = new PgAssessmentPolicyRepository(pool);
    if (!(await policyRepo.latest(tenantId))) {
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
      dispatch: async () => ({
        status: 'COMPLETED',
        modelMetadata: { provider: 'openai', modelId: 'gpt-4o-mini' },
        output: {
          reply: JSON.stringify({
            reply: 'Revisa el paso.',
            action: 'socratic_question',
            answerStatus: 'not_attempted',
            sourceIds: []
          })
        }
      })
    });

    // 1. Publicar Taller Origen en Cálculo: 40 puntos posibles (30 + 10), peso 20%
    const srcDraft = await draftService.create(actorTeacher, {
      subjectId: subject1Id,
      title: 'Taller Origen Canónico TT09',
      config: {
        schemaVersion: 2,
        creationMode: 'MANUAL',
        scoringPolicy: 'QUESTION_HELP_V1',
        hintGenerationMode: 'TEACHER',
        maxHints: 3,
        academicContext: { subjectId: subject1Id, gradeLevel: 'Semestre 3' },
        rubricCriteria: [{ id: 'crit1', name: 'Resolución', weight: 100 }],
        phases: [
          {
            name: 'Fase Única',
            items: [
              {
                id: 'it_ok_30',
                question: 'Deriva x^2',
                expectedSolution: '2*x',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^2', expectedExpression: '2*x' },
                hints: ['P1', 'P2', 'P3'],
                maxPoints: 30,
                curriculum: { competencyIds: [comp1Id], learningObjectiveIds: [obj1Id], conceptIds: [cpt1Id], criterionIds: ['crit1'] }
              },
              {
                id: 'it_gap_10',
                question: 'Deriva x^3',
                expectedSolution: '3*x^2',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2' },
                hints: ['P1', 'P2', 'P3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp1Id], learningObjectiveIds: [obj1Id], conceptIds: [cpt1Id], curriculumCriterionIds:[criterion], criterionIds: ['crit1'] }
              }
            ]
          }
        ]
      },
      publication: {
        targetSectionIds: [section1Id],
        dueDate: now + 86400000,
        weight: 20,
        isGraded: true,
        evalMode: 'Híbrida'
      }
    });
    const srcRev = await reviewFixture(draftService, pool, actorTeacher, srcDraft.id, srcDraft.revision,
      run => withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime }, run));
    const srcApp = await draftService.approve(actorTeacher, srcDraft.id, srcRev.revision, srcRev.contentHash!);
    const srcPub = await draftService.publish(actorTeacher, srcDraft.id, srcApp.revision);
    const sourceAssignmentId = srcPub.assignments[0].id;
    const sourceWorkshopId = srcPub.workshopId;
    await withTenant(pool,tenantId,async c=>{
      const scheme={schemaVersion:1,cuts:[{id:'c2',name:'Corte 2',weightBps:10000,workshopShareBps:10000}],assignmentCuts:{[sourceAssignmentId]:'c2'}};
      await c.query(`UPDATE class_sections SET grading_policy_snapshot=jsonb_build_object('gradingScheme',$3::jsonb,'gradingSchemeRevision',2)
        WHERE tenant_id=$1 AND id=$2`,[tenantId,section1Id,JSON.stringify(scheme)]);
    });

    // 2. Publicar pregunta aprobada en banco para comp1/obj1/cpt1
    const bankDraft = await draftService.create(actorTeacher, {
      subjectId: subject1Id,
      title: 'Banco Cálculo TT09',
      config: {
        schemaVersion: 2,
        creationMode: 'MANUAL',
        scoringPolicy: 'QUESTION_HELP_V1',
        hintGenerationMode: 'TEACHER',
        maxHints: 3,
        academicContext: { subjectId: subject1Id, gradeLevel: 'Semestre 3' },
        rubricCriteria: [{ id: 'crit1', name: 'Resolución', weight: 100 }],
        phases: [
          {
            name: 'Banco',
            items: [
              {
                id: 'it_bank_9',
                question: 'Deriva x^4 usando regla de la potencia',
                expectedSolution: '4*x^3',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^4', expectedExpression: '4*x^3' },
                hints: ['P1', 'P2', 'P3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp1Id], learningObjectiveIds: [obj1Id], conceptIds: [cpt1Id], curriculumCriterionIds:[criterion], criterionIds: ['crit1'] }
              }
            ]
          }
        ]
      },
      publication: {
        targetSectionIds: [section1Id],
        dueDate: now + 86400000,
        weight: 0,
        isGraded: false,
        evalMode: 'Híbrida'
      }
    });
    const bRev = await reviewFixture(draftService, pool, actorTeacher, bankDraft.id, bankDraft.revision,
      run => withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime }, run));
    const bApp = await draftService.approve(actorTeacher, bankDraft.id, bRev.revision, bRev.contentHash!);
    await draftService.publish(actorTeacher, bankDraft.id, bApp.revision);

    // 3. Ejecutar sesión origen: 30/30 en it_ok_30 y 0/10 en it_gap_10 -> 30/40 = 3.75 -> 3.8 publicado
    const srcSessionId = `ses_src_tt09_${now}`;
    await withTenant(pool, tenantId, async (client) => {
      const policySnap = await PgAssessmentPolicyRepository.latest(client, tenantId);
      await client.query(
        `INSERT INTO learning_sessions (
          id, tenant_id, student_id, assignment_id, workshop_version_number,
          status, current_phase_index, current_item_index, attempts_count, hints_count,
          total_attempts, total_hints, version, scoring_policy, policy_snapshot, log, started_at, last_activity_at
        ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', 0, 0, 0, 0, 0, 0, 1, 'QUESTION_HELP_V1', $5, '[]', $6, $6)`,
        [srcSessionId, tenantId, studentId, sourceAssignmentId, JSON.stringify(policySnap), now]
      );
      await PgItemResultRepository.initialize(client, tenantId, srcSessionId, sourceWorkshopId, 1, now);

      const loadSes = async () =>
        (await client.query('SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, srcSessionId])).rows[0];
      let step = 0;
      const turn = async (intent: any, itemId: string, expectedRevision: number, studentMessage = '') =>
        executeQuestionWorkshopTurn(
          client,
          await loadSes(),
          {
            tenantId,
            studentId,
            userRole: 'estudiante',
            sessionId: srcSessionId,
            intent,
            itemId,
            expectedRevision,
            studentMessage,
            idempotencyKey: `idem_src9_${now}_${++step}`
          },
          runtime,
          pool
        );

      await turn('SUBMIT_ANSWER', 'it_ok_30', 1, '2*x');
      let r2 = await turn('SUBMIT_ANSWER', 'it_gap_10', 1, 'x');
      for (let c = 1; c <= 3; c++) {
        r2 = await turn('REQUEST_HELP', 'it_gap_10', r2.currentItemResult.revision);
        r2 = await turn('SUBMIT_ANSWER', 'it_gap_10', r2.currentItemResult.revision, 'x');
      }
      assert.equal(r2.sessionStats.status, 'COMPLETED');
    });

    // Evaluar, aprobar y publicar nota base (3.8)
    const evalUseCase = new EvaluateEvidenceUseCase(pool);
    const reviewUseCase = new TeacherReviewUseCase(pool);
    const publishUseCase = new PublishEvaluationUseCase(pool);

    const srcEval = await evalUseCase.execute({
      tenantId,
      sessionId: srcSessionId,
      assignmentId: sourceAssignmentId,
      userId: teacherId,
      isSuperAdmin: true
    });
    await reviewUseCase.approve({
      tenantId,
      evaluationId: srcEval.evaluationId,
      teacherId,
      expectedRevision: 0,
      note: 'Aprobada nota base TT09'
    });
    const srcPublishedGrade = await publishUseCase.execute({
      tenantId,
      evaluationId: srcEval.evaluationId,
      teacherId,
      expectedRevision: 1
    });
    assert.equal(srcPublishedGrade.isPublished, true);

    // 4. Generar y publicar taller de refuerzo con tasa 80% (8000 bps)
    const remediationRepo = new PgRemediationRepository(pool);
    const plans = await remediationRepo.listByStudent(tenantId, studentId, subject1Id);
    assert.equal(plans.length, 1);

    const genWorkshop = new GenerateRemediationWorkshopUseCase(pool);
    const remGen = await withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime },
      async ({ taskTypes }) => {
        const result = await genWorkshop.execute(actorTeacher, plans[0].id, {
          idempotencyKey: `rem_tt09_${now}`,
          recoveryRateBps: 8000,
          autoPublishIfBankComplete: true
        });
        assert.ok(taskTypes.has('pedagogical_welcome'), 'La bienvenida debe usar su contrato JSON local.');
        assert.ok(taskTypes.has('pedagogical_review'), 'La revisión debe mantener su contrato PASS local.');
        return result;
      });
    const remAssignmentId = remGen.published.assignments[0].id;
    await withTenant(pool,tenantId,async c=>{
      const snapshot=(await c.query('SELECT grading_policy_snapshot FROM class_sections WHERE tenant_id=$1 AND id=$2',[tenantId,section1Id])).rows[0].grading_policy_snapshot;
      assert.equal(snapshot.gradingSchemeRevision,3);
      assert.deepEqual(snapshot.gradingScheme.assignmentCuts,{[sourceAssignmentId]:'c2',[remAssignmentId]:'c2'});
    });
    const remWorkshopId = remGen.published.workshopId;
    const remItemId = remGen.recoveryBlueprint.roots[0].subItems[0].remediationItemId;

    // 5. Ejecutar sesión de refuerzo con 100% de rendimiento (4*x^3 sin ayudas)
    const remSessionId = `ses_rem_tt09_${now}`;
    await withTenant(pool, tenantId, async (client) => {
      const policySnap = await PgAssessmentPolicyRepository.latest(client, tenantId);
      await client.query(
        `INSERT INTO learning_sessions (
          id, tenant_id, student_id, assignment_id, workshop_version_number,
          status, current_phase_index, current_item_index, attempts_count, hints_count,
          total_attempts, total_hints, version, scoring_policy, policy_snapshot, log, started_at, last_activity_at
        ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', 0, 0, 0, 0, 0, 0, 1, 'QUESTION_HELP_V1', $5, '[]', $6, $6)`,
        [remSessionId, tenantId, studentId, remAssignmentId, JSON.stringify(policySnap), now]
      );
      await PgItemResultRepository.initialize(client, tenantId, remSessionId, remWorkshopId, 1, now);
      const sesRow = (
        await client.query('SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, remSessionId])
      ).rows[0];
      const t = await executeQuestionWorkshopTurn(
        client,
        sesRow,
        {
          tenantId,
          studentId,
          userRole: 'estudiante',
          sessionId: remSessionId,
          intent: 'SUBMIT_ANSWER',
          itemId: remItemId,
          expectedRevision: 1,
          studentMessage: '4*x^3',
          idempotencyKey: `idem_rem9_${now}`
        },
        runtime,
        pool
      );
      assert.equal(t.sessionStats.status, 'COMPLETED');
    });

    // Créditos SIN evidencia confirmada/publicada no se deben aplicar
    const applyRecovery = new ApplyRecoveryUseCase(pool);
    await assert.rejects(
      applyRecovery.execute({ tenantId, remediationSessionId: remSessionId, actorId: teacherId }),
      (err: any) => err.code === 'REMEDIATION_EVIDENCE_NOT_CONFIRMED' && err.status === 409
    );

    // Evaluar, aprobar y publicar la evaluación del refuerzo -> dispara aplicación automática del crédito
    const remEval = await evalUseCase.execute({
      tenantId,
      sessionId: remSessionId,
      assignmentId: remAssignmentId,
      userId: teacherId,
      isSuperAdmin: true
    });
    await reviewUseCase.approve({
      tenantId,
      evaluationId: remEval.evaluationId,
      teacherId,
      expectedRevision: 0,
      note: 'Aprobado refuerzo TT09'
    });
    assert.equal((await remediationRepo.findById(tenantId,plans[0].id))?.status,'ACTIVE');
    await publishUseCase.execute({
      tenantId,
      evaluationId: remEval.evaluationId,
      teacherId,
      expectedRevision: 1
    });
    const closed=await remediationRepo.findById(tenantId,plans[0].id);
    assert.equal(closed?.status,'COMPLETED');
    assert.equal(closed?.policySnapshot.reconciliation.evaluationId,remEval.evaluationId);
    assert.equal(closed?.policySnapshot.reconciliation.results[0].outcome,'INDEPENDENT');
    await publishUseCase.execute({tenantId,evaluationId:remEval.evaluationId,teacherId,expectedRevision:1});
    assert.deepEqual((await remediationRepo.findById(tenantId,plans[0].id))?.policySnapshot.reconciliation,closed?.policySnapshot.reconciliation);

    // Verificar en DB: base_score intacto en 3.8, score efectivo actualizado a 4.8 (30+8 = 38/40 = 4.75 -> 4.8)
    const recoveryRepo = new PgRecoveryRepository(pool);
    const creditsAfterPub = await recoveryRepo.listBySourceSession(tenantId, srcSessionId);
    assert.equal(creditsAfterPub.length, 1);
    assert.equal(creditsAfterPub[0].exactPoints, 8, 'Debe acreditar exactamente 8 puntos origen');
    assert.equal(creditsAfterPub[0].publishedDelta, 0.2, 'Equivalencia oficial en materia debe ser 0.20');

    await withTenant(pool, tenantId, async (client) => {
      const gRow = (
        await client.query(
          'SELECT score::float AS score, base_score::float AS base_score, grade_revision FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3',
          [tenantId, studentId, sourceAssignmentId]
        )
      ).rows[0];
      assert.equal(gRow.base_score, 3.8, 'La nota base histórica permanece intacta en 3.8');
      assert.equal(gRow.score, 4.8, 'La nota efectiva del taller sube a 4.8');
      assert.equal(Number(gRow.grade_revision), 2, 'Debe crearse revisión 2 oficial');

      // Verificar reserva de presupuesto en ámbito PERIOD
      const bud = (
        await client.query(
          `SELECT exact_used::float AS exact_used FROM recovery_budget_reservations
           WHERE tenant_id = $1 AND student_id = $2 AND period_id = $3 AND scope = 'PERIOD'`,
          [tenantId, studentId, periodId]
        )
      ).rows[0];
      assert.equal(bud.exact_used, 0.2, 'Presupuesto PERIOD debe registrar 0.20');
    });

    // Replay de aplicación de recuperación NO duplica crédito ni revisión
    const replayApply = await applyRecovery.execute({
      tenantId,
      remediationSessionId: remSessionId,
      actorId: teacherId
    });
    assert.equal(replayApply.replayed, true);
    assert.equal(replayApply.gradeRevision, 2);

    // 6. Reversión única mediante movimiento compensatorio -> restaura nota efectiva a 3.8 y libera presupuesto
    const revertUseCase = new RevertRecoveryCreditUseCase(pool);
    const rev1 = await revertUseCase.execute({
      tenantId,
      creditId: creditsAfterPub[0].id,
      actorId: teacherId,
      reason: 'Anulación de prueba TT09 por revisión administrativa'
    });
    assert.equal(rev1.reverted, true);
    assert.equal(rev1.replayed, false);
    assert.equal(rev1.effectivePublishedScore, 3.8);
    assert.equal(rev1.baseScore, 3.8);
    assert.equal(rev1.compensatoryCredit.exactPoints, -8);

    // Replay de reversión es idempotente (no duplica compensatorio)
    const revReplay = await revertUseCase.execute({
      tenantId,
      creditId: creditsAfterPub[0].id,
      actorId: teacherId,
      reason: 'Reintento de reversión'
    });
    assert.equal(revReplay.replayed, true);

    const creditsAfterRev = await recoveryRepo.listBySourceSession(tenantId, srcSessionId);
    assert.equal(creditsAfterRev.length, 2, 'Ledger inmutable conserva movimiento original y compensatorio');
    const netPoints = creditsAfterRev.reduce((acc, c) => acc + c.exactPoints, 0);
    assert.equal(netPoints, 0, 'Saldo neto de puntos recuperados tras reversión debe ser 0');
  } finally {
    await closeDbPool();
  }
});
