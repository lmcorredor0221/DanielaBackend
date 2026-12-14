import {graphCase} from '@plataforma/contracts';
import crypto from 'node:crypto';
import { ItemAssessmentSpecSchema, resolveEffectiveResponsePolicy, resolveResponseDemand, resolveWorkshopLanguage, workshopMessage } from '@plataforma/contracts';
import { recordHelpCycleAnswer, requireHelpCycleReview, type HelpCycleState } from '@plataforma/domain';
import { verifyWorkshopAnswer, type WorkshopAnswerVerificationInput, type WorkshopAnswerVerifierPorts } from './workshop-answer-verifier.js';
import { TutorRuntimeError, type TutorRuntime } from './tutor-runtime.js';
import { resolvePedagogicalAssessment, type SupportHint } from '@plataforma/contracts';
import { isAmbiguousMathAudit } from './math-verification.service.js';

/** Single decision boundary for the preview and published adapters. No persistence here. */
export async function processQuestionResponse(input:WorkshopAnswerVerificationInput & {state:HelpCycleState;unableToAnswer?:boolean;previousVerification?:any},ports:WorkshopAnswerVerifierPorts={}) {
  const language=resolveWorkshopLanguage(input.config.language??input.config.lang);
  const effectiveResponsePolicy=resolveEffectiveResponsePolicy(input.config,input.item);
  const pedagogical=Boolean(effectiveResponsePolicy);
  const policy=effectiveResponsePolicy?.policy;
  const previous=input.previousVerification;
  const previousSpec=ItemAssessmentSpecSchema.safeParse(input.item.assessmentSpec);
  const previousSpecHash=previousSpec.success?crypto.createHash('sha256').update(JSON.stringify(previousSpec.data)).digest('hex'):null;
  const previousAnswer=String(input.previousResponses?.at(-1)||'').normalize('NFKC').replace(/\s+/g,' ').trim().toLocaleLowerCase();
  const currentAnswer=String(input.studentMessage||'').normalize('NFKC').replace(/\s+/g,' ').trim().toLocaleLowerCase();
  const currentAnswerHash=crypto.createHash('sha256').update(String(input.studentMessage||'')).digest('hex');
  const priorSpecHash=previous?.details?.forensicAudit?.specHash;
  const reusable=['CORRECT','PARTIAL','INCORRECT','NEEDS_CLARIFICATION'].includes(previous?.status)
    &&Boolean(previous?.diagnosis?.requirements?.length)&&Boolean(previousSpecHash)
    &&priorSpecHash===previousSpecHash&&previousAnswer===currentAnswer&&Boolean(currentAnswer);
  const reusableMathAmbiguity=previous?.status==='NEEDS_CLARIFICATION'
    &&previous?.details?.mathClarificationOnly===true
    &&isAmbiguousMathAudit(previous?.details?.mathNormalization)
    &&previous?.details?.mathNormalization?.originalHash===currentAnswerHash;
  const verdict=input.unableToAnswer?{status:'INCORRECT' as const,reasons:['EXPLICIT_UNABLE_TO_ANSWER'],confidence:100,
    verification:{declaredUnable:true},feedback:workshopMessage(language,'unableAnswer'),generatedBy:'student_declaration' as const,diagnosis:undefined}:
    reusable?{status:previous.status,reasons:previous.reasons||[],confidence:previous.confidence??0,
      verification:{...(previous.details||{}),identicalResponseReused:true},feedback:previous.diagnosis.feedback,
      generatedBy:priorSpecHash&&previous.details?.forensicAudit?.provider?'llm' as const:'deterministic' as const,diagnosis:previous.diagnosis}:
    reusableMathAmbiguity?{status:'NEEDS_CLARIFICATION' as const,reasons:previous.reasons||['MATH_NOTATION_AMBIGUOUS'],confidence:0,
      verification:{...(previous.details||{}),identicalResponseReused:true},feedback:workshopMessage(language,'mathNotationClarification'),
      generatedBy:'llm' as const,diagnosis:undefined}:
    await verifyWorkshopAnswer(input,ports);
  const mathAmbiguity=verdict.status==='NEEDS_CLARIFICATION'
    &&isAmbiguousMathAudit((verdict.verification as any)?.mathNormalization);
  if(mathAmbiguity) {
    const priorCount=Number(previous?.details?.mathClarificationCount||0);
    const clarificationCount=Math.min(2,priorCount+1);
    const details={...(verdict.verification||{}),mathClarificationOnly:true,mathClarificationCount:clarificationCount};
    if(clarificationCount<2) {
      const clarification={...verdict,verification:details,
        feedback:workshopMessage(language,'mathNotationClarification')};
      return {state:input.state,verdict:clarification,
        verification:{status:'NEEDS_CLARIFICATION',reasons:clarification.reasons,confidence:0,diagnosis:undefined,details},
        reply:clarification.feedback,interventionType:'clarification'};
    }
    const reviewed=requireHelpCycleReview(input.state);
    const reviewVerdict={...verdict,status:'REVIEW_REQUIRED' as const,reasons:['MATH_NOTATION_REMAINS_AMBIGUOUS'],confidence:0,
      generatedBy:'teacher_required' as const,feedback:workshopMessage(language,'mathNotationClarificationReview')};
    return {state:reviewed,verdict:reviewVerdict,
      verification:{status:'REVIEW_REQUIRED',reasons:reviewVerdict.reasons,confidence:0,diagnosis:undefined,details},
      reply:reviewVerdict.feedback,interventionType:'teacher_review'};
  }
  let state=recordHelpCycleAnswer(input.state,verdict.status==='REVIEW_REQUIRED'?'UNRESOLVED':verdict.status,
    policy?{allowRevision:true,attempt:input.attempts,maxAttempts:policy.maxAttemptsPerItem}:undefined);
  if(input.item.assessmentSpec?.version===4&&state.status==='INCORRECT_EXHAUSTED')state={...state,status:'AWAITING_REVISION'};
  const verification={status:verdict.status,reasons:verdict.reasons,confidence:verdict.confidence,diagnosis:verdict.diagnosis,details:verdict.verification};
  let reply=pedagogical?verdict.feedback:verdict.status==='CORRECT'?workshopMessage(language,'questionVerified'):verdict.status==='REVIEW_REQUIRED'?
    workshopMessage(language,'reviewPending'):state.status==='INCORRECT_EXHAUSTED'?
    workshopMessage(language,'questionExhausted'):workshopMessage(language,'nextHint');
  if(policy&&state.status==='AWAITING_REVISION'&&state.cycleIndex>=(policy.maxHelpDeliveries??3)) {
    const feedback=pedagogical?verdict.feedback:reply;
    const template=workshopMessage(language,'hintsAttemptsCount').replace('{hints}',String(policy.maxHelpDeliveries)).replace('{maxHints}',String(policy.maxHelpDeliveries))
      .replace('{attempts}',String(input.attempts)).replace('{maxAttempts}',String(policy.maxAttemptsPerItem));
    reply=`${feedback} ${template}`;
  }
  if(pedagogical&&state.status==='REVIEW_REQUIRED'&&verdict.status!=='REVIEW_REQUIRED')reply=workshopMessage(language,'reviewAfterProgress');
  if(pedagogical&&state.status==='INCORRECT_EXHAUSTED')reply=workshopMessage(language,'partialAttempt');
  return {state,verdict,verification,reply,interventionType:verdict.status==='CORRECT'?(state.highestDeliveredLevel?'confirm_assisted':'confirm_independent'):'formative_feedback'};
}

