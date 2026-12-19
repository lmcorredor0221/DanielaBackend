import type pg from 'pg';
import type {Item,Links,Observation} from './learning-gaps.js';
import {masteryRows,type Settings} from './mastery.js';

type Link = Links['criteria'][number];
const array = <T>(value:T[]|null|undefined):T[] => Array.isArray(value)?value:[];

function itemFrom(row:any):Item {
  const snap=row.snapshot || {}, config=row.curriculum || {};
  const links=array<any>(snap.items).find(i=>i.itemId===row.itemId);
  function resolve(ids:string[],entries:any[]):Link[]{
    return [...new Set(array(ids))].flatMap(id=>{
      const record=array(entries).find(x=>x.id===id);
      const name=record?.text||record?.name;
      return name?[{id,name}]:[];
    });
  }
  return {graded:row.graded,recipients:row.recipients,assignmentId:row.assignmentId,itemId:row.itemId,title:row.title,cutId:row.cutId,
    version:row.version,language:row.language||'es',number:row.number,question:row.question,hint:row.hint,
    links:{
      competencies:resolve(links?.competencyIds??config.competencyIds,snap.competencies),
      concepts:resolve(links?.conceptIds??config.conceptIds,snap.concepts),
      objectives:resolve(links?.objectiveIds??config.learningObjectiveIds,snap.objectives??snap.learningObjectives),
      criteria:resolve(links?.criterionIds??config.curriculumCriterionIds,snap.criteria??snap.curriculumCriteria)
    }};
}

const assignments=`FROM class_sections c
  JOIN workshop_assignments a ON a.tenant_id=c.tenant_id AND a.section_id=c.id AND a.status='PUBLISHED'
  JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id AND w.subject_id=c.subject_id
    AND w.offering_id IS NOT DISTINCT FROM c.offering_id AND w.scope_resolution=c.scope_resolution`;
const cut=`c.grading_policy_snapshot->'gradingScheme'->'assignmentCuts'->>a.id`;
const where=`WHERE c.tenant_id=$1 AND c.id=$2 AND ($3::text IS NULL OR ${cut}=$3)
  AND ($4::text IS NULL OR a.id=$4)`;

export async function periodCatalog(client:pg.PoolClient,params:(string|null)[],withMap:boolean,student?:string){
  const meta=await client.query(`SELECT a.is_graded AS graded,a.id AS "assignmentId", ${cut} AS "cutId", a.published_version_number AS version,
    ${withMap?`(SELECT CASE WHEN count(*)=0 THEN NULL ELSE count(DISTINCT en.student_id)::int END
      FROM workshop_assignment_recipients ar LEFT JOIN enrollments en
        ON en.tenant_id=ar.tenant_id AND en.student_id=ar.student_id AND en.section_id=c.id AND en.status='ACTIVE'
      WHERE ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id) AS recipients,`:''}
    COALESCE(v.config->>'title',w.title) AS title,v.config->>'language' AS language,
    COALESCE(v.curriculum_snapshot,v.config->'contextSnapshot'->'curriculum') AS snapshot,
    i.item_id AS "itemId",i.config->'curriculum' AS curriculum,i.config->>'question' AS question,
    i.config->'hints'->>0 AS hint, i.config->>'scenario' AS scenario,
    (row_number() over(partition by a.id order by i.phase_index,i.item_index))::int AS number
    ${assignments}
    JOIN workshop_versions v ON v.tenant_id=a.tenant_id AND v.workshop_id=a.workshop_id AND v.version_number=a.published_version_number
    JOIN workshop_version_items i ON i.tenant_id=v.tenant_id AND i.workshop_id=v.workshop_id AND i.version_number=v.version_number
      AND i.subject_id=c.subject_id AND i.offering_scope_key=w.offering_scope_key
    ${where} ${student!==undefined?`AND a.is_graded AND EXISTS (
    SELECT 1 FROM learning_sessions ls WHERE ls.tenant_id=a.tenant_id AND ls.assignment_id=a.id
     AND ls.workshop_version_number=a.published_version_number AND ls.student_id=$5)`:''}
    ORDER BY a.due_date,a.id,i.phase_index,i.item_index`,student===undefined?params.slice(0,4):[...params.slice(0,4),student]);
  return {items:meta.rows.map(itemFrom),scenario:params[4]?meta.rows.find(r=>r.itemId===params[4])?.scenario:undefined};
}

