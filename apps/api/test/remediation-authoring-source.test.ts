import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import { withLocalAuthoringReviewProvider } from './helpers/local-authoring-review-provider.js';
import './helpers/safe-test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDbPool, closeDbPool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant-context.js';
import { PgAssessmentPolicyRepository } from '../src/infrastructure/pg/assessment-policy.repo.js';
import { PgItemResultRepository } from '../src/infrastructure/pg/item-result.repo.js';
import { PgRemediationRepository } from '../src/infrastructure/pg/remediation.repo.js';
import { sharedReinforcementProfileKey } from '../src/application/remediation/create-plan.ts';
import { deriveRemediationTutorConfig, remediationPolicyScopeKey } from '../src/application/remediation/context.ts';
import { AuthoringDraftService } from '../src/application/authoring/draft-service.js';
import { TutorRuntime } from '../src/application/tutor-runtime.js';
import { executeQuestionWorkshopTurn } from '../src/application/question-workshop-turn.js';
import {
  GenerateRemediationWorkshopUseCase,
  validateAndNormalizeRecoveryBlueprint
} from '../src/application/remediation/generate-workshop.js';
import { EvaluationQueryService } from '../src/application/evaluation/evaluation-query.js';
import { aiService } from '../src/services/ai.service.js';
import { AiRuntime } from '../src/services/ai-runtime.js';
import { pedagogicalWelcomeFacts, pedagogicalWelcomeSourceHash, pedagogicalWelcomeText } from '@plataforma/domain';
import { resolveAssessmentPolicy } from '@plataforma/contracts';

test('HA06c-T02: el snapshot de refuerzo y la identidad de perfil no mezclan ediciones',()=>{
  const scope={knowledgeMode:'HYBRID',knowledgeSourceIds:['src_a'],tutorRules:[],language:'es',
    allowedCompetencyIds:['comp_a'],allowedObjectiveIds:['obj_a'],allowedConceptIds:['concept_a'],allowedSourceItemIds:['item_a']};
  const plan:any={id:'plan_a',studentId:'student_a',subjectId:'subject',sourceSessionId:'session_a',sourceRevision:3,status:'ACTIVE',
    gaps:[{sourceItemId:'item_a',competencyIds:['comp_a'],learningObjectiveIds:['obj_a'],conceptIds:['concept_a']}],
    policySnapshot:{tutorScope:{...scope,offeringId:'offer_a',scopeResolution:'RESOLVED'}}};
  const config=deriveRemediationTutorConfig(plan);
  assert.deepEqual(config.allowedObjectiveIds,['obj_a']);
  assert.deepEqual(config.allowedSourceItemIds,['item_a']);
  assert.equal(remediationPolicyScopeKey('offer_a','RESOLVED'),'OFFER:offer_a');
  assert.equal(remediationPolicyScopeKey(null,'LEGACY_TEMPLATE'),'NULL:LEGACY_TEMPLATE');
  assert.throws(()=>remediationPolicyScopeKey(null,'UNRESOLVED'),{code:'REMEDIATION_SCOPE_UNRESOLVED'});
  const keyA=sharedReinforcementProfileKey('subject',scope,true,'plan_a',3,'offer_a');
  const keySameOffer=sharedReinforcementProfileKey('subject',scope,true,'plan_b',4,'offer_a');
  const keyOtherOffer=sharedReinforcementProfileKey('subject',scope,true,'plan_a',3,'offer_b');
  assert.equal(keyA,keySameOffer);
  assert.notEqual(keyA,keyOtherOffer);
});

