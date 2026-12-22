import {autonomySource} from '../evaluation/mastery-publication.js';
import type {masteryRows,Settings} from '../evaluation/mastery.js';
import type pg from 'pg';
import crypto from 'node:crypto';
import {can,canonicalAuthoringJson,type SecurityPrincipal} from '@plataforma/domain';
import {withTenant} from '../../db/tenant-context.js';
import {LearningGapsQuery} from '../evaluation/learning-gaps.js';
import {problem,type Target} from './group-material.js';

export type Scope={sectionId:string;cutId:string;focusId:string};
export type Resource='workshop'|'tutor';
export const hash=(v:unknown)=>crypto.createHash('sha256').update(canonicalAuthoringJson(v)).digest('hex');
export function checkPermissions(p:SecurityPrincipal,resources:Resource[]){
 if(p.role!=='docente'||resources.includes('workshop')&&(!can(p,'workshop:create')||!can(p,'workshop:publish'))
  ||resources.includes('tutor')&&(!can(p,'tutor:manage')||!can(p,'tutor:assign')))
   throw problem('Faltan permisos para administrar estos recursos.','FORBIDDEN',403);
}
export type Person={
 decision?:{revision:number;algorithm:number;settings:Settings;row?:ReturnType<typeof masteryRows>[number]};
 id:string;name:string;planId:string;revision:number;evaluationId:string;itemId:string;helps:number;
 level:number|null;partial:boolean;lost:number;draftId:string|null;draftVersion:number|null;
 archived:boolean;oldQuestion:string|null;unlinked:boolean;workshop:string|null;tutor:string|null;blocked:string|null;
};
export const fingerprint=(people:Person[])=>hash(people.map(({name,...r})=>r).sort((a,b)=>a.id.localeCompare(b.id)));
export async function readFocus(pool:pg.Pool,p:SecurityPrincipal,scope:Scope){
 const {sectionId,cutId,focusId}=scope;
 const data=await new LearningGapsQuery(pool).read(p,sectionId,{cutId:cutId||undefined});
 if(!('focuses' in data))throw problem('No hay suficientes evidencias para el grupo.');
 const f=data.focuses?.find(x=>x.id===focusId);
 if(!f||!data.students||!data.subjectId||!['understanding','autonomy'].includes(f.state))
  throw problem('El foco grupal cambió. Actualiza el mapa y revisa la evidencia.');
 const language=f.sources[0].language;
 if(!['en','es'].includes(language)||f.sources.some(x=>x.language!==language))
  throw problem('Elige un corte con un único idioma para el refuerzo.');
 const rows=await withTenant(pool,p.tenantId,async c=>(await c.query(`
  SELECT ev.id AS evaluation,rp.id,rp.student_id,rp.source_revision,rp.status,rp.gaps,cs.offering_id,sub.grade_level,
    wa.recovery_rule->'settings'->>'closure' AS required_checks,
    i.config->>'scenario' AS scenario, r.max_points,r.points,
    rp.policy_snapshot->'remediationWorkshop' AS meta,d.status AS draft_status,d.version,d.deleted_at,
    d.config->'phases'->0->'items'->0 AS old_item,d.config->>'language' AS lang,
    (SELECT a.status FROM subject_tutor_assignments a WHERE a.tenant_id=rp.tenant_id AND a.source_plan_id=rp.id
      AND a.source_revision=rp.source_revision AND a.status NOT IN ('REVOKED','SUPERSEDED') LIMIT 1) AS tutor,
    (SELECT rr.response FROM workshop_item_responses rr WHERE rr.tenant_id=s.tenant_id AND rr.session_id=s.id AND rr.item_id=r.item_id
      ORDER BY rr.created_at DESC,rr.attempt_number DESC LIMIT 1) AS answer
  FROM final_evaluations ev
  JOIN learning_sessions s ON s.tenant_id=ev.tenant_id AND s.id=ev.session_id AND s.version=ev.reviewed_session_revision
  JOIN workshop_assignments wa ON wa.tenant_id=s.tenant_id AND wa.id=s.assignment_id
  JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id AND cs.teacher_id=$3 AND cs.id=$4
  JOIN subjects sub ON sub.tenant_id=cs.tenant_id AND sub.id=cs.subject_id
  JOIN remediation_plans rp ON rp.tenant_id=s.tenant_id AND rp.source_session_id=s.id AND rp.source_revision=s.version
    AND rp.student_id=s.student_id AND rp.subject_id=cs.subject_id AND rp.status<>'SUPERSEDED'
  JOIN workshop_item_results r ON r.tenant_id=s.tenant_id AND r.session_id=s.id AND r.item_id=rp.gaps->0->>'sourceItemId'
  JOIN workshop_version_items i ON i.tenant_id=r.tenant_id AND i.workshop_id=r.workshop_id AND i.version_number=r.version_number AND i.item_id=r.item_id
  LEFT JOIN workshop_drafts d ON d.tenant_id=rp.tenant_id AND d.id=rp.policy_snapshot->'remediationWorkshop'->>'draftId'
    AND d.teacher_id=$3 AND d.subject_id=cs.subject_id
  WHERE ev.tenant_id=$1 AND ev.id=ANY($2::varchar[]) AND ev.status='PUBLISHED'`,
  [p.tenantId,f.refs.map(x=>x.evaluationId),p.userId,sectionId])).rows);
 if(!rows.length)throw problem('Los planes requieren revisión individual.');
 const answers:Record<string,string>={};
 const people:Person[]=[];
 for(const id of new Set(f.refs.map(r=>r.studentId))){
  const rule=data.mastery;
  const diagnostic=rule.rows.find(r=>r.studentId===id&&r.axis==='criteria'&&r.id===f.links.criteria[0].id);
  const last=(diagnostic&&f.state==='autonomy'?autonomySource(diagnostic):undefined)??diagnostic?.evidence.at(-1);
  const refs=f.refs.filter(x=>x.studentId===id);
  const latest=refs.find(r=>r.assignmentId===last?.assignmentId&&r.itemId===last?.itemId);
  const ref=latest||refs[0];
  const matches=rows.filter(r=>r.student_id===id&&r.evaluation===ref.evaluationId),row=matches[0];
  const ok=!ref.partial&&!!latest&&matches.length===1&&row.gaps.length===1&&row.gaps[0].sourceItemId===ref.itemId
    &&['ACTIVE','AWAITING_APPROVAL'].includes(row.status);
  const meta=row?.meta;
  const draftId=meta?.draftId||null;
  const existing=diagnostic?.evidence.some(x=>x.open&&(x.itemId!==ref.itemId||x.assignmentId!==ref.assignmentId));
  const published=!!meta?.publishedAssignmentId||row?.draft_status==='PUBLISHED';
  if(ok&&row.answer)answers[id]=String(row.answer).slice(0,1000);
  // Formative practice can have a gap but no graded mastery row. Keep the
  // decision JSON-safe without relaxing the latest-evidence check above.
  people.push({id,decision:{revision:rule.revision,settings:{...rule.settings,closure:Number(row?.required_checks||rule.settings.closure)},algorithm:rule.algorithm,...(diagnostic?{row:diagnostic}:{})},name:data.students.find(x=>x.id===id)?.name||id,planId:row?.id||'',revision:Number(row?.source_revision||0),
   evaluationId:ref.evaluationId!,itemId:ref.itemId,level:ref.level,helps:ref.helps,partial:ref.partial,
   lost:Math.max(0,Number(row?.max_points||0)-Number(row?.points||0)),
   draftId,archived:!!row?.deleted_at,draftVersion:row?.version?Number(row.version):null,oldQuestion:!published?row?.old_item?.question||null:null,
   unlinked:!!draftId&&!published&&!row?.old_item?.curriculum?.curriculumCriterionIds?.includes(f.links.criteria[0].id),
   workshop:published?'PUBLISHED':draftId&&(row?.draft_status!=='DRAFT'||row?.lang!==language)?'REVIEW':null,
   tutor:row?.tutor||null,blocked:existing?'Hay otro apoyo vigente para este criterio.':ok?null:'Revisar el plan individual y sus evidencias antes de asignar.'});
 }
 const source=f.sources[0];
 const target:Target={links:f.links,language:language as Target['language'],grade:rows[0].grade_level||'',
  state:f.state as Target['state'],source:source.question,scenario:rows.find(r=>r.evaluation===f.refs[0].evaluationId)?.scenario||'',
  hint:source.hint||'',partial:f.refs.some(r=>r.partial)};
 return {people,answers,target,common:f.common,subjectId:data.subjectId,offeringId:rows[0].offering_id as string|null,
   seen:f.sources.map(s=>s.question),signature:fingerprint(people),sourceTitle:source.title};
}
