import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { ValidationError } from '@plataforma/domain';
import { loadEvaluationForReview,evaluationEntity,evaluationDto,authoritativeQuestionProposal } from './review-context.js';
import { updateLearningProfileInTransaction } from './update-learning-profile.js';
import { applyRecoveryInTransaction } from './apply-recovery.js';
import { trackPublication } from './mastery-recovery.js';
import { reconcilePublishedPractice } from '../remediation/reconcile-practice.js';
import { refreshReinforcementCohortsInTransaction } from '../remediation/cohort-stats.js';
import { PgCohortCalibrationRepository } from '../../infrastructure/pg/cohort-calibration.repo.js';
import { composePublishedGrade } from './published-grade-composition.js';
import type { TeacherReviewCommand } from './teacher-review.js';
export interface PublishEvaluationCommand extends TeacherReviewCommand {}
export interface PublishEvaluationResult {evaluation:any;gradeId:string;gradeRevision:number;isPublished:boolean}
export interface AutomaticPublicationAudit {
  decisionSource:'INSTITUTIONAL_POLICY';policyId:string;policyRevision:number;initiatedById:string;executionSource:'HTTP'|'WORKER';
}

export class PublishEvaluationUseCase {
  constructor(private readonly pool:pg.Pool){}
  async execute(command:PublishEvaluationCommand):Promise<PublishEvaluationResult> {
    return withTenant(this.pool,command.tenantId,async client=>{
      const {row,session}=await loadEvaluationForReview(client,command);
      return publishEvaluationInTransaction(client,command,{row,session});
    });
  }
}

