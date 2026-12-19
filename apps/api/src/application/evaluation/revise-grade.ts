import crypto from 'node:crypto';
import type pg from 'pg';
import { AssessmentPolicySchema,ItemAssessmentSpecSchema } from '@plataforma/contracts';
import { ValidationError,recordHelpCycleAnswer,scoreQuestion,scoreQuestionComponents } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { loadEvaluationForReview,evaluationEntity,evaluationDto,appendReviewEvent,EvaluationNotFoundError,type ReviewActorCommand } from './review-context.js';
import { PgItemResultRepository,publicItemResult } from '../../infrastructure/pg/item-result.repo.js';
import { enqueueQuestionEvaluation } from '../question-workshop-turn.js';
import { ensureRemediationPlanInTransaction } from '../remediation/create-plan.js';
import { reopenPractice } from '../remediation/reconcile-practice.js';
import { invalidatePractice } from './mastery-recovery.js';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';

export interface ReviseGradeCommand extends ReviewActorCommand {
  expectedRevision:number;note:string;level?:number;score?:number;
  itemCorrections?:Array<{itemId:string;expectedRevision:number;outcome?:'CORRECT'|'INCORRECT';componentLevels?:Array<{componentId:string;levelId:string}>;note:string}>;
}
export class ReviseGradeUseCase {
  private readonly academicAccess:AcademicOfferingAccessService;
  constructor(private readonly pool:pg.Pool){this.academicAccess=new AcademicOfferingAccessService(pool);}
  async execute(command:ReviseGradeCommand) {
    return withTenant(this.pool,command.tenantId,async client=>{
      if(!command.isSuperAdmin){
        const scope=(await client.query(`SELECT a.section_id,s.started_at FROM final_evaluations e
          JOIN workshop_assignments a ON a.tenant_id=e.tenant_id AND a.id=e.assignment_id
          JOIN learning_sessions s ON s.tenant_id=e.tenant_id AND s.id=e.session_id
          WHERE e.tenant_id=$1 AND e.id=$2`,[command.tenantId,command.evaluationId])).rows[0];
        if(!scope)throw new EvaluationNotFoundError();
        await this.academicAccess.assertHistoricalReadAllowedInTransaction(client,{tenantId:command.tenantId,teacherId:command.teacherId,
          sectionId:scope.section_id,occurredAt:Number(scope.started_at)});
      }
      // loadEvaluationForReview retains its legacy current teacher check; the immutable scoped check above
      // is authoritative for this transaction, so bypass that mutable duplicate guard only after it passes.
      const authorizedCommand=command.isSuperAdmin?command:{...command,isSuperAdmin:true};
      const {row,session}=await loadEvaluationForReview(client,authorizedCommand);
      const {tenantId,teacherId}=command;
      const recovery=(await client.query(`SELECT record FROM mastery_recovery_events
        WHERE tenant_id=$1 AND session_id=$2 AND source_version=$3 ORDER BY seq DESC LIMIT 1`,[tenantId,session.id,session.version])).rows[0];
      if(recovery?.record?.state==='applied')throw Object.assign(new Error('Revierte la recuperación antes de corregir el origen.'),{status:409,code:'RECOVERY_RECONCILIATION_REQUIRED'});
      const credits=await client.query('SELECT COALESCE(sum(exact_points),0) AS points FROM recovery_credits WHERE tenant_id=$1 AND source_session_id=$2',[tenantId,session.id]);
      if(Number(credits.rows[0].points)>0) throw Object.assign(new Error('La nota tiene créditos activos; debe reconciliarse su recuperación antes de corregir el origen.'),{status:409,code:'RECOVERY_RECONCILIATION_REQUIRED'});
      if(session.scoring_policy!=='QUESTION_HELP_V1') {
        if(command.itemCorrections?.length) throw new ValidationError('El legado requiere nivel y nota manual explícitos.');
        const entity=evaluationEntity(row);
        entity.status='REOPENED';
        entity.modify(teacherId,command.level!,command.score!,command.note);
        const revision=await appendReviewEvent(client,command,row,'REVISE',entity.toDto(),command.note);
        await client.query(`UPDATE final_evaluations SET status='MODIFIED',confirmed_level=$3,final_score=$4,teacher_note=$5,reviewed_by_id=$6,
          reviewed_at=$7,review_revision=$8,reviewed_session_revision=$9 WHERE tenant_id=$1 AND id=$2`,
          [tenantId,row.id,entity.confirmedLevel,entity.finalScore,command.note,teacherId,Date.now(),revision,session.version]);
        return {success:true,evaluation:{...entity.toDto(),revision,scoringPolicy:'RUBRIC_LEGACY'}};
      }
      if(command.score!==undefined||command.level!==undefined||!command.itemCorrections?.length) throw new ValidationError('Corrige la evidencia de cada ítem; no asignes un puntaje arbitrario.');
      if(new Set(command.itemCorrections.map(item=>item.itemId)).size!==command.itemCorrections.length) throw new ValidationError('Hay ítems duplicados en la corrección.');
      const rows=await PgItemResultRepository.list(client,tenantId,session.id);
      const policy=AssessmentPolicySchema.parse(session.policy_snapshot?.policy);
      const now=Date.now();
      for(const correction of command.itemCorrections) {
        const result=rows.find(item=>item.item_id===correction.itemId);
        if(!result||Number(result.revision)!==correction.expectedRevision||!['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED'].includes(result.status)) {
          throw Object.assign(new Error('El ítem cambió o no tiene resultado terminal revisable.'),{status:409,code:'ITEM_REVISION_CONFLICT'});
        }
        const original=publicItemResult(result);
        const itemConfig=typeof result.config==='string'?JSON.parse(result.config):result.config||{};
        const specResult=ItemAssessmentSpecSchema.safeParse(itemConfig.assessmentSpec);
        if(correction.componentLevels){
          if(!specResult.success||specResult.data.version!==4)throw new ValidationError('La corrección por componentes requiere una pregunta configurada con niveles y pesos.');
          const spec=specResult.data;
          const chosen=correction.componentLevels;
          if(new Set(chosen.map(value=>value.componentId)).size!==chosen.length
            ||chosen.some(value=>!spec.componentScoring.components.some(component=>component.id===value.componentId
              &&component.levels.some(level=>level.id===value.levelId))))
            throw new ValidationError('Selecciona niveles válidos y únicos para los componentes que vas a corregir.');
          const responseRows=await client.query('SELECT cycle_index,verification FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 ORDER BY attempt_number',
            [tenantId,session.id,result.item_id]);
          const helpRows=await client.query('SELECT cycle_index,help_level,pedagogy_context FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 ORDER BY cycle_index',
            [tenantId,session.id,result.item_id]);
          if(!responseRows.rowCount)throw new ValidationError('No hay respuestas guardadas para justificar una corrección por componente.');
          const priorVerification=typeof result.verification==='string'?JSON.parse(result.verification):result.verification||{};
          const priorScore=priorVerification.componentScoring||{};
          const previousAdjustments=Array.isArray(priorScore.teacherAdjustments)?priorScore.teacherAdjustments:[];
          const additions=chosen.map(value=>({componentId:value.componentId,
            achievementBps:spec.componentScoring.components.find(component=>component.id===value.componentId)!.levels.find(level=>level.id===value.levelId)!.achievementBps,
            cycleIndex:Number(result.cycle_index),sourceTurn:responseRows.rowCount,actorId:teacherId,note:correction.note,createdAt:now}));
          const adjustments=[...previousAdjustments,...additions];
          const helpHistory=helpRows.rows.map(help=>{const context=typeof help.pedagogy_context==='string'?JSON.parse(help.pedagogy_context):help.pedagogy_context||{};
            const selection=context.hintSelection||{};return {cycleIndex:Number(help.cycle_index),helpLevel:Number(help.help_level),
              componentIds:Array.isArray(selection.targetComponentIds)?selection.targetComponentIds:[]};});
          const componentScore=scoreQuestionComponents({spec,maxPoints:String(result.max_points),policy,
            responses:responseRows.rows.map(response=>({cycleIndex:Number(response.cycle_index),verification:response.verification})),helps:helpHistory,
            teacherAdjustments:adjustments.map((value:any)=>({componentId:String(value.componentId),achievementBps:Number(value.achievementBps),
              cycleIndex:Number(value.cycleIndex),sourceTurn:Number(value.sourceTurn)})),provisional:false});
          const state={...original,status:'CLOSED_ASSESSED' as const,revision:Number(result.revision)+1};
          const score=scoreQuestion({itemId:result.item_id,maxPoints:result.max_points,status:state.status,cycleIndex:original.cycleIndex,
            highestDeliveredLevel:original.highestDeliveredLevel,assessedPoints:componentScore.exactScore||'0',componentScoringVersion:1},policy);
          const verification={...priorVerification,status:'TEACHER_COMPONENT_ADJUSTMENT',confidence:100,actorId:teacherId,
            note:correction.note,previous:priorVerification,componentScoring:{...componentScore,teacherAdjustments:adjustments}};
          const evidenceId=`ev_${crypto.randomUUID()}`;
          const inserted=await client.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,
            observed_error,help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context)
            SELECT $4,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,observed_error,help_received,$5,$6,
              attempts_count,is_independent,$7,context||$8::jsonb FROM evidence_records WHERE tenant_id=$1 AND session_id=$2 AND id=$3`,
            [tenantId,session.id,result.evidence_id,evidenceId,correction.note,state.status,now,JSON.stringify({verification,teacherCorrection:{actorId:teacherId,
              sourceEvidenceId:result.evidence_id,sourceItemRevision:correction.expectedRevision,componentLevels:chosen,note:correction.note}})]);
          if(inserted.rowCount!==1)throw new ValidationError('El ítem no tiene evidencia identificable para corregir.');
          await client.query(`UPDATE workshop_item_results SET status=$4,revision=$5,points=$6,evidence_id=$7,verification=$8,updated_at=$9
            WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3`,[tenantId,session.id,result.item_id,state.status,state.revision,score.exactPoints,evidenceId,JSON.stringify(verification),now]);
          await client.query("UPDATE workshop_interventions SET status='SUPERSEDED' WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 AND status='OPEN'",[tenantId,session.id,result.item_id]);
          result.status=state.status;result.revision=state.revision;result.points=score.exactPoints;result.verification=verification;result.evidence_id=evidenceId;
          continue;
        }
        if(specResult.success&&specResult.data.version===4)throw new ValidationError('Las preguntas con evaluación por componentes deben corregirse componente por componente.');
        if(!correction.outcome)throw new ValidationError('Indica el resultado de la corrección.');
        const state=recordHelpCycleAnswer({...original,status:original.cycleIndex?'AWAITING_ASSISTED_RESPONSE':'AWAITING_INITIAL_RESPONSE'},correction.outcome);
        const score=scoreQuestion({itemId:result.item_id,maxPoints:result.max_points,...state},policy);
        const evidenceId=`ev_${crypto.randomUUID()}`;
        const verification={status:correction.outcome,reasons:['TEACHER_CORRECTION'],confidence:100,actorId:teacherId,note:correction.note,previous:result.verification};
        const inserted=await client.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,
          observed_error,help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context)
          SELECT $4,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,observed_error,help_received,$5,$6,
            attempts_count,is_independent,$7,context||$8::jsonb FROM evidence_records WHERE tenant_id=$1 AND session_id=$2 AND id=$3`,
          [tenantId,session.id,result.evidence_id,evidenceId,correction.note,state.status,now,JSON.stringify({verification,teacherCorrection:{actorId:teacherId,
            sourceEvidenceId:result.evidence_id,sourceItemRevision:correction.expectedRevision,note:correction.note}})]);
        if(inserted.rowCount!==1) throw new ValidationError('El ítem no tiene evidencia identificable para corregir.');
        await client.query(`UPDATE workshop_item_results SET status=$4,revision=$5,points=$6,evidence_id=$7,verification=$8,updated_at=$9
          WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3`,[tenantId,session.id,result.item_id,state.status,state.revision,score.exactPoints,evidenceId,JSON.stringify(verification),now]);
        await client.query("UPDATE workshop_interventions SET status='SUPERSEDED' WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3 AND status='OPEN'",[tenantId,session.id,result.item_id]);
        result.status=state.status;
      }
      const next=rows.find(item=>!['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED'].includes(item.status));
      const nextResponses=next?await client.query('SELECT count(*)::int AS count FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3',[tenantId,session.id,next.item_id]):null;
      const sessionRevision=Number(session.version)+1;
      await client.query(`UPDATE learning_sessions SET status=$3,version=$4,current_phase_index=$5,current_item_index=$6,last_activity_at=$7,
        hints_count=$8,attempts_count=$9 WHERE tenant_id=$1 AND id=$2`,[tenantId,session.id,next?'ACTIVE':'COMPLETED',sessionRevision,
          next?.phase_index??session.current_phase_index,next?.item_index??session.current_item_index,now,next?.cycle_index??session.hints_count,
          next?nextResponses!.rows[0].count:session.attempts_count]);
      const revision=await appendReviewEvent(client,command,row,'REVISE',{status:'REOPENED',itemCorrections:command.itemCorrections,sessionRevision},command.note);
      await client.query(`UPDATE final_evaluations SET status='REOPENED',ai_suggested_score=NULL,ai_proposed_level=NULL,confirmed_level=NULL,final_score=NULL,
        teacher_note=$3,reviewed_by_id=$4,reviewed_at=$5,review_revision=$6,reviewed_session_revision=NULL WHERE tenant_id=$1 AND id=$2`,
        [tenantId,row.id,command.note,teacherId,now,revision]);
      await invalidatePractice(client,tenantId,session.id,Number(session.version),teacherId);
      await reopenPractice(client,tenantId,session.id);
      if(!next) {
        await enqueueQuestionEvaluation(client,tenantId,session,sessionRevision);
        await ensureRemediationPlanInTransaction(client,tenantId,session.id);
      }
      return {success:true,evaluation:{...evaluationDto({...row,status:'REOPENED',ai_suggested_score:null,ai_proposed_level:null,confirmed_level:null,final_score:null,
        review_revision:revision,reviewed_session_revision:null}),teacherNote:command.note},requiresEvaluation:!next,sessionRevision};
    });
  }
}
