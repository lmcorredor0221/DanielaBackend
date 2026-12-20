import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AuthoringDraftService, draftDto } from '../dist/application/authoring/draft-service.js';
import { AuthoringContextService } from '../dist/application/authoring/context.service.js';
import { AuthoringGenerationService, buildAuthoringGenerationContract, canReuseAuthoringStageCheckpoint, normalizeActivityPlanScoringEvidence, reconcileAuthoringWarnings, repeatedPlanLearningIssues, validateActivityPlan, validateExplicitExclusiveDemand, validateGenerationTarget, validateRubricPlan, validateRubricCriteriaAgainstPlan } from '../dist/application/authoring/generation.service.js';
import { aiService } from '../dist/services/ai.service.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { PgAssessmentPolicyRepository } from '../dist/infrastructure/pg/assessment-policy.repo.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';
import { config as apiConfig } from '../dist/config.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { closeDbPool } from '../dist/db/pool.js';
import { pedagogicalWelcomeSourceHash } from '@plataforma/domain';
import { resolveAssessmentPolicy } from '@plataforma/contracts';
import { withTestDb } from './helpers/db.js';

test('Los borradores exponen el diagnóstico vigente sin modificar su contenido',()=>{
  const config={objective:'Que el estudiante formule una explicación basada en evidencia.',knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],
    rubricCriteria:[{id:'crit1',name:'Evidencia',weight:100,desc:'Conecta evidencia y conclusión'}],
    phases:[{items:[{id:'q1',question:'¿Qué evidencia observaste?',curriculum:{criterionIds:['crit1']},assessmentSpec:{supportPlan:{type:'NONE'}}}]}]};
  const before=JSON.stringify(config);
  const dto=draftDto({id:'draft_test',tenant_id:'inst_andina',teacher_id:'teacher_test',subject_id:'subject_test',title:'Taller de evidencia',
    config,publication:{},version:3,status:'DRAFT',created_at:1,updated_at:2});
  assert.ok(!dto.diagnostics.findings.some(finding=>finding.code.startsWith('OBJECTIVE_')));
  assert.ok(!dto.diagnostics.pending.includes('Fuentes autorizadas'));
  assert.ok(!dto.diagnostics.pending.includes('Decisión de apoyos visuales por pregunta'));
  assert.equal(JSON.stringify(config),before,'La evaluación no muta el contenido del borrador.');
});

test('la rúbrica generada conserva el plan canónico y distingue IDs duplicados de pesos inválidos',()=>{
  const plan=[
    {id:'rubric_concept',name:'Comprensión conceptual y planteamiento',weight:40},
    {id:'rubric_procedure',name:'Ejecución procedimental y autonomía',weight:35},
    {id:'rubric_reasoning',name:'Justificación y comprobación',weight:25}
  ];
  assert.deepEqual(validateRubricPlan(plan),[]);
  assert.match(validateRubricPlan(plan.map(row=>({...row,id:'crit_cb_dif_01'}))).join(' '),/IDs duplicados/);
  const repeated=plan.map(row=>({...row,id:'crit_cb_dif_01',desc:'Descriptor observable.'}));
  assert.deepEqual(validateRubricCriteriaAgainstPlan(repeated,plan),{
    code:'INVALID_RUBRIC_ID_DUPLICATE',message:'La rúbrica repite IDs; debe existir un ID distinto por criterio.'
  });
  const altered=plan.map(row=>({...row,desc:'Descriptor observable.'}));altered[0]={...altered[0],weight:39};
  assert.equal(validateRubricCriteriaAgainstPlan(altered,plan).code,'INVALID_RUBRIC_PLAN_MISMATCH');
  const complete=plan.map(row=>({...row,desc:`Describe evidencia observable para ${row.name}.`}));
  assert.deepEqual(validateRubricCriteriaAgainstPlan(complete,plan),{code:null,message:null});
});

test('una remediación puede generar un fragmento de fase vacía con conteo interno explícito sin cambiar el default',()=>{
  const config={phases:[{name:'Refuerzo focalizado',items:[]}]};
  assert.throws(()=>validateGenerationTarget(config,'PHASES',{targetPhaseIndex:0}),
    error=>error.code==='AUTHORING_TARGET_PHASE_INVALID');
  const options={targetPhaseIndex:0,targetItemCount:2};
  assert.doesNotThrow(()=>validateGenerationTarget(config,'PHASES',options));
  assert.equal(buildAuthoringGenerationContract(config,'PHASES',options,7,[]).output.itemCount,2);
  for(const targetItemCount of [0,6,1.5]) assert.throws(
    ()=>validateGenerationTarget(config,'PHASES',{...options,targetItemCount}),
    error=>error.code==='AUTHORING_TARGET_ITEM_COUNT_INVALID'
  );
  assert.throws(()=>validateGenerationTarget(config,'ITEM',{...options}),
    error=>error.code==='AUTHORING_TARGET_ITEM_COUNT_INVALID');
});

test('los checkpoints de autoría solo se reutilizan cuando coincide el prompt y hay salida completa',()=>{
  const complete={finishReason:'stop',output:{rubricCriteria:[]},promptHash:'a'.repeat(64)};
  assert.equal(canReuseAuthoringStageCheckpoint(complete,'a'.repeat(64)),true);
  assert.equal(canReuseAuthoringStageCheckpoint(complete,'b'.repeat(64)),false,'un cambio de contrato invalida el checkpoint anterior');
  assert.equal(canReuseAuthoringStageCheckpoint({...complete,finishReason:'length'},'a'.repeat(64)),false);
  assert.equal(canReuseAuthoringStageCheckpoint({...complete,promptHash:undefined},'b'.repeat(64)),false);
  assert.equal(canReuseAuthoringStageCheckpoint({...complete,promptHash:undefined},'b'.repeat(64),true),true,
    'solo el camino legacy no-V2 conserva la compatibilidad sin hash');
});

test('la operación completa expone advertencias finales y descarta diagnósticos provisionales ya resueltos',()=>{
  const current={findings:[{code:'SOURCE_REQUIRED',path:'knowledgeSourceIds',message:'Falta una fuente autorizada.'}]};
  const result=reconcileAuthoringWarnings([
    'ACTIVITY_DEMAND_MISMATCH: La actividad necesita una evaluación local.',
    'PEDAGOGICAL_REVIEW_PENDING: La coherencia aún no tiene revisión.',
    'PEDAGOGICAL_REVIEW_STALE: La revisión quedó desactualizada.',
    'phases[1].items[1].question: Divide las preguntas en una acción principal.',
    'knowledgeSourceIds: Falta una fuente autorizada.',
    'Las actividades se generaron sin fichas completas.'
  ],current);
  assert.deepEqual(result,[
    'knowledgeSourceIds: Falta una fuente autorizada.',
    'Las actividades se generaron sin fichas completas.'
  ]);
});

