import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveMathVerification } from '@plataforma/domain';
import type { AgentRequest, AgentResponse, MathVerificationPolicy, MathVerificationSpec } from '@plataforma/contracts';
import { createMathVerificationTraceRun, isBoundMathAudit, resolveMathVerificationForAnswer, verifyMathAnswer } from '../src/application/math-verification.service.js';
import { readPrivateMathTrace, readPrivateMathTracePackage, writePrivateMathTrace } from '../src/observability/math-trace-sink.js';
import { verifyWorkshopAnswer } from '../src/application/workshop-answer-verifier.js';
import { publicItemResult } from '../src/infrastructure/pg/item-result.repo.js';

const policy:MathVerificationPolicy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'};
const spec:MathVerificationSpec={kind:'NUMERIC',expectedExpression:'5/6'};
const input={tenantId:'tenant-1',userId:'student-1',sessionId:'session-1',itemId:'item-1',workshopId:'workshop-1',versionNumber:3,attemptNumber:1,
  studentResponse:'un medio más un tercio',policy,resolution:resolveMathVerification({policy,spec})};
const candidate=(studentResponse:string,normalizedExpression='1/2+1/3')=>JSON.stringify({version:1,statements:[{
  sourceStart:0,sourceEnd:studentResponse.length,quote:studentResponse,kind:'EXPRESSION',normalizedExpression,polarity:'ASSERTED',relationToPrevious:'NONE'}],ambiguities:[]});
const response=(request:AgentRequest,reply:string):AgentResponse=>({requestId:request.requestId,correlationId:request.correlationId,
  agentType:'EvaluatorAgent',status:'COMPLETED',output:{reply},observations:[],modelMetadata:{provider:'fixture-http',model:'fixture-model',promptVersion:'math-notation-normalizer-1'},
  usage:{inputTokens:30,outputTokens:20,cachedTokens:0,latencyMs:7,estimatedCostUsd:0.0001}});

test('mathematical normalization is opt-in, one physical request, and candidate is checked deterministically',async()=>{
  let calls=0;let dispatched:AgentRequest|undefined;
  const checked=await verifyMathAnswer({...input,studentResponse:input.studentResponse}, {dispatch:async request=>{
    calls++;dispatched=request;return response(request,candidate(input.studentResponse));
  }});
  assert.equal(calls,1);assert.equal(dispatched?.taskType,'normalize_math_notation');assert.equal(dispatched?.constraints.maxAttempts,1);
  assert.equal(dispatched?.usageContext?.stage,'math_notation_normalization');assert.equal(checked.result.status,'VERIFIED');
  assert.equal(checked.audit.method,'LLM_ASSISTED');assert.equal(checked.audit.result.status,'VERIFIED');
  assert.equal(checked.audit.verificationResponse,'1/2+1/3');
  assert.equal(checked.audit.traceId,checked.audit.trace?.traceId);
  assert.equal(checked.audit.trace?.schemaVersion,1);
  assert.equal(checked.audit.trace?.terminalStatus,'SUCCESS');
  assert.equal(checked.audit.trace?.binding.sessionId,input.sessionId);
  assert.equal(checked.audit.trace?.binding.responseHash,checked.audit.originalHash);
  assert.ok(checked.audit.trace?.events.some(event=>event.stage==='normalization'&&event.event==='LLM_CANDIDATE_VALIDATED'));
  assert.ok(checked.audit.trace?.events.some(event=>event.stage==='comparison'&&event.event==='EXACT_RATIONAL'));
  assert.doesNotMatch(JSON.stringify(dispatched?.input),/5\/6/,'La referencia docente no entra al prompt del transcriptor.');
  assert.equal(isBoundMathAudit(checked.audit,{...input,response:input.studentResponse,spec}),true);
  assert.equal(isBoundMathAudit(checked.audit,{...input,tenantId:'otro',response:input.studentResponse,spec}),false);
});

