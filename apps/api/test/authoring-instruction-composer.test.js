import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthoringInstructionComposerService } from '../src/application/authoring/instruction-composer.service.ts';
import { ProviderResponseTruncatedError } from '@plataforma/ai-gateway';
import { AuthoringInstructionComposeSchema } from '@plataforma/contracts';

const actor = { tenantId: 'tenant-compose-test', userId: 'teacher-compose-test', role: 'docente' };
const context = {
  tenantId: actor.tenantId, institutionName: 'Institución de prueba', teacherId: actor.userId, teacherName: 'Docente',
  subjectId: 'subject-compose-test', subjectName: 'Ciencias', gradeLevel: 'Semestre 2',
  competencies: [{ id: 'comp-authorized', name: 'Analiza evidencia científica' }], tutorRules: [], knowledgeSources: [], knowledgeMode: 'HYBRID',
  curriculum: {
    concepts: [{ id: 'concept-authorized', competencyIds: ['comp-authorized'], name: 'Evidencia', description: 'Datos observados' }],
    learningObjectives: [{ id: 'objective-authorized', competencyIds: ['comp-authorized'], conceptIds: ['concept-authorized'], text: 'Justificar conclusiones con datos' }],
    curriculumCriteria: [{ id: 'criterion-authorized', competencyIds: ['comp-authorized'], objectiveIds: ['objective-authorized'], conceptIds: ['concept-authorized'], contextConceptIds: [], text: 'Distingue dato de inferencia' }]
  }, missingFields: []
};
const input = {
  subjectId: context.subjectId, requestId: 'request-compose-test', currentInstruction: 'Conserva el caso entregado por el docente.',
  currentConfig: { objective: 'Argumentar con evidencia' }, scope: 'FULL', lockedFields: [],
  curriculumSelection: { competencyIds: ['comp-authorized'], conceptIds: ['concept-authorized'],
    learningObjectiveIds: ['objective-authorized'], curriculumCriterionIds: ['criterion-authorized'] }
};

function setup(overrides = {}) {
  const calls = [];
  const artifacts = new Map();
  let contextResolutions = 0;
  const ports = {
    loadDraft: async (_actor, id) => ({ id, subjectId: context.subjectId, revision: 7, config: {
      title: 'Taller de prueba', rubricCriteria: [{ id: 'rubric-1', name: 'Justificación', weight: 100 }],
      phases: [{ id: 'phase-a', name: 'Fase A', items: [{ id: 'question-a', question: 'Pregunta A' }] },
        { id: 'phase-b', name: 'Fase B', items: [{ id: 'question-b', question: 'Pregunta B' }] }]
    } }),
    resolveContext: async () => { contextResolutions++; return context; },
    getRuntime: async () => ({ config: { maxOutputTokens: 3000 }, provider: { providerName: 'deepseek', defaultModel: 'deepseek-chat' } }),
    execute: async request => { calls.push(request); return { output: { reply: 'Instrucción pedagógica completa.\n\nPrimero analiza la evidencia; luego argumenta.' }, usage: { outputTokens: 42 }, modelMetadata: { provider: 'deepseek', model: 'deepseek-chat', finishReason: 'stop' } }; },
    getByRequest: async (_actor, id) => artifacts.get(id) || null,
    saveArtifact: async (_actor, req, result) => { result.artifactId = `artifact-${req.requestId}`; artifacts.set(req.requestId, structuredClone(result)); return result.artifactId; },
    getArtifact: async (_actor, id) => [...artifacts.values()].find(item => item.artifactId === id) || null,
    ...overrides
  };
  return { service: new AuthoringInstructionComposerService(null, ports), calls, artifacts, get contextResolutions(){return contextResolutions;} };
}

