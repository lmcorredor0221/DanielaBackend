import type pg from 'pg';
import { reconcileSectionCuts } from './cut-links.js';
import { refreshReinforcementCohortsInTransaction } from './cohort-stats.js';

type Outcome='INDEPENDENT'|'ASSISTED'|'UNMET';
type Curriculum={
  competencyIds:string[];conceptIds:string[];learningObjectiveIds:string[];curriculumCriterionIds:string[];
};
type Evidence={itemId:string;curriculum:Curriculum;status:string;helps:number;diagnoses:string[]};
type Root={sourceItemId:string;subItems:{remediationItemId:string}[]};
type Gap={sourceItemId:string;criterionIds?:string[];competencyIds?:string[];conceptIds?:string[];learningObjectiveIds?:string[]};
export type Resolution={sourceItemId:string;itemIds:string[];outcome:Outcome};
export type Reconciliation={
  sessionId:string;revision:number;evaluationId:string;assignmentId:string;results:Resolution[];
  tutors:{id:string;status:string}[];at:number;
};

// The rubric's internal criterion (e.g. "r1") is not the curriculum criterion.
// Never extend a success to another component, ambiguous link or unassessed sub-item.
export function resolveEvidence(gaps:Gap[],roots:Root[],sources:{itemId:string;curriculum:Curriculum}[],items:Evidence[],practiceIds:string[]=[]){
  const results:Resolution[]=[];
  for(const root of roots){
    const {sourceItemId}=root;
    const matches=gaps.filter(g=>g.sourceItemId===sourceItemId);
    const origin=sources.find(s=>s.itemId===sourceItemId)?.curriculum;
    if(!origin||matches.length!==1||!root.subItems?.length)continue;
    const gap=matches[0];
    const criteria=origin.curriculumCriterionIds||[];
    const target=criteria.length===1?criteria:criteria.filter(id=>gap.criterionIds?.includes(id));
    if(target.length!==1)continue;
    // The teacher designates practice before publication. Never infer it from the answer.
    const itemIds=root.subItems.map(s=>s.remediationItemId).filter(id=>!practiceIds.includes(id));
    if(!itemIds.length||new Set(itemIds).size!==itemIds.length)continue;
    const evidence=items.filter(i=>itemIds.includes(i.itemId));
    if(evidence.length!==itemIds.length)continue;
    const aligned=evidence.every(({curriculum:c})=>
      c?.curriculumCriterionIds?.length===1&&c.curriculumCriterionIds[0]===target[0]&&
      (['competencyIds','conceptIds','learningObjectiveIds'] as const).every(axis=>{
        const expected=gap[axis]?.length?gap[axis]:origin[axis];
        return expected?.length===1&&origin[axis]?.includes(expected[0])&&c[axis]?.length===1&&c[axis][0]===expected[0];
      }));
    if(!aligned||evidence.some(i=>!['CORRECT','INCORRECT_EXHAUSTED','CLOSED_ASSESSED'].includes(i.status)
      ||!i.diagnoses.length||i.diagnoses.some(d=>!['NOT_ACHIEVED','ACHIEVED_ASSISTED','ACHIEVED_INDEPENDENT'].includes(d))))continue;
    const outcome:Outcome=evidence.some(i=>i.status==='INCORRECT_EXHAUSTED'||i.diagnoses.includes('NOT_ACHIEVED'))?'UNMET':
      evidence.some(i=>i.helps>0||i.diagnoses.includes('ACHIEVED_ASSISTED'))?'ASSISTED':'INDEPENDENT';
    results.push({sourceItemId,itemIds,outcome});
  }
  return results;
}

