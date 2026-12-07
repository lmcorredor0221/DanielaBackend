import { LearningSession, MathEvaluatorEngine, resolveMathVerification } from '@plataforma/domain';
import type { MathVerificationResolution } from '@plataforma/domain';
import type { TutorTurnResult } from '@plataforma/contracts';
import type { TutorRuntimeReply } from './tutor-runtime.js';
import { isAmbiguousMathAudit, resolveMathVerificationForAnswer, verifyMathAnswer, type MathVerificationAudit, type MathVerificationPorts, type MathVerificationTraceRun } from './math-verification.service.js';

type MathCheck = Awaited<ReturnType<typeof verifyMathAnswer>>;
type MathBinding = {tenantId:string;userId:string;sessionId:string;workshopId:string;versionNumber:number;itemId:string;
  phaseIndex:number;itemIndex:number;priorAmbiguityCount?:number;usageContext?:import('@plataforma/contracts').AgentRequest['usageContext']};

/** The model describes an attempt; only this bounded server policy changes progress. */
export function applyTutorReply(session: LearningSession, config: any, reply: TutorRuntimeReply, studentMessage: string,
  precomputed?:{mathCheck?:MathCheck;priorAmbiguityCount?:number;resolution?:MathVerificationResolution}): TutorTurnResult & {mathVerificationResult?: any;mathNormalizationAudit?:MathVerificationAudit;mathReviewRequired?:boolean} {
  const phase = config.phases?.[session.currentPhaseIndex];
  const item = phase?.items?.[session.currentItemIndex];
  const result: TutorTurnResult & {mathVerificationResult?: any;mathNormalizationAudit?:MathVerificationAudit;mathReviewRequired?:boolean} = {
    agent:'TutorAgent', tutorMessage:reply.reply, interventionType:reply.action,
    nextAction:'wait_student_reply', observations:[`Respuesta: ${reply.generatedBy}; evidencia cualitativa: ${reply.answerStatus}`]
  };
  if (reply.blockedByKnowledge || reply.action === 'redirect_scope') {
    session.addMessage('ai',result.tutorMessage); return result;
  }
  if (reply.action === 'gradual_hint') {
    if(reply.answerStatus==='incorrect'||reply.answerStatus==='uncertain') session.recordAttempt();
    if(session.hintsCount < (config.maxHints ?? 3)) session.recordHint();
    else {result.tutorMessage='Ya utilizaste las pistas disponibles. Intenta explicar tu procedimiento o solicita revisión al docente.';result.interventionType='socratic_question';}
    session.addMessage('hint',result.tutorMessage); return result;
  }
  if (reply.answerStatus === 'not_attempted'&&!['VERIFIED','INCONSISTENT'].includes(precomputed?.mathCheck?.result.status||'')) {
    const ambiguousCheck=precomputed?.mathCheck;
    if(ambiguousCheck&&isAmbiguousMathAudit(ambiguousCheck.audit)) {
      const reviewRequired=(precomputed?.priorAmbiguityCount||0)>=1;
      result.mathVerificationResult=ambiguousCheck.result;
      result.mathNormalizationAudit=ambiguousCheck.audit;
      result.mathReviewRequired=reviewRequired;
      result.interventionType='socratic_question';
      result.nextAction=reviewRequired?'escalate_teacher':'wait_student_reply';
      result.tutorMessage=reviewRequired
        ?'La notación siguió ambigua después de pedir una reformulación. Dejé tu respuesta para revisión docente, sin descontar intentos ni ayudas.'
        :'No pude distinguir con seguridad la notación. Reformúlala con paréntesis, fracciones o pasos; conservas tus intentos y ayudas.';
      result.observations.push('Aclaración matemática neutral; la transcripción ambigua no se usa para calificar.');
      session.addMessage('ai',result.tutorMessage);
      return result;
    }
    session.addMessage('ai',result.tutorMessage); return result;
  }
  const ambiguousCheck=precomputed?.mathCheck;
  if(ambiguousCheck&&isAmbiguousMathAudit(ambiguousCheck.audit)) {
    const reviewRequired=(precomputed?.priorAmbiguityCount||0)>=1;
    result.mathVerificationResult=ambiguousCheck.result;
    result.mathNormalizationAudit=ambiguousCheck.audit;
    result.mathReviewRequired=reviewRequired;
    result.interventionType='socratic_question';
    result.nextAction=reviewRequired?'escalate_teacher':'wait_student_reply';
    result.tutorMessage=reviewRequired
      ?'La notación siguió ambigua después de pedir una reformulación. Dejé tu respuesta para revisión docente, sin descontar intentos ni ayudas.'
      :'No pude distinguir con seguridad la notación. Reformúlala con paréntesis, fracciones o pasos; conservas tus intentos y ayudas.';
    result.observations.push('Aclaración matemática neutral; la transcripción ambigua no se usa para calificar.');
    session.addMessage('ai',result.tutorMessage);
    return result;
  }
  session.recordAttempt();
  let verified = reply.answerStatus === 'correct';
  const mathResolution = precomputed?.resolution||resolveMathVerification({ policy:item?.mathVerificationPolicy, spec:item?.mathVerification, expectedSolution:item?.expectedSolution });
  if (mathResolution.requiresReview) {
    result.interventionType='socratic_question';
    result.nextAction='escalate_teacher';
    result.tutorMessage='No fue posible verificar la referencia matemática configurada. El docente debe revisarla antes de confirmar el resultado.';
    result.mathVerificationResult={status:'UNVERIFIABLE',reasons:mathResolution.reasons,expressions:[],method:'NONE',capability:mathResolution.capability};
    result.observations.push(`Revisión docente de referencia matemática: ${mathResolution.capability}`);
    // One durable review item is enough; repeated submissions cannot flood the evaluator queue.
    if(session.attemptsCount===1) result.evidenceCandidate={competencyId:item?.competencyId||config.competencyIds?.[0]||'c1',activityPhase:phase?.name||'Fase',
      studentMessage,hintsUsed:session.hintsCount,attempts:session.attemptsCount,isIndependent:false};
    session.addMessage('ai',result.tutorMessage);
    return result;
  }
  const mathSpec = mathResolution.spec;
  if (precomputed?.mathCheck && mathSpec) {
    result.mathVerificationResult=precomputed.mathCheck.result;
    result.mathNormalizationAudit=precomputed.mathCheck.audit;
    verified=precomputed.mathCheck.result.status==='VERIFIED';
    if(!verified) {
      result.interventionType='socratic_question';
      result.tutorMessage=precomputed.mathCheck.result.status==='INCONSISTENT'
        ?'La comprobación matemática encontró una inconsistencia. Revisa las igualdades y muestra el cálculo paso a paso.'
        :'No pude verificar de forma concluyente este procedimiento matemático. Muestra los pasos o solicita revisión al docente.';
      result.observations.push(`Verificación matemática: ${precomputed.mathCheck.result.status}`);
    }
  } else if (mathResolution.verificationMode === 'DETERMINISTIC' && mathSpec) {
    const verify = (MathEvaluatorEngine as any).verifyResponse;
    const math = typeof verify === 'function'
      ? verify.call(MathEvaluatorEngine, studentMessage, mathSpec)
      : {status:'UNVERIFIABLE',reasons:['Verificador matemático no disponible.'],expressions:[],method:'NONE'};
    result.mathVerificationResult = math;
    verified = math.status === 'VERIFIED';
    if (!verified) {
      result.interventionType='socratic_question';
      result.tutorMessage = math.status === 'INCONSISTENT'
        ? 'La comprobación matemática encontró una inconsistencia. Revisa las igualdades y muestra el cálculo paso a paso.'
        : 'No pude verificar de forma concluyente este procedimiento matemático. Muestra los pasos o solicita revisión al docente.';
      result.observations.push(`Verificación matemática: ${math.status}`);
    }
  }
  if (verified) {
    const independent=session.attemptsCount===1&&session.hintsCount===0;
    result.interventionType=independent?'confirm_independent':'confirm_assisted';
    // A verified expression may contradict the language model; keep feedback consistent.
    if(reply.answerStatus!=='correct') result.tutorMessage='La comprobación matemática verificó tu respuesta. Puedes continuar con el siguiente paso.';
    result.nextAction='advance_phase';
    result.evidenceCandidate={competencyId:item?.competencyId||config.competencyIds?.[0]||'c1',activityPhase:phase?.name||'Fase',studentMessage,hintsUsed:session.hintsCount,attempts:session.attemptsCount,isIndependent:independent};
  } else if(session.attemptsCount>=3) {
    result.nextAction='escalate_teacher';
    result.evidenceCandidate={competencyId:item?.competencyId||config.competencyIds?.[0]||'c1',activityPhase:phase?.name||'Fase',studentMessage,hintsUsed:session.hintsCount,attempts:session.attemptsCount,isIndependent:false};
  }
  session.addMessage('ai',result.tutorMessage);
  return result;
}

