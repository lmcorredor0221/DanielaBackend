import crypto from 'node:crypto';
import type pg from 'pg';
import {z} from 'zod';
import type {SecurityPrincipal} from '@plataforma/domain';
import {withTenant} from '../../db/tenant-context.js';
import {PgCohortCalibrationRepository} from '../../infrastructure/pg/cohort-calibration.repo.js';
import {refreshReinforcementCohortsInTransaction} from '../remediation/cohort-stats.js';
import {composePublishedGrade} from './published-grade-composition.js';
import {decide,defaults,settingsSchema,type Settings} from './mastery.js';
import {academicDecision,assessStep,contrast,threshold,type Verification,type Requirement,type Step} from './closure-decision.js';

const id=z.string().trim().min(1).max(160);
const base={session:id,version:z.number().int().positive(),seq:z.number().int().nonnegative(),request:id};
const reason=z.string().trim().min(10).max(1000);
export const classroomCommand=z.discriminatedUnion('action',[
 z.object({...base,action:z.literal('verify'),item:id,criterion:id,task:z.string().trim().min(8).max(500),
  date:z.string().date(),reason,support:z.enum(['own','access','substantive','uncertain','unmet']),
  ratio:z.number().int().min(0).max(10000).nullable(),confirmed:z.literal(true)}).strict(),
 z.object({...base,action:z.literal('approve'),reason}).strict(),
 z.object({...base,action:z.literal('withdraw'),key:id,reason}).strict(),
 z.object({...base,action:z.literal('reverse'),reason}).strict()
]);
type Command=z.infer<typeof classroomCommand>;
type Client=pg.PoolClient;
const conflict=(message:string,status=409)=>Object.assign(new Error(message),{status,code:'RECOVERY_REVIEW'});
const digest=(s:string)=>crypto.createHash('sha256').update(s).digest('hex');
const policy=(x:any):Settings=>x?.settings?settingsSchema.parse(x.settings):defaults;