test('early reference errors emit a correlated terminal trace through the private sink',async()=>{
  let captured:any;
  const unavailable=resolveMathVerification({policy,spec:undefined,expectedSolution:''});
  await assert.rejects(()=>verifyMathAnswer({...input,resolution:unavailable},{onTrace:trace=>{captured=trace;}}),error=>{
    assert.equal((error as Error).message,'MATH_REFERENCE_NOT_READY');
    assert.equal((error as any).mathTrace?.terminalStatus,'ERROR');
    return true;
  });
  assert.ok(captured);
  assert.equal(captured.events.at(-1)?.event,'TERMINAL_ERROR');
  assert.equal(captured.binding.sessionId,input.sessionId);
  assert.ok(captured.events.some((event:any)=>event.event==='REFERENCE_REJECTED'));
  assert.ok(captured.events.some((event:any)=>event.event==='ERROR'&&event.data.code==='MATH_REFERENCE_NOT_READY'));
});

test('reference rejection and answer verification share one application trace without repeating the reference calculation',async()=>{
  const badSpec:MathVerificationSpec={kind:'DERIVATIVE',expectedExpression:'2*x',sourceExpression:'x^3'};
  let rejectedTrace:any;
  const rejected=await resolveMathVerificationForAnswer({studentResponse:'-1/x^2',policy,policyInput:policy,specInput:badSpec,
    tenantId:'tenant-1',userId:'student-1',sessionId:'session-ref-invalid',itemId:'item-derivative',workshopId:'workshop-1',versionNumber:3,attemptNumber:1},
    {onTrace:trace=>{rejectedTrace=trace;}});
  assert.equal(rejected.resolution.capability,'INVALID_REFERENCE');assert.equal(rejected.traceRun,undefined);
  assert.equal(rejectedTrace.terminalStatus,'ERROR');
  assert.ok(rejectedTrace.events.some((event:any)=>event.event==='REFERENCE_VALIDATION_STARTED'));
  assert.ok(rejectedTrace.events.some((event:any)=>event.event==='EXACT_RATIONAL_PARSE'&&event.data.role==='reference'));
  assert.ok(rejectedTrace.events.some((event:any)=>event.event==='EXACT_RATIONAL'&&event.data.purpose==='DERIVATIVE_REFERENCE'));
  assert.equal(rejectedTrace.events.at(-1)?.event,'TERMINAL_ERROR');

  const rulesPolicy:MathVerificationPolicy={...policy,normalizationMode:'RULES_ONLY'};
  const prepared=await resolveMathVerificationForAnswer({...input,studentResponse:'5/6',policy:rulesPolicy,policyInput:rulesPolicy,specInput:spec});
  assert.ok(prepared.traceRun);
  const checked=await verifyMathAnswer({...input,studentResponse:'5/6',policy:rulesPolicy,resolution:prepared.resolution,traceRun:prepared.traceRun});
  assert.equal(checked.audit.traceId,prepared.traceRun!.traceId);
  const referenceIndex=checked.audit.trace!.events.findIndex(event=>event.event==='REFERENCE_VALIDATION_STARTED');
  const answerIndex=checked.audit.trace!.events.findIndex(event=>event.event==='RECEIVED'&&event.data.pass==='literal-response');
  assert.ok(referenceIndex>=0&&answerIndex>referenceIndex);
  assert.equal(checked.result.status,'VERIFIED');
});