test('instruction composition uses configured output budget and preserves full provider response', async () => {
  const { service, calls, artifacts } = setup();
  const result = await service.compose(actor, input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].taskType, 'instruction_composition');
  assert.equal(calls[0].constraints.maxOutputTokens, 3000);
  assert.equal(calls[0].constraints.timeoutMs, 120000);
  assert.equal(calls[0].constraints.maxAttempts, 1);
  assert.equal(calls[0].constraints.reasoningEffort, 'none');
  assert.match(calls[0].input.systemPrompt, /Analiza evidencia científica/);
  assert.match(calls[0].input.systemPrompt, /Distingue dato de inferencia/);
  assert.match(calls[0].input.systemPrompt, /ALCANCE: taller completo/i);
  assert.match(calls[0].input.prompt, /instrucción pedagógica completa para el taller/i);
  assert.equal(calls[0].policyVersion, 'authoring-instruction-composition-2.1.0');
  assert.equal(result.content, 'Instrucción pedagógica completa.\n\nPrimero analiza la evidencia; luego argumenta.');
  assert.equal(result.status, 'COMPLETE');
  assert.deepEqual(result.composeTarget,{version:1,promptVersion:'2.1.0',scope:'FULL',draftId:null,baseRevision:null});
  assert.equal(result.currentInstruction, input.currentInstruction);
  assert.equal(artifacts.size, 1);
  const replay = await service.compose(actor, input);
  assert.equal(calls.length, 1, 'reintento idempotente recupera el artefacto sin otra llamada');
  assert.equal(replay.content, result.content);
});

test('truncated provider response remains complete as a recoverable partial artifact', async () => {
  const partial = '{"instruction":"Primera fase con evidencia';
  const { service, calls, artifacts } = setup({ execute: async request => {
    calls.push(request);
    throw new ProviderResponseTruncatedError(partial, 'length', 'deepseek', 'deepseek-chat', {
      inputTokens: 2100, outputTokens: 3000, cachedTokens: 0, latencyMs: 4200, estimatedCostUsd: 0.01
    });
  }});
  const result = await service.compose(actor, { ...input, requestId: 'request-partial' });
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.contentState, 'PARTIAL');
  assert.equal(result.content, partial);
  assert.equal(result.finishReason, 'length');
  assert.equal(result.outputTokens, 3000);
  assert.equal(artifacts.get('request-partial').content, partial);
  assert.equal(calls[0].constraints.maxOutputTokens, 3000);
  assert.equal(result.persistenceState, 'SAVED');
});

test('terminal composition failures explain the cause and preserve the previous instruction without saving an empty artifact', async()=>{
 for(const [code,pattern] of [['TIMEOUT',/tiempo de espera/i],['QUOTA_EXCEEDED',/cuota/i],['AUTH',/configuración/i],['SERVER',/conexión/i]]){
  let attempts=0;
  const {service,artifacts}=setup({execute:async()=>{attempts++;throw Object.assign(new Error('sensitive upstream details'),{code})}});
  const result=await service.compose(actor,{...input,requestId:'failure-'+code});
  assert.equal(attempts,1);assert.equal(result.status,'UNAVAILABLE');assert.equal(result.reasonCode,code);
  assert.match(result.message,pattern);assert.doesNotMatch(result.message,/sensitive upstream/);
  assert.equal(result.currentInstruction,input.currentInstruction);assert.equal(result.content,'');assert.equal(artifacts.size,0);
 }
});

test('provider text is returned intact when artifact persistence fails', async () => {
  const generated = 'Párrafo uno, con ñ y saltos.\n\nPárrafo dos: conserva este contenido literalmente.';
  const { service } = setup({
    execute: async () => ({ output: { reply: generated }, usage: { outputTokens: 88 },
      modelMetadata: { provider: 'deepseek', model: 'deepseek-chat', finishReason: 'stop' } }),
    saveArtifact: async () => { throw new Error('DB temporalmente no disponible'); }
  });
  const result = await service.compose(actor, { ...input, requestId: 'request-save-failure' });
  assert.equal(result.content, generated);
  assert.equal(result.persistenceState, 'UNSAVED');
  assert.equal(result.reasonCode, 'ARTIFACT_PERSISTENCE_FAILED');
  assert.match(result.message, /cópiala antes de cerrarla/);
});

