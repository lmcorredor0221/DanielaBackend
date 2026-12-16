import {brokenGraphInput} from '@plataforma/contracts';
import crypto from 'node:crypto';
import type pg from 'pg';
import { AssessmentPolicySchema, resolveEffectiveResponsePolicy, resolveWorkshopLanguage, workshopMessage, type WorkshopTurnIntent } from '@plataforma/contracts';
import { assertHelpCycleIntent, requestHelpCycle, deliverHelpCycle, recordHelpCycleAnswer, requestReviewAndContinue, scoreQuestion, scoreQuestionComponents, type HelpCycleState } from '@plataforma/domain';
import { PgItemResultRepository, publicItemResult } from '../infrastructure/pg/item-result.repo.js';
import { TutorRuntime, TutorRuntimeError } from './tutor-runtime.js';
import type { SubmitTurnCommand, SubmitTurnResult } from './submit-turn.js';
import type { WorkshopAnswerVerifierPorts } from './workshop-answer-verifier.js';
import { ensureRemediationPlanInTransaction } from './remediation/create-plan.js';
import { processQuestionResponse, generateQuestionHelp, clarificationReply } from './question-pedagogy.js';
import { resolvePriorItemDependencyIds, resolvePriorItemLearningContext } from './workshop-learning-context.js';
import { recordStudentInteractionAccepted } from './licensing/record-student-interaction.js';
import { AcademicOfferingAccessService } from './academic/subject-offering-access.service.js';

const terminal=new Set(['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED']);
const conflict=(code:string,message:string)=>new TutorRuntimeError(code,message,409);

export function questionRequestIdentity(command:SubmitTurnCommand) {
  if(!command.idempotencyKey?.trim()||command.idempotencyKey.length>128) throw new TutorRuntimeError('IDEMPOTENCY_KEY_REQUIRED','Incluye una clave de operación de hasta 128 caracteres.',400);
  const key=crypto.createHash('sha256').update(`question:${command.tenantId}:${command.studentId}:${command.sessionId}:${command.idempotencyKey.trim()}`).digest('hex');
  const requestHash=crypto.createHash('sha256').update(JSON.stringify({intent:command.intent,itemId:command.itemId,
    expectedRevision:command.expectedRevision,studentMessage:command.studentMessage||'',unableToAnswer:Boolean(command.unableToAnswer)})).digest('hex');
  return {key,requestHash};
}

