import assert from 'node:assert';
import {
  AuthoringAgent,
  PromptCompiler,
  TutorAgent,
  EvaluatorAgent,
  LearningInsightAgent,
  AUTHORING_QUESTIONS,
  isAuthoringQuestionComplete
} from './dist/index.js';
import { LearningSession, RubricEngine, FinalEvaluation } from '@plataforma/domain';

console.log('[agents:test] Verificando AuthoringAgent, TutorAgent, EvaluatorAgent y RubricEngine...');

// 1. AuthoringAgent Tests
const initialContext = {
  tenantId: 'inst1',
  subjectId: 'sub1',
  teacherId: 't1',
  teacherMessages: ['Hola, quiero crear un taller de fracciones'],
  currentDraft: {}
};
const res1 = AuthoringAgent.processTurn(initialContext);
assert.strictEqual(res1.isReadyForPublish, false);
assert.ok(res1.nextQuestion !== null);
const sourceQuestion=AUTHORING_QUESTIONS.find(question=>question.id==='sources');
const visualQuestion=AUTHORING_QUESTIONS.find(question=>question.id==='visualStyle');
assert.equal(isAuthoringQuestionComplete(sourceQuestion,{knowledgeMode:'AI_ONLY',knowledgeSourceIds:[]}),true,'Fuentes no es pendiente cuando el taller usa IA solamente.');
assert.equal(isAuthoringQuestionComplete(visualQuestion,{phases:[{items:[{id:'q1',assessmentSpec:{supportPlan:{type:'NONE'}}}]}]}),true,'NONE es una decisión explícita para la pregunta.');
assert.equal(isAuthoringQuestionComplete(visualQuestion,{phases:[{items:[{id:'q1'}]}]}),false,'Un apoyo heredado sin decisión sigue por revisar.');
const generatedObjectiveDraft={title:'Taller de innovación',objective:'Que el estudiante formule un reto reformulado, identifique al usuario, evidencie información y distinga la causa raíz.',
  competencyIds:['comp1'],knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],rubricCriteria:[{id:'crit1',name:'Evidencia',weight:100,desc:'Explica una evidencia'}],
  phases:[{items:[{id:'q1',question:'¿Qué evidencia sustenta el reto?',curriculum:{criterionIds:['crit1']},assessmentSpec:{supportPlan:{type:'NONE'}}}]}]};
const generatedObjectiveTurn=AuthoringAgent.processTurn({tenantId:'inst1',subjectId:'sub1',teacherId:'t1',teacherMessages:[],currentDraft:generatedObjectiveDraft});
assert.ok(!generatedObjectiveTurn.warnings.some(warning=>warning.code==='OBJECTIVE_TOO_SHORT'||warning.code.startsWith('OBJECTIVE_')),'El agente no marca por forma verbal un objetivo observable.');
const previousStage=PromptCompiler.compileAuthoringStagePrompt({stage:'QUESTIONS_PHASE',context:{},currentConfig:{},design:{phasePlan:[]},rubricCriteria:[],phaseIndex:2,
  phasePlan:{name:'Transferencia',itemCount:1},previousPhases:[{name:'Fase previa',learningGoal:'Usar evidencia',items:[{id:'q1',scenario:'Caso estudiantil',question:'Pregunta previa',expectedEvidence:'Registro'}]}]});
assert.ok(previousStage.userPrompt.includes('Fases ya generadas (resumen de continuidad)'));
assert.ok(previousStage.userPrompt.includes('Pregunta previa'),'La fase siguiente recibe el contexto previo necesario.');