test('compose request accepts long UTF-8 instructions and rejects only envelopes that could exceed transport limits', () => {
  const base = { subjectId: 'subject-compose-test', requestId: 'request-size-test', scope: 'FULL',
    curriculumSelection: { competencyIds: ['comp-authorized'] } };
  const longInstruction = 'Evidencia, acción y reflexión. '.repeat(220);
  assert.ok(longInstruction.length > 6000);
  const accepted = AuthoringInstructionComposeSchema.body.safeParse({ ...base, currentInstruction: longInstruction });
  assert.equal(accepted.success, true);

  const oversized = AuthoringInstructionComposeSchema.body.safeParse({ ...base,
    currentInstruction: 'a'.repeat(30_000), currentConfig: { context: 'x'.repeat(65_000) } });
  assert.equal(oversized.success, false);
  assert.ok(oversized.error.issues.some(issue => /tamaño admitido/.test(issue.message)));
});

test('compose contract accepts only complete focal targets and rejects scope mismatches',()=>{
 const common={...input,draftId:'draft-compose',expectedRevision:7};
 for(const target of [
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD'},
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'question-a'},
  {scope:'PHASES',targetPhaseIndex:1},
  {scope:'PHASES'}
 ]) assert.equal(AuthoringInstructionComposeSchema.body.safeParse({...common,...target}).success,true,JSON.stringify(target));
 for(const target of [
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE'},
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD',targetItemId:'question-a'},
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD',draftId:undefined,expectedRevision:undefined},
  {scope:'PHASES',targetPhaseIndex:0,expectedRevision:undefined},
  {scope:'FULL',targetPhaseIndex:0},
  {scope:'HINTS',itemAction:'REPLACE',targetItemId:'question-a'},
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD',lockedFields:['phases']},
  {scope:'ITEM',targetPhaseIndex:0,itemAction:'ADD',lockedFields:['unknownField']}
 ]) assert.equal(AuthoringInstructionComposeSchema.body.safeParse({...common,...target}).success,false,JSON.stringify(target));
});

test('focal composition builds its authoritative contract and never defaults ITEM or PHASES to FULL',async()=>{
 const {service,calls}=setup();
 const add=await service.compose(actor,{...input,requestId:'focal-add',draftId:'draft-add',expectedRevision:7,scope:'ITEM',targetPhaseIndex:1,itemAction:'ADD'});
 const phase=await service.compose(actor,{...input,requestId:'focal-phase',draftId:'draft-phase',expectedRevision:7,scope:'PHASES',targetPhaseIndex:0});
 const replace=await service.compose(actor,{...input,requestId:'focal-replace',draftId:'draft-replace',expectedRevision:7,scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'question-a'});
 assert.equal(add.generationContract.scope,'ITEM');assert.deepEqual(add.generationContract.target,{phaseIndex:1,phaseId:'phase-b',itemAction:'ADD',itemIndex:1});
 assert.deepEqual(add.generationContract.lockedFields,['rubricCriteria']);
 assert.equal(phase.generationContract.scope,'PHASES');assert.equal(phase.generationContract.target.phaseIndex,0);
 assert.equal(phase.generationContract.output.phaseCount,1);assert.deepEqual(phase.generationContract.lockedFields,['rubricCriteria']);
 assert.equal(replace.generationContract.target.itemId,'question-a');
 assert.notEqual(add.contextHash,replace.contextHash,'dos objetivos en el mismo borrador no comparten la misma huella');
 assert.equal(calls.length,3);
});

