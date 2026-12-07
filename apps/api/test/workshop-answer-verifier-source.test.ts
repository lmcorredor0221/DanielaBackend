import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { TutorRuntimeError } from '../src/application/tutor-runtime.ts';

// Resolve the production verifier and evaluator from source without rebuilding
// shared dist, importing server/dotenv or creating a database/provider client.
const file = new URL('../src/application/workshop-answer-verifier.ts', import.meta.url);
const script = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText
  .replace(/from ['"]@plataforma\/domain['"]/g, `from '${new URL('../../../packages/domain/src/index.ts', import.meta.url).href}'`)
  .replace(/from ['"]@plataforma\/agents['"]/g, `from '${new URL('../../../packages/agents/src/index.ts', import.meta.url).href}'`)
  .replace(/from ['"]\.\/rag\.js['"]/g, `from '${new URL('../src/application/rag.ts', import.meta.url).href}'`)
  .replace(/from ['"]\.\/tutor-runtime\.js['"]/g, `from '${new URL('../src/application/tutor-runtime.ts', import.meta.url).href}'`)
  .replace(/from ['"]\.\/workshop-item-assessment\.js['"]/g, `from '${new URL('../src/application/workshop-item-assessment.ts', import.meta.url).href}'`)
  .replace(/from ['"]\.\/math-verification\.service\.js['"]/g, `from '${new URL('../src/application/math-verification.service.ts', import.meta.url).href}'`);
const { verifyWorkshopAnswer } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);

const base = {
  pool: {}, tenantId: 'fixture_tenant', userId: 'fixture_student', sessionId: 'fixture_session',
  subjectId: 'fixture_subject', workshopId: 'fixture_workshop', versionNumber: 7, title: 'Fixture',
  hintsUsed: 0, attempts: 1,
  config: { evalMode: 'Híbrida', knowledgeMode: 'AI_ONLY', minConfidence: 90, rubricCriteria: [
    { id: 'target', name: 'Volumen', description: 'Explica la cantidad de datos', weight: 20 },
    { id: 'other', name: 'Otro criterio no perteneciente al ítem', description: 'No consultar', weight: 80 }
  ] },
  item: { id: 'item1', question: 'Explica el volumen de datos.', expectedSolution: 'REFERENCIA_DOCENTE_NO_VISIBLE', curriculum: { criterionIds: ['target'] } },
  studentMessage: 'El volumen describe la cantidad de datos.'
};
const extraction = (status = 'MET', confidence = 99, quote = base.studentMessage) => ({
  extractedClaims: [{ claimId: 'claim', verbatimQuote: quote, conceptualMeaning: 'REFERENCIA_DOCENTE_NO_VISIBLE' }],
  criteriaAlignment: [{ criterionId: 'target', status, confidence, verbatimQuote: status === 'MISSING' ? '' : quote, rationale: 'REFERENCIA_DOCENTE_NO_VISIBLE' }]
});

test('authorized corpus appears once and private audit persists exact text, hashes and allowlisted provider usage',async()=>{
  const corpus='CORPUS_AUTORIZADO_ÚNICO '+ 'texto '.repeat(1500);
  let request:any;
  const result=await verifyWorkshopAnswer({...base,config:{...base.config,knowledgeMode:'HYBRID',knowledgeSourceIds:['source_allowed']}},{
    retrieve:async()=>({knowledgeMode:'HYBRID',retrieved:[{id:'chunk',sourceId:'source_allowed',sourceTitle:'Guía',title:'Datos',content:corpus,verified:true,score:1}],
      coverage:1,governanceClause:corpus,ragContextBlock:corpus,isBlockedByStrictDocs:false}),
    dispatch:async(input:any)=>{request=input;return {status:'COMPLETED',output:{reply:JSON.stringify(extraction())},
      modelMetadata:{provider:'controlled',model:'model-fixture',promptVersion:'prompt-7',secret:'NOT_ALLOWED'},
      usage:{inputTokens:123,outputTokens:42,cachedTokens:0,latencyMs:20,estimatedCostUsd:0.001,secret:'NOT_ALLOWED'}} as any;}
  });
  const combined=JSON.stringify(request.input);
  assert.equal(combined.split('CORPUS_AUTORIZADO_ÚNICO').length-1,1);
  const audit=result.verification.forensicAudit;
  assert.equal(audit.chunks[0].content,corpus);assert.match(audit.chunks[0].contentHash,/^[a-f0-9]{64}$/);
  assert.match(audit.userPromptHash,/^[a-f0-9]{64}$/);assert.equal(audit.model,'model-fixture');
  assert.equal(audit.provider,'controlled');assert.equal(audit.promptVersion,'prompt-7');assert.equal(audit.usage.inputTokens,123);
  assert.equal(JSON.stringify(audit).includes('NOT_ALLOWED'),false);
  assert.equal(result.feedback.includes('CORPUS_AUTORIZADO'),false);
});
function harness(output: unknown = extraction()) {
  const requests: any[] = [], retrievals: any[] = [];
  const ports = {
    dispatch: async (request: any) => {
      requests.push(request);
      return { status: 'COMPLETED', output: { reply: typeof output === 'string' ? output : JSON.stringify(output) }, modelMetadata: { provider: 'controlled-test' } };
    },
    retrieve: async (input: any) => {
      retrievals.push(input);
      return { knowledgeMode: 'HYBRID', retrieved: [{ id: 'chunk_allowed', sourceId: 'source_allowed', sourceTitle: 'Guía', title: 'Datos', content: 'Contenido permitido', verified: true, score: 1 }],
        coverage: 1, governanceClause: 'Fuentes autorizadas', ragContextBlock: 'Contenido permitido', isBlockedByStrictDocs: false };
    }
  };
  return { ports, requests, retrievals };
}

function componentMathSpec(mapped=true) {
  const requirement=(id:string,label:string)=>({id,criterionId:'target',label,description:`Demuestra ${label.toLowerCase()} con evidencia explícita.`,kind:'CONTENT',rules:[],behavior:{},supportHints:[]});
  const component=(id:string,label:string,requirementId:string,weightBps:number,mathRole?:string)=>({id,label,criterionId:'target',weightBps,requirementIds:[requirementId],
    ...(mapped?{mathRole}:{}),levels:[{id:'none',achievementBps:0,label:'Sin evidencia',descriptor:'No se aporta evidencia verificable para este componente.'},
      {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'La respuesta demuestra una parte pertinente del componente.'},
      {id:'full',achievementBps:10000,label:'Logrado',descriptor:'La respuesta demuestra por completo el componente con evidencia.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'});
  return {version:4,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[requirement('process_req','Planteamiento'),requirement('result_req','Resultado')],
    rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:[component('process','Procedimiento','process_req',5000,'PROCESS'),component('result','Resultado','result_req',5000,'RESULT')]}};
}
function componentAssessment(processStatus='MET',resultStatus='MET',processLevel='full',resultLevel='full') {
  const evidence=[{segmentId:'turn_1_line_1_part_1'}];
  return {relevance:'RELEVANT',confidence:99,requirements:[
    {id:'process_req',status:processStatus,gap:processStatus==='MISSING'?'EVIDENCE':'NONE',evidence:processStatus==='MISSING'?[]:evidence},
    {id:'result_req',status:resultStatus,gap:resultStatus==='MISSING'?'EVIDENCE':'NONE',evidence:resultStatus==='MISSING'?[]:evidence}],
    components:[{id:'process',levelId:processLevel,evidence:processLevel==='none'?[]:evidence},{id:'result',levelId:resultLevel,evidence:resultLevel==='none'?[]:evidence}]};
}
const v2ResponsePolicy={version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'};
function deterministicComponentMathItem(answer:string,roles=true) { return {...base,studentMessage:answer,config:{...base.config,responsePolicy:v2ResponsePolicy},item:{...base.item,
  expectedSolution:'4',curriculum:{criterionIds:['target']},semanticVerificationRequired:true,assessmentSpec:componentMathSpec(roles),
  mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},mathVerification:{kind:'NUMERIC',expectedExpression:'4'}}}; }

test('verified, incorrect and unsupported mathematics use zero model or retrieval calls', async () => {
  for (const [answer, expected, status] of [['4', '4', 'CORRECT'], ['5', '4', 'INCORRECT'], ['sqrt(2)', '4', 'REVIEW_REQUIRED']]) {
    const h = harness();
    const result = await verifyWorkshopAnswer({ ...base, studentMessage: answer, item: { ...base.item, expectedSolution: expected } }, h.ports);
    assert.equal(result.status, status);
    assert.equal(result.generatedBy, 'deterministic');
    assert.equal(h.requests.length, 0);
    assert.equal(h.retrievals.length, 0);
    assert.doesNotThrow(() => JSON.stringify(result.verification));
  }
  const result = await verifyWorkshopAnswer({ ...base, studentMessage: '2*x', item: { ...base.item,
    mathVerification: { kind: 'DERIVATIVE', expectedExpression: '2*x', sourceExpression: 'x^3' } } }, harness().ports);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.ok(result.reasons.includes('MATH_DERIVATIVE_REFERENCE_INVALID'));
});

test('Manual open answers and institutional disabled automatic evaluation do not call RAG or a model', async () => {
  for (const config of [{ ...base.config, evalMode: 'Manual' }, { ...base.config, evalMode: 'Automática', assessmentPolicySnapshot: { policy: { allowAutomaticEvaluation: false } } }]) {
    const h = harness();
    const result = await verifyWorkshopAnswer({ ...base, config }, h.ports);
    assert.equal(result.status, 'REVIEW_REQUIRED');
    assert.equal(result.generatedBy, 'teacher_required');
    assert.equal(h.requests.length + h.retrievals.length, 0);
  }
  const hybrid = harness();
  const result = await verifyWorkshopAnswer({ ...base, config: { ...base.config, assessmentPolicySnapshot: { policy: { allowAutomaticEvaluation: false } } } }, hybrid.ports);
  assert.equal(result.status, 'CORRECT');
  assert.equal(hybrid.requests.length, 1);
  assert.equal(result.verification.decision, 'ESCALATED_TO_TEACHER');
});

test('semantic correctness uses the mapped rubric subset and exactly one evaluator call without a grade', async () => {
  for (const [alignment, expected] of [['MET', 'CORRECT'], ['PARTIAL', 'INCORRECT'], ['MISCONCEPTION', 'INCORRECT']]) {
    const h = harness(extraction(alignment));
    const result = await verifyWorkshopAnswer(base, h.ports);
    assert.equal(result.status, expected);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].agentType, 'EvaluatorAgent');
    assert.equal(h.requests[0].taskType, 'normalize_evidence');
    assert.equal(h.requests[0].usageContext?.stage, 'semantic_evaluation');
    assert.match(h.requests[0].input.prompt, /\[target\]/);
    assert.doesNotMatch(h.requests[0].input.prompt, /\[other\]/);
    assert.equal(result.verification.normalizedEvidence.criteriaAlignment.length, 1);
    assert.equal(result.verification.auditTrail.groundedQuoteRatio, 1);
    assert.equal(result.verification.proposal, undefined);
    assert.doesNotMatch(JSON.stringify(result), /REFERENCIA_DOCENTE_NO_VISIBLE/);
  }
});

test('explicit NONE prevents answer-verifier precheck while semantic evaluation remains available', async () => {
  const answer = '2+2=5';
  const h = harness(extraction('MET', 99, answer));
  const result = await verifyWorkshopAnswer({ ...base, studentMessage: answer,
    item: { ...base.item, expectedSolution: '4', mathVerification: { kind: 'NUMERIC', expectedExpression: '4' },
      mathVerificationPolicy: { version: 1, verificationMode: 'NONE', normalizationMode: 'RULES_ONLY' } }
  }, h.ports);
  assert.equal(result.status, 'CORRECT');
  assert.equal(result.generatedBy, 'llm');
  assert.equal(result.verification.mathVerification, undefined);
  assert.equal(h.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(result.verification), /MATH_(INCONSISTENT|FINAL_INCONSISTENT)/);
});

test('an unsupported explicit mathematical reference is reviewed without judging the learner', async () => {
  const h = harness();
  const result = await verifyWorkshopAnswer({ ...base, item: { ...base.item,
    expectedSolution: 'sqrt(2)', mathVerificationPolicy: { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' },
    mathVerification: { kind: 'EXPRESSION', expectedExpression: 'sqrt(2)' }
  } }, h.ports);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.deepEqual(result.reasons.slice(0, 1), ['MATH_REFERENCE_UNSUPPORTED']);
  assert.equal(h.requests.length, 0);
  assert.equal(h.retrievals.length, 0);
});

test('low confidence, incomplete or duplicate extraction and ungrounded citations require review, never a wrong answer', async () => {
  const duplicate = extraction(); duplicate.criteriaAlignment.push({ ...duplicate.criteriaAlignment[0] });
  for (const output of [extraction('MET', 50), extraction('MISSING'), { criteriaAlignment: [] }, duplicate, extraction('MET', 99, 'Cita inventada sobre volumen'), 'not-json']) {
    const h = harness(output);
    const result = await verifyWorkshopAnswer(base, h.ports);
    assert.equal(result.status, 'REVIEW_REQUIRED');
    assert.equal(h.requests.length, 1);
  }
});

test('invalid item mappings are pending without model calls', async () => {
  for (const criterionIds of [[], ['unknown'], ['target', 'target']]) {
    const h = harness();
    const result = await verifyWorkshopAnswer({ ...base, item: { ...base.item, curriculum: { criterionIds } } }, h.ports);
    assert.equal(result.status, 'REVIEW_REQUIRED');
    assert.ok(result.reasons.includes('ITEM_RUBRIC_INVALID'));
    assert.equal(h.requests.length, 0);
  }
});

test('unrelated wording reaches contextual assessment instead of a lexical precheck', async () => {
  const h = harness();
  const result = await verifyWorkshopAnswer({ ...base, studentMessage: 'Me gustan los caramelos de menta' }, h.ports);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.generatedBy, 'llm');
  assert.equal(h.requests.length, 1);
});

test('provider failures are reversible 503 errors, not consumed incorrect or pending opportunities', async () => {
  for (const dispatch of [async () => { throw new Error('network failed'); }, async () => ({ status: 'FAILED' }), async () => ({ status: 'COMPLETED', modelMetadata: { provider: 'mock' } })]) {
    const before = JSON.stringify(base);
    await assert.rejects(verifyWorkshopAnswer(base, { dispatch }), error => error instanceof TutorRuntimeError && error.status === 503 && error.code === 'AI_UNAVAILABLE');
    assert.equal(JSON.stringify(base), before);
  }
});

test('RAG remains pinned to tenant, subject, sources and version; missing strict context does not judge the student', async () => {
  const h = harness();
  const input = { ...base, config: { ...base.config, knowledgeMode: 'STRICT_DOCS', knowledgeSourceIds: ['source_allowed'] } };
  assert.equal((await verifyWorkshopAnswer(input, h.ports)).status, 'CORRECT');
  assert.equal(h.retrievals[0].tenantId, base.tenantId);
  assert.equal(h.retrievals[0].workshopVersion.subjectId, base.subjectId);
  assert.equal(h.retrievals[0].workshopVersion.versionNumber, 7);
  assert.deepEqual(h.retrievals[0].workshopVersion.config.knowledgeSourceIds, ['source_allowed']);
  assert.deepEqual(h.requests[0].contextReferences, ['chunk_allowed']);
  const blocked = harness();
  blocked.ports.retrieve = async () => ({ retrieved: [], isBlockedByStrictDocs: true } as any);
  assert.equal((await verifyWorkshopAnswer(input, blocked.ports)).status, 'REVIEW_REQUIRED');
  assert.equal(blocked.requests.length, 0);
  await assert.rejects(verifyWorkshopAnswer(input, { retrieve: async () => { throw new Error('database unavailable'); } }),
    error => error instanceof TutorRuntimeError && error.status === 503 && error.code === 'EVALUATION_CONTEXT_UNAVAILABLE');
});

test('an explicit semantic requirement checks conceptual criteria after valid mathematics and keeps the math audit', async () => {
  const input = { ...base, studentMessage: '4', item: { ...base.item, expectedSolution: '4', semanticVerificationRequired: true } };
  const h = harness(extraction('MISCONCEPTION', 99, '4'));
  const result = await verifyWorkshopAnswer(input, h.ports);
  assert.equal(result.status, 'INCORRECT');
  assert.equal(h.requests.length, 1);
  assert.equal(result.verification.mathVerification.status, 'VERIFIED');
  const manual = harness();
  assert.equal((await verifyWorkshopAnswer({ ...input, config: { ...base.config, evalMode: 'Manual' } }, manual.ports)).status, 'REVIEW_REQUIRED');
  assert.equal(manual.requests.length, 0);
  for (const answer of ['5', 'sqrt(2)']) {
    const bad = harness();
    const denied = await verifyWorkshopAnswer({ ...input, studentMessage: answer }, bad.ports);
    assert.notEqual(denied.status, 'CORRECT');
    assert.equal(bad.requests.length, 0);
  }
});

test('deterministic inconsistency keeps valid process evidence but the server blocks result credit',async()=>{
  const input=deterministicComponentMathItem('2+2=5');
  input.item.assessmentSpec={...input.item.assessmentSpec,methodPolicy:{mode:'RESTRICTED',allowedMethods:['Aplicar la misma operación en ambos miembros','Usar una operación equivalente en ambos lados'],examples:['Resolver por inspección']},
    requirements:input.item.assessmentSpec.requirements.map((requirement:any)=>requirement.id==='process_req'?{...requirement,demandRole:'PROCEDURE'}:requirement)};
  const h=harness(componentAssessment());
  const result=await verifyWorkshopAnswer(input,h.ports);
  assert.equal(result.status,'PARTIAL');
  assert.equal(result.generatedBy,'llm');
  assert.equal(result.verification.mathVerification.status,'INCONSISTENT');
  assert.equal(result.verification.mathComponentGate.outcome,'RESULT_COMPONENT_BLOCKED');
  assert.deepEqual(result.verification.mathComponentGate.blockedComponentIds,['result']);
  assert.deepEqual(result.diagnosis.componentLevels,[{componentId:'process',levelId:'full',achievementBps:10000},{componentId:'result',levelId:'none',achievementBps:0}]);
  assert.match(result.feedback,/contiene un error/);
  assert.equal(h.requests.length,1,'one semantic evaluator call; deterministic aggregation makes no AI call');
  assert.equal(h.retrievals.length,0);
  const evaluationPrompt=JSON.parse(h.requests[0].input.prompt);
  assert.deepEqual(evaluationPrompt.item.methodPolicy,{mode:'RESTRICTED',allowedMethods:['Aplicar la misma operación en ambos miembros','Usar una operación equivalente en ambos lados'],examples:['Resolver por inspección']});
  assert.match(h.requests[0].input.systemPrompt,/examples son ilustrativos/);
});

test('math partial credit requires complete explicit roles and does not bypass unverified mathematics',async()=>{
  const legacy=harness(componentAssessment());
  const denied=await verifyWorkshopAnswer(deterministicComponentMathItem('2+2=5',false),legacy.ports);
  assert.equal(denied.status,'INCORRECT');
  assert.equal(legacy.requests.length,0,'unmapped V4/legacy behavior remains deterministic');
  const unsupported=harness(componentAssessment());
  const review=await verifyWorkshopAnswer({...deterministicComponentMathItem('sqrt(2)'),item:{...deterministicComponentMathItem('sqrt(2)').item,
    mathVerification:{kind:'NUMERIC',expectedExpression:'4'}}},unsupported.ports);
  assert.equal(review.status,'REVIEW_REQUIRED');
  assert.equal(unsupported.requests.length,0,'unverifiable math never triggers semantic credit');
});

test('correct result without procedure remains partial when the configured process component is missing',async()=>{
  const input=deterministicComponentMathItem('4');
  const h=harness(componentAssessment('MISSING','MET','none','full'));
  const result=await verifyWorkshopAnswer(input,h.ports);
  assert.equal(result.status,'PARTIAL');
  assert.equal(result.verification.mathVerification.status,'VERIFIED');
  assert.deepEqual(result.diagnosis.componentLevels,[{componentId:'process',levelId:'none',achievementBps:0},{componentId:'result',levelId:'full',achievementBps:10000}]);
  assert.equal(h.requests.length,1);
});