// 2. TutorAgent Tests
const workshopConfig = {
  objective: 'Operar fracciones con común denominador y justificar el método',
  competencyIds: ['c1'],
  concepts: 'MCM, fracciones equivalentes',
  prerequisites: 'Múltiplos',
  outOfScope: 'Fracciones algebraicas',
  interactionPolicy: 'Preguntar primero, no dar la respuesta',
  explainWhen: 'Al fallar dos veces',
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
    { id: 'crit1', name: 'Planteamiento', weight: 40, description: 'Plantea' },
    { id: 'crit2', name: 'Autonomía', weight: 35, description: 'Resuelve' },
    { id: 'crit3', name: 'Justificación', weight: 25, description: 'Explica' }
  ],
  knowledgeSourceIds: [],
  language: 'es',
  phases: [
    {
      name: 'Situación',
      items: [
        {
          question: 'Tenemos 1/2 pizza y 1/3 pizza. ¿Cuánto es en total?',
          expectedAnswerRegexes: ['5/6', 'cinco sextos'],
          hints: ['Busca el múltiplo común de 2 y 3', 'Convierte a sextos: 1/2=3/6 y 1/3=2/6'],
          explanation: '3/6 + 2/6 = 5/6'
        }
      ]
    }
  ]
};

const session = LearningSession.create({
  id: 'ses1',
  tenantId: 'inst1',
  studentId: 's1',
  assignmentId: 'asg1',
  workshopVersionNumber: 1
});

// Test 2.1: Pre-filtro determinista de turno trivial ("hola") -> No consume LLM
const trivialResult = TutorAgent.processTurn({
  studentMessage: 'Hola',
  config: workshopConfig,
  session
});
assert.strictEqual(trivialResult.observations[0].includes('sin llamada a LLM'), true);
assert.strictEqual(session.attemptsCount, 0);

// Test 2.2: Redirección de tema fuera de alcance ("fracciones algebraicas")
const oosResult = TutorAgent.processTurn({
  studentMessage: '¿Cómo se resuelven las fracciones algebraicas con polinomios?',
  config: workshopConfig,
  session
});
assert.strictEqual(oosResult.interventionType, 'redirect_scope');
assert.ok(oosResult.tutorMessage.includes('queda fuera de este taller'));

// Test 2.3: Intento fallido 1 -> Retroalimentación socrática sin revelar respuesta
const fail1 = TutorAgent.processTurn({
  studentMessage: 'Creo que es 2/5 porque sumé 1+1 y 2+3',
  config: workshopConfig,
  session
});
assert.strictEqual(fail1.interventionType, 'socratic_question');
assert.strictEqual(session.attemptsCount, 1);
assert.strictEqual(session.hintsCount, 0);

// Test 2.4: Intento fallido 2 -> Entrega pista gradual 1
const fail2 = TutorAgent.processTurn({
  studentMessage: 'Sigo pensando que es 2/5',
  config: workshopConfig,
  session
});
assert.strictEqual(fail2.interventionType, 'gradual_hint');
assert.strictEqual(session.attemptsCount, 2);
assert.strictEqual(session.hintsCount, 1);
assert.ok(fail2.tutorMessage.includes('Pista de apoyo (1/3)'));

// Test 2.5: Acierto tras pista -> Logro asistido con candidato de evidencia emitido
const success = TutorAgent.processTurn({
  studentMessage: 'Ah, con sextos: 3/6 + 2/6 = 5/6',
  config: workshopConfig,
  session
});
assert.strictEqual(success.interventionType, 'confirm_assisted');
assert.ok(success.evidenceCandidate);
assert.strictEqual(success.evidenceCandidate.isIndependent, false);
assert.strictEqual(success.evidenceCandidate.hintsUsed, 1);

// 3. Slice 6: EvaluatorAgent & RubricEngine Tests
console.log('[agents:test] Ejecutando pruebas de Slice 6: EvaluatorAgent y RubricEngine...');

// Test 3.1: Evaluación de logro independiente
const evalIndep = EvaluatorAgent.evaluate({
  competencyId: 'c1',
  activityPhase: 'Situación',
  studentResponse: '3/6 + 2/6 = 5/6 porque el MCM de 2 y 3 es 6',
  helpReceived: 'Ninguna',
  attemptsCount: 1,
  hintsUsed: 0,
  isIndependent: true,
  config: workshopConfig
});
assert.strictEqual(evalIndep.agent, 'EvaluatorAgent');
assert.strictEqual(evalIndep.independenceMode, 'INDEPENDENT');
assert.strictEqual(evalIndep.level, 3);
assert.ok(evalIndep.suggestedScore >= 4.5 && evalIndep.suggestedScore <= 5.0);
assert.strictEqual(evalIndep.reviewRequired, true); // Modo Híbrida requiere revisión docente

