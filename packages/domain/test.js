import assert from 'node:assert';
import {
  Tenant,
  User,
  AcademicPeriod,
  Subject,
  ClassSection,
  Enrollment,
  Competency,
  Workshop,
  WorkshopAssignment,
  LearningProfile,
  AccessGuard,
  AuditLogger,
  InMemoryAuditRepository,
  TenantIsolationError,
  AuthorizationError,
  ValidationError,
  normalizeDraftContent,
  normalizeWorkshopConfig,
  normalizeWorkshopConfigPatch,
  mergeWorkshopConfigPatch,
  diagnoseWorkshopAuthoring,
  pedagogicalContentHash,
  canPlatform
} from './dist/index.js';

console.log('[domain:compiled] Verificando clases de dominio compiladas (Slice 1, Slice 2, Slice 3 y Slice 7)...');

const platformPrincipal={id:'platform-1',role:'platform_admin',status:'ACTIVE'};
for (const permission of ['platform:tenant-ai:read','platform:tenant-ai:write','platform:tenant-ai:test',
  'platform:tenant-auth:read','platform:tenant-auth:write']) {
  assert.strictEqual(canPlatform(platformPrincipal,permission),true,`Permiso global previsto: ${permission}`);
}
assert.strictEqual(canPlatform(platformPrincipal,'ai_config:write'),false,'los permisos institucionales no se elevan al plano global');
assert.strictEqual(canPlatform({...platformPrincipal,status:'LOCKED'},'platform:tenant-ai:write'),false,'una identidad bloqueada no conserva permisos');

// A canonical base value and a newer legacy alias are two sources in a patch,
// not an internal alias conflict. Conflicting names inside one source stay invalid.
const aliasBase={interactionPolicy:'Política previa',feedbackPolicy:'Retroalimentación previa',schemaVersion:2};
const aliasCandidate={interaction:'Política propuesta',feedback:'Retroalimentación propuesta',phases:[{name:'Fase',items:[{q:'Pregunta',expect:['respuesta'],explain:'Explicación'}]}]};
const mergedAliasCandidate=mergeWorkshopConfigPatch(aliasBase,aliasCandidate,{scope:'FULL'});
assert.equal(mergedAliasCandidate.interactionPolicy,'Política propuesta');
assert.equal(mergedAliasCandidate.feedbackPolicy,'Retroalimentación propuesta');
assert.equal(mergedAliasCandidate.phases[0].items[0].question,'Pregunta');
assert.deepEqual(mergedAliasCandidate.phases[0].items[0].expectedAnswerRegexes,['respuesta']);
assert.equal(aliasCandidate.phases[0].items[0].q,'Pregunta','El candidato histórico original no se muta.');

// Review receipts survive representational normalization, but not a real support change.
const supportBeforeSave={objective:'Analizar el caso',phases:[{name:'Fase 1',learningGoal:'Identificar',difficultyBand:'LOW',supportPlan:'',items:[]}]};
const supportAfterSave=normalizeWorkshopConfig(supportBeforeSave);
assert.equal(pedagogicalContentHash(supportBeforeSave),pedagogicalContentHash(supportAfterSave),
  'Un apoyo vacío no debe invalidar una revisión al normalizar el borrador.');
assert.notEqual(pedagogicalContentHash(supportBeforeSave),pedagogicalContentHash({...supportAfterSave,phases:[{...supportAfterSave.phases[0],supportPlan:{type:'TEXT',content:'Nuevo apoyo'}}]}),
  'Un apoyo pedagógico real sí debe invalidar la revisión anterior.');

// FULL proposals preserve the typed case ledger; narrower scopes and locks remain authoritative.
const currentLedger=[{id:'fact_old',text:'Dato anterior',kind:'OBSERVATION'}];
const proposedLedger=[{id:'fact_new',text:'Dato propuesto',kind:'OBSERVATION'}];
const fullLedger=mergeWorkshopConfigPatch({caseFactLedger:currentLedger,caseLedgerVersion:1,phases:[]},
  {caseFactLedger:proposedLedger,caseLedgerVersion:1,phases:[]},{scope:'FULL'});
