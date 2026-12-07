import crypto from 'node:crypto';
import type pg from 'pg';
import { AssessmentPolicySchema } from '@plataforma/contracts';
import { recordHelpCycleAnswer, scoreQuestion } from '@plataforma/domain';
import { withTenant } from '../db/tenant-context.js';
import { PgItemResultRepository, publicItemResult } from '../infrastructure/pg/item-result.repo.js';
import { TutorRuntimeError } from './tutor-runtime.js';
import { enqueueQuestionEvaluation } from './question-workshop-turn.js';
import { ensureRemediationPlanInTransaction } from './remediation/create-plan.js';

export interface InterventionPrincipal {tenantId:string;userId:string;role:string}
export class TeacherInterventionService {
  constructor(private readonly pool:pg.Pool){}
  async list(principal:InterventionPrincipal) {
    if(!['admin','docente'].includes(principal.role)) throw new TutorRuntimeError('FORBIDDEN','Sólo el docente responsable puede revisar evidencias.',403);
    return withTenant(this.pool,principal.tenantId,async client=>{
      const {rows}=await client.query(`SELECT i.id,i.session_id AS "sessionId",i.item_id AS "itemId",i.source_revision AS "expectedRevision",
        i.status,i.reason,i.created_at AS "createdAt",s.student_id AS "studentId",a.id AS "assignmentId",w.title,
        e.student_response AS "studentResponse",r.verification
        FROM workshop_interventions i JOIN learning_sessions s ON s.tenant_id=i.tenant_id AND s.id=i.session_id
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
        JOIN workshop_item_results r ON r.tenant_id=i.tenant_id AND r.session_id=i.session_id AND r.item_id=i.item_id
        LEFT JOIN evidence_records e ON e.tenant_id=r.tenant_id AND e.session_id=r.session_id AND e.id=r.evidence_id
        WHERE i.tenant_id=$1 AND ($2='admin' OR c.teacher_id=$3) ORDER BY i.created_at DESC LIMIT 100`,
        [principal.tenantId,principal.role,principal.userId]);
      const legacy=await client.query(`SELECT e.id,e.session_id,e.student_id,e.assignment_id,e.student_response,e.context,e.created_at,
        a.workshop_id,w.title FROM evidence_records e JOIN learning_sessions s ON s.tenant_id=e.tenant_id AND s.id=e.session_id
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
        WHERE e.tenant_id=$1 AND ($2='admin' OR c.teacher_id=$3)
          AND e.context->'legacyMathReview'->>'status'='OPEN'
          AND NOT EXISTS (SELECT 1 FROM evidence_records r WHERE r.tenant_id=e.tenant_id AND r.session_id=e.session_id
            AND r.context->'legacyMathReviewResolution'->>'sourceEvidenceId'=e.id)
        ORDER BY e.created_at DESC LIMIT 100`,[principal.tenantId,principal.role,principal.userId]);
      const legacyRows=legacy.rows.map((row:any)=>{
        const context=typeof row.context==='string'?JSON.parse(row.context):row.context||{};
        return {id:`legacy_math_review:${row.id}`,sessionId:row.session_id,itemId:String(context.itemId||''),
          expectedRevision:Number(context.legacyMathReview?.clarificationCount||1),status:'OPEN',createdAt:row.created_at,
          studentId:row.student_id,assignmentId:row.assignment_id,title:row.title,studentResponse:row.student_response,
          reason:'MATH_NOTATION_REMAINS_AMBIGUOUS',verification:{details:{mathClarificationOnly:true,
            mathNormalization:context.mathNormalizationAudit||{transcriptPreview:'No se aceptó una transcripción segura; el normalizador se abstuvo.'}}}};
      });
      return {interventions:[...rows,...legacyRows].sort((a:any,b:any)=>Number(b.createdAt)-Number(a.createdAt)).slice(0,100)};
    });
  }
  async resolve(principal:InterventionPrincipal,id:string,input:{expectedRevision:number;outcome:'CORRECT'|'INCORRECT';note:string}) {
    if(!['admin','docente'].includes(principal.role)) throw new TutorRuntimeError('FORBIDDEN','Sólo el docente responsable puede revisar evidencias.',403);
    if(id.startsWith('legacy_math_review:')) return this.resolveLegacyMathReview(principal,id.slice('legacy_math_review:'.length),input);
    return withTenant(this.pool,principal.tenantId,async client=>{
      const {tenantId,userId}=principal;
      const lookup=await client.query(`SELECT i.session_id FROM workshop_interventions i JOIN learning_sessions s ON s.tenant_id=i.tenant_id AND s.id=i.session_id
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        WHERE i.tenant_id=$1 AND i.id=$2 AND ($3='admin' OR c.teacher_id=$4)`,[tenantId,id,principal.role,userId]);
      if(!lookup.rows[0]) throw new TutorRuntimeError('NOT_FOUND','Intervención no encontrada.',404);
      const session=(await client.query('SELECT * FROM learning_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,lookup.rows[0].session_id])).rows[0];
      const intervention=(await client.query('SELECT * FROM workshop_interventions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id])).rows[0];
      const rows=await PgItemResultRepository.list(client,tenantId,session.id);
      const row=rows.find(item=>item.item_id===intervention.item_id)!;
      if(intervention.status!=='OPEN'||row.status!=='REVIEW_REQUIRED'||Number(row.revision)!==input.expectedRevision||Number(intervention.source_revision)!==input.expectedRevision) {
        throw new TutorRuntimeError('INTERVENTION_REVISION_CONFLICT','La intervención ya cambió o fue resuelta. Recarga antes de revisar.',409);
      }
      const original=publicItemResult(row);
      const state=recordHelpCycleAnswer({...original,status:original.cycleIndex?'AWAITING_ASSISTED_RESPONSE':'AWAITING_INITIAL_RESPONSE'},input.outcome);
      const snapshot=typeof session.policy_snapshot==='string'?JSON.parse(session.policy_snapshot):session.policy_snapshot;
      const score=scoreQuestion({itemId:row.item_id,maxPoints:row.max_points,...state},AssessmentPolicySchema.parse(snapshot.policy));
      const now=Date.now(),evidenceId=`ev_${crypto.randomUUID()}`;
      const verification={status:input.outcome,reasons:['TEACHER_RESOLVED'],actorId:userId,note:input.note,previous:row.verification};
      const appended=await client.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,
        observed_error,help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context)
        SELECT $4,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,observed_error,help_received,$5,$6,
          attempts_count,is_independent,$7,context||$8::jsonb FROM evidence_records WHERE tenant_id=$1 AND session_id=$2 AND id=$3`,
        [tenantId,session.id,row.evidence_id,evidenceId,input.note,state.status,now,JSON.stringify({teacherResolution:{interventionId:id,actorId:userId,
          sourceEvidenceId:row.evidence_id,outcome:input.outcome,note:input.note},verification})]);
      if(appended.rowCount!==1) throw new TutorRuntimeError('EVIDENCE_MISSING','La intervención no tiene evidencia verificable.',409);
      await client.query(`UPDATE workshop_item_results SET status=$4,revision=$5,points=$6,evidence_id=$7,verification=$8,updated_at=$9
        WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3`,[tenantId,session.id,row.item_id,state.status,state.revision,score.exactPoints,evidenceId,JSON.stringify(verification),now]);
      await client.query(`UPDATE workshop_interventions SET status='RESOLVED',resolution=$3,resolved_by_id=$4,resolved_at=$5 WHERE tenant_id=$1 AND id=$2`,
        [tenantId,id,JSON.stringify({outcome:input.outcome,note:input.note,evidenceId,itemRevision:state.revision}),userId,now]);
      row.status=state.status;row.revision=state.revision;row.points=score.exactPoints;
      const terminal=new Set(['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED']);
      const next=rows.find(item=>!terminal.has(item.status));
      const nextResponses=next?await client.query('SELECT count(*)::int AS count FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3',
        [tenantId,session.id,next.item_id]):null;
      const revised={...session,status:next?'ACTIVE':'COMPLETED',current_phase_index:next?.phase_index??session.current_phase_index,
        current_item_index:next?.item_index??session.current_item_index,version:Number(session.version)+1};
      await client.query(`UPDATE learning_sessions SET status=$3,current_phase_index=$4,current_item_index=$5,version=$6,last_activity_at=$7,
        hints_count=$8,attempts_count=$9 WHERE tenant_id=$1 AND id=$2`,[tenantId,session.id,revised.status,revised.current_phase_index,revised.current_item_index,
        revised.version,now,next?.cycle_index??session.hints_count,next?Number(nextResponses!.rows[0].count):session.attempts_count]);
      if(!next) {
        await enqueueQuestionEvaluation(client,tenantId,revised,revised.version);
        await ensureRemediationPlanInTransaction(client,tenantId,session.id);
      }
      return {success:true,interventionId:id,...await PgItemResultRepository.publicState(client,tenantId,revised)};
    });
  }

  private async resolveLegacyMathReview(principal:InterventionPrincipal,evidenceId:string,
    input:{expectedRevision:number;outcome:'CORRECT'|'INCORRECT';note:string}) {
    return withTenant(this.pool,principal.tenantId,async client=>{
      const found=await client.query(`SELECT e.*,s.assignment_id,s.current_phase_index,s.current_item_index,s.attempts_count,s.hints_count,
        s.total_attempts,s.total_hints,s.status AS session_status,s.version AS session_version,s.log AS session_log,
        a.workshop_id,v.config AS workshop_config
        FROM evidence_records e JOIN learning_sessions s ON s.tenant_id=e.tenant_id AND s.id=e.session_id
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        JOIN workshop_versions v ON v.tenant_id=a.tenant_id AND v.workshop_id=a.workshop_id AND v.version_number=s.workshop_version_number
        WHERE e.tenant_id=$1 AND e.id=$2 AND ($3='admin' OR c.teacher_id=$4) FOR UPDATE OF e,s`,
        [principal.tenantId,evidenceId,principal.role,principal.userId]);
      const row=found.rows[0];
      if(!row) throw new TutorRuntimeError('NOT_FOUND','Intervención no encontrada.',404);
      const context=typeof row.context==='string'?JSON.parse(row.context):row.context||{};
      if(context.legacyMathReview?.status!=='OPEN'
        ||Number(context.legacyMathReview?.clarificationCount||1)!==input.expectedRevision)
        throw new TutorRuntimeError('INTERVENTION_REVISION_CONFLICT','La intervención ya cambió o fue resuelta. Recarga antes de revisar.',409);
      const priorResolution=await client.query(`SELECT 1 FROM evidence_records WHERE tenant_id=$1 AND session_id=$2
        AND context->'legacyMathReviewResolution'->>'sourceEvidenceId'=$3 LIMIT 1`,[principal.tenantId,row.session_id,evidenceId]);
      if(priorResolution.rowCount) throw new TutorRuntimeError('INTERVENTION_REVISION_CONFLICT','La intervención ya fue resuelta. Recarga antes de revisar.',409);
      const now=Date.now(),resolutionId=`ev_${crypto.randomUUID()}`;
      const resolution={sourceEvidenceId:evidenceId,itemId:context.itemId,actorId:principal.userId,outcome:input.outcome,
        note:input.note.trim(),createdAt:now};
      const appended=await client.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,
        student_response,observed_error,help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context)
        SELECT $4,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,observed_error,help_received,
          $5,$6,attempts_count,false,$7,context||$8::jsonb FROM evidence_records WHERE tenant_id=$1 AND session_id=$2 AND id=$3`,
        [principal.tenantId,row.session_id,evidenceId,resolutionId,input.note.trim(),input.outcome,now,
          JSON.stringify({legacyMathReviewResolution:resolution})]);
      if(appended.rowCount!==1) throw new TutorRuntimeError('EVIDENCE_MISSING','La intervención no tiene evidencia verificable.',409);
      const config=typeof row.workshop_config==='string'?JSON.parse(row.workshop_config):row.workshop_config||{};
      let phaseIndex=Number(row.current_phase_index),itemIndex=Number(row.current_item_index),status=row.session_status;
      if(input.outcome==='CORRECT') {
        const phases=Array.isArray(config.phases)?config.phases:[],items=phases[phaseIndex]?.items||[];
        if(itemIndex+1<items.length) itemIndex++;
        else if(phaseIndex+1<phases.length) {phaseIndex++;itemIndex=0;}
        else status='COMPLETED';
      }
      const log=typeof row.session_log==='string'?JSON.parse(row.session_log):row.session_log||[];
      log.push({role:'ai',text:input.outcome==='CORRECT'
        ?`El docente revisó tu respuesta y la confirmó. Puedes continuar con la siguiente pregunta. ${input.note.trim()}`
        :`El docente revisó tu respuesta y no pudo confirmarla. Reformúlala para volver a intentarlo; no se descontaron intentos ni ayudas. ${input.note.trim()}`,
        timestamp:now});
      await client.query(`UPDATE learning_sessions SET current_phase_index=$3,current_item_index=$4,
        attempts_count=$5,hints_count=$6,status=$7,log=$8,last_activity_at=$9,version=version+1
        WHERE tenant_id=$1 AND id=$2`,[principal.tenantId,row.session_id,phaseIndex,itemIndex,
        input.outcome==='CORRECT'?0:Number(row.attempts_count),input.outcome==='CORRECT'?0:Number(row.hints_count),status,JSON.stringify(log),now]);
      if(status==='COMPLETED') await client.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
        VALUES($1,$2,'evaluate_evidence',$3,'PENDING',$4) ON CONFLICT(tenant_id,id) DO NOTHING`,
        [`out_final_${crypto.createHash('sha256').update(`${principal.tenantId}:${row.session_id}`).digest('hex').slice(0,40)}`,
          principal.tenantId,JSON.stringify({sessionId:row.session_id,studentId:row.student_id,assignmentId:row.assignment_id}),now]);
      return {success:true,interventionId:`legacy_math_review:${evidenceId}`,resolutionId,sessionId:row.session_id,
        outcome:input.outcome,status,attemptsCount:input.outcome==='CORRECT'?0:Number(row.attempts_count),hintsCount:input.outcome==='CORRECT'?0:Number(row.hints_count)};
    });
  }
}
