import test from 'node:test';
import assert from 'node:assert/strict';
import { TutorRuntime, TutorRuntimeError } from '../src/application/tutor-runtime.js';
import { QuotaExceededError } from '@plataforma/ai-gateway';

const base = {
  tenantId: 'tenant_test', userId: 'student_test', sessionId: 'session_test',
  workshopId: 'workshop_test', subjectId: 'subject_test', versionNumber: 2,
  title: 'Datos', studentMessage: '¿Cómo comparo volumen y variedad?',
  config: { knowledgeMode: 'AI_ONLY', knowledgeSourceIds: ['source_allowed'], maxHints: 3 },
  currentQuestion: 'Compara las dimensiones de Big Data.', history: [],
  interventionType: 'socratic_question', nextAction: 'wait_student_reply'
};
function harness(output: any = { reply: '¿Qué cambia: la cantidad de registros o su formato?', action: 'socratic_question', answerStatus: 'uncertain', sourceIds: [] }) {
  const requests: any[] = [], retrievals: any[] = [];
  const service = new TutorRuntime({
    retrieve: async (input: any) => {
      retrievals.push(input);
      return { knowledgeMode: input.workshopVersion.config.knowledgeMode,
        retrieved: [{ id: 'chunk_1', sourceId: 'source_allowed', sourceTitle: 'Guía docente', content: 'Volumen describe cantidad; variedad, formatos.', title: 'Dimensiones', verified: true, score: 1 }],
        coverage: 1, governanceClause: 'Solo fuentes aprobadas', ragContextBlock: 'Volumen describe cantidad.', isBlockedByStrictDocs: false };
    },
    dispatch: async (request: any) => { requests.push(request); return { status: 'COMPLETED', output: { reply: JSON.stringify({answerStatus: 'uncertain', ...output}) }, modelMetadata: { provider: 'test-local' } }; }
  });
  return { service, requests, retrievals };
}
test('AI_ONLY usa una llamada al gateway y no busca documentos', async () => {
  const h = harness();
  const result = await h.service.respond(base);
  assert.equal(h.retrievals.length, 0);
  assert.equal(h.requests.length, 1);
  assert.equal(result.sourceIds.length, 0);
  assert.equal(h.requests[0].tenantId, base.tenantId);
  assert.match(h.requests[0].input.prompt, /Compara las dimensiones/);
  assert.match(h.requests[0].input.prompt, /wait_student_reply/);
});
test('HYBRID usa versión publicada y limita las citas a fuentes recuperadas', async () => {
  const h = harness({ reply: '¿Puedes separar cantidad y formatos según la guía?', action: 'socratic_question', sourceIds: ['source_allowed'] });
  const result = await h.service.respond({ ...base, config: { ...base.config, knowledgeMode: 'HYBRID' } });
  assert.equal(h.retrievals[0].workshopVersion.subjectId, base.subjectId);
  assert.deepEqual(h.retrievals[0].workshopVersion.config.knowledgeSourceIds, ['source_allowed']);
  assert.deepEqual(result.sourceIds, ['source_allowed']);
  assert.match(h.requests[0].input.prompt, /Volumen describe cantidad/);
});
test('Una respuesta corta busca cobertura del ejercicio actual en STRICT_DOCS', async () => {
  const h = harness({reply:'Revisa la unidad.',action:'socratic_question',sourceIds:['source_allowed']});
  await h.service.respond({...base,studentMessage:'5/6',currentQuestion:'Suma fracciones con denominador común.',config:{...base.config,knowledgeMode:'STRICT_DOCS'}});
  assert.match(h.retrievals[0].query,/Suma fracciones con denominador común/);
});
test('El prompt conserva políticas docentes y no usa fragmentos estáticos del borrador', async () => {
  const h = harness();
  await h.service.respond({ ...base, config: { ...base.config,
    explainWhen: 'Solo tras dos intentos', feedbackPolicy: 'Señala la unidad',
    adaptationPolicy: 'Reduce complejidad', prerequisites: 'Suma de enteros', concepts: 'Fracciones equivalentes',
    documentChunks: [{ content: 'DOCUMENTO_NO_AUTORIZADO' }]
  } });
  const prompt = h.requests[0].input.systemPrompt + h.requests[0].input.prompt;
  for (const policy of ['Solo tras dos intentos','Señala la unidad','Reduce complejidad','Suma de enteros','Fracciones equivalentes']) assert.ok(prompt.includes(policy));
  assert.equal(JSON.parse(h.requests[0].input.prompt).maxHints, 3);
  assert.ok(!prompt.includes('DOCUMENTO_NO_AUTORIZADO'));
});
test('STRICT_DOCS sin cobertura rehúsa sin llamada LLM', async () => {
  let called = false;
  const service = new TutorRuntime({ retrieve: async () => ({ knowledgeMode: 'STRICT_DOCS', retrieved: [], coverage: 0, governanceClause: '', ragContextBlock: '', isBlockedByStrictDocs: true, refusalMessage: 'Fuera de fuentes' }), dispatch: async () => { called = true; throw Error('No debe llamar'); } });
  const result = await service.respond({ ...base, config: { ...base.config, knowledgeMode: 'STRICT_DOCS' } });
  assert.equal(called, false);
  assert.equal(result.reply, 'Fuera de fuentes');
  assert.equal(result.blockedByKnowledge, true);
});
test('Pistas TEACHER son estructuradas; DANIELA_AI e HYBRID llaman gateway', async () => {
  const h = harness({ reply: '¿Qué dato representa un formato diferente?', action: 'gradual_hint', answerStatus: 'not_attempted', sourceIds: [] });
  const teacher = await h.service.respond({ ...base, hintOnly: true, teacherHint: 'Compara el formato.', config: { ...base.config, hintGenerationMode: 'TEACHER' } });
  assert.equal(teacher.reply, 'Compara el formato.');
  assert.equal(h.requests.length, 0);
  for (const hintGenerationMode of ['DANIELA_AI','HYBRID']) await h.service.respond({ ...base, hintOnly: true, teacherHint: 'Compara el formato.', config: { ...base.config, hintGenerationMode } });
  assert.equal(h.requests.length, 2);
});
test('HYBRID usa la pista docente si el modelo no respeta gradual_hint y conserva el conteo de proveedor', async () => {
  const h = harness({ reply: 'La respuesta es la fecha del transporte.', action: 'socratic_question', answerStatus: 'uncertain', sourceIds: [] });
  const result = await h.service.respond({ ...base, hintOnly: true, teacherHint: 'Revisa qué información falta para decidir si espera o busca otra ruta.', config: { ...base.config, hintGenerationMode: 'HYBRID' } });
  assert.equal(result.reply, 'Revisa qué información falta para decidir si espera o busca otra ruta.');
  assert.equal(result.action, 'gradual_hint');
  assert.equal(result.answerStatus, 'not_attempted');
  assert.equal(result.generatedBy, 'teacher');
  assert.equal(result.providerCallMade, true);
  assert.deepEqual(result.sourceIds, []);
});
test('Salida inválida, instrucciones de avance y fuentes inventadas no se aceptan', async () => {
  for (const output of [{reply: '', action: 'socratic_question', sourceIds: []}, {reply: 'Avanza', action: 'advance_phase', sourceIds: []}, {reply: 'Prueba', action: 'socratic_question', sourceIds: ['foreign_source']}, {reply: 'Prueba', action: 'socratic_question', sourceIds: [], nextAction: 'advance_phase'}]) {
    await assert.rejects(harness(output as any).service.respond(base), TutorRuntimeError);
  }
});
test('Fallo de proveedor se propaga: no hay respuesta pedagógica ficticia', async () => {
  const service = new TutorRuntime({retrieve: async () => { throw Error('No debe buscar'); }, dispatch: async () => { throw Error('provider unavailable'); }});
  await assert.rejects(service.respond(base), (err: any) => err.code === 'AI_UNAVAILABLE');
});

test('Cuota rechazada antes del proveedor conserva 429 y no deja un envío incierto', async () => {
  let calls=0;
  const service=new TutorRuntime({retrieve:async()=>{throw Error('No debe buscar');},dispatch:async()=>{
    calls++;throw new QuotaExceededError('Se alcanzó el límite diario de evaluación de talleres.');
  }});
  for(const hintOnly of [true,false])await assert.rejects(service.respond({...base,hintOnly}),
    (err:any)=>err instanceof TutorRuntimeError&&err.code==='QUOTA_EXCEEDED'&&err.status===429&&/límite diario/.test(err.message));
  assert.equal(calls,2,'un rechazo de cuota no dispara reparaciones ni reintentos');
});