/** Legacy workshop adapter: the same deterministic authority and optional one-shot transcription used by V2. */
export async function applyTutorReplyWithMathVerification(session:LearningSession,config:any,reply:TutorRuntimeReply,studentMessage:string,
  binding:MathBinding,ports:MathVerificationPorts={},precomputed?:MathCheck,preResolvedMath?:MathVerificationResolution,traceRun?:MathVerificationTraceRun):Promise<TutorTurnResult & {mathVerificationResult?:any;mathNormalizationAudit?:MathVerificationAudit;mathReviewRequired?:boolean}> {
  const phase=config.phases?.[session.currentPhaseIndex];
  const item=phase?.items?.[session.currentItemIndex];
  let resolution:MathVerificationResolution;
  let activeTrace=traceRun;
  if(preResolvedMath) resolution=preResolvedMath;
  else {
    const prepared=await resolveMathVerificationForAnswer({studentResponse:studentMessage,policy:item?.mathVerificationPolicy,
      policyInput:item?.mathVerificationPolicy,specInput:item?.mathVerification,expectedSolution:item?.expectedSolution,
      tenantId:binding.tenantId,userId:binding.userId,sessionId:binding.sessionId,itemId:binding.itemId,workshopId:binding.workshopId,
      versionNumber:binding.versionNumber,attemptNumber:session.attemptsCount+1},ports);
    resolution=prepared.resolution;activeTrace=prepared.traceRun;
  }
  if(reply.blockedByKnowledge||reply.action==='redirect_scope'||reply.action==='gradual_hint'
    ||!resolution.spec||resolution.capability!=='READY'||resolution.verificationMode!=='DETERMINISTIC')
    return applyTutorReply(session,config,reply,studentMessage,{resolution});
  const checked=precomputed||await verifyMathAnswer({studentResponse:studentMessage,resolution,policy:item?.mathVerificationPolicy,
    tenantId:binding.tenantId,userId:binding.userId,sessionId:binding.sessionId,itemId:binding.itemId,workshopId:binding.workshopId,
    versionNumber:binding.versionNumber,attemptNumber:session.attemptsCount+1,usageContext:binding.usageContext,traceRun:activeTrace},ports);
  // applyTutorReply preserves neutral clarification for ambiguous/unverifiable text,
  // while a decisive mathematical result takes precedence over the LLM label.
  return applyTutorReply(session,config,reply,studentMessage,{mathCheck:checked,priorAmbiguityCount:binding.priorAmbiguityCount,resolution});
}