test('ITEM and PHASES prompts describe only the authoritative local destination and its preparation',async()=>{
 const phaseConfig={id:'phase-a',name:'Fundamentos',learningGoal:'Clasificar expresiones con evidencia.',difficultyBand:'FOUNDATION',items:[
  {id:'question-a',question:'Clasifica p(x) por su familia.',expectedAnswer:'Polinómica.',activityPlan:{purpose:'Reconocer la forma algebraica.',preparation:{assumedKnowledge:['Potencias enteras'],newLearning:'Familias de funciones',support:'Comparar exponentes.'}}},
  {id:'question-a2',question:'Compara q(x) con la expresión anterior.',contextDependencyIds:['question-a'],activityPlan:{purpose:'Transferir la clasificación.',prerequisiteActivityIds:['act-a'],preparation:{contextActivityIds:['act-a']}}}
 ]};
 const fixture=setup({loadDraft:async(_actor,id)=>({id,subjectId:context.subjectId,revision:7,config:{title:'Familias de funciones',objective:'Clasificar y comparar.',rubricCriteria:[{id:'r1',name:'Justificación',weight:100}],
  phases:[{...phaseConfig,items:phaseConfig.items.map((item,index)=>({...item,activityPlan:{...item.activityPlan,activityId:index===0?'act-a':'act-a2'}}))},
   {id:'phase-b',name:'Transferencia',items:[{id:'question-b',question:'Aplica la clasificación a un caso nuevo.'}]}]}})});
 const {service,calls}=fixture;
 const first=await service.compose(actor,{...input,requestId:'same-draft-q1',draftId:'draft-same',expectedRevision:7,scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'question-a'});
 const second=await service.compose(actor,{...input,requestId:'same-draft-q2',draftId:'draft-same',expectedRevision:7,scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'question-a2'});
 const phase=await service.compose(actor,{...input,requestId:'same-draft-phase',draftId:'draft-same',expectedRevision:7,scope:'PHASES',targetPhaseIndex:0});
 assert.notEqual(first.contextHash,second.contextHash,'cada pregunta de la misma fase debe tener huella distinta');
 assert.match(calls[0].input.prompt,/reemplazar una sola pregunta/i);
 assert.match(calls[0].input.systemPrompt,/DESTINO EXCLUSIVO/);
 assert.match(calls[0].input.systemPrompt,/una pregunta/i);
 assert.match(calls[0].input.systemPrompt,/Fundamentos/);
 assert.match(calls[0].input.systemPrompt,/Clasifica p\(x\) por su familia/);
 assert.match(calls[0].input.systemPrompt,/Familias de funciones/);
 assert.match(calls[0].input.systemPrompt,/contexto de solo lectura/i);
 assert.doesNotMatch(calls[0].input.prompt,/instrucción pedagógica completa para el taller solicitado/i);
 assert.match(calls[1].input.systemPrompt,/Compara q\(x\) con la expresión anterior/);
 assert.equal(first.composeTarget.target.itemId,'question-a');
 assert.equal(second.composeTarget.target.itemId,'question-a2');
 assert.match(calls[2].input.prompt,/solo la fase 1/i);
 assert.match(calls[2].input.systemPrompt,/cantidad actual de actividades \(2\)/i);
 assert.match(calls[2].input.systemPrompt,/No pidas diseñar ni regenerar el taller completo/i);
 assert.equal(phase.composeTarget.target.phaseId,'phase-a');
 assert.equal(phase.generationContract.output.itemCount,2);
 assert.equal(calls.length,3);
});

