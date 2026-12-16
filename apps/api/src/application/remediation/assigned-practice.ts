import type pg from 'pg';

// Student projection. Never return the group roster, teacher rubric, reference answer or a peer's work.
export async function assignedPractices(c:pg.PoolClient,p:{tenantId:string;userId:string},filter:{plans?:string[];profile?:string}){
 const result=await c.query(`SELECT r.id, CASE WHEN $4::varchar IS NOT NULL THEN r.policy_snapshot->'tutorHistory' END AS "tutorHistory",r.status,
  r.gaps->0->>'sourceItemId' AS "sourceItemId",
  r.policy_snapshot->'remediationWorkshop'->>'publishedAssignmentId' AS "workshopAssignmentId",
  b.proposal->'target'->'links'->'concepts'->0->>'name' AS concept,
  b.proposal->'target'->>'language' AS language,b.proposal->'material'->>'scenario' AS scenario,
  b.proposal->'material'->>'opening' AS opening
  FROM subject_tutor_assignments a
  JOIN map_reinforcements b ON b.tenant_id=a.tenant_id AND b.id=a.scope_snapshot->>'groupBatchId' AND b.approved_at IS NOT NULL
  JOIN subject_tutor_profiles tp ON tp.tenant_id=a.tenant_id AND tp.id=a.profile_id AND tp.status='ACTIVE'
  JOIN remediation_plans r ON r.tenant_id=a.tenant_id AND r.id=a.source_plan_id AND r.student_id=a.student_id AND r.source_revision=a.source_revision
  JOIN enrollments e ON e.tenant_id=a.tenant_id AND e.section_id=a.section_id AND e.student_id=a.student_id AND e.status='ACTIVE'
  WHERE a.tenant_id=$1 AND a.student_id=$2 AND a.status IN ('ASSIGNED','IN_PROGRESS') AND r.status IN ('ACTIVE','AWAITING_APPROVAL')
  AND (r.id=ANY($3::varchar[]) OR a.profile_id=$4)`,[p.tenantId,p.userId,filter.plans||[],filter.profile||null]);
 return result.rows;
}
