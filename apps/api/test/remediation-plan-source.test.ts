import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diagnoseItemOutcome,
  deriveRemediationDiagnosis,
  deriveCompetencyMasteryFromPublished
} from '@plataforma/domain';
import {
  deriveRemediationTutorConfig,
  validateRemediationTurnScope
} from '../src/application/remediation/context.ts';
import { sharedReinforcementProfileKey } from '../src/application/remediation/create-plan.ts';
import type { RemediationPlanRecord } from '../src/infrastructure/pg/remediation.repo.js';

test('el perfil de refuerzo se comparte por recursos/políticas y no se duplica por objetivos individuales',()=>{
  const shared={knowledgeSourceIds:['src_a'],knowledgeMode:'HYBRID',language:'es',tutorRules:['una pregunta por turno']};
  assert.equal(sharedReinforcementProfileKey('sub_a',{...shared,allowedObjectiveIds:['obj_1']},true,'plan_1',1),
    sharedReinforcementProfileKey('sub_a',{...shared,allowedObjectiveIds:['obj_1','obj_2'],allowedConceptIds:['cpt_2']},true,'plan_2',3));
  assert.notEqual(sharedReinforcementProfileKey('sub_a',shared,true,'plan_1',1),
    sharedReinforcementProfileKey('sub_a',{...shared,knowledgeSourceIds:['src_b']},true,'plan_2',1));
  assert.notEqual(sharedReinforcementProfileKey('sub_a',shared,false,'plan_1',1),
    sharedReinforcementProfileKey('sub_a',shared,false,'plan_2',1));
});

test('el idioma del taller de origen participa en el aislamiento del perfil de refuerzo',()=>{
 const languages=['es','en','fr','pt'];
 const keys=languages.map(language=>sharedReinforcementProfileKey('sub_a',{language,knowledgeMode:'HYBRID',knowledgeSourceIds:[]},true,'plan_a',1));
 assert.equal(new Set(keys).size,languages.length);
});

test('TT07.1 - Aprendizaje asistido no se declara error conceptual y umbral objetivo controla la brecha', () => {
  const independentItem = {
    itemId: 'it_1',
    status: 'CORRECT' as const,
    highestDeliveredLevel: 0 as const,
    cycleIndex: 0 as const,
    curriculum: {
      competencyIds: ['comp_a'],
      learningObjectiveIds: ['obj_a'],
      conceptIds: ['cpt_a'],
      criterionIds: ['crit_1']
    }
  };
  const assistedLevel1Item = {
    itemId: 'it_2',
    status: 'CORRECT' as const,
    highestDeliveredLevel: 1 as const,
    cycleIndex: 1 as const,
    curriculum: {
      competencyIds: ['comp_b'],
      learningObjectiveIds: ['obj_b'],
      conceptIds: ['cpt_b'],
      criterionIds: ['crit_1']
    }
  };
  const exhaustedItem = {
    itemId: 'it_3',
    status: 'INCORRECT_EXHAUSTED' as const,
    highestDeliveredLevel: 3 as const,
    cycleIndex: 3 as const,
    curriculum: {
      competencyIds: ['comp_c'],
      learningObjectiveIds: ['obj_c'],
      conceptIds: ['cpt_c'],
      criterionIds: ['crit_1']
    }
  };

  assert.equal(diagnoseItemOutcome(independentItem), 'ACHIEVED_INDEPENDENT');
  assert.equal(diagnoseItemOutcome(assistedLevel1Item), 'ACHIEVED_ASSISTED');
  assert.equal(diagnoseItemOutcome(exhaustedItem), 'NOT_ACHIEVED');

  // Con umbral 0 (por defecto), el logro asistido va a achievedItems y solo NOT_ACHIEVED entra en confirmedGaps
  const diagDefault = deriveRemediationDiagnosis({
    items: [independentItem, assistedLevel1Item, exhaustedItem],
    helpFactorsBps: [10000, 8000, 6000, 4000],
    targetAutonomyFactorBps: 0
  });
  assert.equal(diagDefault.planStatus, 'ACTIVE');
  assert.equal(diagDefault.confirmedGaps.length, 1);
  assert.equal(diagDefault.confirmedGaps[0].sourceItemId, 'it_3');
  assert.equal(diagDefault.confirmedGaps[0].diagnosis, 'NOT_ACHIEVED');
  assert.equal(diagDefault.achievedItems.length, 2);

  // Con umbral de autonomía 9000 bps (90%), el logro asistido con factor 8000 bps entra como brecha de autonomía ACHIEVED_ASSISTED (jamás NOT_ACHIEVED)
  const diagHighAutonomy = deriveRemediationDiagnosis({
    items: [independentItem, assistedLevel1Item, exhaustedItem],
    helpFactorsBps: [10000, 8000, 6000, 4000],
    targetAutonomyFactorBps: 9000
  });
  assert.equal(diagHighAutonomy.confirmedGaps.length, 2);
  const assistedGap = diagHighAutonomy.confirmedGaps.find((g) => g.sourceItemId === 'it_2')!;
  assert.equal(assistedGap.diagnosis, 'ACHIEVED_ASSISTED');
  assert.match(assistedGap.reason, /AUTONOMY_BELOW_THRESHOLD/);
});