test('el diseño rechaza una repetición contigua al mismo nivel y permite práctica de recuperación explícita',()=>{
  const activity=(activityId,role,purpose,newLearning,difficultyBand='GUIDED')=>({activityId,role,purpose,newLearning,cognitiveOperation:'Clasificar',difficultyBand,
    preparation:{newLearning},criterionIds:['crit_hechos'],evidenceUnits:[{id:`ev_${activityId}`,description:'Clasificación local'}],
    responseDemand:{product:'Una clasificación breve.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'}});
  const first=activity('act_1','PRACTICE','Clasificar enunciados del caso como observación verificable o hipótesis','Aplicar la distinción a varios enunciados del mismo caso');
  const repeated=activity('act_2','INTEGRATION','Consolidar la distinción entre observación e hipótesis con un enunciado nuevo del caso','Consolidar la distinción con un caso nuevo dentro del mismo escenario');
  const plan={pedagogicalDesignVersion:1,phasePlan:[{name:'Práctica',difficultyBand:'GUIDED',itemCount:2,activities:[first,repeated]}]};
  const issues=repeatedPlanLearningIssues(plan);
  assert.equal(issues.length,1);
  assert.match(issues[0],/Fase 1, actividad 2: repite Clasificar/);
  const validation=validateActivityPlan(plan,[{id:'crit_hechos'}],{}, {competencies:[],curriculum:{learningObjectives:[],concepts:[],curriculumCriteria:[]}});
  assert.deepEqual(validation.issues,issues,'el generador usa la misma regla antes de redactar preguntas');
  const relabeled=repeatedPlanLearningIssues({phasePlan:[{difficultyBand:'GUIDED',activities:[first,{...repeated,difficultyBand:'TRANSFER'}]}]});
  assert.equal(relabeled.length,1,'cambiar solo la etiqueta de dificultad no oculta una repetición equivalente');
  assert.deepEqual(repeatedPlanLearningIssues({phasePlan:[{difficultyBand:'GUIDED',activities:[first,{...repeated,difficultyBand:'TRANSFER',
    responseDemand:{...repeated.responseDemand,justification:'REQUIRED'},evidenceUnits:[...repeated.evidenceUnits,{id:'ev_second',description:'Justificación evaluable'}]}]}]}),[],
    'el aumento verificable de trabajo evaluable permite una progresión con la misma operación');
  assert.deepEqual(repeatedPlanLearningIssues(plan,'Incluye práctica espaciada deliberada para recuperar este concepto.'),[],
    'el repaso intencional solicitado por el docente queda permitido');
});

test('el diseño detecta una repetición superficial no contigua aunque esté en otra fase',()=>{
  const activity=(activityId,operation,purpose,criterionId='crit_hechos',difficultyBand='GUIDED')=>({
    activityId,role:'PRACTICE',purpose,cognitiveOperation:operation,difficultyBand,
    preparation:{newLearning:purpose,contextActivityIds:[],assumedKnowledge:[],support:'',rationale:''},
    criterionIds:[criterionId],evidenceUnits:[{id:`ev_${activityId}`,description:'Producto observable'}],
    responseDemand:{version:2,product:'Una respuesta directa.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'}
  });
  const first=activity('act_3','Clasificar','Distinguir observaciones verificables de hipótesis en enunciados del caso.');
  const intervening=activity('act_4','Agrupar','Agrupar dos necesidades afines en una categoría común.','crit_necesidad');
  const repeated=activity('act_6','Clasificar','Consolidar la distinción entre observación e hipótesis con un enunciado nuevo del mismo caso.');
  const issues=repeatedPlanLearningIssues({phasePlan:[
    {name:'Fase 1',difficultyBand:'GUIDED',itemCount:1,activities:[first]},
    {name:'Fase 2',difficultyBand:'GUIDED',itemCount:2,activities:[intervening,repeated]}
  ]});
  assert.equal(issues.length,1,'la distancia entre preguntas y cambiar de fase no deben ocultar una repetición equivalente');
  assert.match(issues[0],/actividad 2: repite Clasificar/);
});

test('la banda superior no oculta una repetición cuando dos preguntas reutilizan los mismos hechos',()=>{
  const activity=(activityId,purpose,difficultyBand)=>({activityId,role:'PRACTICE',purpose,cognitiveOperation:'Reconocer',difficultyBand,
    preparation:{newLearning:purpose,contextActivityIds:[],assumedKnowledge:[],support:'',rationale:''},criterionIds:['crit_evidence'],
    caseFactIds:['fact_observation','fact_interview'],evidenceUnits:[{id:`ev_${activityId}`,description:'Reconocer evidencia del mismo registro'}],
    responseDemand:{version:2,product:'Una respuesta breve.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'}});
  const first=activity('act_a','Identificar qué muestra el registro de entrevistas sobre la espera.','FOUNDATION');
  const later=activity('act_b','Reconocer qué evidencia del registro permite describir la espera.','GUIDED');
  const issues=repeatedPlanLearningIssues({phasePlan:[{activities:[first]},{activities:[later]}]});
  assert.equal(issues.length,1,'los mismos hechos y la misma operación detectan repetición aun con palabras y banda distintas');
  const transfer={...later,activityId:'act_c',role:'TRANSFER',purpose:'Transferir el reconocimiento de señales a otro usuario con datos nuevos.',caseFactIds:['fact_new_user'],
    preparation:{...later.preparation,newLearning:'Aplicar el reconocimiento a un segundo usuario'}};
  assert.deepEqual(repeatedPlanLearningIssues({phasePlan:[{activities:[first]},{activities:[transfer]}]}),[],
    'un cambio de contexto con hechos nuevos cuenta como transferencia sustantiva, no como repetición');
});