test('student assessment returns teacher review and privately captures invalid math reference before transaction rollback',async()=>{
  const badSpec:MathVerificationSpec={kind:'DERIVATIVE',expectedExpression:'2*x',sourceExpression:'x^3'};
  let captured:any;let llmCalls=0;
  const result=await verifyWorkshopAnswer({pool:{} as any,tenantId:'tenant-1',userId:'student-1',sessionId:'session-invalid-ref',subjectId:'subject-1',
    workshopId:'workshop-1',versionNumber:3,title:'Álgebra',config:{},item:{id:'item-invalid-ref',question:'Deriva x^3.',mathVerification:badSpec,
      mathVerificationPolicy:{...policy,normalizationMode:'RULES_ONLY'}},studentMessage:'-1/x^2',hintsUsed:0,attempts:1},
    {onTrace:trace=>{captured=trace;},dispatch:async request=>{llmCalls++;return response(request,'');}});
  assert.equal(result.status,'REVIEW_REQUIRED');assert.equal(result.generatedBy,'teacher_required');
  assert.equal(result.verification.capability,'INVALID_REFERENCE');
  assert.equal(captured.terminalStatus,'ERROR');assert.ok(captured.events.some((event:any)=>event.event==='EXACT_RATIONAL'&&event.data.purpose==='DERIVATIVE_REFERENCE'));
  assert.equal(captured.events.at(-1)?.event,'TERMINAL_ERROR');assert.equal(llmCalls,0);
  assert.doesNotMatch(JSON.stringify(result),/mathtrace_|referenceHash|crossProductDifference/);
});

test('private file sink persists, reads back, rotates, rejects public paths, and keeps failures non-fatal to scoring',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'cb01t-math-trace-'));
  const createErrorTrace=(response:string)=>{
    const run=createMathVerificationTraceRun({studentResponse:response,policy,tenantId:'tenant-1',sessionId:`sink-${response}`,
      itemId:'item-1',workshopId:'workshop-1',versionNumber:3,attemptNumber:1,referenceInput:spec});
    run.record({stage:'decision',event:'ERROR',data:{code:'FIXTURE_FAILURE'}});
    return run.finish('ERROR');
  };
  try {
    const traces=[createErrorTrace('a'),createErrorTrace('b'),createErrorTrace('c')];
    const maxFileBytes=Math.max(...traces.map(trace=>Buffer.byteLength(JSON.stringify({schemaVersion:1,trace,
      replayInput:{studentResponse:'a',policy,spec}}))))+1;
    for(let index=0;index<traces.length;index++) await writePrivateMathTrace(traces[index],{directory,maxFileBytes,maxFiles:2,
      replayInput:{studentResponse:String.fromCharCode(97+index),policy,spec}});
    const restored=await readPrivateMathTrace(traces[2].traceId,{directory});
    assert.deepEqual(restored,traces[2]);
    const replayPackage=await readPrivateMathTracePackage(traces[2].traceId,{directory});
    assert.deepEqual(replayPackage?.replayInput,{studentResponse:'c',policy,spec});
    assert.equal(await readPrivateMathTrace(traces[0].traceId,{directory}),undefined,'La rotación conserva el máximo configurado de archivos.');
    assert.equal((await readdir(directory)).filter(name=>/^math-traces\.\d+\.jsonl$/.test(name)).length,2);
    await assert.rejects(()=>writePrivateMathTrace(traces[0],{directory:path.join(directory,'public','traces'),replayInput:{studentResponse:'a'}}),/MATH_TRACE_DIRECTORY_MUST_NOT_BE_PUBLIC/);
    const success=createMathVerificationTraceRun({studentResponse:'5/6',policy,tenantId:'tenant-1',sessionId:'sink-success',itemId:'item-1',
      workshopId:'workshop-1',versionNumber:3,attemptNumber:1,resolution:input.resolution}).finish('SUCCESS');
    await assert.rejects(()=>writePrivateMathTrace(success,{directory}),/MATH_TRACE_SINK_ACCEPTS_ERROR_TRACES_ONLY/);
  } finally { await rm(directory,{recursive:true,force:true}); }
});

