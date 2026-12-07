import test from 'node:test';
import assert from 'node:assert/strict';
import { TutorRuntime, buildTutorRetrievalQuery, boundedTutorHistory } from '../src/application/tutor-runtime.ts';
import { PromptCompiler } from '../../../packages/agents/src/authoring/prompt-compiler.ts';
import { buildKnowledgeGovernanceClause } from '../../../packages/agents/src/knowledge/knowledge-governance.ts';

const base={tenantId:'tenant',userId:'student',subjectId:'subject',title:'Asignatura',
  config:{knowledgeMode:'AI_ONLY',knowledgeSourceIds:['source'],concepts:'Fracciones',prerequisites:'Suma',
    explainWhen:'Al preguntar',feedbackPolicy:'Explica unidades',adaptationPolicy:'Usa diagramas'},
  studentMessage:'Explica las fracciones',history:[]};
function harness(output:any={reply:'Una fracción representa partes de una unidad.',action:'explanation',sourceIds:[]}) {
  const requests:any[]=[], retrievals:any[]=[];
  const runtime=new TutorRuntime({dispatch:async request=>{
    requests.push(request);return {status:'COMPLETED',modelMetadata:{provider:'local-controlled'},output:{reply:JSON.stringify(output)}};
  },retrieve:async input=>{
    retrievals.push(input);return {knowledgeMode:'STRICT_DOCS',retrieved:[{id:'chunk',sourceId:'source',sourceTitle:'Guía',title:'Guía',
      content:'Fracción y denominador',verified:true,score:1}],coverage:1,ragContextBlock:'',governanceClause:'Fuentes verificadas',isBlockedByStrictDocs:false};
  }});
  return {runtime,requests,retrievals};
}
test('subject tutor permits explanations with no assessment or progression contract',async()=>{
  const h=harness();const result=await h.runtime.respondFormative(base);
  assert.equal(result.action,'explanation');assert.equal('answerStatus' in result,false);
  assert.equal(h.retrievals.length,0);assert.equal(h.requests.length,1);
  const data=JSON.parse(h.requests[0].input.prompt);
  assert.equal(data.profile,'SUBJECT_TUTOR');
  for(const key of ['question','maxHints','hintsUsed','requestHint','serverAction','teacherHint']) assert.equal(key in data,false);
  for(const text of ['Fracciones','Suma','Al preguntar','Explica unidades','Usa diagramas']) {
    assert.ok((h.requests[0].input.systemPrompt+h.requests[0].input.prompt).includes(text));
  }
});
test('free chat rejects assessment fields and invented sources instead of creating evidence',async()=>{
  for(const output of [{reply:'Sí',action:'confirm_independent',answerStatus:'correct',sourceIds:[]},
    {reply:'Bien',action:'explanation',sourceIds:[],score:5},
    {reply:'Guía',action:'explanation',sourceIds:['foreign']}]) {
    await assert.rejects(harness(output).runtime.respondFormative(base),{code:'AI_INVALID_RESPONSE'});
  }
});
test('subject tutor safely extracts a valid JSON reply wrapped by provider prose or markdown',async()=>{
  const runtime=new TutorRuntime({retrieve:async()=>({knowledgeMode:'AI_ONLY',retrieved:[],coverage:0,ragContextBlock:'',governanceClause:'',isBlockedByStrictDocs:false}),
    dispatch:async()=>({status:'COMPLETED',modelMetadata:{provider:'deepseek'},output:{reply:'Aquí está la respuesta solicitada:\n```json\n{"reply":"SCAMPER invita a transformar una idea existente.","action":"explanation","sourceIds":[]}\n```'}})});
  const result=await runtime.respondFormative(base);
  assert.equal(result.reply,'SCAMPER invita a transformar una idea existente.');
});
test('short follow-up retrieves previous topic within same subject and source allow-list',async()=>{
  const h=harness({reply:'El denominador indica el número de partes.',action:'explanation',sourceIds:['source']});
  await h.runtime.respondFormative({...base,config:{...base.config,knowledgeMode:'STRICT_DOCS'},studentMessage:'¿Por qué?',
    history:[{role:'student',content:'¿Qué representa el denominador de una fracción?'},{role:'assistant',content:'Cuenta las partes iguales.'}]});
  assert.match(h.retrievals[0].query,/denominador/);
  assert.equal(h.retrievals[0].tenantId,'tenant');
  assert.equal(h.retrievals[0].workshopVersion.subjectId,'subject');
  assert.deepEqual(h.retrievals[0].workshopVersion.config.knowledgeSourceIds,['source']);
});
test('new topic does not retrieve stale dialogue; history and contextual query are bounded',()=>{
  const history=Array.from({length:20},(_,i)=>({role:i%2?'assistant':'student',content:'fracciones '.repeat(2000)}));
  assert.equal(buildTutorRetrievalQuery({...base,studentMessage:'¿Qué es la fotosíntesis?',history}),'¿Qué es la fotosíntesis?');
  assert.ok(buildTutorRetrievalQuery({...base,studentMessage:'¿Por qué?',history}).length<=1800);
  const bounded=boundedTutorHistory(history);
  assert.ok(bounded.length<=6);assert.ok(bounded.reduce((sum,m)=>sum+m.text.length,0)<=6000);
});
test('formative strict-docs refusal has no verdict and does not call LLM',async()=>{
  let calls=0;const runtime=new TutorRuntime({retrieve:async()=>({knowledgeMode:'STRICT_DOCS',retrieved:[],coverage:0,
    ragContextBlock:'',governanceClause:'',isBlockedByStrictDocs:true}),dispatch:async()=>{calls++;}});
  const result=await runtime.respondFormative({...base,config:{...base.config,knowledgeMode:'STRICT_DOCS'}});
  assert.equal(calls,0);assert.equal(result.blockedByKnowledge,true);assert.equal('answerStatus' in result,false);
});
test('formative prompt cannot inherit private answers or workshop counters from caller context',async()=>{
  const h=harness();await h.runtime.respondFormative({...base,currentQuestion:'PRIVATE_QUESTION',teacherHint:'PRIVATE_HINT',
    hintsUsed:99,nextAction:'advance_phase',verifiedFeedback:{status:'PRIVATE_STATUS',reasons:['PRIVATE_REASON']},
    config:{...base.config,phases:[{items:[{expectedSolution:'PRIVATE_SOLUTION'}]}],documentChunks:[{content:'PRIVATE_CHUNK'}]}
  } as any);
  const prompt=h.requests[0].input.prompt+h.requests[0].input.systemPrompt;
  assert.equal(prompt.includes('PRIVATE_'),false);
  assert.equal(prompt.includes('advance_phase'),false);
});
test('published tutor specification and live runtime share one effective policy compiler',()=>{
  const config:any={...base.config,documentChunks:[{content:'PRIVATE_STATIC_CHUNK'}]};
  const live=PromptCompiler.compileLiveTutorPrompt('WORKSHOP_SUPPORT',config,buildKnowledgeGovernanceClause('AI_ONLY',[]));
  const specification=PromptCompiler.compileTutorPrompt('Title',config);
  assert.ok(specification.includes(live));
  assert.equal(specification.includes('PRIVATE_STATIC_CHUNK'),false);
  assert.equal(specification.includes('Al fallar dos veces seguidas'),false);
});
test('retrieved source text appears once in the live prompt',async()=>{
  const h=harness({reply:'El denominador indica partes iguales.',action:'explanation',sourceIds:['source']});
  await h.runtime.respondFormative({...base,config:{...base.config,knowledgeMode:'HYBRID'}});
  const prompt=h.requests[0].input.systemPrompt+h.requests[0].input.prompt;
  assert.equal(prompt.split('Fracción y denominador').length-1,1);
});