async function context(c:Client,t:string,session:string){
 const row=(await c.query(`SELECT s.id,s.version,s.started_at,s.student_id,s.assignment_id,s.policy_snapshot,s.scoring_policy,
  a.section_id,a.recovery_rule,a.weight,a.is_graded,cs.period_id,cs.subject_id,ap.lifecycle_status,
  cs.grading_policy_snapshot->'gradingScheme'->'assignmentCuts'->>a.id AS cut,
  ev.id AS evaluation_id,ev.created_at AS evaluated, g.score,g.id AS grade,g.base_score,g.grade_revision,g.grade_revision_id,
  gr.snapshot,gr.created_at AS published, gr.session_id AS grade_session
 FROM learning_sessions s JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
  AND a.status='PUBLISHED' AND a.published_version_number=s.workshop_version_number
 JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id AND cs.retired_at IS NULL
 JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
 JOIN final_evaluations ev ON ev.tenant_id=s.tenant_id AND ev.session_id=s.id AND ev.student_id=s.student_id
  AND ev.assignment_id=a.id AND ev.status='PUBLISHED' AND ev.reviewed_session_revision=s.version
 JOIN grades g ON g.tenant_id=s.tenant_id AND g.student_id=s.student_id AND g.assignment_id=a.id AND g.is_published
 JOIN grade_revisions gr ON gr.tenant_id=s.tenant_id AND gr.id=g.grade_revision_id AND gr.session_id=s.id
 WHERE s.tenant_id=$1 AND s.id=$2 AND a.is_graded AND s.status='COMPLETED'
 ORDER BY ev.created_at DESC LIMIT 1 FOR UPDATE OF s,g FOR SHARE OF ap,a,cs`,[t,session])).rows[0];
 if(!row)return;
 const vals=[t,session,row.version];
 const plan=(await c.query(`SELECT * FROM remediation_plans WHERE tenant_id=$1 AND source_session_id=$2
  AND source_revision=$3 AND status<>'SUPERSEDED' AND student_id=$4 AND subject_id=$5
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,[...vals,row.student_id,row.subject_id])).rows[0];
 const last=(await c.query(`SELECT seq,record FROM mastery_recovery_events WHERE tenant_id=$1 AND session_id=$2
  AND source_version=$3 ORDER BY seq DESC LIMIT 1`,vals)).rows[0];
 const items=(await c.query(`SELECT r.item_id AS id,r.points::text AS earned,r.max_points::text AS maximum,r.status,
   i.config->'curriculum'->'curriculumCriterionIds' AS criteria
  FROM workshop_item_results r JOIN workshop_version_items i ON i.tenant_id=r.tenant_id AND i.workshop_id=r.workshop_id
    AND i.version_number=r.version_number AND i.item_id=r.item_id
  WHERE r.tenant_id=$1 AND r.session_id=$2 ORDER BY r.item_id`,[t,session])).rows;
 const requirements:Requirement[]=(plan?.gaps||[]).map((gap:any)=>{
   const src=items.find(i=>i.id===gap.sourceItemId);
   const keys=src?.criteria||[];
   const match=keys.length===1?keys:keys.filter((k:string)=>gap.criterionIds?.includes(k));
   return {item:gap.sourceItemId,criterion:match.length===1?match[0]:'',maximum:src?.maximum||'0',earned:src?.earned||'0',
    valid:match.length===1&&!!src&&!gap.componentId&&gap.gapType!=='PARTIAL'&&plan.gaps.filter((g:any)=>g.sourceItemId===gap.sourceItemId).length===1};
 });
 const settings=policy(row.recovery_rule);
 return {t,row,plan,last,items,requirements,settings};
}
type Context=NonNullable<Awaited<ReturnType<typeof context>>>;

async function record(c:Client,x:Context,actor:string,kind:string,request:string,value:any){
 const {row,t}=x;
 const event=await c.query(`INSERT INTO mastery_recovery_events(tenant_id,session_id,source_version,actor_id,kind,request_id,record,created_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING seq`,[t,row.id,row.version,actor,kind,request,JSON.stringify(value),Date.now()]);
 return {seq:Number(event.rows[0].seq),...value};
}

async function changeGrade(c:Client,x:Context,actor:string,score:number,reason:string,details:any){
 const {row:r,t}=x;
 const revision=Math.max(Number(r.grade_revision),Number((await c.query(
  'SELECT COALESCE(max(revision),0) AS n FROM grade_revisions WHERE tenant_id=$1 AND session_id=$2',[t,r.id])).rows[0].n))+1;
 const revisionId='grev_'+crypto.randomUUID(),now=Date.now();
 const composition=composePublishedGrade({nonCalibrationPublishedScore:score,nonCalibrationSourceRevision:'closure:'+r.grade_revision_id,
   activeCalibrationIncrements:[],scaleMax:5,decimals:r.policy_snapshot?.policy?.decimals??1});
 const snapshot={...r.snapshot,...composition,masteryRecovery:{...details,previous:r.grade_revision_id,before:Number(r.score),after:score}};
 await c.query(`INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at)
 VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9)`,[t,revisionId,r.id,revision,score,JSON.stringify(snapshot),reason,actor,now]);
 await c.query(`UPDATE grades SET score=$3,grade_revision_id=$4,grade_revision=$5,published_at=$6
  WHERE tenant_id=$1 AND id=$2`,[t,r.grade,score,revisionId,revision,now]);
 for(const type of ['notify','lti_sync']){
  const payload={evaluationId:r.evaluation_id,sessionId:r.id,gradeId:r.grade,gradeRevision:revision,gradeRevisionId:revisionId,
   assignmentId:r.assignment_id,studentId:r.student_id,score,scoreExact:String(score),nonCalibrationScoreExact:String(score),publishedAt:now,
   ...(type==='notify'?{recipient:r.student_id,title:'Actualización de recuperación',message:'Consulta la nota y el historial de tu taller.',category:'retro'}:{})};
  await c.query(`INSERT INTO outbox_events(tenant_id,id,event_type,payload,status,created_at)
   VALUES($1,$2,$3,$4,'PENDING',$5)`,[t,'out_close_'+digest(revisionId+type).slice(0,36),type,JSON.stringify(payload),now]);
 }
 return revisionId;
}

async function settle(c:Client,x:Context,actor:string,kind:string,request:string,proofs:Verification[],reason:string){
 const {t,row:r,plan,items,last,requirements,settings:v}=x;
 const prev=last?.record;
 const min=r.recovery_rule?v.closure:Number(plan?.policy_snapshot?.remediationWorkshop?.requiredChecks||v.closure);
 const steps=requirements.map(req=>assessStep(req,proofs,min));
 const precision=Number(r.policy_snapshot?.policy?.decimals??1);
 const complete=steps.length>0&&steps.every(s=>s.closed);
 const validItems=items.length&&items.every(i=>i.earned!=null&&['CORRECT','INCORRECT_EXHAUSTED','CLOSED_ASSESSED'].includes(i.status));
 const trial=complete&&validItems?contrast(items,steps,precision):null;
 const started=prev?.started||Number(r.published);
 const ledger=(await c.query('SELECT COALESCE(sum(exact_points),0) AS n FROM recovery_credits WHERE tenant_id=$1 AND source_session_id=$2',[t,r.id])).rows[0];
 const active=await PgCohortCalibrationRepository.activeIncrementsForGradeWithinTransaction(c,t,r.grade);
 const caps=r.policy_snapshot?.policy?.recovery;
 const delta=threshold(v.passBps,precision)-Number(r.score);
 const block=r.lifecycle_status!=='ACTIVE'?'Periodo cerrado o inactivo.':
  !r.is_graded||Number(r.weight)<=0?'El taller no tiene peso académico.':
  r.scoring_policy!=='QUESTION_HELP_V1'||Number(r.policy_snapshot?.policy?.scaleMax??5)!==5||!validItems||
   plan?.policy_snapshot?.pendingItems?.length?'Evidencia incompleta o sin rúbrica equivalente.':
  v.recoveryDays&&Date.now()>started+v.recoveryDays*86400000?'Plazo vencido. Requiere revisión institucional.':
  r.recovery_rule&&(r.period_id!==r.recovery_rule.period||r.subject_id!==r.recovery_rule.subject)?'El ámbito del taller cambió.':
  active.length||Number(ledger.n)!==0||prev&&prev.revision!==r.grade_revision_id?'Conciliar la revisión, créditos o calibración antes de recuperar.':
  caps?.enabled===false?'La política de evaluación no permite recuperar.':
  caps?.expiresAt!=null&&Date.now()>caps.expiresAt?'La autorización institucional venció.':
  caps?.workshopGradeCeiling!=null&&Number(caps.workshopGradeCeiling)<threshold(v.passBps,precision)?'El mínimo supera el tope de la política original.':
  caps?.maxSourcePublishedDelta!=null&&delta>Number(caps.maxSourcePublishedDelta)+1e-9?'El incremento supera el tope del taller.':
  caps&&Object.keys(caps).some(k=>k.startsWith('max')&&k!=='maxSourcePublishedDelta'&&caps[k]!=null)?
    'Requiere conciliación de los topes de crédito antes de modificar la nota.':
  complete&&steps.some(s=>s.ratio!=null&&s.ratio<Number(caps?.minAchievementRatioBps||0))?'La equivalencia no alcanza el mínimo institucional.':undefined;
 const decision=academicDecision({settings:v,precision,grade:Number(r.score),steps,trial,obstruction:block,approve:kind==='approve'});
 if(kind==='approve'&&(prev?.state!=='proposed'||decision.state!=='ready'))throw conflict('La propuesta ya no es aplicable.');
 const sheet={state:decision.state,message:decision.message,target:decision.target,delta:decision.delta,trial,
  closedTutors:prev?.closedTutors||[],
  before:Number(r.score),after:Number(r.score),base:Number(r.base_score??r.score),revision:r.grade_revision_id,
  policy:Number(r.recovery_rule?.revision||0),mode:v.recoveryMode,passBps:v.passBps,minimum:min,started,steps,reason,cut:r.cut,plan:plan?.id,
  recommendation:(kind!=='diagnosis'&&prev?.recommendation)||((v.recoveryMode!=='legacy'&&Number(r.score)<decision.target)?await recommendations(c,x):null)};
 if(kind==='invalidate'){
  sheet.state='check';sheet.message='Evidencia rectificada. Revisa las comprobaciones del criterio.';sheet.delta=0;
 }else if(decision.state==='ready'){
  sheet.revision=await changeGrade(c,x,actor,decision.target,reason,{policy:sheet.policy,trial,steps,cut:r.cut});
  sheet.after=decision.target;sheet.state='applied';sheet.message='Nota recuperada al mínimo por aprendizaje demostrado.';
 }
 if(complete&&plan.status==='ACTIVE'){
  const at=Date.now();
  sheet.closedTutors=(await c.query(`SELECT id,status,$3::bigint AS at FROM subject_tutor_assignments
   WHERE tenant_id=$1 AND source_plan_id=$2 AND status IN ('ASSIGNED','IN_PROGRESS','PAUSED','PENDING_REVIEW') FOR UPDATE`,[t,plan.id,at])).rows;
  await c.query("UPDATE remediation_plans SET status='COMPLETED' WHERE tenant_id=$1 AND id=$2",[t,plan.id]);
  await c.query(`UPDATE subject_tutor_assignments SET status='COMPLETED',completed_at=$3,updated_at=$3
   WHERE tenant_id=$1 AND source_plan_id=$2 AND status IN ('ASSIGNED','IN_PROGRESS','PAUSED','PENDING_REVIEW')`,[t,plan.id,at]);
 }else if(!complete&&kind==='invalidate'&&plan?.status==='COMPLETED'){
  await c.query("UPDATE remediation_plans SET status='ACTIVE' WHERE tenant_id=$1 AND id=$2",[t,plan.id]);
  for(const tutor of sheet.closedTutors)await c.query(`UPDATE subject_tutor_assignments SET status=$4,completed_at=NULL,updated_at=$5
    WHERE tenant_id=$1 AND id=$2 AND source_plan_id=$3 AND status='COMPLETED' AND completed_at=$6`,
    [t,tutor.id,plan.id,tutor.status,Date.now(),tutor.at]);
  sheet.closedTutors=[];
 }
 return record(c,x,actor,kind,request,sheet);
}
async function recommendations(c:Client,x:Context){
 const {row:r,t,requirements,settings}=x;
 const facts=(await c.query(`SELECT a.id AS "assignmentId",ir.item_id AS "itemId",ev.created_at AS at,
   CASE WHEN ir.status='CORRECT' THEN LEAST(3,(SELECT count(*)::int FROM workshop_help_deliveries h
     WHERE h.tenant_id=s.tenant_id AND h.session_id=s.id AND h.item_id=ir.item_id)) ELSE 4 END AS category,
   i.config->'curriculum'->'curriculumCriterionIds'->>0 AS criterion,
   p.policy_snapshot->'reconciliation' AS follow,p.status
   FROM grades g JOIN workshop_assignments a ON g.tenant_id=a.tenant_id AND g.assignment_id=a.id AND a.is_graded
   JOIN grade_revisions gr ON gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id
   JOIN learning_sessions s ON s.tenant_id=g.tenant_id AND s.id=gr.session_id
   JOIN final_evaluations ev ON ev.tenant_id=s.tenant_id AND ev.session_id=s.id AND ev.status='PUBLISHED' AND ev.reviewed_session_revision=s.version
   JOIN workshop_item_results ir ON ir.tenant_id=s.tenant_id AND ir.session_id=s.id
   JOIN workshop_version_items i ON i.tenant_id=ir.tenant_id AND i.workshop_id=ir.workshop_id AND i.version_number=ir.version_number AND i.item_id=ir.item_id
   LEFT JOIN remediation_plans p ON p.tenant_id=s.tenant_id AND p.source_session_id=s.id AND p.source_revision=s.version AND p.status<>'SUPERSEDED'
   WHERE g.tenant_id=$1 AND g.section_id=$2 AND g.student_id=$3 AND g.is_published AND a.status='PUBLISHED'
    AND ir.status IN ('CORRECT','INCORRECT_EXHAUSTED') AND jsonb_array_length(i.config->'curriculum'->'curriculumCriterionIds')=1
    AND i.config->'curriculum'->'curriculumCriterionIds'->>0=ANY($4::text[])
   ORDER BY ev.created_at,a.id,ir.item_id`,[t,r.section_id,r.student_id,requirements.map(s=>s.criterion)])).rows;
 return requirements.map(req=>{
  const history=facts.filter(f=>f.criterion===req.criterion).map(f=>{
   const follow=f.follow?.results?.find((i:any)=>i.sourceItemId===f.itemId);
   return {...f,at:Number(f.at),failed:follow?.outcome==='UNMET',open:false,closedAt:follow?.outcome==='INDEPENDENT'?Number(f.follow.at):0};
  });
  const {action,reason}=decide(settings,history);
  return {item:req.item,action:req.valid?action:'review',reason};
 });
}

function existingProofs(x:Context):Verification[]{
 return x.last?.record.steps.flatMap((s:Step)=>s.evidence)||[];
}

// A teacher may confirm a need for autonomy after the first publication.
// Keep the original grade and append a new decision only if the requirements changed.
export function diagnosisChanged(previous:Requirement[],next:Requirement[]){
 const keys=(list:Requirement[])=>list.map(s=>JSON.stringify([s.item,s.criterion,s.valid])).sort();
 return JSON.stringify(keys(previous))!==JSON.stringify(keys(next));
}

export async function refreshDiagnosedRecovery(c:Client,t:string,id:string,actor:string){
 const x=await context(c,t,id);
 if(!x?.last||x.settings.recoveryMode==='legacy')return;
 const prev=x.last.record;
 if(x.row.lifecycle_status!=='ACTIVE'||existingProofs(x).length||x.plan?.policy_snapshot?.reconciliation||
    ['applied','reversed','proposed'].includes(prev.state))
   throw conflict('La valoración tiene evidencias o un cierre vigente. Revisa su historial antes de modificarla.');
 if(!diagnosisChanged(prev.steps,x.requirements))return;
 await settle(c,x,actor,'diagnosis','diagnosis:'+x.last.seq,[],'El docente actualizó las brechas de la evaluación publicada.');
 await refreshReinforcementCohortsInTransaction(c,t,x.row.section_id);
}

export async function trackPublication(c:Client,t:string,id:string,actor:string){
 const src=(await c.query(`SELECT a.is_graded,a.recovery_rule,p.source_session_id AS origin
  FROM learning_sessions s JOIN workshop_assignments a ON s.tenant_id=a.tenant_id AND s.assignment_id=a.id
  LEFT JOIN workshop_assignment_recipients ar ON ar.tenant_id=s.tenant_id AND ar.assignment_id=a.id AND ar.student_id=s.student_id
  LEFT JOIN remediation_plans p ON p.tenant_id=ar.tenant_id AND p.id=ar.remediation_plan_id AND p.student_id=s.student_id
  WHERE s.tenant_id=$1 AND s.id=$2`,[t,id])).rows[0];
 if(!src?.origin&&(!src?.is_graded||!src.recovery_rule||policy(src.recovery_rule).recoveryMode==='legacy'))return;
 const x=await context(c,t,src.origin||id);
 if(!x||x.settings.recoveryMode==='legacy'||x.row.lifecycle_status!=='ACTIVE')return;
 if(!src.origin){
   if(!x.last)await settle(c,x,actor,'initial','publication',[],'Resultado ordinario publicado.');
   return;
 }
 const rec=x.plan?.policy_snapshot?.reconciliation;
 if(!rec||rec.sessionId!==id||x.last?.record.state==='applied'||x.last?.record.state==='reversed')return;
 const request='practice:'+id+':'+rec.revision;
 const proofs=existingProofs(x);
 if(proofs.some(p=>p.source===request))return;
 const checks=(await c.query('SELECT item_id,status,points,max_points FROM workshop_item_results WHERE tenant_id=$1 AND session_id=$2',[t,id])).rows;
 for(const result of rec.results){
  const req=x.requirements.find(q=>q.item===result.sourceItemId);
  if(!req?.valid)continue;
  for(const key of result.itemIds){
    const check=checks.find(q=>q.item_id===key);
    const verified=result.outcome==='INDEPENDENT'&&check?.status==='CORRECT'&&Number(check.points)===Number(check.max_points);
    proofs.push({item:req.item,criterion:req.criterion,key:rec.assignmentId+':'+key,origin:'digital',source:request,
     at:rec.at,actor,outcome:verified?'verified':result.outcome==='UNMET'?'unmet':result.outcome==='ASSISTED'?'assisted':'review',
     ratio:verified?10000:null});
  }
 }
 await settle(c,x,actor,'practice',request,proofs,'Comprobación del refuerzo publicada.');
}

// A correction invalidates only the checks issued by the affected revision.
// The parent grade and journal are locked in the same transaction as the correction.
export async function invalidatePractice(c:Client,t:string,id:string,version:number,actor:string){
 const src=(await c.query(`SELECT p.source_session_id FROM learning_sessions s
  JOIN workshop_assignment_recipients ar ON ar.tenant_id=s.tenant_id AND ar.assignment_id=s.assignment_id AND ar.student_id=s.student_id
  JOIN remediation_plans p ON p.tenant_id=ar.tenant_id AND p.id=ar.remediation_plan_id AND p.student_id=s.student_id
  WHERE s.tenant_id=$1 AND s.id=$2 AND p.policy_snapshot->'reconciliation'->>'sessionId'=s.id`,[t,id])).rows[0];
 if(!src)return;
 const x=await context(c,t,src.source_session_id);
 if(!x?.last)return;
 const source='practice:'+id+':'+version,proofs=existingProofs(x);
 if(!proofs.some(v=>v.source===source))return;
 if(x.last.record.state==='applied')throw conflict('Revierte la recuperación antes de corregir la comprobación.');
 await settle(c,x,actor,'invalidate','invalidate:'+source,proofs.filter(v=>v.source!==source),'Rectificación de la comprobación publicada.');
}

export async function classroomReview(pool:pg.Pool,p:SecurityPrincipal,section:string,cmd:Command){
 if(p.role!=='docente'||p.isSuperAdmin)throw conflict('Solo el docente responsable puede validar.',403);
 return withTenant(pool,p.tenantId,async c=>{
  const t=p.tenantId,actor=p.userId;
  const x=await context(c,t,cmd.session);
  if(!x||x.row.section_id!==section||Number(x.row.version)!==cmd.version)throw conflict('Origen no disponible.',403);
  const {row:r,last,plan}=x;
  const access=await c.query(`SELECT 1 FROM section_teacher_assignments a JOIN enrollments e ON e.tenant_id=a.tenant_id AND e.section_id=a.section_id
   WHERE a.tenant_id=$1 AND a.section_id=$2 AND a.teacher_id=$3 AND a.grant_kind='CURRENT_ASSIGNMENT'
    AND a.valid_to IS NULL AND a.revoked_at IS NULL AND a.valid_from<=$4 AND e.student_id=$5 AND e.status='ACTIVE'
    AND EXISTS(SELECT 1 FROM section_teacher_assignments h WHERE h.tenant_id=a.tenant_id AND h.section_id=a.section_id
     AND h.teacher_id=a.teacher_id AND h.revoked_at IS NULL AND h.valid_from<=$6 AND (h.valid_to IS NULL OR h.valid_to>$6)) FOR SHARE OF a,e`,
   [t,section,actor,Date.now(),r.student_id,r.started_at]);
  if(!access.rowCount)throw conflict('Asignación docente o matrícula no vigente.',403);
  if(r.lifecycle_status!=='ACTIVE')throw conflict('Periodo académico cerrado.');
  const request='class:'+cmd.request;
  const duplicate=await c.query(`SELECT seq FROM mastery_recovery_events WHERE tenant_id=$1 AND session_id=$2
    AND source_version=$3 AND request_id=$4`,[t,r.id,r.version,request]);
  if(duplicate.rowCount)return {replayed:true};
  if(Number(last?.seq||0)!==cmd.seq||!plan||plan.policy_snapshot?.pendingItems?.length||
    !['ACTIVE','COMPLETED'].includes(plan.status))throw conflict('Actualiza el diagnóstico y revisa el estado del plan.');
  const prev=last?.record;
  if(cmd.action==='reverse'){
   if(prev?.state!=='applied'||r.grade_revision_id!==prev.revision||Number(r.score)!==prev.after)
     throw conflict('La nota cambió. Revisa los movimientos posteriores.');
   const revision=await changeGrade(c,x,actor,prev.before,cmd.reason,{reverses:prev.revision,policy:prev.policy});
   return record(c,x,actor,'reverse',request,{...prev,revision,state:'reversed',after:prev.before,delta:-prev.delta,
     reason:cmd.reason,message:'Recuperación revertida. Se conserva el historial de aprendizaje.'});
  }
  const proofs=existingProofs(x);
  if(cmd.action==='withdraw'){
   if(prev?.state==='applied')throw conflict('Revierte la recuperación antes de retirar la evidencia.');
   const proof=proofs.find(v=>v.origin==='class'&&v.key===cmd.key);
   if(!proof)throw conflict('Esta validación ya no está vigente.');
   const result=await settle(c,x,actor,'invalidate',request,proofs.filter(v=>v!==proof),cmd.reason);
   await refreshReinforcementCohortsInTransaction(c,t,section);
   return result;
  }
  if(prev?.state==='applied'||prev?.state==='reversed')throw conflict('Revisa la recuperación ya registrada.');
  if(cmd.action==='verify'){
   const req=x.requirements.find(q=>q.item===cmd.item&&q.criterion===cmd.criterion&&q.valid);
   if(!req||(!prev&&plan.status==='COMPLETED'))throw conflict('La brecha no tiene una atribución válida o ya se cerró.');
   const at=Date.parse(cmd.date+'T00:00:00Z');
   const dateAtSchool=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Bogota'});
   if(cmd.date>dateAtSchool.format(Date.now())||cmd.date<dateAtSchool.format(Number(r.evaluated)))throw conflict('Revisa la fecha de la evidencia.');
   const outcome=cmd.support==='substantive'?'assisted':cmd.support==='uncertain'?'review':cmd.support==='unmet'?'unmet':'verified';
   if(cmd.ratio!==null&&(outcome!=='verified'||cmd.ratio<x.settings.passBps))throw conflict('La equivalencia debe acreditar el criterio y alcanzar el mínimo.');
   const key=digest([req.item,cmd.task.trim().toLowerCase().replace(/\s+/g,' ')].join('|'));
   const old=proofs.find(v=>v.key===key);
   if(old&&(old.ratio!=null||cmd.ratio==null||old.outcome!=='verified'||old.at!==at||old.support!==cmd.support))
     throw conflict('Ya se registró esta actividad. Usa una demostración distinta.');
   const proof:Verification={key,origin:'class',item:req.item,criterion:req.criterion,actor,at,task:cmd.task,support:cmd.support,
    source:request,reason:cmd.reason,ratio:cmd.ratio,outcome};
   // Updating a rubric equivalence cannot make an old demonstration count again.
   if(old)proofs[proofs.indexOf(old)]=proof;
   else proofs.push(proof);
   if(prev?.steps.find((s:Step)=>s.item===cmd.item)?.closed&&outcome!=='verified')
    throw conflict('El criterio ya está verificado. Registra la nueva dificultad en una actividad posterior.');
  }
  const result=await settle(c,x,actor,cmd.action,request,proofs,cmd.reason);
  await refreshReinforcementCohortsInTransaction(c,t,section);
  return result;
 });
}