// Publication and historical repair use exactly the same evidence. Neither the amount
// credited nor a tutor's readiness constitutes a validated demonstration of mastery.
export async function reconcilePublishedPractice(c:pg.PoolClient,tenantId:string,sessionId:string){
  const row=(await c.query(`SELECT p.id,p.status,p.source_revision,p.gaps,p.policy_snapshot,p.student_id,
      ar.recovery_blueprint AS blueprint,s.assignment_id,s.version,ev.id AS evaluation_id,
      a.section_id,src.workshop_id AS source_workshop,src.published_version_number AS source_version,
      child.gaps AS child_gaps,child.policy_snapshot AS child_snapshot
    FROM learning_sessions s
    JOIN workshop_assignment_recipients ar ON ar.tenant_id=s.tenant_id AND ar.assignment_id=s.assignment_id AND ar.student_id=s.student_id
    JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id AND a.status='PUBLISHED'
      AND a.published_version_number=s.workshop_version_number
    JOIN final_evaluations ev ON ev.tenant_id=s.tenant_id AND ev.session_id=s.id AND ev.student_id=s.student_id
      AND ev.assignment_id=a.id AND ev.status='PUBLISHED' AND ev.reviewed_session_revision=s.version
    JOIN remediation_plans p ON p.tenant_id=s.tenant_id AND p.id=ar.remediation_plan_id AND p.student_id=s.student_id
    JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id AND cs.subject_id=p.subject_id
    JOIN learning_sessions origin ON origin.tenant_id=p.tenant_id AND origin.id=p.source_session_id
      AND origin.student_id=p.student_id AND origin.version=p.source_revision
    JOIN workshop_assignments src ON src.tenant_id=p.tenant_id AND src.id=origin.assignment_id AND src.section_id=a.section_id
      AND src.published_version_number=origin.workshop_version_number AND src.status='PUBLISHED'
    JOIN final_evaluations first_ev ON first_ev.tenant_id=p.tenant_id AND first_ev.session_id=origin.id
      AND first_ev.assignment_id=src.id AND first_ev.student_id=p.student_id AND first_ev.status='PUBLISHED'
      AND first_ev.reviewed_session_revision=p.source_revision
    JOIN remediation_plans child ON child.tenant_id=s.tenant_id AND child.source_session_id=s.id AND child.source_revision=s.version
      AND child.student_id=s.student_id AND child.subject_id=p.subject_id AND child.status IN ('ACTIVE','COMPLETED')
    WHERE s.tenant_id=$1 AND s.id=$2 AND s.status='COMPLETED' AND p.status='ACTIVE'
      AND ar.recovery_blueprint->>'planId'=p.id AND ar.recovery_blueprint->>'sourceSessionId'=origin.id
      AND ar.recovery_blueprint->>'sourceRevision'=p.source_revision::text
      AND p.policy_snapshot->'remediationWorkshop'->>'publishedAssignmentId'=a.id
      AND NOT EXISTS(SELECT 1 FROM learning_sessions later WHERE later.tenant_id=s.tenant_id
        AND later.assignment_id=s.assignment_id AND later.student_id=s.student_id
        AND later.workshop_version_number=s.workshop_version_number AND (later.started_at,later.id)>(s.started_at,s.id))
    FOR UPDATE OF p`,[tenantId,sessionId])).rows[0];
  if(!row||row.policy_snapshot.pendingItems?.length)return false;
  const practiceIds:string[]=row.policy_snapshot.remediationWorkshop?.practiceItemIds||[];
  if(row.child_snapshot?.pendingItems?.some((i:Gap)=>!practiceIds.includes(i.sourceItemId)))return false;
  const previous:Reconciliation|undefined=row.policy_snapshot.reconciliation;
  if(previous?.sessionId===sessionId&&previous.revision===Number(row.version))return false;
  const sources=(await c.query(`SELECT item_id AS "itemId",config->'curriculum' AS curriculum
    FROM workshop_version_items WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3`,
    [tenantId,row.source_workshop,row.source_version])).rows;
  const observations=(await c.query(`SELECT r.item_id AS "itemId",r.status,i.config->'curriculum' AS curriculum,
      r.evidence_id,GREATEST(r.highest_delivered_level,(SELECT count(*)::int FROM workshop_help_deliveries h
        WHERE h.tenant_id=r.tenant_id AND h.session_id=r.session_id AND h.item_id=r.item_id)) AS helps
    FROM workshop_item_results r JOIN workshop_version_items i ON i.tenant_id=r.tenant_id AND i.workshop_id=r.workshop_id
      AND i.version_number=r.version_number AND i.item_id=r.item_id
    WHERE r.tenant_id=$1 AND r.session_id=$2`,[tenantId,sessionId])).rows;
  const diagnoses=[...row.child_gaps,...(row.child_snapshot?.achievedItems||[])];
  const evidence=observations.map(i=>({...i,diagnoses:diagnoses.filter(d=>d.sourceItemId===i.itemId&&
    d.evidenceId&&d.evidenceId===i.evidence_id).map(d=>d.diagnosis)}));
  const results=resolveEvidence(row.gaps,row.blueprint.roots,sources,evidence,practiceIds);
  const minimum=Number(row.policy_snapshot?.remediationWorkshop?.requiredChecks||1);
  if(!results.length||results.some(r=>new Set(r.itemIds).size<minimum))return false;
  const completed=row.gaps.every((g:Gap)=>results.some(r=>r.sourceItemId===g.sourceItemId&&r.outcome==='INDEPENDENT'));
  const at=Date.now();
  const record:Reconciliation={sessionId,revision:Number(row.version),assignmentId:row.assignment_id,
    evaluationId:row.evaluation_id,results,at,tutors:[]};
  if(completed){
    record.tutors=(await c.query(`SELECT id,status FROM subject_tutor_assignments
      WHERE tenant_id=$1 AND source_plan_id=$2 AND source_revision=$3 AND student_id=$4 AND section_id=$5
        AND status IN ('ASSIGNED','IN_PROGRESS','PAUSED','PENDING_REVIEW') FOR UPDATE`,
      [tenantId,row.id,row.source_revision,row.student_id,row.section_id])).rows;
    if(record.tutors.length)await c.query(`UPDATE subject_tutor_assignments SET status='COMPLETED',completed_at=$3,updated_at=$3
      WHERE tenant_id=$1 AND id=ANY($2::varchar[])`,[tenantId,record.tutors.map(t=>t.id),at]);
  }
  await c.query(`UPDATE remediation_plans SET status=$3,
      policy_snapshot=jsonb_set(policy_snapshot,'{reconciliation}',$4::jsonb)
    WHERE tenant_id=$1 AND id=$2`,[tenantId,row.id,completed?'COMPLETED':'ACTIVE',JSON.stringify(record)]);
  return true;
}