assert.deepEqual(fullLedger.caseFactLedger,proposedLedger);
assert.equal(fullLedger.caseLedgerVersion,1);
const lockedLedger=mergeWorkshopConfigPatch({caseFactLedger:currentLedger,caseLedgerVersion:1,phases:[]},
  {caseFactLedger:proposedLedger,caseLedgerVersion:1,phases:[]},{scope:'FULL',lockedFields:['caseFactLedger','caseLedgerVersion']});
assert.deepEqual(lockedLedger.caseFactLedger,currentLedger);
assert.deepEqual(mergeWorkshopConfigPatch({caseFactLedger:currentLedger,caseLedgerVersion:1,phases:[]},
  {caseFactLedger:proposedLedger,caseLedgerVersion:1,phases:[{name:'Nueva',items:[]}]},{scope:'PHASES'}).caseFactLedger,currentLedger,
  'PHASES no puede reemplazar el ledger del caso.');

const observableObjective='Que el estudiante formule un reto reformulado que identifique al usuario, evidencie información y distinga la causa raíz de los síntomas.';
const objectiveWorkshop={objective:observableObjective,knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],rubricCriteria:[
  {id:'crit1',name:'Usuario y evidencia',weight:40},{id:'crit2',name:'Causa raíz',weight:35},{id:'crit3',name:'Reto',weight:25}
],phases:[{items:[
  {id:'q1',question:'¿Quién es el usuario?',curriculum:{criterionIds:['crit1']},assessmentSpec:{supportPlan:{type:'NONE'}}},
  {id:'q2',question:'¿Cuál es la evidencia?',curriculum:{criterionIds:['crit1','crit2']},assessmentSpec:{supportPlan:{type:'NONE'}}},
  {id:'q3',question:'¿Cuál es el reto?',curriculum:{criterionIds:['crit2','crit3']},assessmentSpec:{supportPlan:{type:'NONE'}}}
]}]};
const objectiveDiagnostics=diagnoseWorkshopAuthoring(objectiveWorkshop,'Taller de innovación');
assert.ok(!objectiveDiagnostics.findings.some(issue=>issue.code.startsWith('OBJECTIVE_')),'Las conjugaciones no producen un falso positivo de objetivo.');
assert.ok(!objectiveDiagnostics.pending.includes('Fuentes autorizadas'),'AI_ONLY no requiere fuentes documentales.');
assert.ok(!objectiveDiagnostics.pending.some(label=>label.toLowerCase().includes('apoyos')),'La decisión NONE por pregunta completa la configuración de apoyos.');
const strictDiagnostics=diagnoseWorkshopAuthoring({...objectiveWorkshop,knowledgeMode:'STRICT_DOCS'});
assert.ok(strictDiagnostics.findings.some(issue=>issue.code==='KNOWLEDGE_SOURCE_REQUIRED'&&issue.severity==='ERROR'));
const undecidedDiagnostics=diagnoseWorkshopAuthoring({...objectiveWorkshop,phases:[{items:[{id:'q1',question:'Pregunta sin decisión'}]}]});
assert.ok(undecidedDiagnostics.pending.some(label=>label.toLowerCase().includes('apoyos')),'El apoyo heredado sin decisión sigue pendiente.');
assert.ok(undecidedDiagnostics.findings.some(issue=>issue.code==='RUBRIC_CRITERION_UNCOVERED'));
const allAliasPatch={prereq:'Previos',adapt:'Adaptación',lang:'es',compIds:['c1'],evidences:'Evidencia',recheck:'Transferencia',achievement:'Criterio',
  phases:[{items:[{q:'Pregunta',expect:['sí'],explain:'Por qué',sampleAnswer:'Muestra',comp:'c1'}]}]};
