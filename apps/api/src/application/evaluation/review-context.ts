import crypto from 'node:crypto';
import type pg from 'pg';
import { FinalEvaluation, ValidationError } from '@plataforma/domain';
import { buildQuestionEvaluationSnapshot } from './evidence-context.js';

export class EvaluationNotFoundError extends Error {
  readonly status=404;readonly code='NOT_FOUND';
  constructor(message='Evaluación no encontrada'){super(message);this.name='EvaluationNotFoundError';}
}
export interface ReviewActorCommand {tenantId:string;evaluationId:string;teacherId:string;isSuperAdmin?:boolean;expectedRevision?:number}
export function evaluationEntity(row:any):FinalEvaluation {
  return new FinalEvaluation(row.id,row.tenant_id,row.assignment_id,row.student_id,row.session_id,row.eval_mode,row.status,
    row.ai_proposed_level==null?null:Number(row.ai_proposed_level),Number(row.ai_confidence||0),row.ai_suggested_score==null?null:Number(row.ai_suggested_score),
    row.ai_rationale,row.confirmed_level==null?null:Number(row.confirmed_level),row.final_score==null?null:Number(row.final_score),
    row.teacher_note||undefined,row.reviewed_by_id||null,row.reviewed_at==null?null:Number(row.reviewed_at),Number(row.created_at));
}
export function evaluationDto(row:any) {
  return {...evaluationEntity(row).toDto(),revision:Number(row.review_revision||0),criterionResults:row.criterion_results||[],
    reasons:row.reasons||[],scoringPolicy:row.scoring_policy||'RUBRIC_LEGACY',reviewedSessionRevision:row.reviewed_session_revision==null?null:Number(row.reviewed_session_revision)};
}
export async function loadEvaluationForReview(client:pg.PoolClient,command:ReviewActorCommand) {
  const found=await client.query(`SELECT e.session_id FROM final_evaluations e
    JOIN workshop_assignments a ON a.tenant_id=e.tenant_id AND a.id=e.assignment_id
    JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
    WHERE e.tenant_id=$1 AND e.id=$2 AND ($3 OR c.teacher_id=$4)`,[command.tenantId,command.evaluationId,command.isSuperAdmin===true,command.teacherId]);
  if(!found.rows[0]) throw new EvaluationNotFoundError();
  // Same lock order as aggregation and item intervention: session, then evaluation.
  const session=(await client.query('SELECT * FROM learning_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[command.tenantId,found.rows[0].session_id])).rows[0];
  const row=(await client.query(`SELECT e.*,a.section_id,a.workshop_id,a.weight,a.is_graded,w.subject_id
    FROM final_evaluations e JOIN workshop_assignments a ON a.tenant_id=e.tenant_id AND a.id=e.assignment_id
    JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
    WHERE e.tenant_id=$1 AND e.id=$2 FOR UPDATE OF e`,[command.tenantId,command.evaluationId])).rows[0];
  row.scoring_policy=session.scoring_policy;
  if(command.expectedRevision!==undefined&&command.expectedRevision!==Number(row.review_revision)) {
    throw Object.assign(new Error('La evaluación cambió. Recarga antes de revisarla.'),{status:409,code:'EVALUATION_REVISION_CONFLICT'});
  }
  return {row,session};
}
export async function authoritativeQuestionProposal(client:pg.PoolClient,tenantId:string,row:any,session:any) {
  if(session.status!=='COMPLETED') throw new ValidationError('La sesión conserva oportunidades pendientes.');
  const version=(await client.query('SELECT * FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3',
    [tenantId,row.workshop_id,session.workshop_version_number])).rows[0];
  const latest=(await client.query(`SELECT id,proposal,audit_trail FROM evaluation_runs WHERE tenant_id=$1 AND session_id=$2 AND policy_version='question-help-1'
    ORDER BY (audit_trail->>'sessionRevision')::integer DESC,created_at DESC,id DESC LIMIT 1`,[tenantId,session.id])).rows[0];
  if(!latest?.proposal||Number(latest.audit_trail?.sessionRevision)!==Number(session.version)) throw new ValidationError('Falta una propuesta global vigente; evalúa la sesión después de resolver sus pendientes.');
  const items=await client.query('SELECT * FROM workshop_version_items WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3 ORDER BY phase_index,item_index',[tenantId,row.workshop_id,session.workshop_version_number]);
  const results=await client.query('SELECT * FROM workshop_item_results WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id',[tenantId,session.id]);
  const helps=await client.query('SELECT * FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,cycle_index',[tenantId,session.id]);
  const responses=await client.query('SELECT * FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,cycle_index',[tenantId,session.id]);
  const mappings=await client.query(`SELECT item_id,'COMPETENCY' AS relation_kind,competency_id AS related_id FROM workshop_item_competencies WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    UNION ALL SELECT item_id,'OBJECTIVE',objective_id FROM workshop_item_objectives WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    UNION ALL SELECT item_id,'CONCEPT',concept_id FROM workshop_item_concepts WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    UNION ALL SELECT item_id,'CURRICULUM_CRITERION',criterion_id FROM workshop_item_curriculum_criteria WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    ORDER BY item_id,relation_kind,related_id`,[tenantId,row.workshop_id,session.workshop_version_number]);
  const evidence=await client.query('SELECT * FROM evidence_records WHERE tenant_id=$1 AND session_id=$2 ORDER BY created_at,id',[tenantId,session.id]);
  const assessmentRevision=(await client.query(`SELECT * FROM session_component_assessment_revisions WHERE tenant_id=$1 AND session_id=$2
    AND applied_session_revision=$3 AND source_workshop_version=$4 ORDER BY revision_number DESC LIMIT 1`,
    [tenantId,session.id,session.version,session.workshop_version_number])).rows[0];
  const current=buildQuestionEvaluationSnapshot({session,version,config:version.config,items:items.rows,results:results.rows,
    helps:helps.rows,responses:responses.rows,mappings:mappings.rows,evidence:evidence.rows,assessmentRevision});
  if(!current.score.complete||current.snapshotHash!==latest.audit_trail.snapshotHash) throw new ValidationError('La evidencia cambió o contiene resultados pendientes; vuelve a evaluar antes de aprobar.');
  return {proposal:latest.proposal,snapshot:current.snapshot,snapshotHash:current.snapshotHash,exactScore:current.score.publishedGradeExact!};
}
export async function appendReviewEvent(client:pg.PoolClient,command:ReviewActorCommand,row:any,operation:'APPROVE'|'MODIFY'|'REVISE',after:any,note:string) {
  const revision=Number(row.review_revision)+1;
  await client.query(`INSERT INTO evaluation_review_events(tenant_id,id,evaluation_id,revision,operation,actor_id,note,before_snapshot,after_snapshot,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[command.tenantId,`review_${crypto.randomUUID()}`,row.id,revision,operation,command.teacherId,note,
      JSON.stringify(evaluationDto(row)),JSON.stringify(after),Date.now()]);
  return revision;
}
