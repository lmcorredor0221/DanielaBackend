import test from 'node:test';
import assert from 'node:assert/strict';
import {TutorRuntime} from '../dist/application/tutor-runtime.js';

test('only reinforcement turns reserve the short output budget for the reply and formative check',async()=>{
 const requests=[];
 const runtime=new TutorRuntime({
  retrieve:async()=>({retrieved:[],isBlockedByStrictDocs:false}),
  dispatch:async request=>{
   requests.push(request);
   const reply={reply:'¿Qué otro factor cambia?',action:'socratic_question',sourceIds:[],
    check:{objectiveId:'o1',achievementBps:8000,independence:'INDEPENDENT',evidenceSummary:'Reconoce una variable.'}};
   return {status:'COMPLETED',modelMetadata:{provider:'fixture'},output:{reply:JSON.stringify(reply)}};
  }
 });
 const base={tenantId:'tenant',userId:'user',subjectId:'subject',title:'Práctica',config:{knowledgeMode:'AI_ONLY',language:'es'},
  studentMessage:'El agua también cambia.',history:[]};
 const result=await runtime.respondFormative({...base,usageContext:{workflowType:'REMEDIATION_TUTOR',workflowId:'p'},
  formativeAssessment:{objectiveId:'o1',criterion:'Identificar un factor de confusión.'}});
 await runtime.respondFormative(base);
 assert.equal(result.check.achievementBps,8000);
 assert.equal(requests[0].constraints.reasoningEffort,'none');
 assert.equal(requests[0].constraints.maxAttempts,1);
 assert.equal(requests[0].constraints.requireLiveProvider,true);
 assert.equal(requests[1].constraints.reasoningEffort,undefined);
});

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