// Test 3.2: Evaluación de logro asistido
const evalAssisted = EvaluatorAgent.evaluate({
  competencyId: 'c1',
  activityPhase: 'Situación',
  studentResponse: '5/6',
  observedError: 'sumó numeradores y denominadores (2/5)',
  helpReceived: '1 pista',
  attemptsCount: 2,
  hintsUsed: 1,
  isIndependent: false,
  config: workshopConfig
});
assert.strictEqual(evalAssisted.independenceMode, 'ASSISTED');
assert.strictEqual(evalAssisted.level, 2);
assert.ok(evalAssisted.suggestedScore < evalIndep.suggestedScore); // Penalización por asistencia
assert.ok(evalAssisted.confidence < 90);

// Test 3.3: RubricEngine rechaza configuraciones de peso que no sumen 100%
assert.throws(() => {
  RubricEngine.compute({
    criteriaConfigs: [
      { id: 'c1', name: 'A', weight: 50, description: '' },
      { id: 'c2', name: 'B', weight: 40, description: '' }
    ],
    rawCriterionResults: []
  });
}, /deben sumar 100 %/);

// Test 3.4: Ciclo de vida de FinalEvaluation con intervención y supervisión docente (Human-in-the-loop)
const evalEntity = FinalEvaluation.createFromProposal({
  id: 'ev1',
  tenantId: 'inst1',
  assignmentId: 'asg1',
  studentId: 's1',
  sessionId: 'ses1',
  evalMode: 'Híbrida',
  aiProposedLevel: evalAssisted.level,
  aiConfidence: evalAssisted.confidence,
  aiSuggestedScore: evalAssisted.suggestedScore,
  aiRationale: evalAssisted.rationale,
  minConfidence: 75
});
assert.strictEqual(evalEntity.status, 'PENDING_REVIEW');
assert.strictEqual(evalEntity.finalScore, null);

// Docente revisa y modifica la calificación
evalEntity.modify('docente1', 3, 4.2, 'El estudiante justificó adecuadamente el procedimiento oralmente');
assert.strictEqual(evalEntity.status, 'MODIFIED');
assert.strictEqual(evalEntity.finalScore, 4.2);
assert.strictEqual(evalEntity.confirmedLevel, 3);

// Publicación de la evaluación
evalEntity.publish();
assert.strictEqual(evalEntity.status, 'PUBLISHED');

// 4. Slice 9: LearningInsightAgent Tests
console.log('[agents:test] Ejecutando pruebas de Slice 9: LearningInsightAgent...');
const insightResult = LearningInsightAgent.analyzeStudent({
  tenantId: 'inst1',
  sectionId: 'sec1',
  studentId: 's1',
  profile: {
    id: 'prof1',
    tenantId: 'inst1',
    studentId: 's1',
    subjectId: 'sub1',
    sectionId: 'sec1',
    competencies: [
      {
        competencyId: 'c1',
        competencyCode: 'C1',
        competencyName: 'Operar fracciones',
        currentLevel: 1,
        status: 'CONFIRMED_TEACHER',
        independentEvidenceCount: 0,
        assistedEvidenceCount: 3,
        lastAssessedAt: Date.now(),
        history: []
      }
    ],
    overallMasteryPercentage: 33,
    updatedAt: Date.now()
  },
  recentSessionsCount: 3,
  averageHintsPerSession: 2.5,
  inactivityDays: 8
});

assert.strictEqual(insightResult.agent, 'LearningInsightAgent');
assert.strictEqual(insightResult.riskLevel, 'HIGH');
assert.ok(insightResult.dropoutRiskPercentage >= 60);
assert.ok(insightResult.recommendations.length >= 2);
assert.ok(insightResult.observedStruggles.some(s => s.includes('Inactividad prolongada')));

console.log('[agents:test] Todas las validaciones de Slice 1 a 6 y Slice 9 pasaron exitosamente (100%).');