export async function generateQuestionHelp(runtime:TutorRuntime,input:WorkshopAnswerVerificationInput & {state:HelpCycleState;verification?:any;legacyHistory?:any[]}) {
  const language=resolveWorkshopLanguage(input.config.language??input.config.lang);
  const spec=input.item.assessmentSpec;
  const diagnosis=input.verification?.diagnosis;
  const policy=resolveEffectiveResponsePolicy(input.config,input.item)?.policy;
  if(policy&&input.state.cycleIndex>=policy.maxHelpDeliveries)
    throw new TutorRuntimeError('HELP_LIMIT_REACHED',workshopMessage(language,'hintLimitReached'),409);
  const pending=diagnosis?.requirements?.filter((r:any)=>r.status!=='MET')||[];
  const focus=pending.find((r:any)=>r.status==='MISCONCEPTION')||pending[0];
  const target=spec?.requirements.find(r=>r.id===focus?.id)||spec?.requirements[0];
  const assessmentPolicy=spec?resolvePedagogicalAssessment(input.config,input.item,target?.id):undefined;
  const usedIds=new Set(input.deliveredHintIds||[]);
  const deliveredTexts=input.deliveredHelps||[];
  const asHint=(hint:SupportHint,origin:'REQUIREMENT'|'ITEM')=>({id:hint.id,level:hint.level,text:hint.text,origin,targetComponentIds:hint.targetComponentIds||[]});
  let hintSelection:{id?:string;level?:number;text?:string;targetComponentIds?:string[];origin:'REQUIREMENT'|'ITEM'|'LEGACY'}|undefined;
  if(spec?.version===3||spec?.version===4){
    const available=[...(assessmentPolicy?.supportHints||[]).filter(h=>h.status==='REVIEWED').map(h=>asHint(h,'REQUIREMENT')),
      ...spec.supportHints.filter(h=>h.status==='REVIEWED').map(h=>asHint(h,'ITEM'))]
      .filter(h=>!usedIds.has(h.id)&&!deliveredTexts.some(text=>text.includes(h.text)));
    const desired=Math.min(input.state.cycleIndex+1,3);
    const selected=available.find(h=>h.origin==='REQUIREMENT'&&h.level>=desired)||available.find(h=>h.level>=desired)||available[0];
    if(selected)hintSelection={id:selected.id,level:selected.level,text:selected.text,targetComponentIds:selected.targetComponentIds,origin:selected.origin};
  } else {
    const legacyHint=target?.hints?.map((text,index)=>({id:`legacy_${target.id}_${index+1}`,level:index+1,text,origin:'REQUIREMENT' as const}))
      .find(h=>!usedIds.has(h.id)&&!deliveredTexts.some(previous=>previous.includes(h.text)))
      ||(input.item as any).hints?.map((text:string,index:number)=>({id:`legacy_item_${index+1}`,level:index+1,text,origin:'LEGACY' as const}))
        .find((h:any)=>!usedIds.has(h.id)&&!deliveredTexts.some(previous=>previous.includes(h.text)));
    if(legacyHint)hintSelection=legacyHint;
  }
  const teacherHint=hintSelection?.text||((spec?.version===3||spec?.version===4)?undefined:assessmentPolicy?.supportGuidance);
  const componentFor=(requirementId?:string)=>spec?.version===4&&requirementId?spec.componentScoring.components.filter(component=>component.requirementIds.includes(requirementId)).map(component=>component.id):[];
  const explicitTargets=hintSelection?.targetComponentIds?.length?hintSelection.targetComponentIds:
    hintSelection?.origin==='REQUIREMENT'?componentFor(target?.id):hintSelection?.origin==='ITEM'?[]:componentFor(target?.id);
  const hintMetadata=hintSelection?{hintId:hintSelection.id,requirementId:hintSelection.origin==='REQUIREMENT'?target?.id:undefined,
    targetComponentIds:explicitTargets,level:hintSelection.level,origin:hintSelection.origin==='REQUIREMENT'?'REQUIREMENT' as const:'ITEM' as const}:
    {requirementId:target?.id,targetComponentIds:componentFor(target?.id),origin:'GENERATED' as const};
  const itemHistory=policy?[...(input.previousResponses||[]).map(text=>({role:'student',text})),...(input.deliveredHelps||[]).map(text=>({role:'assistant',text}))]:input.legacyHistory;
  const helpConfig=policy?{...input.config,responsePolicy:policy,knowledgeSourceIds:(input.config.knowledgeSourceIds||[]).filter((id:string)=>
    !['AUTHORING_GUIDANCE','PRIVATE_REFERENCE'].includes(input.config.knowledgeSourceRoles?.[id]||'COURSE_CONTENT'))}:input.config;
  const governedHints=spec?.version===3||spec?.version===4;
  const hintMode=helpConfig.hintGenerationMode||'HYBRID';
  const context={tenantId:input.tenantId,userId:input.userId,sessionId:input.sessionId,subjectId:input.subjectId,
    workshopId:input.workshopId,versionNumber:input.versionNumber,title:input.title,config:helpConfig,currentQuestion:input.item.question,currentScenario:graphCase(input.config,input.item),priorItemContext:input.priorItemContext||[],
    studentMessage:'Necesito orientación para continuar con esta pregunta.',history:itemHistory,hintOnly:true,teacherHint,hintsUsed:input.state.cycleIndex,
    evidencePolicy:assessmentPolicy?.settings.evidencePolicy||spec?.evidencePolicy,
    responseDemand:assessmentPolicy?.responseDemand||resolveResponseDemand(input.item),
    publicSupportGuidance:assessmentPolicy?.supportGuidance,
    usageContext:input.usageContext,
    verifiedFeedback:policy||input.verification?{status:input.verification?.status||'NOT_ATTEMPTED',reasons:input.verification?.reasons||[],
      achieved:diagnosis?.requirements?.filter((r:any)=>r.status==='MET').map((r:any)=>r.label),pending:pending.map((r:any)=>r.label),
      pendingProgress:pending.map((r:any)=>({label:r.label,status:r.status,gap:r.gap})),
      focus:target?.label,recentAnswer:input.previousResponses?.at(-1),
      supportKind:policy&&input.attempts>=policy.recommendHelpAfterAttempts?'ANALOGOUS_EXAMPLE':'GUIDED_QUESTION'}:undefined};
  if(governedHints&&hintMode==='TEACHER'){
    if(!hintSelection?.text)throw new TutorRuntimeError('AUTHORED_HINT_UNAVAILABLE',workshopMessage(language,'hintUnavailable'),409);
    const achieved=diagnosis?.requirements?.find((r:any)=>r.status==='MET')?.label;
    const acknowledgement=achieved?`${workshopMessage(language,'partialPrefix')} ${achieved}. ${workshopMessage(language,'nextStep')}`:workshopMessage(language,'hintAcknowledgement');
    return {reply:`${acknowledgement}\n\n${hintSelection.text}`,action:'gradual_hint' as const,answerStatus:'not_attempted' as const,sourceIds:[],referencedSources:[],blockedByKnowledge:false,
      hintSelection:hintMetadata,generatedBy:'teacher' as const,providerCallMade:false,qualityReview:{approved:true,issues:[],fallback:false,reviewer:'AUTHORED_RULES' as const,llmApproved:false}};
  }
  if(!governedHints&&(!policy||hintMode==='TEACHER'))return {...await runtime.respond(context),hintSelection:hintMetadata};
  let issues:string[]=[];
  let reviewUnavailable=false;
  for(let attempt=0;attempt<2;attempt++){
    try{
    const reply=await runtime.respond({...context,pedagogyCorrections:issues});
    if(reply.blockedByKnowledge)return reply;
    let review;
    try{
      review=await runtime.reviewHelp(context,{item:input.item,reply:reply.reply,previousHelps:input.deliveredHelps||[]});
    }catch(error){
      const code=(error as any)?.code;
      if(['AI_UNAVAILABLE','AI_INVALID_RESPONSE','AI_OUTPUT_TRUNCATED'].includes(code)){
        // Do not regenerate a hint just because its separate reviewer failed.
        // In HYBRID mode the configured item hint remains available as a safe,
        // explicitly attributed fallback; the unreviewed LLM proposal is never
        // delivered and the failure consumes no learning-state transition.
        issues=['REVIEW_UNAVAILABLE'];reviewUnavailable=true;break;
      }
      throw error;
    }
    if(review.approved)return {...reply,hintSelection:hintMetadata,qualityReview:{...review,fallback:false,reviewer:'LLM' as const,llmApproved:true}};
    issues=review.issues;
    }catch(error){
      if(error instanceof TutorRuntimeError&&['AI_HINT_QUALITY','AI_HINT_REPEATED','AI_INVALID_RESPONSE'].includes(error.code)){issues=['UNHELPFUL'];continue;}
      if(error instanceof TutorRuntimeError&&error.code==='AI_UNAVAILABLE'&&hintMode==='HYBRID'&&teacherHint){
        issues=['GENERATION_UNAVAILABLE'];reviewUnavailable=true;break;
      }
      throw error;
    }
  }
  if(hintMode==='HYBRID'&&teacherHint){
    // HYBRID retains the same authored authority as TEACHER mode. An uncertain
    // model review cannot disable the teacher's configured, deterministic help.
    // Both adapters still run assertSafeHelp before committing its delivery.
    const normalize=(text:string)=>text.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
    if((input.deliveredHelps||[]).some(text=>normalize(text).includes(normalize(teacherHint))))
      throw new TutorRuntimeError('AI_HINT_REPEATED','La orientación configurada repite una ayuda anterior. Conservamos tus ayudas y tu respuesta.',503);
    const achieved=diagnosis?.requirements?.find((r:any)=>r.status==='MET')?.label;
    const acknowledgement=achieved?`${workshopMessage(language,'partialPrefix')} ${achieved}. ${workshopMessage(language,'nextStep')}`:workshopMessage(language,'hintAcknowledgement');
    return {reply:`${acknowledgement}\n\n${teacherHint}`,action:'gradual_hint' as const,answerStatus:'not_attempted' as const,sourceIds:[],referencedSources:[],blockedByKnowledge:false,hintSelection:hintMetadata,
      generatedBy:'teacher' as const,providerCallMade:true,qualityReview:{approved:true,issues,fallback:true,reviewer:'AUTHORED_RULES' as const,llmApproved:false}};
  }
  if(reviewUnavailable)throw new TutorRuntimeError('AI_UNAVAILABLE',workshopMessage(language,'hintRequiredMissing'),503);
  throw new TutorRuntimeError('AI_HINT_QUALITY',workshopMessage(language,'hintQualityUnavailable'),503);
}

export function clarificationReply(item:any,languageInput:unknown='es'):string {
  const spec=item.assessmentSpec;
  const language=resolveWorkshopLanguage(languageInput);
  const text=language==='en'?`Let’s take it step by step. This question asks you to: ${spec?.requirements?.map((r:any)=>r.label).join('; ')}. You can answer in your own words and add to it in another message.`:
    language==='fr'?`Avançons étape par étape. Cette question vous demande de : ${spec?.requirements?.map((r:any)=>r.label).join('; ')}. Vous pouvez répondre avec vos propres mots et compléter votre réponse dans un autre message.`:
      language==='pt'?`Vamos por partes. Esta questão pede que você: ${spec?.requirements?.map((r:any)=>r.label).join('; ')}. Você pode responder com suas próprias palavras e completar em outra mensagem.`:
        `Vamos por partes. Esta pregunta te pide: ${spec?.requirements?.map((r:any)=>r.label).join('; ')}. Puedes escribir tu respuesta en tus propias palabras y completarla en otro mensaje.`;
  return spec?text:(language==='en'?`The prompt says: ${item.question}`:language==='fr'?`La consigne est : ${item.question}`:language==='pt'?`O enunciado é: ${item.question}`:`El enunciado es: ${item.question}`);
}