test('local runtime persists an invalid-reference package outside the caller transaction for deterministic replay',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'cb01t-runtime-trace-'));
  const priorNodeEnv=process.env.NODE_ENV,priorTraceDir=process.env.MATH_TRACE_DIR,priorLocalAppData=process.env.LOCALAPPDATA,priorXdgStateHome=process.env.XDG_STATE_HOME;
  process.env.NODE_ENV='development';delete process.env.MATH_TRACE_DIR;process.env.LOCALAPPDATA=directory;process.env.XDG_STATE_HOME=directory;
  try {
    const badSpec:MathVerificationSpec={kind:'DERIVATIVE',expectedExpression:'2*x',sourceExpression:'x^3'};
    const prepared=await resolveMathVerificationForAnswer({studentResponse:'-1/x^2',policy,policyInput:policy,specInput:badSpec,
      tenantId:'tenant-1',userId:'student-1',sessionId:'runtime-invalid-ref',itemId:'item-derivative',workshopId:'workshop-1',versionNumber:3,attemptNumber:1});
    assert.equal(prepared.resolution.capability,'INVALID_REFERENCE');
    const traceDirectory=process.platform==='win32'?path.join(directory,'Daniela','math-traces'):path.join(directory,'daniela','math-traces');
    const file=path.join(traceDirectory,'math-traces.0.jsonl');
    const row=JSON.parse((await readFile(file,'utf8')).trim());
    const replay=await readPrivateMathTracePackage(row.trace.traceId);
    assert.equal(replay?.trace.terminalStatus,'ERROR');
    assert.deepEqual(replay?.replayInput,{studentResponse:'-1/x^2',policy,spec:badSpec});
    const replayedResolution=resolveMathVerification(replay!.replayInput as any);
    assert.equal(replayedResolution.capability,prepared.resolution.capability);
    assert.deepEqual(replayedResolution.reasons,prepared.resolution.reasons);
  } finally {
    if(priorNodeEnv===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=priorNodeEnv;
    if(priorTraceDir===undefined) delete process.env.MATH_TRACE_DIR; else process.env.MATH_TRACE_DIR=priorTraceDir;
    if(priorLocalAppData===undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA=priorLocalAppData;
    if(priorXdgStateHome===undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME=priorXdgStateHome;
    await rm(directory,{recursive:true,force:true});
  }
});

test('a failed injected error sink falls back to local replay storage without replacing the original math error',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'cb01t-trace-fallback-'));
  const priorNodeEnv=process.env.NODE_ENV,priorTraceDir=process.env.MATH_TRACE_DIR;
  process.env.NODE_ENV='development';process.env.MATH_TRACE_DIR=directory;
  try {
    const unavailable=resolveMathVerification({policy,spec:undefined,expectedSolution:''});
    await assert.rejects(()=>verifyMathAnswer({...input,resolution:unavailable},{onTrace:()=>{throw new Error('private sink unavailable');}}),error=>{
      assert.equal((error as Error).message,'MATH_REFERENCE_NOT_READY');return true;
    });
    const file=path.join(directory,'math-traces.0.jsonl');
    const row=JSON.parse((await readFile(file,'utf8')).trim());
    assert.equal(row.trace.terminalStatus,'ERROR');
    assert.equal(row.replayInput.studentResponse,input.studentResponse);
  } finally {
    if(priorNodeEnv===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=priorNodeEnv;
    if(priorTraceDir===undefined) delete process.env.MATH_TRACE_DIR; else process.env.MATH_TRACE_DIR=priorTraceDir;
    await rm(directory,{recursive:true,force:true});
  }
});

test('private trace sink failure does not alter the deterministic verdict; public student DTO never includes it',async()=>{
  const checked=await verifyMathAnswer({...input,studentResponse:'5/6',resolution:resolveMathVerification({policy,spec})},{onTrace:()=>{throw new Error('sink unavailable');}});
  assert.equal(checked.result.status,'VERIFIED');
  const publicDto=publicItemResult({item_id:'item-1',status:'CORRECT',config:{},verification:{diagnosis:{status:'CORRECT',feedback:'Correcto'},
    mathNormalization:checked.audit},cycle_index:0,highest_delivered_level:0,revision:1,max_points:10,points:'10'});
  const serialized=JSON.stringify(publicDto);
  assert.doesNotMatch(serialized,/mathtrace_|verificationResponse|referenceHash|crossProductDifference/);
});

