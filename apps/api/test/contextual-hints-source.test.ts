import test from 'node:test';
import assert from 'node:assert/strict';
import {TutorRuntime} from '../src/application/tutor-runtime.ts';
const context:any={tenantId:'t',userId:'u',sessionId:'s',subjectId:'sub',title:'Test',studentMessage:'Ayuda',currentQuestion:'Justifica tu idea con el caso.',
  hintOnly:true,hintsUsed:1,config:{knowledgeMode:'AI_ONLY',hintGenerationMode:'HYBRID',responsePolicy:{version:2}},
  verifiedFeedback:{status:'PARTIAL',reasons:[],achieved:['La idea'],pending:['El sustento'],focus:'El sustento',recentAnswer:'Mi idea',supportKind:'ANALOGOUS_EXAMPLE'}};
test('contextual hints let the server own the action and preserve actual LLM output',async()=>{
 const requests:any[]=[];
 const runtime=new TutorRuntime({retrieve:async()=>{throw new Error('No retrieval')},dispatch:async req=>{
  requests.push(req);return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({acknowledgement:'Ya expresaste una idea.',orientation:'En otro caso, una observación puede respaldar una interpretación sin repetirla.',question:'¿Qué observación respalda tu idea y cómo se relacionan?',sourceIds:[]})}};
 }});
 const result=await runtime.respond(context);
 assert.equal(result.generatedBy,'llm');assert.equal(result.action,'gradual_hint');assert.equal(result.answerStatus,'not_attempted');
 assert.match(result.reply,/observación respalda/);assert.equal(requests.length,1);
 assert.equal(JSON.parse(requests[0].input.prompt).verifiedFeedback.focus,'El sustento');
});
test('malformed or empty guidance fails before delivering a hint; no hidden teacher fallback',async()=>{
 const runtime=new TutorRuntime({retrieve:async()=>{throw new Error('No retrieval')},dispatch:async()=>({status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({acknowledgement:'Bien',orientation:'Completa',question:'¿?',sourceIds:[]})}})});
 await assert.rejects(runtime.respond({...context,teacherHint:'Texto de respaldo'}),(e:any)=>e.code==='AI_INVALID_RESPONSE');
});
test('a repeated hint is regenerated once and never silently delivered twice',async()=>{
 const old={acknowledgement:'Gracias por tu intento.',orientation:'Revisa quién comunica el dato y cuál es tu interpretación.',question:'¿Cómo relacionas tu idea con el dato que observaste?',sourceIds:[]};
 const oldReply=[old.acknowledgement,old.orientation,old.question].join('\n\n');let calls=0;
 const runtime=new TutorRuntime({retrieve:async()=>{throw new Error('No retrieval')},dispatch:async()=>{calls++;return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify(old)}};}});
 await assert.rejects(runtime.respond({...context,history:[{role:'assistant',text:oldReply}]}),(e:any)=>e.code==='AI_HINT_REPEATED');
 assert.equal(calls,2);
});
test('pedagogical review cannot approve unresolved issues or disclose its private reference through generation',async()=>{
 const requests:any[]=[];
 const runtime=new TutorRuntime({retrieve:async()=>{throw new Error('No retrieval')},dispatch:async req=>{requests.push(req);return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({approved:true,issues:['REVEALS_PENDING_ANSWER']})}};}});
 const review=await runtime.reviewHelp(context,{item:{question:'Caso',expectedSolution:'PRIVATE_REFERENCE',assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',
   requirements:[{id:'r',criterionId:'c',label:'L',description:'D',kind:'CONTENT',rules:[],behavior:{},supportHints:[{id:'h',level:1,strategy:'REFLECTION',text:'FUTURE_AUTHORED_HINT',status:'DRAFT'}]}],
   rules:[],behavior:{},supportHints:[]}},reply:'bad',previousHelps:[]});
 assert.equal(review.approved,false);assert.equal(requests[0].taskType,'hint_quality_review');assert.equal(requests[0].constraints.requireLiveProvider,true);
 assert.deepEqual(requests[0].usageContext,{workflowType:'WORKSHOP_SUPPORT',workflowId:'s',stage:'HINT_QUALITY_REVIEW'});
 assert.doesNotMatch(requests[0].input.prompt,/FUTURE_AUTHORED_HINT/);
});
test('HYBRID preserves the reviewed teaching example instead of accepting an invented replacement',async()=>{
 const runtime=new TutorRuntime({retrieve:async()=>{throw new Error('No retrieval')},dispatch:async()=>({status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({acknowledgement:'Gracias por tu idea.',orientation:'Invented example that must not replace the reviewed guidance.',question:'¿Cómo aplicarías ese procedimiento a tu idea?'})}})});
 const approved='En una biblioteca, contrasta las palabras de la persona con una explicación añadida por un tercero.';
 const result=await runtime.respond({...context,teacherHint:approved});
 assert.ok(result.reply.includes(approved));assert.doesNotMatch(result.reply,/Invented example/);assert.deepEqual(result.sourceIds,[]);
});