const normalizedAllAliases=normalizeWorkshopConfigPatch(allAliasPatch);
const allAliasMerged=mergeWorkshopConfigPatch({},allAliasPatch,{scope:'FULL'});
for(const [alias,canonical] of Object.entries({prereq:'prerequisites',adapt:'adaptationPolicy',lang:'language',compIds:'competencyIds',
  evidences:'evidencesToCollect',recheck:'recheckExercise',achievement:'achievementCriterion'})){
 assert.ok(Object.hasOwn(normalizedAllAliases,canonical),`${alias} se normaliza a ${canonical}`);
 assert.equal(Object.hasOwn(normalizedAllAliases,alias),false,`${alias} no se persiste`);
}
assert.equal(allAliasMerged.prerequisites,'Previos');
assert.equal(allAliasMerged.adaptationPolicy,'Adaptación');
assert.equal(allAliasMerged.language,undefined,'El alcance no permite que el LLM cambie el idioma del taller.');
assert.equal(allAliasMerged.competencyIds,undefined,'El alcance no permite cambiar la selección curricular docente.');
assert.equal(allAliasMerged.phases[0].items[0].expectedSolution,'Muestra');
assert.equal(allAliasMerged.phases[0].items[0].competencyId,'c1');
assert.throws(()=>normalizeWorkshopConfigPatch({interaction:'A',interactionPolicy:'B'}),ValidationError);
assert.equal(mergeWorkshopConfigPatch(aliasBase,{interaction:'Ignorar'}, {scope:'FULL',lockedFields:['interactionPolicy']}).interactionPolicy,'Política previa');
assert.equal(mergeWorkshopConfigPatch(aliasBase,{objective:'Nuevo objetivo',interaction:'Nueva política'}, {scope:'RUBRIC'}).interactionPolicy,'Política previa');
assert.equal(mergeWorkshopConfigPatch(aliasBase,{rubricCriteria:[{id:'c1',name:'Criterio',weight:100}]}, {scope:'FULL'}).rubricCriteria[0].weight,100);
assert.deepEqual(mergeWorkshopConfigPatch({phases:[{name:'Una',items:[{id:'i1',question:'Original'}]}]},
  {item:{id:'new-i1',q:'Nueva pregunta',hints:['a','b','c']}},{scope:'ITEM',targetPhaseIndex:0}).phases[0].items.map(item=>item.question),['Original','Nueva pregunta']);
assert.throws(()=>mergeWorkshopConfigPatch({phases:[{name:'Una',items:[]}]},{phases:[{name:'Otra',items:[]}]},{scope:'ITEM',targetPhaseIndex:0}),ValidationError);

// 1. Creación de Tenant
const tenant = Tenant.create({
  id: 'inst1',
  slug: 'andina',
  name: 'Universidad Andina',
  domain: 'andina.edu',
  dataProtectionMode: 'MINORS_STRICT_LEY1581',
  zeroDataRetention: true,
  status: 'ACTIVE',
  branding: {
    name: 'Universidad Andina',
    tagline: 'Aprender con acompañamiento',
    color: '#1f6feb',
    welcomeMessage: 'Bienvenido a tu espacio',
    legalNotice: '© 2026 Universidad Andina',
    emailFooter: 'Andina.edu',
    languages: ['es', 'en'],
    defaultUiLang: 'es',
    defaultTutorLang: 'es',
    defaultWorkshopLang: 'es'
  },
  regional: {
    timezone: 'America/Bogota',
    locale: 'es-CO',
    dateFormat: 'DD/MM/YYYY',
    timeFormat: '24h',
    decimalSeparator: ',',
    currency: 'COP'
  }
});
assert.strictEqual(tenant.id, 'inst1');

// 2. Creación de Usuario
const userDocente = User.create({
  id: 't1',
  tenantId: 'inst1',
  email: 'atorres@andina.edu',
  name: 'Ana Torres',
  role: 'docente',
  provider: 'microsoft',
  status: 'ACTIVE'
});
assert.strictEqual(userDocente.role, 'docente');