export async function enqueueQuestionEvaluation(client:pg.PoolClient,tenantId:string,session:any,revision:number) {
  const id=`out_qfinal_${crypto.createHash('sha256').update(`${tenantId}:${session.id}:${revision}`).digest('hex').slice(0,40)}`;
  await client.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
    VALUES($1,$2,'evaluate_evidence',$3,'PENDING',$4) ON CONFLICT(tenant_id,id) DO NOTHING`,
    [id,tenantId,JSON.stringify({sessionId:session.id,studentId:session.student_id,assignmentId:session.assignment_id,
      scoringPolicy:'QUESTION_HELP_V1',sessionRevision:revision}),Date.now()]);
}

export function assertSafeHelp(reply:string,item:any,language:unknown='es') {
  const solution=String(item.mathVerification?.expectedExpression||item.expectedSolution||'').trim();
  if(!solution) return;
  const escaped=solution.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const explicit=new RegExp(`(?:respuesta|resultado|soluci[oó]n|answer|result|solution|r[eé]ponse|r[eé]sultat|resposta|solu[cç][aã]o)\\s*(?:finale?)?\\s*(?:es|is|est|é|:|=)\\s*${escaped}(?:\\s|[.,;!?]|$)`,'i');
  if(reply.trim()===solution || (solution.length>=12&&reply.includes(solution)) || explicit.test(reply)) {
    throw new TutorRuntimeError('HELP_REVEALS_SOLUTION',workshopMessage(language,'hintQualityUnavailable'),503);
  }
}

/** Called inside the existing session row lock/tenant transaction. No legacy scoring path is used. */
export async function executeQuestionWorkshopTurn(client:pg.PoolClient,session:any,command:SubmitTurnCommand,runtime:TutorRuntime,pool:pg.Pool,verifierPorts:WorkshopAnswerVerifierPorts={}):Promise<SubmitTurnResult> {
  const {tenantId,studentId,sessionId}=command;
  const {key,requestHash}=questionRequestIdentity(command);
  const replay=await client.query('SELECT response_body FROM idempotency_keys WHERE tenant_id=$1 AND key=$2',[tenantId,key]);
  if(replay.rows[0]) {
    const envelope=replay.rows[0].response_body;
    if(envelope.requestHash!==requestHash) throw conflict('IDEMPOTENCY_KEY_REUSED','La clave ya corresponde a otro contenido.');
    return envelope.result;
  }
  if(session.status!=='ACTIVE') throw conflict('SESSION_CLOSED','La sesión ya fue entregada o no está activa.');
  if(!command.intent||!command.itemId||!Number.isInteger(command.expectedRevision)) {
    throw new TutorRuntimeError('EXPLICIT_INTENT_REQUIRED','Indica intención, ítem y revisión vigente.',400);
  }
  const assignmentRows=await client.query(`SELECT a.*,w.subject_id,w.title,c.teacher_id AS responsible_teacher,
      c.offering_id AS academic_offering_id,c.period_id AS academic_period_id FROM workshop_assignments a
    JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
    JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
    WHERE a.tenant_id=$1 AND a.id=$2 AND a.status='PUBLISHED'`,[tenantId,session.assignment_id]);
  const assignment=assignmentRows.rows[0];
  if(!assignment) throw conflict('ASSIGNMENT_UNAVAILABLE','El taller no está disponible.');
  const academicOfferingId=assignment.academic_offering_id||null;
  const academicSnapshotHash=crypto.createHash('sha256').update(JSON.stringify({tenantId,studentId,sessionId,assignmentId:assignment.id,
    workshopId:assignment.workshop_id,offeringId:academicOfferingId,workshopVersionNumber:Number(session.workshop_version_number),
    policySnapshot:session.policy_snapshot})).digest('hex');
  if(command.userRole!=='admin') {
    const academicAccess=new AcademicOfferingAccessService(pool);
    const previouslyAccepted=academicOfferingId?await academicAccess.hasAcceptedOperationInTransaction(client,{tenantId,actorId:studentId,
      operationKind:'WORKSHOP_TURN',canonicalOperationKey:key,offeringId:academicOfferingId,requestHash}):false;
    if(!previouslyAccepted)await academicAccess.assertStudentAssignmentAllowedInTransaction(client, {
      tenantId, studentId, assignmentId: assignment.id, action: 'TURN'
    });
  }
  const versions=await client.query('SELECT config,created_by_id FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3',
    [tenantId,assignment.workshop_id,session.workshop_version_number]);
  const config=versions.rows[0]?.config;
  const language=resolveWorkshopLanguage(config?.language??config?.lang);
  if(config?.scoringPolicy!=='QUESTION_HELP_V1') throw conflict('POLICY_SNAPSHOT_INVALID','La sesión requiere su versión publicada de política.');
  const snapshot=typeof session.policy_snapshot==='string'?JSON.parse(session.policy_snapshot):session.policy_snapshot;
  const policy=AssessmentPolicySchema.parse(snapshot?.policy);
  const rows=await PgItemResultRepository.list(client,tenantId,sessionId);
  const current=rows.find(row=>Number(row.phase_index)===Number(session.current_phase_index)&&Number(row.item_index)===Number(session.current_item_index));
  if(!current||current.item_id!==command.itemId) throw conflict('ITEM_NOT_CURRENT','El ítem ya no es el vigente. Recarga el estado.');
  if(Number(current.revision)!==command.expectedRevision) throw conflict('ITEM_REVISION_CONFLICT','El ítem cambió. Recarga su revisión.');
  const activePhase=config.phases?.[Number(current.phase_index)];
  if(brokenGraphInput(activePhase,activePhase?.items?.[Number(current.item_index)]||current.config))
    throw conflict('GRAPH_UNAVAILABLE','Falta la gráfica requerida. No se consumió un intento.');
  const item=current.config;
  const priorContextIds=resolvePriorItemDependencyIds(config,item.id);
  const priorResponseRows=priorContextIds.length?await client.query('SELECT item_id,response FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 AND item_id=ANY($3::varchar[]) ORDER BY attempt_number',[tenantId,sessionId,priorContextIds]):{rows:[]};
  const priorItemContext=resolvePriorItemLearningContext(config,item.id,priorResponseRows.rows.map((row:any)=>({itemId:String(row.item_id),response:String(row.response)})));
  const itemResponsePolicy=resolveEffectiveResponsePolicy(config,item)?.policy;
  const continuation=itemResponsePolicy&&itemResponsePolicy.afterHelpLimit!=='KEEP_REVISING'?{
    attempts:0,maxAttempts:itemResponsePolicy.maxAttemptsPerItem??8,maxHelpDeliveries:itemResponsePolicy.maxHelpDeliveries??3}:undefined;
  const responses=await client.query('SELECT response,verification,cycle_index,attempt_number FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 ORDER BY attempt_number',
    [tenantId,sessionId,item.id]);
  const previousResponses=responses.rows.map(row=>String(row.response));
  const responseCount=previousResponses.length;
  if(continuation)continuation.attempts=responseCount;
  const helps=await client.query('SELECT content,pedagogy_context,cycle_index,help_level FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 ORDER BY cycle_index',[tenantId,sessionId,item.id]);
  const deliveredHelps=helps.rows.map(row=>String(row.content));
  const deliveredHintIds=helps.rows.flatMap(row=>{
    const context=typeof row.pedagogy_context==='string'?JSON.parse(row.pedagogy_context):row.pedagogy_context||{};
    const selection=context.hintSelection||{};return selection.hintId?[String(selection.hintId)]:[];
  });
  const componentSpec=item.assessmentSpec?.version===4?item.assessmentSpec:undefined;
  const helpTargets=helps.rows.map(row=>{
    const context=typeof row.pedagogy_context==='string'?JSON.parse(row.pedagogy_context):row.pedagogy_context||{};
    const selection=context.hintSelection||{};
    const componentIds=selection.targetComponentIds||[];
    return {cycleIndex:Number(row.cycle_index),helpLevel:Number(row.help_level),componentIds:Array.isArray(componentIds)?componentIds:[]};
  });
  let state:HelpCycleState=publicItemResult(current);
  let reply='',interventionType='socratic_question',generatedBy='server',sources:string[]=[],sourceTitles:string[]=[];
  let qualityReview:any;
  let evidenceId=current.evidence_id,verification=current.verification,changed=false,attemptsAdded=0,hintsAdded=0;
  const now=Date.now();
  const intent=command.intent as WorkshopTurnIntent;
  const recordAcceptance=()=>recordStudentInteractionAccepted(pool,{tenantId, userId:studentId, role:command.userRole||'estudiante'},
    {interactionId:`ws_${key}`,origin:'WORKSHOP',resourceId:assignment.id,...(academicOfferingId?{academicOperation:{offeringId:academicOfferingId,
      operationKind:'WORKSHOP_TURN' as const,canonicalOperationKey:key,requestHash,snapshotHash:academicSnapshotHash}}:{})});
  try {
    if(intent==='REQUEST_HELP'&&state.status==='AWAITING_ASSISTED_RESPONSE') {
      const prior=await client.query('SELECT content FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 AND cycle_index=$4',
        [tenantId,sessionId,item.id,state.cycleIndex]);
      if(!prior.rows[0]) throw conflict('HELP_LEDGER_INCONSISTENT','No se encontró la ayuda entregada. Solicita revisión.');
      await recordAcceptance();
      reply=prior.rows[0].content;interventionType='gradual_hint';generatedBy='persisted_help';
    } else {
      assertHelpCycleIntent(state,intent,continuation);
      if(intent==='REQUEST_HELP') {
        const requested=requestHelpCycle(state);
        const acceptedInteraction=await recordAcceptance();
        const nextCycle=state.cycleIndex+1;
        const live=await generateQuestionHelp(runtime,{pool,tenantId,userId:studentId,sessionId,subjectId:assignment.subject_id,
          workshopId:assignment.workshop_id,versionNumber:Number(session.workshop_version_number),title:assignment.title,
          config,item,state,verification,studentMessage:'',previousResponses,deliveredHelps,deliveredHintIds,attempts:responseCount,hintsUsed:state.highestDeliveredLevel,priorItemContext,
          legacyHistory:typeof session.log==='string'?JSON.parse(session.log):session.log,
          usageContext:{workflowId:sessionId,workflowType:'WORKSHOP_TURN',stage:'HELP',interactionId:acceptedInteraction?.interactionId,licensePeriodId:acceptedInteraction?.licensePeriodId||undefined}});
        if(live.blockedByKnowledge) throw conflict('KNOWLEDGE_COVERAGE_REQUIRED',live.reply);
        assertSafeHelp(live.reply,item,language);
        const helpLevel=(live.hintSelection?.level??item.helpLevels?.[state.cycleIndex]??nextCycle) as 1|2|3;
        const delivered=deliverHelpCycle(requested,helpLevel);
        await client.query(`INSERT INTO workshop_help_deliveries(tenant_id,id,session_id,item_id,cycle_index,help_level,kind,actor_id,idempotency_key,content,delivered_at,pedagogy_context)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[tenantId,`help_${crypto.randomUUID()}`,sessionId,item.id,nextCycle,helpLevel,
          live.generatedBy==='teacher'?'TEACHER':'HINT',live.generatedBy==='teacher'?versions.rows[0].created_by_id:'TutorAgent',key,live.reply,now,
          JSON.stringify({hintSelection:live.hintSelection,qualityReview:live.qualityReview,policyVersion:'item-assessment-generic-v4'})]);
        state=delivered;changed=true;hintsAdded=1;reply=live.reply;interventionType='gradual_hint';generatedBy=live.generatedBy;qualityReview=live.qualityReview;
        sources=live.sourceIds;sourceTitles=live.referencedSources;
      } else if(intent==='SUBMIT_ANSWER') {
        if(!command.studentMessage.trim()&&!command.unableToAnswer) throw new TutorRuntimeError('ANSWER_REQUIRED',workshopMessage(language,'answerRequired'),400);
        const acceptedInteraction=await recordAcceptance();
        const evaluated=await processQuestionResponse({pool,tenantId,userId:studentId,sessionId,subjectId:assignment.subject_id,workshopId:assignment.workshop_id,
            versionNumber:Number(session.workshop_version_number),title:assignment.title,config,item,studentMessage:command.studentMessage,
            hintsUsed:state.highestDeliveredLevel,attempts:responseCount+1,state,unableToAnswer:command.unableToAnswer,
            previousResponses,deliveredHelps,previousDiagnosis:verification?.diagnosis,previousVerification:verification,phaseContext:config.phases[current.phase_index],priorItemContext,
            previousAssessments:responses.rows.map(row=>({cycleIndex:Number(row.cycle_index),verification:row.verification})),helpTargets,
            usageContext:{workflowId:sessionId,workflowType:'WORKSHOP_TURN',stage:'ANSWER',interactionId:acceptedInteraction?.interactionId,licensePeriodId:acceptedInteraction?.licensePeriodId||undefined}},verifierPorts);
        const {verdict}=evaluated;
        const neutralMathClarification=evaluated.verification.details?.mathClarificationOnly===true;
        const priorComponentScoring=verification?.componentScoring;
        state=evaluated.state;verification={...evaluated.verification,
          ...(neutralMathClarification&&priorComponentScoring?{componentScoring:priorComponentScoring}:{})};
        if(componentSpec&&state.status==='INCORRECT_EXHAUSTED')state={...state,status:'AWAITING_REVISION'};
        if(componentSpec&&itemResponsePolicy&&responseCount+1>=(itemResponsePolicy.maxAttemptsPerItem??8)
          &&['CORRECT','PARTIAL','INCORRECT'].includes(verdict.status)&&verdict.confidence>=Math.max(config.minConfidence??75,policy.minConfidence))
          state={...state,status:'CLOSED_ASSESSED'};
        if(componentSpec&&!neutralMathClarification){
          const componentResult=scoreQuestionComponents({spec:componentSpec,maxPoints:String(current.max_points),policy,
            responses:[...(responses.rows.map(row=>({cycleIndex:Number(row.cycle_index),verification:row.verification}))),
              {cycleIndex:state.cycleIndex,verification}],helps:helpTargets,provisional:state.status!=='CORRECT'&&state.status!=='CLOSED_ASSESSED'});
          verification={...verification,componentScoring:componentResult};
        }
        evidenceId=`ev_${crypto.randomUUID()}`;
        const response=command.unableToAnswer?(command.studentMessage||workshopMessage(language,'unableDeclaration')):command.studentMessage;
        reply=evaluated.reply;
        if(componentSpec&&state.status==='CLOSED_ASSESSED'&&verdict.status!=='CORRECT')
          reply=workshopMessage(language,'questionClosed');
        await client.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,
          student_response,observed_error,help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [evidenceId,tenantId,sessionId,session.student_id,assignment.id,item.curriculum.competencyIds?.length===1?item.curriculum.competencyIds[0]:null,config.phases[current.phase_index].name||'Fase',
            response,verdict.status==='INCORRECT'?verdict.reasons.join('; '):null,state.cycleIndex?`Pistas: ${state.cycleIndex}`:'Sin ayudas',reply,
            neutralMathClarification?'NEEDS_CLARIFICATION':state.status,responseCount+(neutralMathClarification?0:1),
            !neutralMathClarification&&responseCount===0&&state.highestDeliveredLevel===0,now,JSON.stringify({itemId:item.id,phaseIndex:Number(current.phase_index),itemIndex:Number(current.item_index),
              workshopId:assignment.workshop_id,workshopVersionNumber:Number(session.workshop_version_number),question:item.question,hintsUsed:state.cycleIndex,
              highestDeliveredLevel:state.highestDeliveredLevel,attempts:responseCount+(neutralMathClarification?0:1),curriculum:item.curriculum,
              evidenceAttributions:(verification.componentScoring?.components||[]).map((component:any)=>({componentId:component.componentId,criterionId:component.criterionId,
                competencyIds:component.competencyIds||[],learningObjectiveIds:component.learningObjectiveIds||[],conceptIds:component.conceptIds||[],
                curriculumCriterionIds:component.curriculumCriterionIds||[],achievementBps:component.achievementBps,helpFactorBps:component.helpFactorBps,
                evidence:verification.details?.extraction?.components?.find((row:any)=>row.id===component.componentId)?.evidence||[]})),
              scoringPolicy:'QUESTION_HELP_V1',turnType:neutralMathClarification?'MATH_NOTATION_CLARIFICATION':'ANSWER',verification,generatedBy:verdict.generatedBy})]);
        if(!neutralMathClarification) await client.query(`INSERT INTO workshop_item_responses(tenant_id,id,session_id,item_id,cycle_index,idempotency_key,response,verification,created_at,attempt_number)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[tenantId,`resp_${crypto.randomUUID()}`,sessionId,item.id,state.cycleIndex,key,response,JSON.stringify(verification),now,responseCount+1]);
        if(state.status==='REVIEW_REQUIRED') {
          const interventionId=`int_${crypto.randomUUID()}`;
          await client.query(`INSERT INTO workshop_interventions(tenant_id,id,session_id,item_id,source_revision,status,reason,created_at)
            VALUES($1,$2,$3,$4,$5,'OPEN',$6,$7) ON CONFLICT(tenant_id,session_id,item_id,source_revision) DO NOTHING`,
            [tenantId,interventionId,sessionId,item.id,state.revision,verdict.reasons.join('; ')||'VERIFICATION_UNCERTAIN',now]);
          if(assignment.responsible_teacher) await client.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
            VALUES($1,$2,'notify',$3,'PENDING',$4) ON CONFLICT(tenant_id,id) DO NOTHING`,
            [`out_review_${crypto.createHash('sha256').update(`${tenantId}:${sessionId}:${item.id}:${state.revision}`).digest('hex').slice(0,40)}`,
              tenantId,JSON.stringify({recipient:assignment.responsible_teacher,title:'Respuesta por revisar',
                message:'Una respuesta del taller requiere revisión antes de confirmar su resultado.',sessionId,itemId:item.id,interventionId}),now]);
        }
        changed=true;attemptsAdded=neutralMathClarification?0:1;generatedBy=verdict.generatedBy;
        interventionType=evaluated.interventionType;
      } else if(intent==='REQUEST_REVIEW_AND_CONTINUE') {
        state=requestReviewAndContinue(state,continuation!);
        await recordAcceptance();
        let componentAssessed=false;
        if(componentSpec&&verification?.diagnosis&&Number(verification.confidence)>=Math.max(config.minConfidence??75,policy.minConfidence)
          &&!['NEEDS_CLARIFICATION','REVIEW_REQUIRED'].includes(verification.status)){
          state={...state,status:'CLOSED_ASSESSED'};
          if(verification.componentScoring)verification={...verification,componentScoring:{...verification.componentScoring,provisional:false}};
          verification={...verification,closureReason:'LEARNER_CLOSED_PARTIAL_ASSESSMENT'};
          reply=workshopMessage(language,'continueWithNext');
          componentAssessed=true;
        }
        if(!componentAssessed)reply=workshopMessage(language,'reviewContinue');
        interventionType='review_and_continue';
        changed=true;
        if(!componentAssessed){
          const interventionId=`int_${crypto.randomUUID()}`;
          const reason='LEARNER_REQUEST_AFTER_HELP_LIMIT';
          await client.query(`INSERT INTO workshop_interventions(tenant_id,id,session_id,item_id,source_revision,status,reason,created_at)
            VALUES($1,$2,$3,$4,$5,'OPEN',$6,$7) ON CONFLICT(tenant_id,session_id,item_id,source_revision) DO NOTHING`,
            [tenantId,interventionId,sessionId,item.id,state.revision,reason,now]);
          if(assignment.responsible_teacher) await client.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
            VALUES($1,$2,'notify',$3,'PENDING',$4) ON CONFLICT(tenant_id,id) DO NOTHING`,
            [`out_review_${crypto.createHash('sha256').update(`${tenantId}:${sessionId}:${item.id}:${state.revision}`).digest('hex').slice(0,40)}`,
              tenantId,JSON.stringify({recipient:assignment.responsible_teacher,title:'Pregunta pendiente de revisión',
                message:'El estudiante decidió continuar y dejó una pregunta pendiente de revisión.',sessionId,itemId:item.id,interventionId}),now]);
        }
      } else {
        await recordAcceptance();
        reply=intent==='CLARIFY_STATEMENT'?clarificationReply(item,language):workshopMessage(language,'answerOrHelp');
        interventionType=intent==='CLARIFY_STATEMENT'?'clarification':'acknowledgement';
      }
    }
  } catch(error:any) {
    if(error?.code==='HELP_CYCLE_CONFLICT') throw conflict(error.code,error.message);
    throw error;
  }
  if(changed) {
    const score=componentSpec&&verification?.componentScoring
      ?scoreQuestion({itemId:item.id,maxPoints:current.max_points,...state,assessedPoints:verification.componentScoring.exactScore,componentScoringVersion:1},policy)
      :scoreQuestion({itemId:item.id,maxPoints:current.max_points,...state},policy);
    await client.query(`UPDATE workshop_item_results SET status=$4,cycle_index=$5,highest_delivered_level=$6,revision=$7,
      points=$8,evidence_id=$9,verification=$10,updated_at=$11 WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3`,
    [tenantId,sessionId,item.id,state.status,state.cycleIndex,state.highestDeliveredLevel,state.revision,score.exactPoints,evidenceId,JSON.stringify(verification),now]);
    Object.assign(current,{status:state.status,cycle_index:state.cycleIndex,highest_delivered_level:state.highestDeliveredLevel,revision:state.revision,points:score.exactPoints});
  }
  const next=terminal.has(state.status)?rows.find(row=>!terminal.has(row.status)):current;
  const completed=!next;
  const log=typeof session.log==='string'?JSON.parse(session.log):session.log||[];
  if(generatedBy!=='persisted_help') {
    const messageType=intent==='SUBMIT_ANSWER'||intent==='REQUEST_REVIEW_AND_CONTINUE'?'FEEDBACK':intent==='REQUEST_HELP'?'HINT':intent==='CLARIFY_STATEMENT'?'CLARIFICATION':'ACKNOWLEDGEMENT';
    const rawStatus=verification?.status;
    const assessmentStatus=['CORRECT','PARTIAL','INCORRECT','NEEDS_CLARIFICATION','REVIEW_REQUIRED'].includes(String(rawStatus))?String(rawStatus):
      intent==='REQUEST_REVIEW_AND_CONTINUE'?(state.status==='CLOSED_ASSESSED'?'CLOSED_ASSESSED':'REVIEW_REQUIRED'):undefined;
    log.push({role:'me',text:intent==='REQUEST_REVIEW_AND_CONTINUE'?workshopMessage(language,'studentReviewLog'):command.studentMessage||intent,timestamp:now,
        messageType:'STUDENT_RESPONSE',itemId:item.id,phaseIndex:Number(current.phase_index),itemIndex:Number(current.item_index)},
      {role:'ai',text:reply,timestamp:now+1,messageType,itemId:item.id,phaseIndex:Number(current.phase_index),itemIndex:Number(current.item_index),
        ...(assessmentStatus?{assessmentStatus}:{})});
  }
  const nextVersion=Number(session.version)+1;
  const updated={...session,current_phase_index:next?.phase_index??session.current_phase_index,current_item_index:next?.item_index??session.current_item_index,
    status:completed?'COMPLETED':'ACTIVE',version:nextVersion,log};
  await client.query(`UPDATE learning_sessions SET current_phase_index=$3,current_item_index=$4,status=$5,version=$6,log=$7,last_activity_at=$8,
    total_attempts=total_attempts+$9,total_hints=total_hints+$10,attempts_count=$11,hints_count=$12 WHERE tenant_id=$1 AND id=$2`,
    [tenantId,sessionId,updated.current_phase_index,updated.current_item_index,updated.status,nextVersion,JSON.stringify(log),now,attemptsAdded,hintsAdded,
      next?.item_id===item.id?responseCount+attemptsAdded:0,next?.cycle_index??state.cycleIndex]);
  if(completed) {
    await enqueueQuestionEvaluation(client,tenantId,updated,nextVersion);
    await ensureRemediationPlanInTransaction(client,tenantId,sessionId);
  }
  const publicState=await PgItemResultRepository.publicState(client,tenantId,updated);
  const result:SubmitTurnResult={success:true,agent:'TutorAgent',sessionId,reply,interventionType,nextAction:terminal.has(state.status)?'advance_phase':'wait_student_reply',
    generatedBy,...(qualityReview?{qualityReview}:{}),referencedSources:sourceTitles,sourceIds:sources,...publicState,
    sessionStats:{currentPhaseIndex:Number(updated.current_phase_index),currentItemIndex:Number(updated.current_item_index),
      attemptsCount:next?.item_id===item.id?responseCount+attemptsAdded:0,hintsCount:next?.cycle_index??state.cycleIndex,
      totalAttempts:Number(session.total_attempts)+attemptsAdded,totalHints:Number(session.total_hints)+hintsAdded,messagesCount:log.length,status:updated.status}};
  await client.query(`INSERT INTO idempotency_keys(key,tenant_id,response_body,status_code,created_at,expires_at) VALUES($1,$2,$3,200,$4,$5)`,
    // Durable for the session lifecycle, unlike the 24-hour legacy response cache.
    [key,tenantId,JSON.stringify({requestHash,result}),now,'9223372036854775807']);
  return result;
}
