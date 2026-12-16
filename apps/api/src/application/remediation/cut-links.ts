import type pg from 'pg';
import type { SectionGradingScheme } from '@plataforma/contracts';

type Link = { assignmentId:string; sourceId:string };

// The source session, not the teacher's current filter or the new due date, determines the cut.
export function inheritedScheme(scheme:SectionGradingScheme, links:Link[]):SectionGradingScheme {
  const cuts=new Set(scheme.cuts.map(c=>c.id));
  const assignmentCuts={...scheme.assignmentCuts};
  const sources=new Map(links.map(l=>[l.assignmentId,l.sourceId]));
  for(const {assignmentId,sourceId} of links){
    let id=sourceId;
    const visited=new Set([assignmentId]);
    while(sources.has(id)&&!visited.has(id)){
      visited.add(id);
      id=sources.get(id)!;
    }
    const cut=assignmentCuts[id];
    if(!visited.has(id)&&cuts.has(cut))assignmentCuts[assignmentId]=cut;
  }
  return {...scheme,assignmentCuts};
}

export async function withReinforcementCuts(c:pg.PoolClient,tenantId:string,sectionId:string,scheme:SectionGradingScheme){
  const links=await c.query<Link>(`SELECT a.id AS "assignmentId", origin.id AS "sourceId"
    FROM workshop_assignments a
    JOIN workshop_assignment_recipients ar ON ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id
    JOIN remediation_plans p ON p.tenant_id=ar.tenant_id AND p.id=ar.remediation_plan_id AND p.student_id=ar.student_id
    JOIN learning_sessions s ON s.tenant_id=p.tenant_id AND s.id=p.source_session_id AND s.student_id=p.student_id
    JOIN workshop_assignments origin ON origin.tenant_id=s.tenant_id AND origin.id=s.assignment_id AND origin.section_id=a.section_id
    JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id AND cs.subject_id=p.subject_id
    WHERE a.tenant_id=$1 AND a.section_id=$2 AND a.status='PUBLISHED' AND NOT a.is_graded AND a.weight=0`,
    [tenantId,sectionId]);
  return inheritedScheme(scheme,links.rows);
}

// Used both by workshop publication and by the repair of older assignments. Lock before
// reading the snapshot so concurrent private publications cannot lose one another's links.
export async function reconcileSectionCuts(c:pg.PoolClient,tenantId:string,sectionId:string){
  const args=[tenantId,sectionId];
  const snapshot=(await c.query(`SELECT grading_policy_snapshot FROM class_sections
    WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,args)).rows[0]?.grading_policy_snapshot;
  const scheme:SectionGradingScheme|undefined=snapshot?.gradingScheme;
  if(!scheme?.cuts?.length)return 0;
  const next=await withReinforcementCuts(c,tenantId,sectionId,scheme);
  const changed=Object.keys(next.assignmentCuts).filter(id=>scheme.assignmentCuts?.[id]!==next.assignmentCuts[id]);
  if(changed.length){
    const updated={...snapshot,gradingScheme:next,gradingSchemeRevision:Number(snapshot.gradingSchemeRevision||0)+1};
    await c.query('UPDATE class_sections SET grading_policy_snapshot=$3 WHERE tenant_id=$1 AND id=$2',
      [...args,JSON.stringify(updated)]);
  }
  return changed.length;
}
