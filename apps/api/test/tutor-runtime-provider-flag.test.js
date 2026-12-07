import test from 'node:test';
import assert from 'node:assert/strict';
import {TutorRuntime} from '../dist/application/tutor-runtime.js';

test('tutor marks an LLM-authored response as a provider call',async()=>{
 const runtime=new TutorRuntime({
  retrieve:async()=>({retrieved:[],isBlockedByStrictDocs:false}),
  dispatch:async request=>({status:'COMPLETED',modelMetadata:{provider:'deepseek',model:'deepseek-flash'},output:{reply:JSON.stringify({acknowledgement:'Gracias por intentarlo.',orientation:'Separa lo que observaste de lo que supones.',question:'¿Qué dato podrías comprobar?',sourceIds:[]})}})
 });
 const reply=await runtime.respond({tenantId:'tenant',userId:'user',subjectId:'subject',title:'Taller',config:{knowledgeMode:'AI_ONLY',hintGenerationMode:'HYBRID',language:'es',responsePolicy:{version:2}},
  sessionId:'session',workshopId:'workshop',versionNumber:1,studentMessage:'Necesito orientación',currentQuestion:'¿Qué evidencia tienes?',currentScenario:'Caso público.',history:[],hintOnly:true});
 assert.equal(reply.generatedBy,'llm');
 assert.equal(reply.providerCallMade,true);
});