async function attachValidTestWelcome(pool:any,tenantId:string,draft:any,title:string,effectivePolicy:any,now:number){
  const config=structuredClone(draft.config),opening='En este taller iremos paso a paso para comprender y aplicar las ideas centrales.';
  const facts=pedagogicalWelcomeFacts(title,config,effectivePolicy),sourceHash=pedagogicalWelcomeSourceHash(title,config,effectivePolicy);
  config.pedagogicalWelcome={schemaVersion:2,sourceHash,opening,text:pedagogicalWelcomeText(opening,facts),publicRules:facts.publicRules,generatedAt:now,
    provider:'test-fixture',model:'offline-fixture',promptVersion:'pedagogical-welcome-test',inputTokens:0,outputTokens:0,editedByTeacher:false};
  await withTenant(pool,tenantId,client=>client.query('UPDATE workshop_drafts SET config=$3 WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id,JSON.stringify(config)]));
}

test('TT08.1 - Blueprint congela cobertura por raíz, rechaza subítem compartido entre dos raíces y bloquea preguntas fuera de scope o ya vistas', () => {
  const gaps = [
    {
      sourceItemId: 'it_root_1',
      status: 'NOT_ACHIEVED' as const,
      gapKind: 'CONCEPTUAL' as const,
      reason: 'Agotó ayudas en raíz 1',
      highestDeliveredLevel: 3 as const,
      effectiveFactorBps: 4000,
      targetFactorBps: 0,
      maxPoints: 10,
      points: 0,
      evidenceId: 'ev_1',
      competencyIds: ['comp_1'],
      learningObjectiveIds: ['obj_1'],
      conceptIds: ['cpt_1'],
      criterionIds: ['crit1']
    },
    {
      sourceItemId: 'it_root_2',
      status: 'NOT_ACHIEVED' as const,
      gapKind: 'CONCEPTUAL' as const,
      reason: 'Agotó ayudas en raíz 2',
      highestDeliveredLevel: 3 as const,
      effectiveFactorBps: 4000,
      targetFactorBps: 0,
      maxPoints: 10,
      points: 0,
      evidenceId: 'ev_2',
      competencyIds: ['comp_2'],
      learningObjectiveIds: ['obj_2'],
      conceptIds: ['cpt_2'],
      criterionIds: ['crit1']
    }
  ];

  const validItems = [
    {
      id: 'rem_sub_1a',
      question: 'Subpregunta 1A de cinemática',
      maxPoints: 5,
      curriculum: { competencyIds: ['comp_1'], learningObjectiveIds: ['obj_1'], conceptIds: ['cpt_1'], criterionIds: ['crit1'] }
    },
    {
      id: 'rem_sub_1b',
      question: 'Subpregunta 1B de cinemática',
      maxPoints: 5,
      curriculum: { competencyIds: ['comp_1'], learningObjectiveIds: ['obj_1'], conceptIds: ['cpt_1'], criterionIds: ['crit1'] }
    },
    {
      id: 'rem_sub_2',
      question: 'Subpregunta 2 de dinámica',
      maxPoints: 10,
      curriculum: { competencyIds: ['comp_2'], learningObjectiveIds: ['obj_2'], conceptIds: ['cpt_2'], criterionIds: ['crit1'] }
    }
  ];

  // 1. Blueprint válido con dos subítems para raíz 1 (6000 + 4000 = 10000 bps) y uno para raíz 2 (10000 bps)
  const validBp = validateAndNormalizeRecoveryBlueprint({
    blueprint: {
      roots: [
        {
          sourceItemId: 'it_root_1',
          recoveryRateBps: 8000,
          subItems: [
            { remediationItemId: 'rem_sub_1a', weightBps: 6000 },
            { remediationItemId: 'rem_sub_1b', weightBps: 4000 }
          ]
        },
        {
          sourceItemId: 'it_root_2',
          recoveryRateBps: 8000,
          subItems: [{ remediationItemId: 'rem_sub_2', weightBps: 10000 }]
        }
      ]
    },
    gaps,
    workshopItems: validItems,
    planId: 'rplan_1',
    sourceSessionId: 'ses_1',
    sourceRevision: 1
  });
  assert.equal(validBp.roots.length, 2);
  assert.equal(validBp.roots[0].eligibleLostPoints, 10);

  // 2. Rechaza cuando un mismo subítem intenta acreditar dos raíces
  assert.throws(
    () =>
      validateAndNormalizeRecoveryBlueprint({
        blueprint: {
          roots: [
            {
              sourceItemId: 'it_root_1',
              subItems: [{ remediationItemId: 'rem_sub_1a', weightBps: 10000 }]
            },
            {
              sourceItemId: 'it_root_2',
              subItems: [{ remediationItemId: 'rem_sub_1a', weightBps: 10000 }]
            }
          ]
        },
        gaps,
        workshopItems: validItems,
        planId: 'rplan_1',
        sourceSessionId: 'ses_1',
        sourceRevision: 1
      }),
    (err: any) => err.code === 'REMEDIATION_SUBITEM_SHARED_ACROSS_ROOTS'
  );

  // 3. Rechaza cuando falta cobertura de alguna raíz o la suma de pesos != 10000
  assert.throws(
    () =>
      validateAndNormalizeRecoveryBlueprint({
        blueprint: {
          roots: [
            {
              sourceItemId: 'it_root_1',
              subItems: [{ remediationItemId: 'rem_sub_1a', weightBps: 5000 }]
            },
            {
              sourceItemId: 'it_root_2',
              subItems: [{ remediationItemId: 'rem_sub_2', weightBps: 10000 }]
            }
          ]
        },
        gaps,
        workshopItems: validItems,
        planId: 'rplan_1',
        sourceSessionId: 'ses_1',
        sourceRevision: 1
      }),
    (err: any) => err.code === 'REMEDIATION_BLUEPRINT_INCOMPLETE'
  );

  // 4. Rechaza cuando un ítem tiene competencias/objetivos fuera del scope de brechas confirmadas
  assert.throws(
    () =>
      validateAndNormalizeRecoveryBlueprint({
        blueprint: {
          roots: [
            {
              sourceItemId: 'it_root_1',
              subItems: [{ remediationItemId: 'rem_sub_1a', weightBps: 10000 }]
            },
            {
              sourceItemId: 'it_root_2',
              subItems: [{ remediationItemId: 'rem_sub_2', weightBps: 10000 }]
            }
          ]
        },
        gaps,
        workshopItems: [
          validItems[0],
          {
            ...validItems[2],
            curriculum: {
              competencyIds: ['comp_ajena'],
              learningObjectiveIds: ['obj_ajeno'],
              conceptIds: ['cpt_2'],
              criterionIds: ['crit1']
            }
          }
        ],
        planId: 'rplan_1',
        sourceSessionId: 'ses_1',
        sourceRevision: 1
      }),
    (err: any) => err.code === 'REMEDIATION_SCOPE_VIOLATION'
  );
});

test('TT08.2 - Banco completo consume cero generación LLM, generación faltante espera aprobación real, replay/cambio de fuentes y aislamiento de compañero', async () => {
  const pool = getDbPool();
  const now = Date.now();
  const tenantId = `inst_andina_tt08_${now}`;
  const facultyId = `fac_ciencias_tt08_${now}`;
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'ACTIVE',$5,$5) ON CONFLICT(id) DO NOTHING`,
    [tenantId,`andina-tt08-${now}`,`Universidad Andina TT08 ${now}`,`tt08-${now}.local`,now]);
  const teacherId = `usr_doc_tt08_${now}`;
  const studentId = `usr_est_tt08_${now}`;
  const peerId = `usr_peer_tt08_${now}`;
  const subjectId = `sub_fis_tt08_${now}`;
  const periodId = `per_tt08_${now}`;
  const sectionId = `sec_tt08_${now}`;

  const comp1Id = `comp_tt08_1_${now}`;
  const comp2Id = `comp_tt08_2_${now}`;
  const obj1Id = `obj_tt08_1_${now}`;
  const obj2Id = `obj_tt08_2_${now}`;
  const cpt1Id = `cpt_tt08_1_${now}`;
  const cpt2Id = `cpt_tt08_2_${now}`;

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
         VALUES ($2, $1, 'CIEN', 'Facultad de Ciencias')
         ON CONFLICT (id) DO NOTHING;`,
        [tenantId, facultyId]
      );
      await client.query(
        `INSERT INTO users (id, tenant_id, name, email, role, created_at)
         VALUES
           ($1, $4, 'Docente TT08', $5, 'docente', $8),
           ($2, $4, 'Estudiante Titular TT08', $6, 'estudiante', $8),
           ($3, $4, 'Compañero Sección TT08', $7, 'estudiante', $8)
         ON CONFLICT (id) DO NOTHING;`,
        [
          teacherId,
          studentId,
          peerId,
          tenantId,
          `doc.${now}@andina.edu`,
          `est.${now}@andina.edu`,
          `peer.${now}@andina.edu`,
          now
        ]
      );
      await client.query(
        `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
         VALUES ($1, $2, $3, true, $4, $5)
         ON CONFLICT (id) DO NOTHING;`,
        [periodId, tenantId, `2026-TT08-${now}`, now - 86400000, now + 86400000 * 90]
      );
      await client.query(
        `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, grade_level, tutor_config)
         VALUES ($1, $2, $3, $4, 'Cálculo TT08', 4, 'Semestre 3', $5)
         ON CONFLICT (id) DO NOTHING;`,
        [subjectId, tenantId, facultyId, `CAL8_${now}`, JSON.stringify({ gradeLevel: 'Semestre 3', knowledgeMode: 'HYBRID' })]
      );
      await client.query(
        `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
         VALUES ($1, $2, $3, 'G1', $4, '{"days":["Jueves"]}', $5)
         ON CONFLICT (id) DO NOTHING;`,
        [sectionId, tenantId, subjectId, periodId, teacherId]
      );
      await client.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
         VALUES
           ($1, $3, $4, $6, $7, 'ACTIVE', $8),
           ($2, $3, $5, $6, $7, 'ACTIVE', $8)
         ON CONFLICT (id) DO NOTHING;`,
        [`enr_st_${now}`, `enr_pr_${now}`, tenantId, studentId, peerId, subjectId, sectionId, now]
      );

      for (const [cid, oid, cpid, label] of [
        [comp1Id, obj1Id, cpt1Id, 'Derivadas'],
        [comp2Id, obj2Id, cpt2Id, 'Integrales']
      ]) {
        await client.query(
          `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING;`,
          [cid, tenantId, subjectId, label.toUpperCase(), `Competencia ${label}`, `Desc ${label}`]
        );
        await client.query(
          `INSERT INTO learning_objectives (id, tenant_id, subject_id, text)
           VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING;`,
          [oid, tenantId, subjectId, `Objetivo ${label}`]
        );
        await client.query(
          `INSERT INTO concepts (id, tenant_id, subject_id, name, description)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING;`,
          [cpid, tenantId, subjectId, `Concepto ${label}`, `Desc concepto ${label}`]
        );
        await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,oid,cid]);
        await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,cid,cpid]);
      }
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
    const effectiveHelpPolicy=resolveAssessmentPolicy((await policyRepo.latest(tenantId))!).policy;

    const draftService = new AuthoringDraftService(pool);
    const runtime = new TutorRuntime({
      retrieve: async () => ({ retrieved: [], isBlockedByStrictDocs: false, refusalMessage: null }),
      dispatch: async () => ({
        status: 'COMPLETED',
        modelMetadata: { provider: 'openai', modelId: 'gpt-4o-mini' },
        output: {
          reply: JSON.stringify({
            reply: 'Revisa el exponente.',
            action: 'socratic_question',
            answerStatus: 'not_attempted',
            sourceIds: []
          })
        }
      })
    });

    // Publicar Taller Origen (con comp1 y comp2, peso 30% en la asignatura)
    const sourceDraft = await draftService.create(actorTeacher, {
      subjectId,
      title: 'Taller Origen TT08',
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
            name: 'Fase Origen',
            items: [
              {
                id: 'it_src_1',
                question: 'Deriva f(x) = x^2',
                expectedSolution: '2*x',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^2', expectedExpression: '2*x' },
                hints: ['P1', 'P2', 'P3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp1Id], learningObjectiveIds: [obj1Id], conceptIds: [cpt1Id], criterionIds: ['crit1'] }
              },
              {
                id: 'it_src_2',
                question: 'Deriva f(x) = x^3',
                expectedSolution: '3*x^2',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2' },
                hints: ['P1', 'P2', 'P3'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp2Id], learningObjectiveIds: [obj2Id], conceptIds: [cpt2Id], criterionIds: ['crit1'] }
              }
            ]
          }
        ]
      },
      publication: {
        targetSectionIds: [sectionId],
        dueDate: now + 86400000,
        weight: 30,
        isGraded: true,
        evalMode: 'Híbrida'
      }
    });
    await attachValidTestWelcome(pool,tenantId,sourceDraft,'Taller Origen TT08',effectiveHelpPolicy,now);
    const srcRev = await withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime },
      () => draftService.review(actorTeacher, sourceDraft.id, sourceDraft.revision));
    const srcApp = await draftService.approve(actorTeacher, sourceDraft.id, srcRev.revision, srcRev.contentHash!);
    const srcPub = await draftService.publish(actorTeacher, sourceDraft.id, srcApp.revision);
    const sourceAssignmentId = srcPub.assignments[0].id;
    const sourceWorkshopId = srcPub.workshopId;

    // Ejecutar sesión origen donde el estudiante acierta it_src_1 y agota ayudas en it_src_2 (brecha en comp2/obj2/cpt2)
    const sessionId = `ses_tt08_${now}`;
    await withTenant(pool, tenantId, async (client) => {
      const policySnap = await PgAssessmentPolicyRepository.latest(client, tenantId);
      await client.query(
        `INSERT INTO learning_sessions (
          id, tenant_id, student_id, assignment_id, workshop_version_number,
          status, current_phase_index, current_item_index, attempts_count, hints_count,
          total_attempts, total_hints, version, scoring_policy, policy_snapshot, log, started_at, last_activity_at
        ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', 0, 0, 0, 0, 0, 0, 1, 'QUESTION_HELP_V1', $5, '[]', $6, $6)`,
        [sessionId, tenantId, studentId, sourceAssignmentId, JSON.stringify(policySnap), now]
      );
      await PgItemResultRepository.initialize(client, tenantId, sessionId, sourceWorkshopId, 1, now);

      const loadSes = async () =>
        (await client.query('SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, sessionId])).rows[0];
      let step = 0;
      const turn = async (intent: any, itemId: string, expectedRevision: number, studentMessage = '') =>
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
            idempotencyKey: `idem_tt08_${now}_${++step}`
          },
          runtime,
          pool
        );

      await turn('SUBMIT_ANSWER', 'it_src_1', 1, '2*x');
      let r2 = await turn('SUBMIT_ANSWER', 'it_src_2', 1, 'x');
      for (let c = 1; c <= 3; c++) {
        r2 = await turn('REQUEST_HELP', 'it_src_2', r2.currentItemResult.revision);
        r2 = await turn('SUBMIT_ANSWER', 'it_src_2', r2.currentItemResult.revision, 'x');
      }
      assert.equal(r2.sessionStats.status, 'COMPLETED');
    });

    const remediationRepo = new PgRemediationRepository(pool);
    const plans = await remediationRepo.listByStudent(tenantId, studentId, subjectId);
    assert.equal(plans.length, 1);
    const plan = plans[0];
    assert.equal(plan.gaps.length, 1);
    assert.equal(plan.gaps[0].sourceItemId, 'it_src_2');

    const generateWorkshop = new GenerateRemediationWorkshopUseCase(pool);

    // =========================================================================
    // Parte 1: Sin banco adicional, usa generación selectiva CT11 y espera aprobación real
    // =========================================================================
    // En STRICT_DOCS sin fuentes verificadas debe fallar sin preguntas genéricas
    await assert.rejects(
      generateWorkshop.execute(actorTeacher, plan.id, {
        knowledgeMode: 'STRICT_DOCS',
        knowledgeSourceIds: []
      }),
      (err: any) => err.code === 'REMEDIATION_SOURCES_MISSING' && err.status === 422
    );

    const gen1 = await generateWorkshop.execute(actorTeacher, plan.id, {
      idempotencyKey: 'op_key_tt08_1',
      knowledgeMode: 'HYBRID'
    });
    assert.equal(gen1.status, 'AWAITING_APPROVAL', 'Candidato generado debe esperar aprobación real del docente');
    assert.equal(gen1.usedApprovedBankOnly, false);
    assert.equal(gen1.llmCalls, 1);
    assert.equal(gen1.draft.status, 'DRAFT', 'El borrador con contenido IA nuevo no se auto-aprueba');
    assert.ok(gen1.draft.config.rubricCriteria[0].desc.trim(), 'La rúbrica protegida conserva un descriptor observable.');
    assert.equal(gen1.draft.config.rubricCriteria[0].weight, 100, 'La corrección no cambia el peso contractual.');
    assert.equal(gen1.recoveryBlueprint.roots.length, 1);
    assert.equal(gen1.recoveryBlueprint.roots[0].sourceItemId, 'it_src_2');

    // Replay con la misma clave reutiliza candidato con cero llamadas LLM adicionales
    const gen1Replay = await generateWorkshop.execute(actorTeacher, plan.id, {
      idempotencyKey: 'op_key_tt08_1',
      knowledgeMode: 'HYBRID'
    });
    assert.equal(gen1Replay.replayed, true);
    assert.equal(gen1Replay.llmCalls, 0);
    assert.equal(gen1Replay.draft.id, gen1.draft.id);

    // Cambiar modo/fuentes con la misma clave exige una nueva clave (409 OPERATION_KEY_CONTEXT_MISMATCH)
    await assert.rejects(
      generateWorkshop.execute(actorTeacher, plan.id, {
        idempotencyKey: 'op_key_tt08_1',
        knowledgeMode: 'AI_ONLY'
      }),
      (err: any) => err.code === 'OPERATION_KEY_CONTEXT_MISMATCH' && err.status === 409
    );

    // =========================================================================
    // Parte 2: Publicar una pregunta aprobada en el banco que cubra comp2/obj2/cpt2 -> Cero LLM
    // =========================================================================
    const bankDraft = await draftService.create(actorTeacher, {
      subjectId,
      title: 'Banco Institucional Derivadas TT08',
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
            name: 'Fase Banco',
            items: [
              {
                id: 'it_bank_c2',
                question: 'Deriva la función g(x) = x^5 aplicando regla de la potencia',
                expectedSolution: '5*x^4',
                mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^5', expectedExpression: '5*x^4' },
                hints: ['Usa n*x^(n-1)', 'Con n=5 disminuye en 1 el exponente', 'Multiplica 5 por x^4'],
                maxPoints: 10,
                curriculum: { competencyIds: [comp2Id], learningObjectiveIds: [obj2Id], conceptIds: [cpt2Id], criterionIds: ['crit1'] }
              }
            ]
          }
        ]
      },
      publication: {
        targetSectionIds: [sectionId],
        dueDate: now + 86400000,
        weight: 0,
        isGraded: false,
        evalMode: 'Híbrida'
      }
    });
    await attachValidTestWelcome(pool,tenantId,bankDraft,'Banco Institucional Derivadas TT08',effectiveHelpPolicy,now);
    const bankRev = await withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime },
      () => draftService.review(actorTeacher, bankDraft.id, bankDraft.revision));
    const bankApp = await draftService.approve(actorTeacher, bankDraft.id, bankRev.revision, bankRev.contentHash!);
    await draftService.publish(actorTeacher, bankDraft.id, bankApp.revision);

    // Ahora el banco cubre 100% de la brecha -> Cero generación LLM y publicación individual aprobada
    const fromBank = await withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime },
      async ({ taskTypes }) => {
        const result = await generateWorkshop.execute(actorTeacher, plan.id, {
          idempotencyKey: 'op_key_tt08_bank_1',
          autoPublishIfBankComplete: true
        });
        assert.ok(taskTypes.has('pedagogical_welcome'), 'La bienvenida del banco debe usar el contrato local.');
        assert.ok(taskTypes.has('pedagogical_review'), 'La revisión automática del banco debe usar el contrato local.');
        return result;
      });
    assert.equal(fromBank.usedApprovedBankOnly, true, 'Debe seleccionar primero las preguntas aprobadas del banco');
    assert.equal(fromBank.llmCalls, 0, 'Banco completo debe consumir cero llamadas de generación LLM');
    assert.equal(fromBank.status, 'PUBLISHED');

    const remAssignmentId = fromBank.published.assignments[0].id;

    // =========================================================================
    // Parte 3: Verificar aislamiento individual (compañero no puede ver ni iniciar) y peso cero en materia
    // =========================================================================
    await withTenant(pool, tenantId, async (client) => {
      // Estudiante titular SÍ tiene acceso
      const ownerCheck = await client.query(
        `SELECT a.id, a.weight::float AS weight, a.is_graded, r.remediation_plan_id
         FROM enrollments e
         JOIN workshop_assignments a ON a.tenant_id = e.tenant_id AND a.section_id = e.section_id
         LEFT JOIN workshop_assignment_recipients r ON r.tenant_id = a.tenant_id AND r.assignment_id = a.id AND r.student_id = e.student_id
         WHERE e.tenant_id = $1 AND e.student_id = $2 AND a.id = $3
           AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients x WHERE x.tenant_id = a.tenant_id AND x.assignment_id = a.id)
             OR r.student_id IS NOT NULL)`,
        [tenantId, studentId, remAssignmentId]
      );
      assert.equal(ownerCheck.rowCount, 1, 'El estudiante titular debe ver su taller de refuerzo');
      assert.equal(ownerCheck.rows[0].weight, 0, 'El taller de refuerzo tiene peso cero independiente');
      assert.equal(ownerCheck.rows[0].is_graded, false);
      assert.equal(ownerCheck.rows[0].remediation_plan_id, plan.id);

      // Compañero de la misma sección NO tiene acceso (0 filas en listado/inicio)
      const peerCheck = await client.query(
        `SELECT a.id
         FROM enrollments e
         JOIN workshop_assignments a ON a.tenant_id = e.tenant_id AND a.section_id = e.section_id
         LEFT JOIN workshop_assignment_recipients r ON r.tenant_id = a.tenant_id AND r.assignment_id = a.id AND r.student_id = e.student_id
         WHERE e.tenant_id = $1 AND e.student_id = $2 AND a.id = $3
           AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients x WHERE x.tenant_id = a.tenant_id AND x.assignment_id = a.id)
             OR r.student_id IS NOT NULL)`,
        [tenantId, peerId, remAssignmentId]
      );
      assert.equal(peerCheck.rowCount, 0, 'El compañero de la misma sección no puede ver ni iniciar el refuerzo individual');
    });

    // Verificar que el refuerzo NO añade peso normal a la materia en EvaluationQueryService
    const evalQuery = new EvaluationQueryService(pool);
    const courseGrades = await evalQuery.course(
      { tenantId, userId: studentId, role: 'estudiante' },
      sectionId,
      studentId
    );
    assert.equal(
      courseGrades.weightTotal,
      '30',
      'El taller de refuerzo no añade peso calificable normal a la asignatura (se mantiene en 30%)'
    );
  } finally {
    await closeDbPool();
  }
});