test('TT07.2 - Plan automático solo apunta a brechas confirmadas y mantiene pendientes visibles en WAITING_REVIEW', () => {
  const unresolvedItem = {
    itemId: 'it_pending',
    status: 'REVIEW_REQUIRED' as const,
    highestDeliveredLevel: 1 as const,
    cycleIndex: 1 as const,
    curriculum: {
      competencyIds: ['comp_p'],
      learningObjectiveIds: ['obj_p'],
      conceptIds: ['cpt_p'],
      criterionIds: ['crit_1']
    }
  };
  const failedItem = {
    itemId: 'it_failed',
    status: 'INCORRECT_EXHAUSTED' as const,
    highestDeliveredLevel: 3 as const,
    cycleIndex: 3 as const,
    curriculum: {
      competencyIds: ['comp_f'],
      learningObjectiveIds: ['obj_f'],
      conceptIds: ['cpt_f'],
      criterionIds: ['crit_1']
    }
  };

  const diag = deriveRemediationDiagnosis({
    items: [unresolvedItem, failedItem]
  });

  assert.equal(diag.planStatus, 'WAITING_REVIEW');
  assert.equal(diag.confirmedGaps.length, 1);
  assert.equal(diag.confirmedGaps[0].sourceItemId, 'it_failed');
  assert.equal(diag.pendingItems.length, 1);
  assert.equal(diag.pendingItems[0].sourceItemId, 'it_pending');
  assert.equal(diag.pendingItems[0].diagnosis, 'UNRESOLVED');
});

test('TT07.3 - Tutor individual de refuerzo deriva alcance sin LLM extra y rechaza expansión fuera de brechas confirmadas', () => {
  const mockPlan: RemediationPlanRecord = {
    id: 'rem_test_1',
    tenantId: 'inst_andina',
    studentId: 'stu_1',
    subjectId: 'sub_1',
    sourceSessionId: 'ses_1',
    sourceRevision: 2,
    status: 'ACTIVE',
    gaps: [
      {
        sourceItemId: 'item_gap_1',
        competencyIds: ['comp_1'],
        learningObjectiveIds: ['obj_1'],
        conceptIds: ['cpt_1'],
        criterionIds: ['crit_1'],
        diagnosis: 'NOT_ACHIEVED',
        evidenceId: 'ev_1',
        reason: 'Brecha confirmada'
      }
    ],
    pendingItems: [],
    achievedItems: [],
    policySnapshot: {
      tutorScope: {
        knowledgeMode: 'STRICT_DOCS',
        knowledgeSourceIds: ['src_allowed_1'],
        allowedCompetencyIds: ['comp_1'],
        allowedObjectiveIds: ['obj_1'],
        allowedConceptIds: ['cpt_1'],
        allowedSourceItemIds: ['item_gap_1']
      }
    },
    tutorHistory: [],
    createdAt: Date.now()
  };

  const tutorConfig = deriveRemediationTutorConfig(mockPlan);
  assert.deepEqual(tutorConfig.allowedCompetencyIds, ['comp_1']);
  assert.deepEqual(tutorConfig.allowedObjectiveIds, ['obj_1']);
  assert.deepEqual(tutorConfig.allowedConceptIds, ['cpt_1']);
  assert.deepEqual(tutorConfig.knowledgeSourceIds, ['src_allowed_1']);

  // Turno dentro del alcance permitido pasa validación
  validateRemediationTurnScope(mockPlan, tutorConfig, {
    studentMessage: '¿Cómo planteo la derivada en este caso?',
    competencyId: 'comp_1',
    learningObjectiveId: 'obj_1',
    conceptId: 'cpt_1',
    sourceId: 'src_allowed_1',
    sourceItemId: 'item_gap_1'
  });

  // La conversación de refuerzo sigue disponible mientras el taller individual espera aprobación docente.
  validateRemediationTurnScope({ ...mockPlan, status: 'AWAITING_APPROVAL' }, tutorConfig, {
    studentMessage: '¿Puedo practicar otro ejemplo de esta brecha?'
  });

  // Intentar expandir a otra competencia, objetivo, concepto o fuente fuera del plan es rechazado
  assert.throws(
    () =>
      validateRemediationTurnScope(mockPlan, tutorConfig, {
        studentMessage: 'Explícame otro tema',
        competencyId: 'comp_ajena'
      }),
    (err: any) => err.code === 'REMEDIATION_SCOPE_VIOLATION' && err.status === 422
  );

  assert.throws(
    () =>
      validateRemediationTurnScope(mockPlan, tutorConfig, {
        studentMessage: 'Usa otro documento',
        sourceId: 'src_no_autorizada'
      }),
    (err: any) => err.code === 'REMEDIATION_SCOPE_VIOLATION' && err.status === 422
  );

  // WAITING_REVIEW puede coexistir con brechas ya confirmadas; solo se trabaja ese alcance.
  const waitingPlan: RemediationPlanRecord = { ...mockPlan, status: 'WAITING_REVIEW' };
  assert.doesNotThrow(() => validateRemediationTurnScope(waitingPlan,tutorConfig,{studentMessage:'Hola'}));
  const noConfirmedGaps:RemediationPlanRecord={...waitingPlan,gaps:[]};
  assert.throws(() => validateRemediationTurnScope(noConfirmedGaps,tutorConfig,{studentMessage:'Hola'}),
    (err:any)=>err.code==='REMEDIATION_PLAN_NOT_ACTIVE'&&err.status===409);
});

