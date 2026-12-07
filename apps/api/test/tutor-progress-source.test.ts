import test from 'node:test';
import assert from 'node:assert/strict';
import { LearningSession } from '@plataforma/domain';
import type { AgentRequest,AgentResponse } from '@plataforma/contracts';
import { applyTutorReply,applyTutorReplyWithMathVerification } from '../src/application/tutor-progress.js';
const cfg = { competencyIds:['comp'], maxHints:3, phases:[{name:'Paso',items:[{question:'Explica el concepto',hints:['Orienta'],expectedSolution:'Concepto'}]}] };
function session(){ return new LearningSession('ses','tenant','student','assignment',1); }
const reply:any = {reply:'Tu explicación distingue los conceptos.',action:'confirm_independent',answerStatus:'correct',sourceIds:[],referencedSources:[],blockedByKnowledge:false,generatedBy:'llm'};
test('Respuesta abierta correcta genera evidencia y avance controlado con contadores reales',()=>{
  const s=session(); const result=applyTutorReply(s,cfg,reply,'Mi explicación');
  assert.equal(result.nextAction,'advance_phase');
  assert.equal(s.totalAttempts,1);
  assert.equal(result.evidenceCandidate?.attempts,1);
  assert.equal(result.evidenceCandidate?.isIndependent,true);
});
test('Rechazo documental no penaliza intentos ni avanza',()=>{
  const s=session(); const result=applyTutorReply(s,cfg,{...reply,blockedByKnowledge:true,answerStatus:'not_attempted',action:'redirect_scope'},'Consulta');
  assert.equal(result.nextAction,'wait_student_reply');
  assert.equal(s.totalAttempts,0);
});
test('Pista usa contadores servidor y elimina independencia del intento posterior',()=>{
  const s=session(); applyTutorReply(s,cfg,{...reply,answerStatus:'not_attempted',action:'gradual_hint'},'Ayuda');
  const result=applyTutorReply(s,cfg,reply,'Solución');
  assert.equal(s.totalHints,1);
  assert.equal(result.evidenceCandidate?.isIndependent,false);
  assert.equal(result.evidenceCandidate?.hintsUsed,1);
});
test('Referencia numérica heredada verifica antes de aceptar el diagnóstico LLM',()=>{
  const numeric={...cfg,phases:[{name:'Fracciones',items:[{question:'Suma 1/2 y 1/3',expectedSolution:'5/6'}]}]};
  const wrong=applyTutorReply(session(),numeric,reply,'7/8');
  assert.equal(wrong.nextAction,'wait_student_reply');
  assert.equal(wrong.mathVerificationResult?.status,'INCONSISTENT');
  const right=applyTutorReply(session(),numeric,reply,'5/6');
  assert.equal(right.nextAction,'advance_phase');
});

test('NONE disables math verification in tutor progress even when a stale reference remains',()=>{
  const disabled={...cfg,phases:[{name:'Aritmética',items:[{question:'Calcula 2+2',expectedSolution:'4',
    mathVerification:{kind:'NUMERIC',expectedExpression:'4'},
    mathVerificationPolicy:{version:1,verificationMode:'NONE',normalizationMode:'RULES_ONLY'}}]}]};
  const result=applyTutorReply(session(),disabled,reply,'2+2=5');
  assert.equal(result.nextAction,'advance_phase');
  assert.equal(result.mathVerificationResult,undefined);
});

test('unusable explicit references escalate for review and preserve review evidence',()=>{
  const unusable={...cfg,phases:[{name:'Derivadas',items:[{question:'Deriva x^3',expectedSolution:'2*x',
    mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},
    mathVerification:{kind:'DERIVATIVE',expectedExpression:'2*x',sourceExpression:'x^3'}}]}]};
  const s=session();const result=applyTutorReply(s,unusable,reply,'3*x^2');
  assert.equal(result.nextAction,'escalate_teacher');
  assert.ok(result.evidenceCandidate);
  assert.ok(result.mathVerificationResult.reasons.includes('MATH_REFERENCE_INVALID'));
  assert.equal(s.attemptsCount,1);
});

test('legacy explicit LLM_ASSISTED policy uses one faithful transcription and advances only on deterministic verification',async()=>{
  const spoken='un medio más un tercio';
  const policy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'} as const;
  const config={...cfg,phases:[{name:'Fracciones',items:[{id:'legacy_fraction',question:'Suma 1/2 + 1/3',expectedSolution:'5/6',
    mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},mathVerificationPolicy:policy}]}]};
  let calls=0;let lastRequest:AgentRequest|undefined;
  const s=session();
  const result=await applyTutorReplyWithMathVerification(s,config,reply,spoken,{tenantId:'tenant',userId:'student',sessionId:'ses',
    workshopId:'workshop',versionNumber:1,itemId:'legacy_fraction',phaseIndex:0,itemIndex:0},{dispatch:async request=>{
      calls++;lastRequest=request;
      const output={version:1,statements:[{sourceStart:0,sourceEnd:spoken.length,quote:spoken,kind:'EXPRESSION',normalizedExpression:'1/2+1/3',
        polarity:'ASSERTED',relationToPrevious:'NONE'}],ambiguities:[]};
      return {requestId:request.requestId,correlationId:request.correlationId,agentType:'EvaluatorAgent',status:'COMPLETED',output:{reply:JSON.stringify(output)},
        observations:[],modelMetadata:{provider:'fixture',model:'fixture',promptVersion:'math-notation-normalizer-1'}} as AgentResponse;
    }});
  assert.equal(calls,1);assert.equal(lastRequest?.taskType,'normalize_math_notation');
  assert.equal(result.mathVerificationResult?.status,'VERIFIED');assert.equal(result.mathNormalizationAudit?.method,'LLM_ASSISTED');
  assert.equal(result.evidenceCandidate?.isIndependent,true);assert.equal(result.nextAction,'advance_phase');
});