// 3. Slice 2: Gestión Académica
const period = AcademicPeriod.create({
  id: 'p1',
  tenantId: 'inst1',
  name: '2026-1',
  current: true,
  startDate: Date.now() - 864e5 * 30,
  endDate: Date.now() + 864e5 * 90
});
const subject = Subject.create({
  id: 'sub1',
  tenantId: 'inst1',
  facultyId: 'f1',
  code: 'MAT101',
  name: 'Matemáticas Básicas',
  credits: 3
});
const subjectWithCapacityDefault = Subject.create({
  id:'sub_capacity',tenantId:'inst1',facultyId:'f1',code:'CAP1',name:'Capacidad',credits:3,defaultSectionCapacity:42
});
assert.equal(subjectWithCapacityDefault.toDto().defaultSectionCapacity,42);
assert.throws(()=>Subject.create({id:'sub_bad_capacity',tenantId:'inst1',facultyId:'f1',code:'BAD',name:'Inválida',credits:3,defaultSectionCapacity:1001}),ValidationError);
const section = ClassSection.create({
  id: 'sec1',
  tenantId: 'inst1',
  subjectId: 'sub1',
  groupName: 'A',
  periodId: 'p1',
  schedule: {
    days: 'Mar/Jue',
    startTime: '10:00',
    endTime: '12:00',
    classroom: 'Aula 204'
  },
  teacherId: 't1',
  capacity: 35
});
assert.throws(()=>ClassSection.create({id:'sec_bad_capacity',tenantId:'inst1',subjectId:'sub1',groupName:'B',periodId:'p1',
  schedule:{days:'Mar',startTime:'10:00',endTime:'12:00',classroom:'Aula'},teacherId:null,capacity:0}),ValidationError);
assert.strictEqual(ClassSection.create({id:'sec_legacy_capacity',tenantId:'inst1',subjectId:'sub1',groupName:'C',periodId:'p1',
  schedule:{days:'Mar',startTime:'10:00',endTime:'12:00',classroom:'Aula'},teacherId:null,capacity:1200}).capacity,1200,
  'El dominio permite leer capacidades históricas; los contratos de escritura aplican el rango nuevo.');
const enrollment = Enrollment.create({
  id: 'en1',
  tenantId: 'inst1',
  studentId: 's1',
  subjectId: 'sub1',
  sectionId: 'sec1'
});
enrollment.assignSection('sec2');
assert.strictEqual(enrollment.sectionId, 'sec2');
assert.strictEqual(enrollment.previousSectionId, 'sec1');

// 4. Slice 3: Modelo Pedagógico y Versionamiento Inmutable
const comp = Competency.create({
  id: 'c1',
  tenantId: 'inst1',
  subjectId: 'sub1',
  name: 'Operar fracciones'
});
assert.strictEqual(comp.name, 'Operar fracciones');

const workshop = Workshop.create({
  id: 'w1',
  tenantId: 'inst1',
  subjectId: 'sub1',
  title: 'Fracciones I',
  status: 'DRAFT',
  config: {
    objective: 'Operar fracciones con distinto denominador y justificar el procedimiento',
    competencyIds: ['c1'],
    concepts: 'Mínimo común múltiplo, fracciones equivalentes',
    prerequisites: 'Múltiplos básicos',
    outOfScope: 'Fracciones algebraicas',
    interactionPolicy: 'Preguntar primero, explicar después',
    explainWhen: 'Al fallar dos veces seguidas',
    hintsPolicy: 'Pistas graduales',
    maxHints: 3,
    feedbackPolicy: 'Socrático',
    adaptationPolicy: 'Gradual',
    evidencesToCollect: 'Respuesta, razonamiento, ayudas',
    recheckExercise: 'Comprobación sin ayudas',
    achievementCriterion: '80% sin pistas',
    evalMode: 'Híbrida',
    minConfidence: 75,
    rubricCriteria: [
      { id: 'crit1', name: 'Planteamiento', weight: 40, description: 'Plantea la operación' },
      { id: 'crit2', name: 'Autonomía', weight: 35, description: 'Resuelve sin pistas' },
      { id: 'crit3', name: 'Justificación', weight: 25, description: 'Explica su método' }
    ],
    knowledgeSourceIds: [],
    language: 'es',
    phases: [
      {
        name: 'Situación',
        items: [
          {
            question: '1/2 + 1/3 = ?',
            expectedAnswerRegexes: ['5/6'],
            hints: ['Busca común denominador'],
            explanation: '3/6 + 2/6 = 5/6'
          }
        ]
      }
    ]
  }
});