export async function reopenPractice(c:pg.PoolClient,tenantId:string,sessionId:string){
  const plan=(await c.query(`SELECT p.id,p.policy_snapshot->'reconciliation' AS record,a.section_id
    FROM learning_sessions s
    JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
    JOIN workshop_assignment_recipients ar ON ar.tenant_id=s.tenant_id AND ar.assignment_id=s.assignment_id AND ar.student_id=s.student_id
    JOIN remediation_plans p ON p.tenant_id=ar.tenant_id AND p.id=ar.remediation_plan_id AND p.student_id=s.student_id
    WHERE s.tenant_id=$1 AND s.id=$2 AND p.status IN ('ACTIVE','COMPLETED')
      AND p.policy_snapshot->'reconciliation'->>'sessionId'=s.id FOR UPDATE OF p`,[tenantId,sessionId])).rows[0];
  if(!plan)return;
  const record:Reconciliation=plan.record;
  // Restore only assignments closed by this publication. Never undo a teacher's revocation.
  for(const t of record.tutors)await c.query(`UPDATE subject_tutor_assignments SET status=$4,completed_at=NULL,updated_at=$5
    WHERE tenant_id=$1 AND id=$2 AND source_plan_id=$3 AND status='COMPLETED' AND completed_at=$6`,
    [tenantId,t.id,plan.id,t.status,Date.now(),record.at]);
  await c.query(`UPDATE remediation_plans SET status='ACTIVE',policy_snapshot=policy_snapshot-'reconciliation'
    WHERE tenant_id=$1 AND id=$2`,[tenantId,plan.id]);
  await refreshReinforcementCohortsInTransaction(c,tenantId,plan.section_id);
}

// Explicit, tenant-scoped repair for practices published before automatic reconciliation.
// Does not republish evaluations, reapply credits, or enqueue notifications.
export async function reconcileSectionPractices(c:pg.PoolClient,tenantId:string,sectionId:string){
  const cuts=await reconcileSectionCuts(c,tenantId,sectionId);
  const sessions=await c.query(`SELECT s.id FROM workshop_assignments a
    JOIN workshop_assignment_recipients ar ON ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id
    JOIN learning_sessions s ON s.tenant_id=a.tenant_id AND s.assignment_id=a.id AND s.student_id=ar.student_id
    JOIN final_evaluations f ON f.tenant_id=s.tenant_id AND f.session_id=s.id AND f.status='PUBLISHED'
    WHERE a.tenant_id=$1 AND a.section_id=$2 AND ar.remediation_plan_id IS NOT NULL ORDER BY s.id FOR UPDATE OF s`,
    [tenantId,sectionId]);
  let reconciled=0;
  for(const s of sessions.rows)if(await reconcilePublishedPractice(c,tenantId,s.id))reconciled++;
  if(reconciled)await refreshReinforcementCohortsInTransaction(c,tenantId,sectionId);
  return {cuts,reconciled};
}