/** Internal transaction primitive: caller has authorized and locked the session/evaluation. */
export async function publishEvaluationInTransaction(client:pg.PoolClient,command:PublishEvaluationCommand,
  {row,session}:{row:any;session:any},automaticDecision?:AutomaticPublicationAudit):Promise<PublishEvaluationResult> {
      // Different legacy sessions can publish the same student's assignment concurrently.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`grade:${command.tenantId}:${row.assignment_id}:${row.student_id}`]);
      const currentGrade=(await client.query('SELECT * FROM grades WHERE tenant_id=$1 AND student_id=$2 AND assignment_id=$3 FOR UPDATE',
        [command.tenantId,row.student_id,row.assignment_id])).rows[0];
      if(row.status==='PUBLISHED'&&currentGrade?.is_published) return {evaluation:evaluationDto(row),gradeId:currentGrade.id,gradeRevision:Number(currentGrade.grade_revision),isPublished:true};
      const entity=evaluationEntity(row);
      entity.publish();
      let snapshot:any={scoringPolicy:session.scoring_policy||'RUBRIC_LEGACY',evaluation:entity.toDto(),reviewRevision:Number(row.review_revision),sourceSessionRevision:Number(session.version),
        ...(automaticDecision?{automaticDecision}: {})};
      let exactScore=String(entity.finalScore);
      if(session.scoring_policy==='QUESTION_HELP_V1') {
        if(Number(row.reviewed_session_revision)!==Number(session.version)) throw new ValidationError('La evidencia cambió desde su aprobación.');
        const verified=await authoritativeQuestionProposal(client,command.tenantId,row,session);
        if(Number(verified.exactScore)!==entity.finalScore) throw new ValidationError('La nota confirmada difiere del cálculo versionado.');
        exactScore=verified.exactScore;
        snapshot={...snapshot,snapshotHash:verified.snapshotHash,workshopSnapshot:verified.snapshot,proposal:verified.proposal};
      }
      const revision=Math.max(Number(currentGrade?.grade_revision||0),Number((await client.query('SELECT COALESCE(MAX(revision),0) AS revision FROM grade_revisions WHERE tenant_id=$1 AND session_id=$2',
        [command.tenantId,session.id])).rows[0].revision))+1;
      const revisionId=`grev_${crypto.randomUUID()}`,now=Date.now();
      const sessionPolicy=typeof session.policy_snapshot==='string'?JSON.parse(session.policy_snapshot):(session.policy_snapshot||{});
      const activeCalibrationIncrements=currentGrade?.id
        ? await PgCohortCalibrationRepository.activeIncrementsForGradeWithinTransaction(client,command.tenantId,currentGrade.id)
        : [];
      const composition=composePublishedGrade({
        nonCalibrationPublishedScore:exactScore,
        nonCalibrationSourceRevision:`evaluation:${row.id}:review:${Number(row.review_revision)}:session:${session.id}:v${Number(session.version)}`,
        activeCalibrationIncrements,
        scaleMax:Number(sessionPolicy?.policy?.scaleMax??5),
        decimals:Number(sessionPolicy?.policy?.decimals??1)
      });
      snapshot={...snapshot,...composition};
      // Preserve a repeating rational in snapshot.proposal.exactGrade, not a rounded "exact" decimal.
      await client.query(`INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[command.tenantId,revisionId,session.id,revision,
          session.scoring_policy==='QUESTION_HELP_V1'?null:exactScore,composition.effectivePublishedScore,JSON.stringify(snapshot),automaticDecision?'Publicación automática autorizada por la política institucional.':entity.teacherNote||'Publicación de evaluación revisada.',command.teacherId,now]);
      const saved=(await client.query(`INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,scale,is_published,published_at,
        grade_revision_id,grade_revision,base_score,base_revision_id)
        VALUES($1,$2,$3,$4,$5,$6,'0.0 - 5.0',TRUE,$7,$8,$9,$10,$8)
        ON CONFLICT(tenant_id,student_id,assignment_id) DO UPDATE SET score=EXCLUDED.score,is_published=TRUE,published_at=EXCLUDED.published_at,
          grade_revision_id=EXCLUDED.grade_revision_id,grade_revision=EXCLUDED.grade_revision,
          base_score=COALESCE(grades.base_score,grades.score),base_revision_id=COALESCE(grades.base_revision_id,EXCLUDED.base_revision_id)
        RETURNING id`,[currentGrade?.id||`grd_${crypto.randomUUID()}`,command.tenantId,row.assignment_id,row.student_id,row.section_id,composition.effectivePublishedScore,now,revisionId,revision,exactScore])).rows[0];
      await client.query("UPDATE final_evaluations SET status='PUBLISHED' WHERE tenant_id=$1 AND id=$2",[command.tenantId,row.id]);
      await updateLearningProfileInTransaction(client,{
        tenantId:command.tenantId,
        evaluationId:row.id,
        sessionId:session.id,
        assignmentId:row.assignment_id,
        studentId:row.student_id,
        sectionId:row.section_id,
        gradeRevision:revision,
        scoringPolicy:session.scoring_policy||'RUBRIC_LEGACY',
        confirmedLevel:entity.confirmedLevel,
        finalScore:entity.finalScore,
        confirmedById:command.teacherId
      });
      const recovery=await applyRecoveryInTransaction(client,{
        tenantId:command.tenantId,
        remediationSessionId:session.id,
        actorId:command.teacherId
      });
      if(recovery.status!=='NOT_A_REMEDIATION_SESSION'){
        await reconcilePublishedPractice(client,command.tenantId,session.id);
      }
      await trackPublication(client,command.tenantId,session.id,command.teacherId);
      await refreshReinforcementCohortsInTransaction(client, command.tenantId, row.section_id || session.section_id || null);
      for(const eventType of ['lti_sync','notify']) {
        const id=`out_grade_${crypto.createHash('sha256').update(`${command.tenantId}:${revisionId}:${eventType}`).digest('hex').slice(0,40)}`;
        const payload={evaluationId:row.id,sessionId:session.id,gradeId:saved.id,gradeRevision:revision,gradeRevisionId:revisionId,assignmentId:row.assignment_id,
          studentId:row.student_id,score:Number(composition.effectivePublishedScore),scoreExact:composition.effectivePublishedScore,publishedAt:now,
          ...(eventType==='notify'?{recipient:row.student_id,title:'Calificación publicada',message:'La calificación revisada del taller ya está disponible.',category:'retro'}:{})};
        await client.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at) VALUES($1,$2,$3,$4,'PENDING',$5)
          ON CONFLICT(tenant_id,id) DO NOTHING`,[id,command.tenantId,eventType,JSON.stringify(payload),now]);
      }
      return {evaluation:{...entity.toDto(),revision:Number(row.review_revision),scoringPolicy:session.scoring_policy},gradeId:saved.id,gradeRevision:revision,isPublished:true};
}