// Snapshot inmutable v1
const v1 = workshop.createVersionSnapshot(
  't1',
  'Versión inicial del taller',
  'TutorPromptSpec v1',
  'EvaluatorPromptSpec v1'
);
assert.strictEqual(v1.versionNumber, 1);

// Publicación de taller (fija v1)
const pubV = workshop.publish('t1', 'Publicación para semestre');
assert.strictEqual(pubV, 1);
assert.strictEqual(workshop.status, 'PUBLISHED');

// Asignación versionada a la sección
const assignment = WorkshopAssignment.create({
  id: 'asg1',
  tenantId: 'inst1',
  workshopId: 'w1',
  sectionId: 'sec1',
  publishedVersionNumber: 1, // Fijado inmutablemente
  weight: 20,
  isGraded: true,
  evalMode: 'Híbrida',
  minConfidence: 75,
  dueDate: Date.now() + 864e5 * 14,
  status: 'PUBLISHED'
});
assert.strictEqual(assignment.weight, 20);
assert.strictEqual(assignment.publishedVersionNumber, 1);

// Modificar peso a formativo fuerza peso 0 %
assignment.updateWeight(0, false);
assert.strictEqual(assignment.weight, 0);
assert.strictEqual(assignment.isGraded, false);

// 5. Auditoría estructurada
const auditRepo = new InMemoryAuditRepository();
const auditLogger = new AuditLogger(auditRepo);

const loggedEvent = await auditLogger.log({
  tenantId: 'inst1',
  actorId: 't1',
  actorRole: 'docente',
  action: 'Publicó versión de taller',
  entity: 'WorkshopVersion',
  entityId: 'w1_v1',
  correlationId: 'corr_test_789',
  metadata: { version: 1, isGraded: true }
});

assert.strictEqual(loggedEvent.tenantId, 'inst1');
const events = await auditRepo.listByTenant('inst1');
assert.strictEqual(events.length, 1);

// 6. Slice 7: Perfil de Aprendizaje y Evidencias
const profile = LearningProfile.create({
  id: 'prof1',
  tenantId: 'inst1',
  studentId: 's1',
  subjectId: 'sub1',
  sectionId: 'sec1',
  competencies: [{ id: 'c1', code: 'C1', name: 'Operar fracciones' }]
});
assert.strictEqual(profile.overallMasteryPercentage, 0);

// Paso 1: Llega una propuesta IA pendiente de revisión
profile.applyEvaluation({
  evaluation: {
    id: 'ev_prop',
    tenantId: 'inst1',
    assignmentId: 'asg1',
    studentId: 's1',
    sessionId: 'ses1',
    evalMode: 'Híbrida',
    status: 'PENDING_REVIEW',
    aiProposedLevel: 2,
    aiConfidence: 70,
    aiSuggestedScore: 3.8,
    aiRationale: 'Resolvió con pistas',
    createdAt: Date.now()
  },
  competencyId: 'c1',
  competencyCode: 'C1',
  competencyName: 'Operar fracciones',
  independenceMode: 'ASSISTED'
});

const progAfterProp = profile.getCompetencyProgress('c1');
assert.strictEqual(progAfterProp?.status, 'AI_PROPOSAL_PENDING');
assert.strictEqual(progAfterProp?.assistedEvidenceCount, 1);
assert.strictEqual(progAfterProp?.independentEvidenceCount, 0);

