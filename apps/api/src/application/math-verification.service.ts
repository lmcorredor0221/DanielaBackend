import crypto from 'node:crypto';
import type { AgentRequest, AgentResponse, MathVerificationPolicy, MathVerificationSpec } from '@plataforma/contracts';
import { MathEvaluatorEngine, resolveMathVerification, type MathVerificationResolution, type MathVerificationResult, type MathVerificationTraceCollector, type MathVerificationTraceEvent } from '@plataforma/domain';
import { buildMathNotationPrompt, validateMathNotationCandidate, type MathNotationValidationResult } from '@plataforma/agents';
import { TutorRuntimeError } from './tutor-runtime.js';
import { createLogger } from '../observability/logger.js';
import { writePrivateMathTrace } from '../observability/math-trace-sink.js';

export interface MathVerificationBinding {
  tenantId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;attemptNumber:number;
  responseHash:string;verificationResponseHash:string;referenceHash:string;policyHash:string;
}

export interface MathVerificationAudit {
  version:1;status:'RULES_VERIFIED'|'RULES_INCONSISTENT'|'RULES_UNVERIFIABLE'|'LLM_VERIFIED'|'LLM_INCONSISTENT'|'LLM_UNVERIFIABLE'|'REVIEW_REQUIRED';
  originalHash:string;candidateHash:string;verificationResponse:string;referenceHash:string;policyHash:string;
  result:MathVerificationResult;reasons:string[];method:'RULES'|'LLM_ASSISTED';
  ambiguitySource?:'INPUT_NOTATION';
  candidateText?:string;candidateStatus?:MathNotationValidationResult['status'];
  transcriptPreview?:string;
  transformations?:string[];model?:string;provider?:string;promptVersion?:string;requestId?:string;correlationId?:string;
  usage?:Record<string,number>;binding:MathVerificationBinding;bindingHash:string;
  traceId?:string;trace?:MathVerificationTrace;
}

/** Existing candidate ambiguity remains supported; direct input ambiguity is tracked separately. */
export function isAmbiguousMathAudit(audit?:Pick<MathVerificationAudit,'candidateStatus'|'ambiguitySource'>|null):boolean {
  return audit?.candidateStatus==='AMBIGUOUS'||audit?.ambiguitySource==='INPUT_NOTATION';
}

export interface MathVerificationTrace {
  schemaVersion:1;traceId:string;operation:'ANSWER_VERIFICATION';terminalStatus:'SUCCESS'|'ERROR';createdAt:string;durationMs:number;
  binding:{tenantId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;attemptNumber:number;responseHash:string;referenceHash:string;policyHash:string};
  engineVersion:'math-evaluator-rational-1';events:Array<MathVerificationTraceEvent & {sequence:number;elapsedMs:number}>;truncated:boolean;droppedEvents:number;
}
export interface MathVerificationPorts {
  dispatch?(request:AgentRequest):Promise<AgentResponse>;
  /** Private audit adapter. Failure is deliberately non-fatal to mathematical assessment. */
  onTrace?(trace:MathVerificationTrace,replayInput?:MathVerificationReplayInput):void|Promise<void>;
}

export interface MathVerificationReplayInput {studentResponse:string;policy?:unknown;spec?:unknown;expectedSolution?:unknown;}

export interface MathVerificationTraceContextInput {
  studentResponse:string;policy?:MathVerificationPolicy;tenantId:string;userId?:string;sessionId:string;itemId:string;workshopId:string;
  versionNumber:number;attemptNumber:number;referenceInput?:unknown;resolution?:MathVerificationResolution;
  resolverInput?:MathVerificationReplayInput;
}
export interface MathVerificationTraceRun {
  readonly traceId:string;
  record(event:MathVerificationTraceEvent):void;
  collector(pass:string):MathVerificationTraceCollector;
  setResolution(resolution:MathVerificationResolution):void;
  privateReplayInput():MathVerificationReplayInput;
  finish(terminalStatus:'SUCCESS'|'ERROR'):MathVerificationTrace;
}