test('trace buffer stays bounded and records truncation plus a terminal marker',async()=>{
  const longExpression='1+'.repeat(60)+'1';
  const checked=await verifyMathAnswer({...input,studentResponse:Array.from({length:64},()=>longExpression).join('\n'),
    resolution:resolveMathVerification({policy:{...policy,normalizationMode:'RULES_ONLY'},spec:{kind:'EXPRESSION',expectedExpression:'1'}})});
  const trace=checked.audit.trace!;
  assert.equal(trace.truncated,true);
  assert.ok(trace.droppedEvents>0);
  assert.ok(trace.events.some(event=>event.event==='TRACE_TRUNCATED'));
  assert.equal(trace.events.at(-1)?.event,'TERMINAL_SUCCESS');
  assert.ok(Buffer.byteLength(JSON.stringify(trace))<=128*1024);
  assert.ok(trace.events.length<=256);
});

test('supported deterministic answers and unsupported notation do not call the LLM',async()=>{
  let calls=0;
  const exact=await verifyMathAnswer({...input,studentResponse:'5/6'}, {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(exact.result.status,'VERIFIED');assert.equal(exact.audit.method,'RULES');assert.equal(calls,0);
  const exactRoot=await verifyMathAnswer({...input,studentResponse:'sqrt(4)',
    resolution:resolveMathVerification({policy,spec:{kind:'NUMERIC',expectedExpression:'2'}})}, {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(exactRoot.result.status,'VERIFIED');assert.equal(exactRoot.audit.method,'RULES');assert.equal(calls,0);
  const scientific=await verifyMathAnswer({...input,studentResponse:'1e3',
    resolution:resolveMathVerification({policy,spec:{kind:'NUMERIC',expectedExpression:'1000'}})}, {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(scientific.result.status,'VERIFIED');assert.equal(scientific.audit.method,'RULES');assert.equal(calls,0);
  const acceptedApproximation=await verifyMathAnswer({...input,studentResponse:'0.333',
    resolution:resolveMathVerification({policy,spec:{kind:'NUMERIC',expectedExpression:'1/3',numericAcceptance:{absoluteTolerance:0.001}}})},
    {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(acceptedApproximation.result.status,'VERIFIED');assert.equal(acceptedApproximation.audit.method,'RULES');assert.equal(calls,0);
  const irrationalApproximation=await verifyMathAnswer({...input,studentResponse:'1.4142',
    resolution:resolveMathVerification({policy,spec:{kind:'NUMERIC',expectedExpression:'sqrt(2)',numericAcceptance:{absoluteTolerance:0.00002}}})},
    {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(irrationalApproximation.result.status,'VERIFIED');assert.equal(irrationalApproximation.audit.method,'RULES');assert.equal(calls,0);
});

test('CB01B verifies reciprocal derivatives deterministically and retains the original domain hole',async()=>{
  let calls=0;
  const mathPolicy={...policy,normalizationMode:'RULES_ONLY'} as const;
  const mathSpec:MathVerificationSpec={kind:'DERIVATIVE',sourceExpression:'1/x',expectedExpression:'-1/x^2'};
  const resolution=resolveMathVerification({policy:mathPolicy,spec:mathSpec});
  assert.equal(resolution.capability,'READY');
  const checked=await verifyMathAnswer({...input,studentResponse:'-1/x^2',policy:mathPolicy,resolution},
    {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(checked.result.status,'VERIFIED');
  assert.equal(checked.needsReview,false);
  assert.equal(checked.audit.method,'RULES');
  assert.equal(checked.audit.trace?.events.some(event=>event.event==='EXACT_RATIONAL'&&event.data?.domainEqual===true),true);
  assert.equal(calls,0);

  const holeSpec:MathVerificationSpec={kind:'DERIVATIVE',sourceExpression:'(x^2-1)/(x-1)',expectedExpression:'1'};
  const holeResolution=resolveMathVerification({policy:mathPolicy,spec:holeSpec});
  assert.equal(holeResolution.capability,'INVALID_REFERENCE');
  assert.equal(holeResolution.requiresReview,true);
});

test('NM06B equation steps and unit conversions are decided by the deterministic engine without another model call',async()=>{
  let calls=0;
  const equationSpec:MathVerificationSpec={kind:'EQUATION',expectedExpression:'2*x+4=10'};
  const equation=await verifyMathAnswer({...input,studentResponse:'2*x+4=10 → 2*x=6 → x=3',
    resolution:resolveMathVerification({policy,spec:equationSpec})},{dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(equation.result.status,'VERIFIED');assert.equal(equation.audit.method,'RULES');assert.equal(calls,0);
  const wrongEquation=await verifyMathAnswer({...input,studentResponse:'2*x+4=10 → 2*x=8 → x=4',
    resolution:resolveMathVerification({policy,spec:equationSpec})},{dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(wrongEquation.result.status,'INCONSISTENT');assert.equal(wrongEquation.needsReview,false);assert.equal(calls,0);
  const quantitySpec:MathVerificationSpec={kind:'QUANTITY',expectedExpression:'1',unit:'m'};
  const quantity=await verifyMathAnswer({...input,studentResponse:'100 cm',resolution:resolveMathVerification({policy,spec:quantitySpec})},
    {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(quantity.result.status,'VERIFIED');assert.equal(quantity.audit.method,'RULES');assert.equal(calls,0);
  const missingUnit=await verifyMathAnswer({...input,studentResponse:'100',resolution:resolveMathVerification({policy,spec:quantitySpec})},
    {dispatch:async request=>{calls++;return response(request,'');}});
  assert.equal(missingUnit.result.status,'UNVERIFIABLE');assert.equal(missingUnit.needsReview,true);assert.equal(calls,0);
});

test('candidate drift and ambiguity require review; a faithful wrong answer remains inconsistent',async()=>{
  const drift=await verifyMathAnswer(input,{dispatch:async request=>response(request,candidate(input.studentResponse,'1/2+1/4'))});
  assert.equal(drift.result.status,'UNVERIFIABLE');
  assert.equal(drift.needsReview,true);
  const wrongSpec:MathVerificationSpec={kind:'NUMERIC',expectedExpression:'2'};
  const wrongResolution=resolveMathVerification({policy,spec:wrongSpec});
  const wrong=await verifyMathAnswer({...input,resolution:wrongResolution},{dispatch:async request=>response(request,candidate(input.studentResponse))});
  assert.equal(wrong.result.status,'INCONSISTENT');
  const ambiguousCandidate=JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:input.studentResponse.length,quote:input.studentResponse,
    kind:'EXPRESSION',normalizedExpression:'1/2+1/3',polarity:'UNCERTAIN',relationToPrevious:'NONE'}],ambiguities:[]});
  const ambiguous=await verifyMathAnswer(input,{dispatch:async request=>response(request,ambiguousCandidate)});
  assert.equal(ambiguous.result.status,'UNVERIFIABLE');assert.equal(ambiguous.needsReview,true);
  assert.equal(ambiguous.audit.candidateStatus,'AMBIGUOUS');
  assert.match(ambiguous.audit.transcriptPreview||'',/No se aceptó una transcripción/);
  assert.doesNotMatch(ambiguous.audit.transcriptPreview||'',/1\/2\+1\/3|5\/6/);
  await assert.rejects(()=>verifyMathAnswer(input,{dispatch:async request=>response(request,'not-json')}),error=>
    (error as any).code==='MATH_NORMALIZATION_INVALID'&&(error as any).status===503);
});