// Use the same version, deduplication, help cycles and closure evidence for both consumers.
// Only the authorized teacher projection can include other students, answers or classroom detail.
export async function readObservations(client:pg.PoolClient,params:(string|null)[],
  reader:{teacher:string}|{student:string},detail?:Item|null){
  const allObservations=(await client.query<Observation>(`WITH latest AS (
    SELECT DISTINCT ON(a.id,s.student_id) a.id AS aid,a.workshop_id,a.published_version_number AS version_number,
      s.id,s.tenant_id,s.student_id,s.status,s.version,c.subject_id
    ${assignments}
    JOIN learning_sessions s ON s.tenant_id=a.tenant_id AND s.assignment_id=a.id AND s.workshop_version_number=a.published_version_number
    JOIN enrollments en ON en.tenant_id=c.tenant_id AND en.section_id=c.id AND en.student_id=s.student_id AND en.status='ACTIVE'
    ${where}
      ${'teacher' in reader?`AND EXISTS(SELECT 1 FROM section_teacher_assignments t WHERE t.tenant_id=c.tenant_id AND t.section_id=c.id
        AND t.teacher_id=$6 AND t.revoked_at IS NULL AND s.started_at>=t.valid_from AND (t.valid_to IS NULL OR s.started_at<t.valid_to))`:'AND a.is_graded AND s.student_id=$6'}
      AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients ar WHERE ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id)
        OR EXISTS(SELECT 1 FROM workshop_assignment_recipients ar WHERE ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id AND ar.student_id=s.student_id))
    ORDER BY a.id,s.student_id,s.started_at DESC,s.id DESC
  )
  SELECT s.aid AS "assignmentId",s.student_id AS "studentId",s.id AS "sessionId",s.status AS "sessionStatus",
    r.item_id AS "itemId",r.status,r.points,COALESCE(ev.reviewed_at,ev.created_at) AS "assessedAt",(SELECT count(DISTINCT hd.cycle_index)::int FROM workshop_help_deliveries hd WHERE hd.tenant_id=s.tenant_id
      AND hd.session_id=s.id AND hd.item_id=r.item_id) AS helps,
    ev.id AS "evaluationId",COALESCE(ev.status='PUBLISHED' AND ev.reviewed_session_revision=s.version,false) AS published,
    CASE WHEN rp.id IS NOT NULL AND ev.status='PUBLISHED' AND ev.reviewed_session_revision=s.version
      AND EXISTS(SELECT 1 FROM workshop_assignments src WHERE src.tenant_id=s.tenant_id AND src.id=s.aid AND src.is_graded)
      THEN jsonb_build_object('seq',coalesce(mr.seq,0),'version',s.version,'record',mr.record,'plan',rp.id,
       ${'teacher' in reader?`'practice',(SELECT jsonb_build_object('correct',pr.status='CORRECT','helps',pr.highest_delivered_level)
         FROM workshop_item_results pr WHERE pr.tenant_id=s.tenant_id
           AND pr.session_id=rp.policy_snapshot->'reconciliation'->>'sessionId'
           AND jsonb_exists(rp.policy_snapshot->'remediationWorkshop'->'practiceItemIds',pr.item_id)
           AND EXISTS(SELECT 1 FROM final_evaluations pe WHERE pe.tenant_id=pr.tenant_id AND pe.session_id=pr.session_id
             AND pe.student_id=s.student_id AND pe.status='PUBLISHED' AND pe.id=rp.policy_snapshot->'reconciliation'->>'evaluationId')
         ORDER BY pr.item_id LIMIT 1),`:''}
       'score',(SELECT g.score FROM grades g WHERE g.tenant_id=s.tenant_id AND g.assignment_id=s.aid
         AND g.student_id=s.student_id AND g.is_published)) END AS validation,
    rp.policy_snapshot->'remediationWorkshop'->>'publishedAssignmentId' IS NOT NULL AS "hasPractice",
    rp.status AS "planStatus",rp.policy_snapshot->'reconciliation' AS reconciliation,
    COALESCE((rp.policy_snapshot->'pendingItems') @> jsonb_build_array(jsonb_build_object('sourceItemId',r.item_id)),false) AS pending,
    rp.policy_snapshot->'remediationWorkshop'->>'draftId' IS NOT NULL AS "hasDraft",
    EXISTS(SELECT 1 FROM subject_tutor_assignments ta WHERE ta.tenant_id=s.tenant_id AND ta.source_plan_id=rp.id
      AND ta.source_revision=rp.source_revision AND ta.student_id=s.student_id AND ta.section_id=$2
      AND ta.status NOT IN ('REVOKED','SUPERSEDED')) AS "hasTutor",
    ARRAY(SELECT g FROM jsonb_array_elements(rp.gaps) g WHERE g->>'sourceItemId'=r.item_id) AS gaps
    ${detail?`,(SELECT (h->>'level')::int FROM learning_profiles lp
      JOIN competency_mastery_records cm ON cm.tenant_id=lp.tenant_id AND cm.profile_id=lp.id
      CROSS JOIN LATERAL jsonb_array_elements(cm.history) h
      WHERE lp.tenant_id=s.tenant_id AND lp.student_id=s.student_id AND lp.section_id=$2 AND lp.subject_id=s.subject_id
        AND cm.competency_id=$7 AND h->>'evaluationId'=ev.id AND h->>'status'='CONFIRMED_TEACHER'
      ORDER BY (h->>'confirmedAt')::bigint DESC LIMIT 1) AS level,
    CASE WHEN ev.status='PUBLISHED' AND ev.reviewed_session_revision=s.version THEN
      (SELECT rr.response FROM workshop_item_responses rr WHERE rr.tenant_id=s.tenant_id AND rr.session_id=s.id AND rr.item_id=r.item_id
        ORDER BY rr.created_at DESC,rr.attempt_number DESC LIMIT 1) END AS answer`:''}
  FROM latest s
  JOIN workshop_item_results r ON r.tenant_id=s.tenant_id AND r.session_id=s.id AND r.workshop_id=s.workshop_id AND r.version_number=s.version_number
  JOIN workshop_version_items i ON i.tenant_id=s.tenant_id AND i.workshop_id=s.workshop_id AND i.version_number=s.version_number AND i.item_id=r.item_id
  LEFT JOIN LATERAL(SELECT f.id,f.status,f.reviewed_session_revision,f.created_at,f.reviewed_at FROM final_evaluations f
    WHERE f.tenant_id=s.tenant_id AND f.session_id=s.id AND f.assignment_id=s.aid AND f.student_id=s.student_id
    ORDER BY f.created_at DESC,f.id DESC LIMIT 1) ev ON true
  LEFT JOIN LATERAL(SELECT p.id,p.status,p.source_revision,p.gaps,p.policy_snapshot FROM remediation_plans p
    WHERE p.tenant_id=s.tenant_id AND p.source_session_id=s.id AND p.student_id=s.student_id AND p.subject_id=s.subject_id
      AND p.source_revision=s.version AND p.status<>'SUPERSEDED' ORDER BY p.created_at DESC,p.id DESC LIMIT 1) rp ON true
  LEFT JOIN LATERAL(SELECT seq,record FROM mastery_recovery_events m WHERE m.tenant_id=s.tenant_id
      AND m.session_id=s.id AND m.source_version=s.version ORDER BY seq DESC LIMIT 1) mr ON true
  WHERE ($5::text IS NULL OR r.item_id=$5)
    AND NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients ar
     JOIN remediation_plans src ON src.tenant_id=ar.tenant_id AND src.id=ar.remediation_plan_id AND src.student_id=s.student_id
     WHERE ar.tenant_id=s.tenant_id AND ar.assignment_id=s.aid AND ar.student_id=s.student_id
       AND src.policy_snapshot->'remediationWorkshop'->>'publishedAssignmentId'=s.aid
       AND jsonb_exists(src.policy_snapshot->'remediationWorkshop'->'practiceItemIds',r.item_id))
  ORDER BY s.aid,s.student_id,i.phase_index DESC,i.item_index DESC`,[...params,'teacher' in reader?reader.teacher:reader.student,...(detail?[detail.links.competencies.length===1?detail.links.competencies[0].id:null]:[])])).rows;
  for(const o of allObservations){
    const v=o.validation;
    if(!v||!o.published||v.score==null)continue;
    const step=v.record?.steps.find((s:any)=>s.item===o.itemId);
    if(step?.closed&&step.evidence.some((e:any)=>e.origin==='class'&&e.outcome==='verified')){
      o.verifiedAt=Math.max(Number(o.assessedAt),...step.evidence.map((e:any)=>e.at));
      o.planStatus='COMPLETED';
    }else if(step&&!step.closed&&step.evidence.at(-1)?.outcome==='assisted'){
      o.gaps=o.gaps.map(g=>({...g,diagnosis:'ACHIEVED_ASSISTED'}));
    }
  }
  return allObservations;
}

export async function studentMastery(client:pg.PoolClient,tenant:string,section:string,student:string,settings:Settings,
  source:{assignment:string;session:string}){
  const params=[tenant,section,null,null,null];
  const {items}=await periodCatalog(client,params,false,student);
  const history=await readObservations(client,params,{student});
  // Multiple sessions can share an assignment and the same item IDs. A late
  // publication of a superseded attempt cannot borrow evidence from a newer one.
  if(!history.some(o=>o.sessionId===source.session&&o.assignmentId===source.assignment&&o.published))return [];
  return masteryRows(items,history,settings).filter(row=>row.axis==='criteria');
}