const hash=(value:string)=>crypto.createHash('sha256').update(value).digest('hex');
const stableJson=(value:any):string=>Array.isArray(value)?`[${value.map(stableJson).join(',')}]`
  :value&&typeof value==='object'?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`:JSON.stringify(value);
const notationCue=/(?:[×÷−]|[⁰¹²³⁴⁵⁶⁷⁸⁹]|\d,\d|\b(?:un\s+medio|una\s+mitad|la\s+mitad|dos\s+tercios|un\s+tercio|tres\s+cuartos|un\s+cuarto|ra[ií]z(?:\s+cuadrada)?|equis|multiplicado\s+por|dividido\s+(?:entre|por)|al\s+cuadrado|al\s+cubo|m[aá]s|menos)\b)/iu;
const formatFailureReasons=new Set(['CANDIDATE_EMPTY','CANDIDATE_TOO_LONG','CANDIDATE_JSON_INVALID','CANDIDATE_SCHEMA_INVALID']);
const mathTraceLogger=createLogger('math-verification');
const localMathTraceSinkEnabled=()=>process.env.NODE_ENV!=='production'&&(process.env.NODE_ENV!=='test'||Boolean(process.env.MATH_TRACE_DIR));

export function createMathVerificationTraceRun(input:MathVerificationTraceContextInput):MathVerificationTraceRun {
  const traceId=`mathtrace_${crypto.randomUUID().replace(/-/g,'')}`,started=process.hrtime.bigint(),createdAt=new Date().toISOString();
  const responseHash=hash(input.studentResponse),policyHash=hash(stableJson(input.policy??null));
  let referenceHash=hash(stableJson(input.referenceInput??input.resolution?.spec??null));
  let completed:MathVerificationTrace|undefined;
  const events:Array<MathVerificationTraceEvent & {sequence:number;elapsedMs:number}>=[];let bytes=0,droppedEvents=0,truncated=false;
  const append=(event:MathVerificationTraceEvent)=>{
    const entry={...event,sequence:events.length+1,elapsedMs:Number(process.hrtime.bigint()-started)/1e6};
    const size=Buffer.byteLength(JSON.stringify(entry));
    // Reserve room for the envelope, truncation marker and mandatory terminal event.
    if(events.length>=254||bytes+size>120*1024){droppedEvents++;truncated=true;return;}
    events.push(entry);bytes+=size;
  };
  const record=(event:MathVerificationTraceEvent)=>append(event);
  const collector=(pass:string):MathVerificationTraceCollector=>({record(event){record({...event,data:{pass,...(event.data||{})}});}});
  const finish=(terminalStatus:'SUCCESS'|'ERROR'):MathVerificationTrace=>{
    if(completed) return completed;
    if(truncated&&events.length<255)events.push({stage:'trace',event:'TRACE_TRUNCATED',data:{droppedEvents,retainedEvents:events.length,retainedBytes:bytes,limits:{events:256,bytes:128*1024}},
      sequence:events.length+1,elapsedMs:Number(process.hrtime.bigint()-started)/1e6});
    const terminal={stage:'trace',event:terminalStatus==='SUCCESS'?'TERMINAL_SUCCESS':'TERMINAL_ERROR',data:{terminalStatus}};
    const entry={...terminal,sequence:events.length+1,elapsedMs:Number(process.hrtime.bigint()-started)/1e6};
    if(events.length>=256){events.pop();entry.sequence=events.length+1;truncated=true;droppedEvents++;}
    events.push(entry);
    completed={schemaVersion:1,traceId,operation:'ANSWER_VERIFICATION',terminalStatus,createdAt,durationMs:Number(process.hrtime.bigint()-started)/1e6,
      binding:{tenantId:input.tenantId,sessionId:input.sessionId,itemId:input.itemId,workshopId:input.workshopId,versionNumber:input.versionNumber,
        attemptNumber:input.attemptNumber,responseHash,referenceHash,policyHash},engineVersion:'math-evaluator-rational-1',events,truncated,droppedEvents};
    return completed;
  };
  const privateReplayInput=()=>JSON.parse(JSON.stringify(input.resolverInput||{
    studentResponse:input.studentResponse,policy:input.policy,spec:input.resolution?.spec
  })) as MathVerificationReplayInput;
  return {traceId,record,collector,finish,privateReplayInput,setResolution(value:MathVerificationResolution){if(value.spec)referenceHash=hash(stableJson(value.spec));}};
}

export async function finalizeMathVerificationTrace(trace:MathVerificationTraceRun,terminalStatus:'SUCCESS'|'ERROR',ports:MathVerificationPorts={},errorCode?:string) {
  if(errorCode)trace.record({stage:'decision',event:'ERROR',data:{code:errorCode}});
  const completed=trace.finish(terminalStatus);
  if(terminalStatus==='ERROR') {
    mathTraceLogger.error({traceId:completed.traceId,tenantId:completed.binding.tenantId,sessionId:completed.binding.sessionId,
      itemId:completed.binding.itemId,workshopId:completed.binding.workshopId,versionNumber:completed.binding.versionNumber,
      attemptNumber:completed.binding.attemptNumber,responseHash:completed.binding.responseHash,referenceHash:completed.binding.referenceHash,
      policyHash:completed.binding.policyHash,errorCode:errorCode||'MATH_VERIFICATION_ERROR',traceStatus:completed.terminalStatus,
      eventCount:completed.events.length,durationMs:completed.durationMs,truncated:completed.truncated},'Math verification trace ended with an error');
  }
  try {
    const replayInput=trace.privateReplayInput();
    if(ports.onTrace) await ports.onTrace(completed,replayInput);
    else if(terminalStatus==='ERROR'&&localMathTraceSinkEnabled()) await writePrivateMathTrace(completed,{replayInput});
  } catch {
    mathTraceLogger.warn({traceId:completed.traceId,traceSink:ports.onTrace?'injected':'local-private-file',failure:true},'Private math trace sink failed');
    if(terminalStatus==='ERROR'&&ports.onTrace&&localMathTraceSinkEnabled()) {
      try { await writePrivateMathTrace(completed,{replayInput:trace.privateReplayInput()}); }
      catch { mathTraceLogger.error({traceId:completed.traceId,traceSink:'local-private-file',failure:true},'Local private math trace fallback failed'); }
    }
  }
  return completed;
}

/** Start the run before reference resolution so the resolver and answer check share one ID and collector. */
export async function resolveMathVerificationForAnswer(input:MathVerificationTraceContextInput & {
  policyInput?:unknown;specInput?:unknown;expectedSolution?:unknown;
},ports:MathVerificationPorts={}) {
  const trace=createMathVerificationTraceRun({...input,referenceInput:input.specInput??input.expectedSolution??null,
    resolverInput:{studentResponse:input.studentResponse,policy:input.policyInput??input.policy,spec:input.specInput,expectedSolution:input.expectedSolution}});
  try {
    const resolution=resolveMathVerification({policy:input.policyInput,spec:input.specInput,expectedSolution:input.expectedSolution,
      traceCollector:trace.collector('reference-resolution')});
    trace.setResolution(resolution);
    if(resolution.capability==='DISABLED') return {resolution,traceRun:undefined};
    if(!resolution.spec||resolution.capability!=='READY'||resolution.verificationMode!=='DETERMINISTIC') {
      await finalizeMathVerificationTrace(trace,'ERROR',ports,`MATH_REFERENCE_${resolution.capability}`);
      return {resolution,traceRun:undefined};
    }
    return {resolution,traceRun:trace};
  } catch(error) {
    const code=typeof error==='object'&&error&&'code' in error?String((error as any).code):error instanceof Error?error.message:'MATH_REFERENCE_RESOLUTION_ERROR';
    await finalizeMathVerificationTrace(trace,'ERROR',ports,code);
    throw error;
  }
}

function isTransientFormatFailure(reasons:string[]) { return reasons.some(reason=>formatFailureReasons.has(reason)); }

function makeBinding(input:{tenantId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;attemptNumber:number;
  response:string;verificationResponse:string;spec:MathVerificationSpec;policy?:MathVerificationPolicy}) {
  const binding:MathVerificationBinding={tenantId:input.tenantId,sessionId:input.sessionId,itemId:input.itemId,workshopId:input.workshopId,
    versionNumber:input.versionNumber,attemptNumber:input.attemptNumber,responseHash:hash(input.response),
    verificationResponseHash:hash(input.verificationResponse),referenceHash:hash(stableJson(input.spec)),policyHash:hash(stableJson(input.policy??null))};
  return {binding,bindingHash:hash(stableJson(binding))};
}

/** One deterministic check for the literal response; at most one faithful transcription and one check of its candidate. */
async function verifyMathAnswerCore(input:{studentResponse:string;resolution:MathVerificationResolution;policy?:MathVerificationPolicy;
  tenantId:string;userId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;attemptNumber:number;
  usageContext?:AgentRequest['usageContext']},ports:MathVerificationPorts={},trace:MathVerificationTraceRun):Promise<{result:MathVerificationResult;audit:MathVerificationAudit;verificationResponse:string;needsReview:boolean}> {
  const spec=input.resolution.spec;
  trace.record({stage:'capability',event:input.resolution.capability==='READY'?'REFERENCE_READY':'REFERENCE_REJECTED',data:{capability:input.resolution.capability,
    verificationMode:input.resolution.verificationMode,reasons:[...input.resolution.reasons],specKind:spec?.kind||null}});
  if(!spec||input.resolution.capability!=='READY') throw new Error('MATH_REFERENCE_NOT_READY');
  const originalHash=hash(input.studentResponse),referenceHash=hash(stableJson(spec)),policyHash=hash(stableJson(input.policy??null));
  const firstCheck=MathEvaluatorEngine.verifyResponse(input.studentResponse,spec,trace.collector('literal-response'));
  let candidateText:string|undefined,candidateStatus:MathNotationValidationResult['status']|undefined;
  let ambiguitySource:MathVerificationAudit['ambiguitySource'];
  let transcriptPreview:string|undefined;
  let transformations:string[]|undefined,model:string|undefined,provider:string|undefined,promptVersion:string|undefined;
  let requestId:string|undefined,correlationId:string|undefined,usage:Record<string,number>|undefined;
  let result=firstCheck,verificationResponse=input.studentResponse,method:'RULES'|'LLM_ASSISTED'='RULES';
  let needsReview=firstCheck.status==='UNVERIFIABLE';
  if(firstCheck.reasons.includes('MATH_SCALAR_RESPONSE_AMBIGUOUS_COLLECTION')) {
    ambiguitySource='INPUT_NOTATION';
    transcriptPreview='La respuesta puede interpretarse como una colección; este campo requiere una expresión escalar.';
  }

  const mayTranscribe=input.resolution.normalizationMode==='LLM_ASSISTED'
    &&firstCheck.status==='UNVERIFIABLE'
    &&firstCheck.reasons.some(reason=>reason==='MATH_RESPONSE_NOT_PARSEABLE'||reason==='MATH_OUTSIDE_SUPPORTED_DOMAIN')
    &&notationCue.test(input.studentResponse);
  if(mayTranscribe) {
    method='LLM_ASSISTED';
    trace.record({stage:'normalization',event:'LLM_TRANSCRIPTION_REQUESTED',data:{reason:firstCheck.reasons,notationCueMatched:true}});
    const prompt=buildMathNotationPrompt({studentResponse:input.studentResponse});
    requestId=`mathnorm_${crypto.randomUUID().replace(/-/g,'')}`;
    correlationId=`mathnorm_${input.sessionId}_${input.itemId}_${originalHash.slice(0,12)}`;
    let response:AgentResponse;
    try {
      response=await (ports.dispatch||((request:AgentRequest)=>(import('../services/ai-runtime.js').then(({AiRuntime})=>AiRuntime.dispatch(request)))))(
        {requestId,correlationId,tenantId:input.tenantId,userId:input.userId,sessionId:input.sessionId,agentType:'EvaluatorAgent',
          taskType:'normalize_math_notation',policyVersion:'math-notation-normalizer-1',usageContext:{...input.usageContext,stage:'math_notation_normalization'},
          contextReferences:[],input:{systemPrompt:'Eres un transcriptor matemático fiel. No resuelvas ni califiques.',prompt},
          constraints:{language:'es',maxOutputTokens:2000,temperature:0,requireLiveProvider:true,maxAttempts:1}});
      if(response.status!=='COMPLETED'||typeof response.output?.reply!=='string'||['mock','mock-provider'].includes(response.modelMetadata?.provider||''))
        throw new Error('El proveedor no entregó una transcripción utilizable.');
    } catch {
      trace.record({stage:'normalization',event:'LLM_TRANSCRIPTION_FAILED',data:{requestId,correlationId,reason:'PROVIDER_UNAVAILABLE'}});
      throw new TutorRuntimeError('MATH_NORMALIZATION_UNAVAILABLE','No pudimos leer con seguridad tu notación. Conservamos la respuesta; puedes volver a enviarla sin perder ayudas.',503);
    }
    candidateText=response.output.reply;
    const validated=validateMathNotationCandidate({studentResponse:input.studentResponse,candidateText});
    candidateStatus=validated.status;
    trace.record({stage:'normalization',event:'LLM_CANDIDATE_VALIDATED',data:{requestId,correlationId,status:validated.status,reasons:validated.reasons,
      candidateHash:hash(candidateText),provider:response.modelMetadata?.provider||null,model:response.modelMetadata?.model||null}});
    if(validated.status==='AMBIGUOUS') transcriptPreview='No se aceptó una transcripción: la propuesta resultó ambigua.';
    else if(validated.status==='REJECTED') transcriptPreview='No se aceptó una transcripción porque no superó la validación de fidelidad.';
    if(response.modelMetadata) {
      model=response.modelMetadata.model;provider=response.modelMetadata.provider;promptVersion=response.modelMetadata.promptVersion;
    }
    if(response.usage) usage=Object.fromEntries(['inputTokens','outputTokens','cachedTokens','latencyMs','estimatedCostUsd']
      .filter(key=>Number.isFinite((response.usage as any)[key])&&(response.usage as any)[key]>=0).map(key=>[key,(response.usage as any)[key]]));
    if(validated.status==='REJECTED') {
      if(isTransientFormatFailure(validated.reasons))
        throw new TutorRuntimeError('MATH_NORMALIZATION_INVALID','La transcripción llegó incompleta. Conservamos tu respuesta; vuelve a intentarlo sin perder ayudas.',503);
      result={status:'UNVERIFIABLE',reasons:validated.reasons,expressions:firstCheck.expressions,method:'NONE'};
      needsReview=true;
    } else if(validated.status==='AMBIGUOUS') {
      result={status:'UNVERIFIABLE',reasons:validated.reasons,expressions:firstCheck.expressions,method:'NONE'};
      needsReview=true;
    } else if(validated.statements.some(statement=>statement.polarity!=='ASSERTED'||statement.relationToPrevious!=='NONE')) {
      result={status:'UNVERIFIABLE',reasons:['MATH_TRANSCRIPTION_REQUIRES_SEMANTIC_REVIEW'],expressions:firstCheck.expressions,method:'NONE'};
      needsReview=true;
    } else {
      transformations=validated.statements.filter(statement=>statement.normalizedExpression!==statement.quote).map(statement=>statement.quote);
      verificationResponse=validated.statements.map(statement=>statement.normalizedExpression!).join('; ');
      result=MathEvaluatorEngine.verifyResponse(verificationResponse,spec,trace.collector('normalized-candidate'));
      needsReview=result.status==='UNVERIFIABLE';
    }
  }

  const {binding,bindingHash}=makeBinding({...input,response:input.studentResponse,verificationResponse,spec,policy:input.policy});
  const status=Math.abs(result.status==='VERIFIED'?1:0)
    ?(method==='RULES'?'RULES_VERIFIED':'LLM_VERIFIED')
    :result.status==='INCONSISTENT'?(method==='RULES'?'RULES_INCONSISTENT':'LLM_INCONSISTENT')
      :needsReview?'REVIEW_REQUIRED':(method==='RULES'?'RULES_UNVERIFIABLE':'LLM_UNVERIFIABLE');
  const audit:MathVerificationAudit={version:1,status,originalHash,candidateHash:hash(verificationResponse),verificationResponse,
    referenceHash,policyHash,result,reasons:[...result.reasons],method,...(ambiguitySource?{ambiguitySource}:{}),...(candidateText?{candidateText}:{}),...(candidateStatus?{candidateStatus}:{}),
    ...(transcriptPreview?{transcriptPreview}:{}),
    ...(transformations?{transformations}:{}),...(model?{model}:{}),...(provider?{provider}:{}),...(promptVersion?{promptVersion}:{}),
    ...(requestId?{requestId}:{}),...(correlationId?{correlationId}:{}),...(usage?{usage}:{}),binding,bindingHash};
  return {result,audit,verificationResponse,needsReview};
}

export async function verifyMathAnswer(input:{studentResponse:string;resolution:MathVerificationResolution;policy?:MathVerificationPolicy;traceRun?:MathVerificationTraceRun;
  tenantId:string;userId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;attemptNumber:number;
  usageContext?:AgentRequest['usageContext']},ports:MathVerificationPorts={}):Promise<{result:MathVerificationResult;audit:MathVerificationAudit;verificationResponse:string;needsReview:boolean}> {
  const trace=input.traceRun||createMathVerificationTraceRun(input);
  trace.setResolution(input.resolution);
  try {
    const checked=await verifyMathAnswerCore(input,ports,trace);
    const completed=await finalizeMathVerificationTrace(trace,'SUCCESS',ports);
    const audit={...checked.audit,traceId:completed.traceId,trace:completed};
    mathTraceLogger.info({traceId:completed.traceId,tenantId:input.tenantId,sessionId:input.sessionId,itemId:input.itemId,workshopId:input.workshopId,
      versionNumber:input.versionNumber,attemptNumber:input.attemptNumber,responseHash:completed.binding.responseHash,referenceHash:completed.binding.referenceHash,
      policyHash:completed.binding.policyHash,result:checked.result.status,traceStatus:completed.terminalStatus,eventCount:completed.events.length,
      durationMs:completed.durationMs,truncated:completed.truncated},'Math verification trace completed');
    return {...checked,audit};
  } catch(error) {
    const code=typeof error==='object'&&error&&'code' in error?String((error as any).code):error instanceof Error?error.message:'MATH_VERIFICATION_ERROR';
    const completed=await finalizeMathVerificationTrace(trace,'ERROR',ports,code);
    if(error&&typeof error==='object')try{Object.defineProperty(error,'mathTrace',{value:completed,enumerable:false,configurable:true});}catch{/* frozen third-party errors remain unchanged */}
    throw error;
  }
}

export function isBoundMathAudit(value:unknown,expected:{tenantId:string;sessionId:string;itemId:string;workshopId:string;versionNumber:number;
  attemptNumber:number;response:string;spec:MathVerificationSpec;policy?:MathVerificationPolicy}):value is MathVerificationAudit {
  if(!value||typeof value!=='object')return false;
  const audit=value as MathVerificationAudit;
  if(audit.version!==1||!audit.binding||!audit.result||!['VERIFIED','INCONSISTENT','UNVERIFIABLE'].includes(audit.result.status))return false;
  const {binding,bindingHash}=makeBinding({...expected,verificationResponse:audit.verificationResponse,spec:expected.spec,policy:expected.policy});
  return stableJson(audit.binding)===stableJson(binding)&&audit.bindingHash===bindingHash
    &&audit.originalHash===binding.responseHash&&audit.candidateHash===binding.verificationResponseHash
    &&audit.referenceHash===binding.referenceHash&&audit.policyHash===binding.policyHash
    &&Array.isArray(audit.result.reasons)&&Array.isArray(audit.result.expressions);
}
