import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRequest, AgentResponse } from '@plataforma/contracts';
import { initialHelpCycleState } from '@plataforma/domain';
import { processQuestionResponse } from '../src/application/question-pedagogy.js';

const policy={version:1 as const,verificationMode:'DETERMINISTIC' as const,normalizationMode:'LLM_ASSISTED' as const};
const response=(request:AgentRequest,content:string):AgentResponse=>({requestId:request.requestId,correlationId:request.correlationId,
  agentType:'EvaluatorAgent',status:'COMPLETED',output:{reply:content},observations:[],
  modelMetadata:{provider:'fixture-http',model:'fixture-model',promptVersion:'math-notation-normalizer-1'}});
const ambiguous=(source:string)=>JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:source.length,quote:source,kind:'EXPRESSION',
  polarity:'UNCERTAIN',relationToPrevious:'NONE'}],ambiguities:['La notación admite más de una lectura.']});
const input=(studentMessage:string,state=initialHelpCycleState(),previousVerification?:any)=>({
  pool:{} as any,tenantId:'tenant-test',userId:'student-test',sessionId:'session-test',subjectId:'subject-test',workshopId:'workshop-test',versionNumber:1,
  title:'Fracciones',config:{},item:{id:'item-test',question:'Suma las fracciones.',expectedSolution:'5/6',
    mathVerification:{kind:'NUMERIC' as const,expectedExpression:'5/6'},mathVerificationPolicy:policy},studentMessage,
  hintsUsed:state.highestDeliveredLevel,attempts:1,state,previousResponses:[],deliveredHelps:[],previousVerification});

test('ambiguous notation asks neutrally, resumes on clarified input, and does not spend an attempt',async()=>{
  const spoken='un medio más un tercio';let calls=0;
  const ports={dispatch:async(request:AgentRequest)=>{calls++;return response(request,ambiguous(spoken));}};
  const initial=initialHelpCycleState();
  const clarification=await processQuestionResponse(input(spoken,initial),ports);
  assert.equal(clarification.verdict.status,'NEEDS_CLARIFICATION');
  assert.deepEqual(clarification.state,initial);
  assert.match(clarification.reply,/Reescríbela/);
  assert.doesNotMatch(clarification.reply,/5\/6|1\/2/);
  assert.equal(clarification.verification.details.mathClarificationCount,1);
  assert.equal(calls,1);

  const resumed=await processQuestionResponse(input('1/2+1/3',clarification.state,clarification.verification),ports);
  assert.equal(resumed.verdict.status,'CORRECT');
  assert.equal(resumed.state.status,'CORRECT');
  assert.equal(calls,1,'The deterministic engine verifies the clarified notation without another model call.');
});

test('a repeated ambiguous turn reuses the transcript and requests teacher review without penalty',async()=>{
  const spoken='un medio más un tercio';let calls=0;
  const ports={dispatch:async(request:AgentRequest)=>{calls++;return response(request,ambiguous(spoken));}};
  const initial=initialHelpCycleState();
  const clarification=await processQuestionResponse(input(spoken,initial),ports);
  const reviewed=await processQuestionResponse(input(spoken,clarification.state,clarification.verification),ports);
  assert.equal(reviewed.verdict.status,'REVIEW_REQUIRED');
  assert.equal(reviewed.state.status,'REVIEW_REQUIRED');
  assert.equal(reviewed.state.cycleIndex,initial.cycleIndex);
  assert.equal(reviewed.state.highestDeliveredLevel,initial.highestDeliveredLevel);
  assert.equal(reviewed.state.revision,initial.revision+1);
  assert.equal(reviewed.verification.details.mathClarificationOnly,true);
  assert.match(reviewed.reply,/sin descontar intentos ni ayudas/);
  assert.equal(calls,1,'An identical clarification reuses the bound ambiguity instead of calling the LLM again.');
});

test('CB01A direct scalar collection ambiguity clarifies and escalates without a model call or help-cycle penalty',async()=>{
  let calls=0;
  const ports={dispatch:async(request:AgentRequest)=>{calls++;return response(request,'');}};
  const initial=initialHelpCycleState();
  const scalarInput={...input('(2,12)',initial),item:{...input('(2,12)',initial).item,expectedSolution:'2.12',
    mathVerification:{kind:'EXPRESSION' as const,expectedExpression:'2.12'}}};
  const clarification=await processQuestionResponse(scalarInput,ports);
  assert.equal(clarification.verdict.status,'NEEDS_CLARIFICATION');
  assert.deepEqual(clarification.state,initial);
  assert.match(clarification.reply,/Reescríbela/);
  assert.equal((clarification.verification.details as any).mathNormalization.ambiguitySource,'INPUT_NOTATION');
  assert.equal(calls,0,'The deterministic ambiguity is sufficient to request a clarification.');

  const reviewed=await processQuestionResponse({...scalarInput,state:clarification.state,previousVerification:clarification.verification},ports);
  assert.equal(reviewed.verdict.status,'REVIEW_REQUIRED');
  assert.equal(reviewed.state.status,'REVIEW_REQUIRED');
  assert.equal(reviewed.state.cycleIndex,initial.cycleIndex);
  assert.equal(reviewed.state.highestDeliveredLevel,initial.highestDeliveredLevel);
  assert.equal(reviewed.state.revision,initial.revision+1);
  assert.match(reviewed.reply,/sin descontar intentos ni ayudas/);
  assert.equal(calls,0);
});