test('stale revisions and invalid, duplicate or cross-phase targets stop before context/provider calls',async()=>{
 const fixture=setup(),{service,calls}=fixture;
 const focal={...input,draftId:'draft-invalid',expectedRevision:7,scope:'ITEM',targetPhaseIndex:0,itemAction:'REPLACE'};
 await assert.rejects(service.compose(actor,{...focal,expectedRevision:6,targetItemId:'question-a',requestId:'stale-revision'}),error=>error.code==='DRAFT_REVISION_CONFLICT');
 await assert.rejects(service.compose(actor,{...focal,targetItemId:'missing',requestId:'missing-item'}),error=>error.code==='AUTHORING_TARGET_ITEM_NOT_FOUND');
 await assert.rejects(service.compose(actor,{...focal,targetPhaseIndex:1,targetItemId:'question-a',requestId:'wrong-phase'}),error=>error.code==='AUTHORING_TARGET_ITEM_NOT_FOUND');
 await assert.rejects(service.compose(actor,{...focal,targetPhaseIndex:8,targetItemId:'question-a',requestId:'missing-phase'}),error=>error.code==='AUTHORING_TARGET_PHASE_NOT_FOUND');
 await assert.rejects(service.compose(actor,{...focal,lockedFields:['phases'],requestId:'locked-phase'}),error=>error.code==='AUTHORING_SCOPE_LOCKED');
 const duplicate=setup({loadDraft:async(_actor,id)=>({id,subjectId:context.subjectId,revision:7,config:{phases:[
  {id:'phase-a',items:[{id:'same-id'}]},{id:'phase-b',items:[{id:'same-id'}]}]}})});
 await assert.rejects(duplicate.service.compose(actor,{...focal,targetItemId:'same-id',requestId:'duplicate-item'}),error=>error.code==='AUTHORING_TARGET_ITEM_NOT_FOUND');
 const foreign=setup({loadDraft:async id=>({id,subjectId:'subject-other',revision:7,config:{phases:[]}})});
 await assert.rejects(foreign.service.compose(actor,{...focal,targetItemId:'question-a',requestId:'foreign-draft'}),error=>error.code==='NOT_FOUND');
 assert.equal(calls.length,0);assert.equal(fixture.contextResolutions,0);
 assert.equal(duplicate.calls.length,0);assert.equal(duplicate.contextResolutions,0);
 assert.equal(foreign.calls.length,0);assert.equal(foreign.contextResolutions,0);
});

test('empty selection does not call provider; forged curriculum IDs are rejected before generation', async () => {
  const { service, calls } = setup();
  const noSelection = await service.compose(actor, { ...input, requestId: 'request-no-selection',
    curriculumSelection: { competencyIds: [], conceptIds: [], learningObjectiveIds: [], curriculumCriterionIds: [] } });
  assert.equal(noSelection.status, 'NEEDS_SELECTION');
  assert.equal(calls.length, 0);
  await assert.rejects(service.compose(actor, { ...input, requestId: 'request-forged',
    curriculumSelection: { ...input.curriculumSelection, conceptIds: ['concept-other-subject'] } }), error => error.code === 'CURRICULUM_SELECTION_STALE');
  assert.equal(calls.length, 0);
});

test('selected course sources reach context resolution and participate in the composition fingerprint', async () => {
  const resolved = [];
  const sourceContext = { ...context, knowledgeSources: [{ id: 'source-course-1', title: 'Guía de innovación', verified: true }],
    sourceExcerpts: [{ title: 'Guía de innovación', content: 'Define innovación centrada en usuarios.' }] };
  const { service, calls } = setup({ resolveContext: async (_actor, subjectId, sourceIds) => {
    resolved.push({ subjectId, sourceIds }); return sourceContext;
  }});
  const selected = await service.compose(actor, { ...input, requestId: 'request-selected-source',
    currentConfig: { ...input.currentConfig, knowledgeSourceIds: ['source-course-1'], knowledgeMode: 'STRICT_DOCS' } });
  const unselected = await service.compose(actor, { ...input, requestId: 'request-unselected-source',
    currentConfig: { ...input.currentConfig, knowledgeSourceIds: [], knowledgeMode: 'HYBRID' } });
  assert.deepEqual(resolved.map(row => row.sourceIds), [['source-course-1'], []]);
  assert.ok(calls[0].contextReferences.includes('source-course-1'));
  assert.match(calls[0].input.systemPrompt, /Guía de innovación/);
  assert.notEqual(selected.contextHash, unselected.contextHash, 'selection changes invalidate a prior contextual response');
});