test('TT07.4 - Las ayudas de nivel 2 y 3 conservan nivel de dominio 1 y nota 3', () => {
  for (const tier of [2, 3] as const) {
    const item = {
      itemId: 'assisted', status: 'CORRECT' as const, highestDeliveredLevel: tier, cycleIndex: tier,
      curriculum: { competencyIds: ['c'], learningObjectiveIds: ['o'], conceptIds: ['k'], criterionIds: ['r'] }
    };
    const [result] = deriveCompetencyMasteryFromPublished({scoringPolicy:'QUESTION_HELP_V1',items:[item]}).updates;
    assert.equal(result.level, 1);
    assert.equal(result.score, 3);
    assert.equal(result.independenceMode, 'ASSISTED');
    const independent = {...item, itemId:'independent',highestDeliveredLevel:0 as const,cycleIndex:0 as const};
    const [combined] = deriveCompetencyMasteryFromPublished({scoringPolicy:'QUESTION_HELP_V1',items:[item,independent]}).updates;
    assert.equal(combined.level, 2);
    assert.equal(combined.score, 4);
    assert.equal(combined.independenceMode, 'ASSISTED');
  }
});

test('TT07.4 - Dos competencias con ayuda distinta conservan niveles trazables; nota manual sin mapeo no fabrica perfil', () => {
  const derivedQHelp = deriveCompetencyMasteryFromPublished({
    scoringPolicy: 'QUESTION_HELP_V1',
    items: [
      {
        itemId: 'it_1',
        status: 'CORRECT',
        highestDeliveredLevel: 0,
        cycleIndex: 0,
        curriculum: {
          competencyIds: ['comp_indep'],
          learningObjectiveIds: ['obj_1'],
          conceptIds: ['cpt_1'],
          criterionIds: ['crit_1']
        }
      },
      {
        itemId: 'it_2',
        status: 'CORRECT',
        highestDeliveredLevel: 1,
        cycleIndex: 1,
        curriculum: {
          competencyIds: ['comp_assist'],
          learningObjectiveIds: ['obj_2'],
          conceptIds: ['cpt_2'],
          criterionIds: ['crit_1']
        }
      }
    ]
  });

  assert.equal(derivedQHelp.updates.length, 2);
  const uIndep = derivedQHelp.updates.find((u) => u.competencyId === 'comp_indep')!;
  const uAssist = derivedQHelp.updates.find((u) => u.competencyId === 'comp_assist')!;
  assert.equal(uIndep.level, 3);
  assert.equal(uIndep.independenceMode, 'INDEPENDENT');
  assert.equal(uAssist.level, 2);
  assert.equal(uAssist.independenceMode, 'ASSISTED');

  // Calificación manual global sobre taller con 2 competencias SIN mapeo confirmado NO fabrica niveles
  const derivedUnmappedManual = deriveCompetencyMasteryFromPublished({
    scoringPolicy: 'RUBRIC_LEGACY',
    workshopCompetencyIds: ['comp_1', 'comp_2'],
    manualGlobalLevel: 3,
    manualGlobalScore: 4.8
  });
  assert.equal(derivedUnmappedManual.updates.length, 0);
  assert.deepEqual(derivedUnmappedManual.pendingUnmappedCompetencyIds, ['comp_1', 'comp_2']);
});