test('legacy deterministic math evidence overrides TutorAgent not_attempted for explicit correct and incorrect answers',async()=>{
  const config={...cfg,phases:[{name:'Aritmética',items:[{id:'sum',question:'Calcula 2 + 2',expectedSolution:'4',
    mathVerification:{kind:'NUMERIC',expectedExpression:'4'},
    mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'}}]}]};
  const notAttempted={...reply,action:'socratic_question',answerStatus:'not_attempted'} as any;
  const binding={tenantId:'tenant',userId:'student',sessionId:'ses',workshopId:'workshop',versionNumber:1,itemId:'sum',phaseIndex:0,itemIndex:0};
  const correctSession=session();
  const correct=await applyTutorReplyWithMathVerification(correctSession,config,notAttempted,'2+2',{...binding});
  assert.equal(correct.mathVerificationResult?.status,'VERIFIED');
  assert.equal(correct.nextAction,'advance_phase');
  assert.equal(correctSession.attemptsCount,1);
  const incorrectSession=session();
  const incorrect=await applyTutorReplyWithMathVerification(incorrectSession,config,notAttempted,'2+2=5',{...binding});
  assert.equal(incorrect.mathVerificationResult?.status,'INCONSISTENT');
  assert.equal(incorrect.nextAction,'wait_student_reply');
  assert.equal(incorrectSession.attemptsCount,1);
});

test('legacy ambiguous normalization requests clarification without attempt and escalates a repeated ambiguity',async()=>{
  const spoken='equis más dos es cinco';
  const policy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'} as const;
  const config={...cfg,phases:[{name:'Ecuaciones',items:[{id:'legacy_equation',question:'Resuelve x + 2 = 5',expectedSolution:'3',
    mathVerification:{kind:'NUMERIC',expectedExpression:'3'},mathVerificationPolicy:policy}]}]};
  let calls=0;
  const ports={dispatch:async(request:AgentRequest)=>{
    calls++;
    const output={version:1,statements:[{sourceStart:0,sourceEnd:spoken.length,quote:spoken,kind:'EQUALITY_CHAIN',polarity:'UNCERTAIN',relationToPrevious:'NONE'}],
      ambiguities:['La notación admite más de una lectura.']};
    return {requestId:request.requestId,correlationId:request.correlationId,agentType:'EvaluatorAgent',status:'COMPLETED',output:{reply:JSON.stringify(output)},
      observations:[],modelMetadata:{provider:'fixture',model:'fixture',promptVersion:'math-notation-normalizer-1'}} as AgentResponse;
  }};
  const binding={tenantId:'tenant',userId:'student',sessionId:'ses',workshopId:'workshop',versionNumber:1,itemId:'legacy_equation',phaseIndex:0,itemIndex:0};
  const firstSession=session();
  const first=await applyTutorReplyWithMathVerification(firstSession,config,reply,spoken,binding,ports);
  assert.equal(first.mathNormalizationAudit?.candidateStatus,'AMBIGUOUS');
  assert.equal(first.nextAction,'wait_student_reply');assert.equal(first.mathReviewRequired,false);
  assert.equal(firstSession.attemptsCount,0);assert.equal(firstSession.totalAttempts,0);
  assert.match(first.tutorMessage,/No pude distinguir con seguridad/);
  const repeatedSession=session();
  const repeated=await applyTutorReplyWithMathVerification(repeatedSession,config,reply,spoken,{...binding,priorAmbiguityCount:1},ports);
  assert.equal(repeated.nextAction,'escalate_teacher');assert.equal(repeated.mathReviewRequired,true);
  assert.equal(repeatedSession.attemptsCount,0);assert.equal(repeatedSession.totalAttempts,0);
  assert.match(repeated.tutorMessage,/revisión docente/);assert.equal(calls,2);
});

test('CB01A direct scalar collection ambiguity asks for clarification without consuming an attempt or help',async()=>{
  const config={...cfg,phases:[{name:'Decimales',items:[{id:'scalar_decimal',question:'Escribe el decimal dos coma doce',expectedSolution:'2.12',
    mathVerification:{kind:'EXPRESSION',expectedExpression:'2.12'},
    mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'}}]}]};
  const s=session();
  const result=await applyTutorReplyWithMathVerification(s,config,{...reply,answerStatus:'uncertain',action:'socratic_question'},'(2,12)',
    {tenantId:'tenant',userId:'student',sessionId:'ses',workshopId:'workshop',versionNumber:1,itemId:'scalar_decimal',phaseIndex:0,itemIndex:0});
  assert.equal(result.mathVerificationResult?.status,'UNVERIFIABLE');
  assert.deepEqual(result.mathVerificationResult?.reasons,['MATH_SCALAR_RESPONSE_AMBIGUOUS_COLLECTION']);
  assert.equal(result.nextAction,'wait_student_reply');
  assert.equal(s.attemptsCount,0);
  assert.equal(s.hintsCount,0);
  assert.equal(s.totalAttempts,0);
  assert.equal(s.totalHints,0);
  assert.equal(result.mathReviewRequired,false);
  assert.equal(result.mathNormalizationAudit?.ambiguitySource,'INPUT_NOTATION');
  assert.match(result.tutorMessage,/reformúlala|notación/i);
});
