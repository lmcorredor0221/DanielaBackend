import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { ValidationError } from '@plataforma/domain';
import { loadEvaluationForReview,evaluationEntity,evaluationDto,authoritativeQuestionProposal,appendReviewEvent,type ReviewActorCommand } from './review-context.js';
export { EvaluationNotFoundError } from './review-context.js';
export interface TeacherReviewCommand extends ReviewActorCommand {}
export interface ApproveEvaluationCommand extends TeacherReviewCommand {note?:string}
export interface ModifyEvaluationCommand extends TeacherReviewCommand {level:number;score:number;note:string}
export interface TeacherReviewResult {evaluation:any}

export class TeacherReviewUseCase {
  constructor(private readonly pool:pg.Pool){}
  async approve(command:ApproveEvaluationCommand):Promise<TeacherReviewResult> {
    return withTenant(this.pool,command.tenantId,async client=>{
      const {row,session}=await loadEvaluationForReview(client,command);
      if(['APPROVED','PUBLISHED'].includes(row.status)) return {evaluation:evaluationDto(row)};
      const entity=evaluationEntity(row);
      if(session.scoring_policy==='QUESTION_HELP_V1') {
        const verified=await authoritativeQuestionProposal(client,command.tenantId,row,session);
        entity.status='APPROVED';entity.confirmedLevel=null;entity.finalScore=Number(verified.exactScore);
        entity.teacherNote=command.note;entity.reviewedById=command.teacherId;entity.reviewedAt=Date.now();
      } else entity.approve(command.teacherId,command.note);
      const revision=await appendReviewEvent(client,command,row,'APPROVE',entity.toDto(),command.note||'Propuesta revisada y aprobada.');
      await client.query(`UPDATE final_evaluations SET status=$3,confirmed_level=$4,final_score=$5,teacher_note=$6,reviewed_by_id=$7,
        reviewed_at=$8,review_revision=$9,reviewed_session_revision=$10 WHERE tenant_id=$1 AND id=$2`,
        [command.tenantId,row.id,entity.status,entity.confirmedLevel,entity.finalScore,entity.teacherNote||null,entity.reviewedById,entity.reviewedAt,revision,session.version]);
      return {evaluation:{...entity.toDto(),revision,scoringPolicy:session.scoring_policy}};
    });
  }
  async modify(command:ModifyEvaluationCommand):Promise<TeacherReviewResult> {
    return withTenant(this.pool,command.tenantId,async client=>{
      const {row,session}=await loadEvaluationForReview(client,command);
      if(session.scoring_policy==='QUESTION_HELP_V1') throw new ValidationError('Corrige los resultados por ítem; el motor calcula los puntos sin sobrescribir la fórmula.');
      const entity=evaluationEntity(row);
      if(row.status==='MODIFIED'&&Number(row.final_score)===command.score&&Number(row.confirmed_level)===command.level&&row.teacher_note===command.note) {
        return {evaluation:evaluationDto(row)};
      }
      entity.modify(command.teacherId,command.level,command.score,command.note);
      const revision=await appendReviewEvent(client,command,row,'MODIFY',entity.toDto(),command.note);
      await client.query(`UPDATE final_evaluations SET status=$3,confirmed_level=$4,final_score=$5,teacher_note=$6,reviewed_by_id=$7,
        reviewed_at=$8,review_revision=$9,reviewed_session_revision=$10 WHERE tenant_id=$1 AND id=$2`,
        [command.tenantId,row.id,entity.status,entity.confirmedLevel,entity.finalScore,entity.teacherNote,entity.reviewedById,entity.reviewedAt,revision,session.version]);
      return {evaluation:{...entity.toDto(),revision,scoringPolicy:session.scoring_policy}};
    });
  }
}