test('PDM-EVIDENCE-01: un componente sólo acredita los referentes y competencias que tiene atribuidos',()=>{
 const mapped=deriveCompetencyMasteryFromPublished({scoringPolicy:'QUESTION_HELP_V1',items:[{
  itemId:'it-multi',status:'CLOSED_ASSESSED',highestDeliveredLevel:0,cycleIndex:0,points:5,maxPoints:10,
  curriculum:{competencyIds:['comp-demostracion','comp-integrabilidad'],learningObjectiveIds:['obj-1','obj-2'],conceptIds:['concepto-1','concepto-2'],criterionIds:[]},
  componentScoring:{components:[
   {componentId:'c-demostracion',competencyIds:['comp-demostracion'],learningObjectiveIds:['obj-1'],conceptIds:['concepto-1'],curriculumCriterionIds:['criterion-1'],criterionId:'rubric-1',weightBps:5000,achievementBps:10000,helpFactorBps:10000},
   {componentId:'c-integrabilidad',competencyIds:['comp-integrabilidad'],learningObjectiveIds:['obj-2'],conceptIds:['concepto-2'],curriculumCriterionIds:['criterion-2'],criterionId:'rubric-2',weightBps:5000,achievementBps:0,helpFactorBps:10000}
  ]}
 }]});
 assert.equal(mapped.updates.find(row=>row.competencyId==='comp-demostracion')?.level,3);
 assert.equal(mapped.updates.find(row=>row.competencyId==='comp-demostracion')?.score,5);
 assert.equal(mapped.updates.find(row=>row.competencyId==='comp-integrabilidad')?.level,0);
 assert.equal(mapped.updates.find(row=>row.competencyId==='comp-integrabilidad')?.score,0);
 assert.deepEqual(mapped.pendingUnmappedCompetencyIds,[]);

 const ambiguous=deriveCompetencyMasteryFromPublished({scoringPolicy:'QUESTION_HELP_V1',items:[{
  itemId:'it-ambiguous',status:'CLOSED_ASSESSED',highestDeliveredLevel:0,cycleIndex:0,points:10,maxPoints:10,
  curriculum:{competencyIds:['comp-demostracion','comp-integrabilidad'],learningObjectiveIds:[],conceptIds:[],criterionIds:[]},
  componentScoring:{components:[{componentId:'c-one',competencyIds:['comp-demostracion'],weightBps:10000,achievementBps:10000,helpFactorBps:10000}]}
 }]});
 assert.equal(ambiguous.updates.find(row=>row.competencyId==='comp-demostracion')?.level,3);
 assert.equal(ambiguous.updates.some(row=>row.competencyId==='comp-integrabilidad'),false);
 assert.deepEqual(ambiguous.pendingUnmappedCompetencyIds,['comp-integrabilidad']);
});

test('partial component credit stays credited and creates a focused gap for the missing component',()=>{
 const result=deriveRemediationDiagnosis({items:[{itemId:'q_partial',status:'CLOSED_ASSESSED',highestDeliveredLevel:0,cycleIndex:0,
  points:7.5,maxPoints:10,curriculum:{competencyIds:['comp'],learningObjectiveIds:['obj'],conceptIds:['concept'],criterionIds:['crit_all']},
  componentScoring:{components:[
   {componentId:'identified',criterionId:'crit_a',requirementIds:['r_a'],weightBps:7500,achievementBps:10000,helpFactorBps:10000},
   {componentId:'explained',criterionId:'crit_b',requirementIds:['r_b'],weightBps:2500,achievementBps:0,helpFactorBps:10000}
  ]}}]});
 assert.equal(result.planStatus,'ACTIVE');
 assert.equal(result.confirmedGaps.length,1);
 assert.equal(result.confirmedGaps[0].componentId,'explained');
 assert.deepEqual(result.confirmedGaps[0].requirementIds,['r_b']);
 assert.equal(result.confirmedGaps[0].gapType,'NOT_DEMONSTRATED');
 assert.equal(result.achievedItems.length,1);
 assert.equal(result.achievedItems[0].componentId,'identified');
});