test('el contrato de autoría V2 valida el registro canónico de hechos y sus referencias',()=>{
  const activity={activityId:'act_1',role:'FOUNDATION',purpose:'Reconocer una experiencia reportada por el usuario.',cognitiveOperation:'Identificar',
    evidenceUnits:[{id:'ev_1',description:'Identificación de un testimonio del caso.'}],criterionIds:['crit_evidence'],curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
    prerequisiteActivityIds:[],difficultyBand:'FOUNDATION',caseFactIds:['fact_1'],
    responseDemand:{version:2,product:'Una respuesta breve.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
    preparation:{assumedKnowledge:[],newLearning:'Reconocer un testimonio',support:'Lectura del caso',rationale:'El testimonio contiene una experiencia reportada.',contextActivityIds:[]}};
  const base={pedagogicalDesignVersion:2,caseLedgerVersion:1,caseFactLedger:[{id:'fact_1',statement:'Lucía dijo que tarda 12 minutos en decidir su ruta.',provenance:'USER_TESTIMONY',epistemicStatus:'TESTIMONY',introducedInPhase:1}],
    phasePlan:[{name:'Base',difficultyBand:'FOUNDATION',itemCount:1,activities:[activity]}]};
  const context={competencies:[],curriculum:{learningObjectives:[],concepts:[],curriculumCriteria:[]}};
  const valid=validateActivityPlan(base,[{id:'crit_evidence'}],{},context).issues;
  assert.ok(!valid.some(issue=>/registro canónico|caseFact/i.test(issue)),`hechos y referencias válidos: ${valid.join(' ')}`);
  const missing=validateActivityPlan({...base,caseFactLedger:undefined},[{id:'crit_evidence'}],{},context).issues;
  assert.ok(missing.some(issue=>/registro canónico de hechos/i.test(issue)));
  const unknown=validateActivityPlan({...base,phasePlan:[{...base.phasePlan[0],activities:[{...activity,caseFactIds:['fact_404']}]}]},[{id:'crit_evidence'}],{},context).issues;
  assert.ok(unknown.some(issue=>/fact_404/.test(issue)&&/registro canónico/.test(issue)));
  const futureFact={...base,caseFactLedger:[{...base.caseFactLedger[0],introducedInPhase:2}]};
  const premature=validateActivityPlan(futureFact,[{id:'crit_evidence'}],{},context).issues;
  assert.ok(premature.some(issue=>/fact_1/.test(issue)&&/antes de la fase 2/.test(issue)));
  const unassigned=validateActivityPlan({...base,phasePlan:[{...base.phasePlan[0],activities:[{...activity,caseFactIds:undefined}]}]},[{id:'crit_evidence'}],{},context).issues;
  assert.ok(unassigned.some(issue=>/declara caseFactIds/.test(issue)));
  const anchorWithoutLedger=validateActivityPlan({...base,caseFactLedger:[],caseAnchor:'Caso con datos'},[{id:'crit_evidence'}],{},context).issues;
  assert.ok(anchorWithoutLedger.some(issue=>/caseAnchor pero no registra/.test(issue)));
  const productUsesDemandEnum=validateActivityPlan({...base,phasePlan:[{...base.phasePlan[0],activities:[{...activity,responseDemand:{...activity.responseDemand,product:'NOT_REQUIRED'}}]}]},[{id:'crit_evidence'}],{},context).issues;
  assert.ok(productUsesDemandEnum.some(issue=>/product debe describir en lenguaje natural/.test(issue)));
});

test('justificar una selección previa conserva la justificación como producto sin recalificar la selección',()=>{
  const activity={activityId:'act_9',purpose:'Justificar la prioridad elegida.',cognitiveOperation:'Justificar',
    responseDemand:{version:2,product:'Una justificación breve de la prioridad elegida en la pregunta 5.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'}};
  const instruction='En la pregunta 1, el producto evaluado es la justificación de la prioridad, sin volver a calificar la selección ya hecha.';
  assert.deepEqual(validateExplicitExclusiveDemand({phasePlan:[{activities:[activity]}]},instruction),[],
    'el campo product describe el entregable; justification declara la dimensión y no se agrega PRODUCT para puntuar la selección previa');
  const withSelectionComponent={...activity,scoringComponents:[{id:'cmp_prior_selection',criterionId:'crit_1',label:'Selección anterior',demandRole:'PRODUCT',weightBps:5000,evidenceIds:['ev_old']}]};
  const issue=validateExplicitExclusiveDemand({phasePlan:[{activities:[withSelectionComponent]}]},instruction);
  assert.equal(issue.length,1);assert.match(issue[0],/no asignes un componente PRODUCT/);
  const invalidProduct={...activity,responseDemand:{...activity.responseDemand,product:'NOT_REQUIRED'}};
  assert.match(validateExplicitExclusiveDemand({phasePlan:[{activities:[invalidProduct]}]},instruction)[0],/producto textual/);
});

test('normaliza una única demanda puntuable sin conservar un mapa V4 de un solo componente',()=>{
  const loneJustification={activityId:'act_9',responseDemand:{version:2,product:'Una justificación breve de la decisión.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
    evidenceUnits:[{id:'ev_9',description:'Justificación'}],scoringComponents:[{id:'cmp_9',criterionId:'crit_9',label:'Justificación',demandRole:'JUSTIFICATION',weightBps:10000,evidenceIds:['ev_9']}]};
  const normalized=normalizeActivityPlanScoringEvidence({phasePlan:[{activities:[loneJustification]}]});
  assert.equal(normalized.phasePlan[0].activities[0].scoringComponents,undefined,'una justificación única se puntúa con rúbrica por ítem, no con componente V4 singular');
  assert.deepEqual(loneJustification.scoringComponents,[{id:'cmp_9',criterionId:'crit_9',label:'Justificación',demandRole:'JUSTIFICATION',weightBps:10000,evidenceIds:['ev_9']}],
    'la normalización trabaja sobre copia y no muta la respuesta original del proveedor');
  const multiple={...loneJustification,responseDemand:{...loneJustification.responseDemand,product:'Selección de una respuesta y justificación independiente.'},scoringComponents:[
    ...loneJustification.scoringComponents,{id:'cmp_product',criterionId:'crit_9',label:'Selección',demandRole:'PRODUCT',weightBps:5000,evidenceIds:['ev_product']}
  ]};
  assert.equal(normalizeActivityPlanScoringEvidence({phasePlan:[{activities:[multiple]}]}).phasePlan[0].activities[0].scoringComponents.length,2,
    'se conservan los componentes cuando producto y justificación son dos entregables calificables independientes');
});

test('una unidad curricular compartida puede enlazar logros planificados diferentes sin duplicar su ID',()=>{
  const activity={activityId:'act_shared_evidence',role:'PRACTICE',purpose:'Presentar un resultado y explicar una condición relacionada.',cognitiveOperation:'Resolver y explicar',
    evidenceUnits:[{id:'ev_shared',description:'Resultado y explicación expresados en la respuesta.'}],criterionIds:['crit_shared'],caseFactIds:[],curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
    prerequisiteActivityIds:[],difficultyBand:'GUIDED',responseDemand:{version:2,product:'Presentar el resultado y una explicación breve de la condición.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
    preparation:{assumedKnowledge:[],newLearning:'Relacionar el resultado con una condición.',support:'Lectura del enunciado.',rationale:'La relación se apoya en una definición ya trabajada.',contextActivityIds:[]},
    scoringComponents:[
      {id:'cmp_result',label:'Resultado',criterionId:'crit_shared',demandRole:'PRODUCT',weightBps:6000,evidenceIds:['ev_shared']},
      {id:'cmp_reason',label:'Explicación',criterionId:'crit_shared',demandRole:'JUSTIFICATION',weightBps:4000,evidenceIds:['ev_shared']}
    ]};
  const design={pedagogicalDesignVersion:2,phasePlan:[{name:'Práctica',difficultyBand:'GUIDED',itemCount:1,activities:[activity]}]};
  const validation=validateActivityPlan(design,[{id:'crit_shared'}],{}, {competencies:[],curriculum:{learningObjectives:[],concepts:[],curriculumCriteria:[]}});
  assert.deepEqual(validation.issues,[],validation.issues.join('\n'));
});

test('CT11 - Contexto curricular autorizado y generación selectiva compatible con borradores existentes', async () => {
  const originalDatabaseUrl = apiConfig.DATABASE_URL;
  const originalEnvironmentDatabaseUrl = process.env.DATABASE_URL;
  await closeDbPool();
  await withTestDb(async (pool,{schemaName,testUrl})=>{
  // Keep every module-level repository, including outbox and quota services,
  // inside this test's disposable schema. withTestDb drops it in its finally.
  const scopedDatabaseUrl=new URL(testUrl);
  scopedDatabaseUrl.searchParams.set('options',`-c search_path=${schemaName},public`);
  apiConfig.DATABASE_URL=scopedDatabaseUrl.href;
  // getDbPool() gives DATABASE_URL precedence in NODE_ENV=test, so scope both
  // config and the environment before any module-level service is exercised.
  process.env.DATABASE_URL=scopedDatabaseUrl.href;

  const tenantId = 'inst_andina';
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,'andina-test','Universidad Andina Test','andina-test.local','ACTIVE',$2,$2) ON CONFLICT(id) DO NOTHING`,[tenantId,Date.now()]);
  const teacherId = `usr_doc_ct11_${Date.now()}`;
  const otherTeacherId = `usr_doc_ajeno_ct11_${Date.now()}`;
  const subjectId = `sub_fis_ct11_${Date.now()}`;
  const unauthorizedSubjectId = `sub_quim_ct11_${Date.now()}`;
  const periodId = `per_ct11_${Date.now()}`;
  const sectionId = `sec_ct11_${Date.now()}`;
  const competencyId = `comp_ct11_${Date.now()}`;
  const objectiveId = `obj_ct11_${Date.now()}`;
  const conceptId = `cpt_ct11_${Date.now()}`;

  const actorTeacher = { tenantId, userId: teacherId, role: 'docente' };
  const actorOther = { tenantId, userId: otherTeacherId, role: 'docente' };
  const dispatchedAuthoringRequests=[];
  const patchedGateways=[];
  let failAfterNextDurableResponseReceipt=false;
  let c02RoundTripDraftId=null;
  const originalForTenant=AiRuntime.forTenant.bind(AiRuntime);

  try {
    // 1. Sembrar estructura académica autorizada en disposable DB
    await withTenant(pool, tenantId, async (client) => {
      const now = Date.now();
      // Docentes
      await client.query(
        `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
         VALUES ($1, $2, $3, 'Profesor Física CT11', 'docente', 'local', 'ACTIVE', $4),
                ($5, $2, $6, 'Profesor Ajeno CT11', 'docente', 'local', 'ACTIVE', $4)
         ON CONFLICT (id) DO NOTHING;`,
        [teacherId, tenantId, `${teacherId}@andina.edu`, now, otherTeacherId, `${otherTeacherId}@andina.edu`]
      );

      // Facultad
      await client.query(
        `INSERT INTO faculties (id, tenant_id, code, name)
         VALUES ('fac_ciencias', $1, 'CIEN', 'Facultad de Ciencias')
         ON CONFLICT (id) DO NOTHING;`,
        [tenantId]
      );

      // Periodo
      await client.query(
        `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
         VALUES ($1, $2, $5, TRUE, $3, $4)
         ON CONFLICT (id) DO NOTHING;`,
        [periodId, tenantId, now - 100000, now + 10000000, `2026-1 CT11 ${now}`]
      );

      // Materia autorizada (con tutor_config que incluye gradeLevel, knowledgeMode y tutorRules, y columna grade_level)
      await client.query(
        `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, tutor_config, grade_level)
         VALUES ($1, $2, 'fac_ciencias', $3, 'Física Mecánica CT11', 4, '{"knowledgeMode":"HYBRID","gradeLevel":"Semestre 2","tutorRules":[{"kind":"Regla Pedagógica","rule":"Exige siempre identificar el marco de referencia antes de operar."}]}', 'Semestre 2')
         ON CONFLICT (id) DO NOTHING;`,
        [subjectId, tenantId, `FIS_CT11_${now}`]
      );

      // Materia NO autorizada para este docente (sin class_section asignada a teacherId)
      await client.query(
        `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, tutor_config, grade_level)
         VALUES ($1, $2, 'fac_ciencias', $3, 'Química Orgánica CT11', 4, '{"knowledgeMode":"HYBRID","gradeLevel":"Semestre 2"}', 'Semestre 2')
         ON CONFLICT (id) DO NOTHING;`,
        [unauthorizedSubjectId, tenantId, `QUI_CT11_${now}`]
      );

      // Sección asignada a teacherId
      await client.query(
        `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
         VALUES ($1, $2, $3, 'G1', $4, '{"days":["Martes"]}', $5)
         ON CONFLICT (id) DO NOTHING;`,
        [sectionId, tenantId, subjectId, periodId, teacherId]
      );

      // Competencias, objetivos y conceptos
      await client.query(
        `INSERT INTO competencies (id, tenant_id, subject_id, name, description)
         VALUES ($1, $2, $3, 'Cinemática y Dinámica', 'Modelado newtoniano')
         ON CONFLICT (id) DO NOTHING;`,
        [competencyId, tenantId, subjectId]
      );
      await client.query(
        `INSERT INTO learning_objectives (id, tenant_id, subject_id, text)
         VALUES ($1, $2, $3, 'Modelar aceleración constante')
         ON CONFLICT (id) DO NOTHING;`,
        [objectiveId, tenantId, subjectId]
      );
      await client.query(
        `INSERT INTO concepts (id, tenant_id, subject_id, name, description)
         VALUES ($1, $2, $3, 'Aceleración', 'Derivada de la velocidad')
         ON CONFLICT (id) DO NOTHING;`,
        [conceptId, tenantId, subjectId]
      );
      await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id)
        VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,objectiveId,competencyId]);
      await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
        VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,competencyId,conceptId]);
    });

    // Configurar sólo en memoria un proveedor mock para el contrato selectivo.
    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 5000000,
      monthlyBudgetUsd: 500,
      tokensPerMinute: 5000000
    });
    const policyRepo = new PgAssessmentPolicyRepository(pool);
    if (!await policyRepo.latest(tenantId)) {
      await policyRepo.append(tenantId, teacherId, 0, {
        schemaVersion: 1, kind: 'QUESTION_HELP_V1', helpFactorsBps: [10000, 8000, 7000, 5000],
        helpPenaltyBasis: 'DELIVERED_COUNT', scaleMax: 5, decimals: 2, rounding: 'HALF_UP',
        allowAutomaticEvaluation: false, allowAutomaticPublication: false, minConfidence: 80,
        delegation: { helpFactors: true, helpPenaltyBasis: true, minFactorBps: 1, maxFactorBps: 9999, minConfidence: true }
      });
    }

    const contextService = new AuthoringContextService(pool);
    const draftService = new AuthoringDraftService(pool);
    const genService = new AuthoringGenerationService(pool);
    AiRuntime.forTenant=async (...args)=>{
      const runtime=await originalForTenant(...args);
      if(!patchedGateways.some(([gateway])=>gateway===runtime.gateway)){
        const originalDispatch=runtime.gateway.dispatch.bind(runtime.gateway);
        patchedGateways.push([runtime.gateway,originalDispatch]);
        runtime.gateway.dispatch=async (request,customHandler,onProviderResponse)=>{
          if(request.usageContext?.workflowType==='AUTHORING_GENERATION')dispatchedAuthoringRequests.push(request);
          if(failAfterNextDurableResponseReceipt&&request.usageContext?.workflowType==='AUTHORING_GENERATION'){
            failAfterNextDurableResponseReceipt=false;
            return originalDispatch(request,customHandler,async capture=>{
              await onProviderResponse?.(capture);
              throw Object.assign(new Error('Fallo inyectado después de guardar el recibo durable.'),{code:'FIXTURE_FAILURE_AFTER_RECEIPT'});
            });
          }
          return originalDispatch(request,customHandler,onProviderResponse);
        };
      }
      return runtime;
    };

    // =========================================================================
    // Paso 1: AuthoringContextService resuelve contexto autorizado y rechaza ajeno
    // =========================================================================
    const ctx = await contextService.resolveAuthorizedContext(actorTeacher, subjectId);
    assert.equal(ctx.subjectName, 'Física Mecánica CT11');
    assert.equal(ctx.gradeLevel, 'Semestre 2');
    assert.ok(ctx.competencies.length >= 1);
    assert.ok(ctx.tutorRules.length >= 1);

    // Materia ajena o no asignada DEBE ser rechazada con SUBJECT_NOT_AUTHORIZED
    await assert.rejects(
      contextService.resolveAuthorizedContext(actorTeacher, unauthorizedSubjectId),
      (err) => err.code === 'SUBJECT_NOT_AUTHORIZED' || err.status === 404
    );

    // =========================================================================
    // Paso 2: Crear borrador para generar candidatos
    // =========================================================================
    const initialConfig = {
      schemaVersion: 2,
      creationMode: 'AI',
      academicContext: {
        subjectId,
        gradeLevel: 'Semestre 2'
      },
      title: 'Taller Cinemática 1D',
      objective: 'Modelar trayectorias rectilíneas con aceleración constante',
      interactionPolicy: 'Conserva la política existente hasta aplicar una propuesta nueva.',
      phases: [
        {
          name: 'Fase 1: Deducción',
          items: [
            {
              id: 'it1',
              question: '¿Cuál es la aceleración si v(t) = 4t + 3?',
              expectedAnswerRegexes: ['4'],
              maxPoints: 10,
              hints: ['Deriva la función de velocidad respecto al tiempo.', 'La derivada de 4t es 4.', 'a = dv/dt = 4.'],
              explanation: 'a = dv/dt = 4',
              assessmentSpec: {
                version: 3,
                responseType: 'OPEN_TEXT',
                evidencePolicy: 'PARAPHRASE_ALLOWED',
                requirements: [{ id: 'r-derivation', criterionId: 'crit1', label: 'Derivada', description: 'Identifica la derivada de la función de velocidad.', kind: 'CONTENT', rules: [], behavior: {}, supportHints: [] }],
                rules: [],
                behavior: {},
                supportHints: [],
                supportPlan: { type: 'NONE', trigger: 'ON_REQUEST' }
              },
              curriculum: {
                competencyIds: [competencyId],
                learningObjectiveIds: [objectiveId],
                conceptIds: [conceptId],
                criterionIds: ['crit1']
              }
            }
          ]
        }
      ],
      rubricCriteria: [
        { id: 'crit1', name: 'Derivación', weight: 50, desc: 'Cálculo de derivadas' },
        { id: 'crit2', name: 'Justificación', weight: 50, desc: 'Concepto físico' }
      ],
      responsePolicy: { version:2,maxAttemptsPerItem:5,recommendHelpAfterAttempts:2,maxHelpDeliveries:2,
        afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'LATEST_ONLY' }
    };

    const publicationParams = {
      targetSectionIds: [sectionId],
      dueDate: Date.now() + 86400000,
      weight: 0,
      isGraded: false,
      evalMode: 'Híbrida'
    };

    const draft = await draftService.create(actorTeacher, {
      subjectId,
      title: initialConfig.title,
      config: initialConfig,
      publication: publicationParams
    });
    assert.equal(draft.revision, 1);
    assert.equal(draft.status, 'DRAFT');

    // Reanudación explícita: conserva el mismo ID y reusa checkpoints solo
    // mientras la revisión, currículo y proveedor aceptados siguen vigentes.
    const operationRepo=new PgAuthoringOperationRepository(pool);
    const legacyFullCandidate={objective:initialConfig.objective,phases:structuredClone(initialConfig.phases),rubricCriteria:structuredClone(initialConfig.rubricCriteria)};
    const makeCompletedFullOperation=(targetDraft)=>({id:`aop_${crypto.randomUUID()}`,tenantId,teacherId,draftId:targetDraft.id,
      baseRevision:targetDraft.revision,scope:'FULL',lockedFields:[],requestHash:crypto.randomUUID(),status:'COMPLETED',model:'fixture',
      promptTokens:0,completionTokens:0,cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'LOCAL',durationMs:0,repaired:false,
      candidate:structuredClone(legacyFullCandidate),diff:{},createdAt:Date.now(),updatedAt:Date.now()});

    // C02: the reviewed student-facing orientation and private reference survive
    // candidate application, database persistence, and reopening the draft.
    const roundTripConfig=structuredClone(initialConfig);
    roundTripConfig.title='Taller de orientación previa · prueba C02';
    roundTripConfig.pedagogicalDesignVersion=2;
    roundTripConfig.phases[0].items[0]={...roundTripConfig.phases[0].items[0],
      scenario:'Orientación previa: identifica primero las magnitudes dadas.\n\nCaso: un móvil cambia su velocidad durante un intervalo.',
      expectedSolution:'La aceleración corresponde a la derivada temporal de la velocidad.',
      activityPlan:{activityId:'act_c02_roundtrip',role:'FOUNDATION',purpose:'Reconocer la relación entre velocidad y aceleración.',
        cognitiveOperation:'Identificar',criterionIds:['crit1'],evidenceUnits:[{id:'ev_c02_roundtrip',description:'Identificación de la magnitud solicitada.'}],
        prerequisiteActivityIds:[],difficultyBand:'FOUNDATION',
        responseDemand:{version:2,product:'Identifica la magnitud solicitada.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
        preparation:{assumedKnowledge:['Lectura de una función de velocidad'],newLearning:'Relacionar velocidad y aceleración.',
          support:'Orientar a identificar primero las magnitudes dadas.',rationale:'Reconocer los datos prepara la identificación de la relación.',contextActivityIds:[]}}};
    const c02Draft=await draftService.create(actorTeacher,{subjectId,title:initialConfig.title,config:initialConfig,publication:publicationParams});
    c02RoundTripDraftId=c02Draft.id;
    const c02Operation={...makeCompletedFullOperation(c02Draft),candidate:{...structuredClone(roundTripConfig),title:roundTripConfig.title},
      requestHash:crypto.randomUUID()};
    await operationRepo.create(c02Operation);
    const c02Applied=await genService.applyCandidate(actorTeacher,c02Draft.id,c02Operation.id,c02Draft.revision);
    const c02Reopened=await draftService.get(actorTeacher,c02Draft.id);
    assert.equal(c02Applied.revision,c02Draft.revision+1);
    assert.equal(c02Reopened.config.phases[0].items[0].scenario,roundTripConfig.phases[0].items[0].scenario);
    assert.equal(c02Reopened.config.phases[0].items[0].activityPlan.preparation.support,
      roundTripConfig.phases[0].items[0].activityPlan.preparation.support);
    assert.equal(c02Reopened.config.phases[0].items[0].expectedSolution,
      roundTripConfig.phases[0].items[0].expectedSolution,'La referencia privada del docente permanece intacta en el borrador.');
    await withTenant(pool,tenantId,client=>client.query('DELETE FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,c02Draft.id]));
    c02RoundTripDraftId=null;
    const blankTitleDraft=await draftService.create(actorTeacher,{subjectId,title:'',config:{...structuredClone(initialConfig),title:''},publication:publicationParams});
    const blankTitleOperation=makeCompletedFullOperation(blankTitleDraft);
    await operationRepo.create(blankTitleOperation);
    await assert.rejects(genService.applyCandidate(actorTeacher,blankTitleDraft.id,blankTitleOperation.id,blankTitleDraft.revision),
      error=>error.code==='FULL_TITLE_REQUIRED'&&error.status===422,
      'una operación FULL antigua sin título no puede aplicarse sobre un borrador que tampoco lo tiene');
    assert.equal((await draftService.get(actorTeacher,blankTitleDraft.id)).revision,blankTitleDraft.revision,
      'el rechazo conserva el contenido y la revisión del borrador');

    const titledFallbackDraft=await draftService.create(actorTeacher,{subjectId,title:'Título vigente del docente',
      config:{...structuredClone(initialConfig),title:'Título vigente del docente'},publication:publicationParams});
    const titledFallbackOperation=makeCompletedFullOperation(titledFallbackDraft);
    await operationRepo.create(titledFallbackOperation);
    const appliedWithExistingTitle=await genService.applyCandidate(actorTeacher,titledFallbackDraft.id,titledFallbackOperation.id,titledFallbackDraft.revision);
    assert.equal(appliedWithExistingTitle.title,'Título vigente del docente',
      'un FULL heredado sin título conserva explícitamente el título vigente del borrador');

    const queuedForResume=await genService.generate(actorTeacher,draft.id,{scope:'HINTS',instruction:'Prueba aislada de reanudación',
      expectedRevision:draft.revision,idempotencyKey:`ct11-resume-${Date.now()}`,deferExecution:true});
    assert.equal(queuedForResume.status,'PENDING');
    const queuedForResumeSnapshot=await operationRepo.getRequestSnapshot(tenantId,queuedForResume.id);
    await operationRepo.recordCheckpoint(tenantId,queuedForResume.id,{stage_DESIGN_workshop:{stage:'DESIGN',unit:'workshop',
      output:{phasePlan:[{name:'checkpoint guardado'}]},finishReason:'stop',promptHash:'a'.repeat(64),
      provider:queuedForResumeSnapshot.effectiveProvider,model:queuedForResumeSnapshot.effectiveModel}});
    assert.equal(await operationRepo.recordActiveCheckpoint(tenantId,queuedForResume.id,{reviewRepairBudget:{version:1,used:1,limit:2}}),true,
      'el contador de reparación se puede persistir solo mientras la operación sigue activa');
    const failedForResume={...queuedForResume,status:'FAILED',stage:'DESIGN',errorMessage:'Fallo controlado de la prueba',
      progress:{stage:'DESIGN',recoverable:true,resumeAvailable:true,artifactState:'NO_COMPLETE_CANDIDATE'}};
    assert.equal(await operationRepo.updateIfPending(failedForResume),true);
    const resumed=await genService.resumeFailedOperation(actorTeacher,draft.id,queuedForResume.id,draft.revision);
    assert.equal(resumed.status,'PENDING');
    assert.equal(resumed.id,queuedForResume.id,'reanudar conserva la identidad y la idempotencia de la operación original');
    const duplicateResume=await genService.resumeFailedOperation(actorTeacher,draft.id,queuedForResume.id,draft.revision);
    assert.equal(duplicateResume.id,queuedForResume.id,'una segunda solicitud no crea otro trabajo');
    assert.equal(duplicateResume.status,'PENDING');
    const resumeOutboxCount=await withTenant(pool,tenantId,async client=>(await client.query(
      `SELECT count(*)::int AS count FROM outbox_events WHERE tenant_id=$1 AND event_type='authoring_generation' AND payload->>'operationId'=$2`,
      [tenantId,queuedForResume.id])).rows[0].count);
    assert.equal(resumeOutboxCount,2,'se conserva el evento original y se añade una sola entrega para reanudar');
    await genService.cancelOperation(actorTeacher,queuedForResume.id);
    assert.equal(await operationRepo.recordActiveCheckpoint(tenantId,queuedForResume.id,{lateUnit:{itemId:'q5'}}),false,
      'la pérdida del claim/cancelación impide persistir una unidad recuperable tardía');

    const queuedForReviewRetry=await genService.generate(actorTeacher,draft.id,{scope:'HINTS',instruction:'Reintenta solo el informe de revisión inválido',
      expectedRevision:draft.revision,idempotencyKey:`ct11-review-retry-${Date.now()}`,deferExecution:true});
    const badReviewKey='stage_COHERENCE_REVIEW_phase_1_item_2';
    await operationRepo.recordCheckpoint(tenantId,queuedForReviewRetry.id,{
      stage_QUESTION_ITEM_phase_1_item_1:{stage:'QUESTION_ITEM',output:{item:{question:'Pregunta conservada'}},finishReason:'stop',promptHash:'b'.repeat(64),provider:'mock',model:queuedForReviewRetry.model},
      stage_ITEM_ASSESSMENT_phase_1_item_1:{stage:'ITEM_ASSESSMENT',output:{spec:{version:1}},finishReason:'stop',promptHash:'c'.repeat(64),provider:'mock',model:queuedForReviewRetry.model},
      [badReviewKey]:{stage:'COHERENCE_REVIEW',unit:'phase_1_item_2',output:{review:{status:'NEEDS_REVIEW',issues:[{quote:'cita inválida'}]}},finishReason:'stop',promptHash:'d'.repeat(64),provider:'mock',model:queuedForReviewRetry.model}
    });
    const failedReviewRetry={...queuedForReviewRetry,status:'FAILED',stage:'COHERENCE_REVIEW',errorMessage:'Informe de revisión inválido',
      progress:{stage:'COHERENCE_REVIEW',reviewDisposition:'INVALID_REVIEW_REPORT',retryReviewAvailable:true,unit:'phase_1_item_2',phaseIndex:0,itemIndex:1,
        recoverable:true,resumeAvailable:true,artifactState:'NO_COMPLETE_CANDIDATE'}};
    assert.equal(await operationRepo.updateIfPending(failedReviewRetry),true);
    const resumedReview=await genService.resumeFailedOperation(actorTeacher,draft.id,queuedForReviewRetry.id,draft.revision);
    assert.equal(resumedReview.status,'PENDING');
    const reviewRetryCheckpoints=await operationRepo.getCheckpoints(tenantId,queuedForReviewRetry.id);
    assert.equal(Object.hasOwn(reviewRetryCheckpoints,badReviewKey),false,'el informe del revisor inválido se invalida para solicitar una nueva revisión');
    assert.ok(reviewRetryCheckpoints.stage_QUESTION_ITEM_phase_1_item_1,'la pregunta redactada se reutiliza');
    assert.ok(reviewRetryCheckpoints.stage_ITEM_ASSESSMENT_phase_1_item_1,'la evaluación de la pregunta se reutiliza');
    await genService.cancelOperation(actorTeacher,queuedForReviewRetry.id);

    // P12-05a: the worker may fail after the provider response has been durably
    // received but before a stage_* output checkpoint exists. Resume must reuse
    // that exact response and must not dispatch the same request twice.
    const requestCountBeforeReceiptRecovery=dispatchedAuthoringRequests.length;
    const queuedReceiptRecovery=await genService.generate(actorTeacher,draft.id,{scope:'HINTS',instruction:'Reanuda desde el recibo durable sin duplicar el despacho',
      idempotencyKey:`p12-receipt-recovery-${Date.now()}`,deferExecution:true});
    failAfterNextDurableResponseReceipt=true;
    const interruptedAfterReceipt=await genService.runQueuedOperation(tenantId,queuedReceiptRecovery.id);
    assert.equal(interruptedAfterReceipt.status,'FAILED');
    assert.equal(interruptedAfterReceipt.progress.resumeAvailable,true,'el recibo durable habilita reanudar sin un stage_* previo');
    const receiptOnlyCheckpoints=await operationRepo.getCheckpoints(tenantId,interruptedAfterReceipt.id);
    const responseReceiptKeys=Object.keys(receiptOnlyCheckpoints).filter(key=>key.startsWith('responseReceipt_'));
    assert.equal(responseReceiptKeys.length,1);
    assert.equal(Object.keys(receiptOnlyCheckpoints).some(key=>key.startsWith('stage_')),false,
      'la prueba reproduce la ventana antes del checkpoint de etapa');
    const firstInterruptedRequest=dispatchedAuthoringRequests[requestCountBeforeReceiptRecovery];
    const requeuedReceiptOnly=await genService.resumeFailedOperation(actorTeacher,draft.id,interruptedAfterReceipt.id,draft.revision);
    assert.equal(requeuedReceiptOnly.status,'PENDING');
    const recoveredAfterReceipt=await genService.runQueuedOperation(tenantId,interruptedAfterReceipt.id);
    assert.equal(recoveredAfterReceipt?.status,'COMPLETED','el worker recupera la respuesta recibida y termina la propuesta');
    assert.equal(dispatchedAuthoringRequests.filter(request=>request.requestId===firstInterruptedRequest.requestId).length,1,
      'el requestId de la respuesta guardada no se vuelve a despachar');

    // =========================================================================
    // Paso 3: La propuesta completa ahora requiere proveedor real en sus etapas y
    // requisitos por pregunta. Esta prueba de contrato usa el mock sólo para HINTS.
    // =========================================================================
    const op1 = await genService.generate(actorTeacher, draft.id, {
      scope: 'HINTS',
      instruction: 'Regenera únicamente las pistas graduales del taller'
    });

    assert.ok(dispatchedAuthoringRequests.length>0,'Las etapas de generación deben usar el despacho central de Daniela.');
    assert.ok(dispatchedAuthoringRequests.every(request=>request.constraints.maxAttempts===1),
      'Generación y evaluación de ítems AUTHORING_GENERATION deben reservar una sola ejecución por llamada.');

    assert.equal(op1.status, 'COMPLETED');
    assert.ok(op1.candidate);
    assert.equal(op1.baseRevision, 1);
    assert.ok(op1.candidate.title);
    assert.ok(op1.candidate.rubricCriteria);
    assert.equal(op1.candidate.responsePolicy.maxAttemptsPerItem,5,'La generación de pistas conserva los intentos configurados.');
    assert.equal(op1.candidate.responsePolicy.maxHelpDeliveries,2,'La generación de pistas conserva también el límite de ayudas.');
    assert.equal(op1.candidate.responsePolicy.evidenceMode,'LATEST_ONLY','La generación de pistas conserva el modo de evidencia.');

    // Replay / Idempotencia: una solicitud idéntica devuelve el candidato en caché sin llamar al LLM
    const op2 = await genService.generate(actorTeacher, draft.id, {
      scope: 'HINTS',
      instruction: 'Regenera únicamente las pistas graduales del taller'
    });
    assert.equal(op2.id, op1.id);
    assert.equal(op2.cached, true);

    // =========================================================================
    // Paso 4: Generación selectiva HINTS preserva preguntas y rúbrica
    // =========================================================================
    const opHints = await genService.generate(actorTeacher, draft.id, {
      scope: 'HINTS',
      instruction: 'Regenera únicamente las 3 pistas graduales del taller'
    });
    assert.equal(opHints.status, 'COMPLETED');
    assert.equal(opHints.candidate.phases[0].items[0].question, initialConfig.phases[0].items[0].question);
    assert.deepEqual(opHints.candidate.rubricCriteria, initialConfig.rubricCriteria);
    assert.equal(opHints.candidate.phases[0].items[0].hints.length, 3);
    assert.equal(opHints.candidate.responsePolicy.maxAttemptsPerItem,5,'La generación de pistas no restablece la política del borrador.');

    // =========================================================================
    // Paso 5: Seguridad de titularidad en operaciones
    // =========================================================================
    // Docente ajeno NO puede consultar ni aplicar la operación de otro docente
    await assert.rejects(
      genService.getOperation(actorOther, op1.id),
      (err) => err.status === 404
    );

    await assert.rejects(
      genService.applyCandidate(actorOther, draft.id, op1.id, 1),
      (err) => err.status === 404
    );

    // =========================================================================
    // Paso 6: Concurrencia optimista al aplicar candidato
    // =========================================================================
    // Si el borrador avanzó de versión (ej. esperado 2 pero el candidato fue generado en 1), debe rechazar con 409
    await assert.rejects(
      genService.applyCandidate(actorTeacher, draft.id, op1.id, 2),
      (err) => err.status === 409 && err.code === 'DRAFT_REVISION_CONFLICT'
    );

    // =========================================================================
    // Paso 7: Aplicar un candidato sin perder política ni especificación existente
    // =========================================================================
    const opForApply = await genService.generate(actorTeacher, draft.id, {
      scope: 'HINTS',
      instruction: 'Regenerar pistas manteniendo los requisitos de evaluación'
    });
    assert.equal(opForApply.baseRevision, draft.revision);
    const beforeApplyProjection=await genService.getOperation(actorTeacher,opForApply.id);
    assert.equal(beforeApplyProjection.applicationReceipt,undefined,'Una operación pendiente de aplicar no presenta recibo de aplicación.');

    const appliedDraft = await genService.applyCandidate(actorTeacher, draft.id, opForApply.id, draft.revision);
    assert.equal(appliedDraft.status, 'DRAFT');
    assert.equal(appliedDraft.contentHash, null, 'El content_hash debe resetearse');
    assert.equal(appliedDraft.revision, draft.revision + 1, 'Debe incrementar la revisión');
    const appliedProjection=await genService.getOperation(actorTeacher,opForApply.id);
    assert.deepEqual(appliedProjection.applicationReceipt,{
      operationId:opForApply.id,draftId:draft.id,baseRevision:draft.revision,requestHash:opForApply.requestHash,
      appliedRevision:appliedDraft.revision,appliedAt:appliedProjection.applicationReceipt?.appliedAt
    });
    assert.ok(Number.isFinite(appliedProjection.applicationReceipt.appliedAt),'El recibo incluye la hora persistida de aplicación.');
    assert.deepEqual(appliedDraft.config.responsePolicy, initialConfig.responsePolicy);
    assert.equal(appliedDraft.config.phases[0].items[0].assessmentSpec.requirements[0].id, 'r-derivation');

    const legacyAliasOperation={...opForApply,id:crypto.randomUUID(),scope:'FULL',baseRevision:appliedDraft.revision,
      candidate:{interaction:'Política generada por Daniela',phases:appliedDraft.config.phases,rubricCriteria:appliedDraft.config.rubricCriteria},
      lockedFields:[],createdAt:Date.now(),updatedAt:Date.now()};
    await genService.opRepo.create(legacyAliasOperation);
    const aliasApplied=await genService.applyCandidate(actorTeacher,draft.id,legacyAliasOperation.id,appliedDraft.revision);
    assert.equal(aliasApplied.config.interactionPolicy,'Política generada por Daniela','Un alias del candidato debe actualizar el campo canónico del taller.');
    assert.equal(aliasApplied.config.interaction,undefined,'La forma guardada debe quedar canónica.');
    assert.equal(aliasApplied.revision,appliedDraft.revision+1);
    assert.deepEqual(aliasApplied.config.responsePolicy,initialConfig.responsePolicy);
    const aliasRetry=await genService.applyCandidate(actorTeacher,draft.id,legacyAliasOperation.id,appliedDraft.revision);
    assert.equal(aliasRetry.revision,aliasApplied.revision,'Reintentar una aplicación confirmada no duplica la revisión.');
    assert.equal(aliasRetry.config.interactionPolicy,'Política generada por Daniela');
    const aliasReceipt= (await genService.getOperation(actorTeacher,legacyAliasOperation.id)).applicationReceipt;
    assert.equal(aliasReceipt.appliedRevision,aliasApplied.revision,'La lectura recupera la revisión de aplicación original tras un reintento idempotente.');
    assert.equal(aliasReceipt.appliedAt,Number((await withTenant(pool,tenantId,client=>client.query(
      'SELECT applied_at FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,legacyAliasOperation.id]))).rows[0].applied_at));

    // A stored FULL proposal created before item IDs were included in the welcome
    // hash keeps its original LLM text when draft persistence assigns those IDs.
    const noIdPhases=structuredClone(aliasApplied.config.phases);
    for(const phase of noIdPhases)for(const item of phase.items)delete item.id;
    const welcomePolicySnapshot=await withTenant(pool,tenantId,client=>PgAssessmentPolicyRepository.latest(client,tenantId));
    const welcomeEffectivePolicy=resolveAssessmentPolicy(welcomePolicySnapshot,aliasApplied.config.assessmentPolicyOverride).policy;
    const welcomeSourceConfig={...structuredClone(aliasApplied.config),phases:noIdPhases};
    delete welcomeSourceConfig.pedagogicalWelcome;
    const storedWelcome={schemaVersion:2,sourceHash:pedagogicalWelcomeSourceHash(aliasApplied.title,welcomeSourceConfig,welcomeEffectivePolicy),
      text:'Bienvenida generada y guardada por el proveedor; no regenerar.',publicRules:{}};
    const welcomeOperation={...legacyAliasOperation,id:crypto.randomUUID(),scope:'FULL',baseRevision:aliasApplied.revision,
      candidate:{title:aliasApplied.title,phases:noIdPhases,rubricCriteria:aliasApplied.config.rubricCriteria,
        pedagogicalWelcome:storedWelcome},lockedFields:[],createdAt:Date.now(),updatedAt:Date.now()};
    await genService.opRepo.create(welcomeOperation);
    const welcomeApplied=await genService.applyCandidate(actorTeacher,draft.id,welcomeOperation.id,aliasApplied.revision);
    assert.equal(welcomeApplied.config.pedagogicalWelcome?.text,storedWelcome.text,'La bienvenida almacenada se conserva al normalizar IDs de preguntas.');
    assert.equal(welcomeApplied.config.pedagogicalWelcome?.sourceHash,
      pedagogicalWelcomeSourceHash(welcomeApplied.title,welcomeApplied.config,welcomeEffectivePolicy),'La huella guardada corresponde al contenido persistido.');

    // Emulate a legacy successful apply whose persistence dropped the welcome,
    // then retry the same operation and verify a safe, idempotent recovery.
    // Update the isolated test row directly: the current PATCH contract merges
    // omitted config fields, so a normal update must preserve the welcome.
    await withTenant(pool,tenantId,client=>client.query(
      `UPDATE workshop_drafts SET config=config-'pedagogicalWelcome' WHERE tenant_id=$1 AND id=$2`,[tenantId,draft.id]));
    const legacyLostWelcome=await draftService.get(actorTeacher,draft.id);
    const recoverySourceConfig={...structuredClone(legacyLostWelcome.config),phases:noIdPhases};
    delete recoverySourceConfig.pedagogicalWelcome;
    const recoveryArtifact={...storedWelcome,sourceHash:pedagogicalWelcomeSourceHash(legacyLostWelcome.title,recoverySourceConfig,welcomeEffectivePolicy)};
    const recoveryOperation={...welcomeOperation,id:crypto.randomUUID(),baseRevision:legacyLostWelcome.revision,
      candidate:{title:legacyLostWelcome.title,phases:noIdPhases,rubricCriteria:legacyLostWelcome.config.rubricCriteria,
        pedagogicalWelcome:recoveryArtifact},createdAt:Date.now(),updatedAt:Date.now()};
    await genService.opRepo.create(recoveryOperation);
    await withTenant(pool,tenantId,client=>client.query(`UPDATE authoring_operations SET applied_revision=$3,applied_at=$4 WHERE tenant_id=$1 AND id=$2`,
      [tenantId,recoveryOperation.id,legacyLostWelcome.revision,Date.now()]));
    const recoveredWelcome=await genService.applyCandidate(actorTeacher,draft.id,recoveryOperation.id,legacyLostWelcome.revision);
    assert.equal(recoveredWelcome.config.pedagogicalWelcome?.text,storedWelcome.text,'El reintento recupera el artefacto perdido sin LLM.');
    assert.equal(recoveredWelcome.revision,legacyLostWelcome.revision+1,'La recuperación segura crea una revisión explícita.');
    const recoveredRetry=await genService.applyCandidate(actorTeacher,draft.id,recoveryOperation.id,recoveredWelcome.revision);
    assert.equal(recoveredRetry.revision,recoveredWelcome.revision,'La recuperación repetida no vuelve a escribir el borrador.');

    const selectedOperation={...legacyAliasOperation,id:crypto.randomUUID(),baseRevision:recoveredRetry.revision,
      candidate:{title:'No sustituir el título docente',interaction:'Interacción revisada por el docente',
        phases:[{name:'No sustituir las fases',items:[]}]},createdAt:Date.now(),updatedAt:Date.now()};
    await genService.opRepo.create(selectedOperation);
    await assert.rejects(genService.applyCandidate(actorTeacher,draft.id,selectedOperation.id,recoveredRetry.revision,false,['campoAjeno']),
      error=>error.code==='AUTHORING_CANDIDATE_SELECTION_INVALID');
    const selectedApplied=await genService.applyCandidate(actorTeacher,draft.id,selectedOperation.id,recoveredRetry.revision,false,['interaction']);
    assert.equal(selectedApplied.title,recoveredRetry.title,'La selección parcial conserva el título escrito por el docente.');
    assert.deepEqual(selectedApplied.config.phases,recoveredRetry.config.phases,'La selección parcial conserva las fases ajenas.');
    assert.equal(selectedApplied.config.interactionPolicy,'Interacción revisada por el docente');
    const selectedRetry=await genService.applyCandidate(actorTeacher,draft.id,selectedOperation.id,recoveredRetry.revision,false,['interaction']);
    assert.equal(selectedRetry.revision,selectedApplied.revision,'El reintento con la misma selección es idempotente.');
    await assert.rejects(genService.applyCandidate(actorTeacher,draft.id,selectedOperation.id,recoveredRetry.revision,false,['title']),
      error=>error.code==='AUTHORING_CANDIDATE_SELECTION_CONFLICT','Un reintento no cambia silenciosamente la selección aplicada.');

    const priorPhases=structuredClone(selectedApplied.config.phases);
    const questionTemplate=structuredClone(priorPhases[0].items[0]);
    const newQuestion=(id,question)=>({...structuredClone(questionTemplate),id,question,
      ...(questionTemplate.activityPlan?{activityPlan:{...questionTemplate.activityPlan,activityId:`act_${id}`}}:{})});
    const selectedQuestionsOperation={...selectedOperation,id:crypto.randomUUID(),baseRevision:selectedApplied.revision,
      candidate:{phases:[{name:'Preguntas nuevas para elegir',items:[
        newQuestion('r5_added_a','Explica el primer caso con evidencia observable.'),
        newQuestion('r5_added_b','Compara el segundo caso con el primero y justifica.')
      ]}]},createdAt:Date.now(),updatedAt:Date.now()};
    await genService.opRepo.create(selectedQuestionsOperation);
    await assert.rejects(genService.applyCandidate(actorTeacher,draft.id,selectedQuestionsOperation.id,selectedApplied.revision,false,['phases'],['id-ajeno']),
      error=>error.code==='AUTHORING_CANDIDATE_QUESTION_SELECTION_INVALID');
    const selectedQuestionApplied=await genService.applyCandidate(actorTeacher,draft.id,selectedQuestionsOperation.id,selectedApplied.revision,false,['phases'],['r5_added_b']);
    assert.deepEqual(selectedQuestionApplied.config.phases.slice(0,priorPhases.length),priorPhases,'Las fases escritas previamente no se reemplazan.');
    assert.deepEqual(selectedQuestionApplied.config.phases.at(-1).items.map(item=>item.id),['r5_added_b']);
    const selectedQuestionRetry=await genService.applyCandidate(actorTeacher,draft.id,selectedQuestionsOperation.id,selectedApplied.revision,false,['phases'],['r5_added_b']);
    assert.equal(selectedQuestionRetry.revision,selectedQuestionApplied.revision,'Reintentar la selección de pregunta no añade copias.');
    await assert.rejects(genService.applyCandidate(actorTeacher,draft.id,selectedQuestionsOperation.id,selectedApplied.revision,false,['phases'],['r5_added_a']),
      error=>error.code==='AUTHORING_CANDIDATE_SELECTION_CONFLICT');

    // =========================================================================
    // Paso 8: Cuota agotada falla inmediatamente sin llamar al proveedor (0 llamadas)
    // =========================================================================
    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 10,
      monthlyBudgetUsd: 1
    });

    await assert.rejects(
      genService.generate(actorTeacher, draft.id, {
        scope: 'FULL',
        instruction: 'Generar con cuota agotada'
      }),
      (err) => err.code === 'QUOTA_EXCEEDED' || err.name === 'QuotaExceededError'
    );

    // Restaurar cuota amplia para inst_andina
    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 5000000,
      monthlyBudgetUsd: 500,
      tokensPerMinute: 5000000
    });

    // =========================================================================
    // Paso 9: Cancelar operación
    // =========================================================================
    const cancelRes = await genService.cancelOperation(actorTeacher, op1.id);
    assert.equal(cancelRes.success, true);
  } catch (err) {
    console.error('TEST ERROR TRACE:', err);
    throw err;
  } finally {
    AiRuntime.forTenant=originalForTenant;
    for(const [gateway,originalDispatch] of patchedGateways)gateway.dispatch=originalDispatch;
    AiRuntime.clearCache();
    if(c02RoundTripDraftId)await withTenant(pool,tenantId,client=>client.query('DELETE FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,c02RoundTripDraftId]));
    await closeDbPool();
    apiConfig.DATABASE_URL = originalDatabaseUrl;
    if(originalEnvironmentDatabaseUrl===undefined)delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL=originalEnvironmentDatabaseUrl;
  }
  });
});