// Paso 2: El docente aprueba/confirma la evaluación
profile.applyEvaluation({
  evaluation: {
    id: 'ev_conf',
    tenantId: 'inst1',
    assignmentId: 'asg1',
    studentId: 's1',
    sessionId: 'ses1',
    evalMode: 'Híbrida',
    status: 'APPROVED',
    aiProposedLevel: 2,
    aiConfidence: 70,
    aiSuggestedScore: 3.8,
    aiRationale: 'Resolvió con pistas',
    confirmedLevel: 3, // Docente confirma nivel 3
    finalScore: 4.5,
    reviewedById: 't1',
    reviewedAt: Date.now(),
    createdAt: Date.now()
  },
  competencyId: 'c1',
  competencyCode: 'C1',
  competencyName: 'Operar fracciones',
  independenceMode: 'INDEPENDENT'
});

const progAfterConf = profile.getCompetencyProgress('c1');
assert.strictEqual(progAfterConf?.status, 'CONFIRMED_TEACHER');
assert.strictEqual(progAfterConf?.currentLevel, 3);
assert.strictEqual(profile.overallMasteryPercentage, 100); // (3/3)*100 = 100%

// Pruebas exhaustivas de policy.js (cobertura 100%)
import { can, normalizeRole } from './dist/index.js';

// normalizeRole
assert.strictEqual(normalizeRole('superadmin'), 'admin');
assert.strictEqual(normalizeRole('service'), 'admin');
assert.strictEqual(normalizeRole('servicio'), 'admin');
assert.strictEqual(normalizeRole('teacher'), 'docente');
assert.strictEqual(normalizeRole('student'), 'estudiante');
assert.strictEqual(normalizeRole('unknown'), null);
assert.strictEqual(normalizeRole(''), null);

// can edge cases
assert.strictEqual(can(null, 'auth:me'), false);
assert.strictEqual(can({}, 'auth:me'), false);
assert.strictEqual(can({ userId: 'u1' }, 'auth:me'), false);
assert.strictEqual(can({ tenantId: 't1' }, 'auth:me'), false);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', isSuperAdmin: true }, 'any:perm'), true);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', role: 'estudiante' }, 'academic:write'), false);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', role: 'admin' }, 'academic:faculty:manage'), true);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', role: 'docente' }, 'academic:faculty:manage'), false);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', role: 'estudiante' }, 'academic:faculty:manage'), false);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', role: 'docente' }, 'workshop:create'), true);
assert.strictEqual(can({ userId: 'u1', tenantId: 't1', role: 'unknown' }, 'session:read'), false);

// can with resource isolation
const principalDocente = { userId: 'u1', tenantId: 't1', role: 'docente' };
assert.strictEqual(can(principalDocente, 'workshop:read', { tenantId: 't1' }), true);
assert.strictEqual(can(principalDocente, 'workshop:read', { tenantId: 't2' }), false);

// Canonical draft aliases and explicitly selected context references.
const normalizedDraft = normalizeDraftContent({
  subjectId: 'sub1',
  config: {
    creationMode: 'DOCUMENT',
    compIds: ['c1'],
    competencyIds: ['c1'],
    knowledgeSourceIds: [],
    phases: [{ name: 'Fase 1', items: [{ id: 'q1', maxPoints: 0, enabled: false }] }]
  }
});
assert.deepStrictEqual(normalizedDraft.config.competencyIds, ['c1']);
assert.strictEqual(Object.hasOwn(normalizedDraft.config, 'compIds'), false);
assert.deepStrictEqual(normalizedDraft.config.knowledgeSourceIds, []);
assert.strictEqual(normalizedDraft.config.phases[0].items[0].maxPoints, 0);
assert.strictEqual(normalizedDraft.config.phases[0].items[0].enabled, false);
assert.throws(() => normalizeDraftContent({
  subjectId: 'sub1',
  config: { compIds: ['c1'], competencyIds: ['c2'] }
}), /competencyIds|compIds/i);
assert.throws(() => normalizeDraftContent({
  subjectId: 'sub1',
  config: { knowledgeSourceIds: ['src1', 'src1'] }
}), /duplicado/i);

console.log('[domain:compiled] Todas las validaciones de Slice 1 (Fundaciones), Slice 2 (Académica), Slice 3 (Pedagógica) y Slice 7 (Perfil de Aprendizaje) pasaron al 100%.');
