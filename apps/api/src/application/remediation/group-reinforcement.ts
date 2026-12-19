import {effectiveMastery} from '../evaluation/mastery-policy.js';
import crypto from 'node:crypto';
import type pg from 'pg';
import type {SecurityPrincipal} from '@plataforma/domain';
import {z} from 'zod';
import {withTenant} from '../../db/tenant-context.js';
import {generateVariant,guidedMaterial,materialSchema,problem,validateMaterial} from './group-material.js';
import {readFocus,hash,checkPermissions,fingerprint,type Scope,type Resource} from './group-scope.js';
import {GroupDelivery,requested,type Proposal} from './group-delivery.js';

const key=z.string().trim().min(1).max(64);
export const groupPreview=z.object({sectionId:key,cutId:z.string().max(128),focusId:z.string().min(1).max(1024)}).strict();
export const groupPrepare=groupPreview.extend({studentIds:z.array(key).min(1).max(100),
 resources:z.array(z.enum(['workshop','tutor'])).min(1).max(2),signature:key,requestId:key,
 strategy:z.string().trim().min(10).max(600),mode:z.enum(['ai','guided']),dueDate:z.number().int().positive()}).strict();
export const groupConfirm=z.object({batchId:key,material:materialSchema,teacherConfirmed:z.literal(true),reviseDraft:z.boolean()}).strict();
export const groupRetry=z.object({batchId:key}).strict();

export class GroupReinforcement {
 constructor(private pool:pg.Pool){}
 async preview(p:SecurityPrincipal,x:Scope){
  const focus=await readFocus(this.pool,p,x);
  const history=await withTenant(this.pool,p.tenantId,async c=>(await c.query(`
   SELECT DISTINCT b.id,b.created_at::float8 AS "createdAt",b.approved_at IS NOT NULL AS approved
    FROM map_reinforcements b WHERE tenant_id=$1 AND teacher_id=$2 AND section_id=$3 AND focus_id=$4
    AND (approved_at IS NOT NULL OR cut_id=$5) ORDER BY "createdAt" DESC LIMIT 20`,
    [p.tenantId,p.userId,x.sectionId,x.focusId,x.cutId])).rows);
  return {...focus,history};
 }

 async prepare(p:SecurityPrincipal,x:z.infer<typeof groupPrepare>){
  checkPermissions(p,x.resources);
  const scope={sectionId:x.sectionId,cutId:x.cutId,focusId:x.focusId};
  const f=await readFocus(this.pool,p,scope);
  const id='rg_'+hash([p.tenantId,p.userId,x.requestId]).slice(0,40);
  const prior=await this.find(p,id);
  if(prior){
   if(prior.request_hash!==hash(x))throw problem('Esta solicitud ya se utilizó con otros datos.');
   return this.summary(p,id);
  }
  if(f.signature!==x.signature||x.dueDate<=Date.now())throw problem('Actualiza la evidencia y la fecha de entrega.');
  const people=f.people.filter(s=>x.studentIds.includes(s.id));
  if(!f.common&&people.length>1)throw problem('Selecciona un estudiante para la intervención individual.');
  if(people.length!==x.studentIds.length||new Set(x.resources).size!==x.resources.length||
    people.some(s=>s.blocked||x.resources.every(r=>s[r])))throw problem('Revisa la selección. Hay planes no disponibles o ya atendidos.');
  const material=materialSchema.parse(x.mode==='guided'?guidedMaterial(f.target):
    await generateVariant(p,f.target,x.strategy,id,people.map(s=>s.helps)));
  validateMaterial(material,f.seen,f.target);
  const proposal:Proposal={...scope,people,resources:x.resources,dueDate:x.dueDate,strategy:x.strategy,mode:x.mode,
    subjectId:f.subjectId,offeringId:f.offeringId,seen:f.seen,material,target:f.target};
  await withTenant(this.pool,p.tenantId,c=>c.query(`INSERT INTO map_reinforcements
    (tenant_id,id,teacher_id,section_id,cut_id,focus_id,proposal,request_hash,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [p.tenantId,id,p.userId,x.sectionId,x.cutId,x.focusId,JSON.stringify(proposal),hash(x),Date.now()]));
  if((await this.find(p,id))?.request_hash!==hash(x))throw problem('Otra propuesta está en curso.');
  return this.summary(p,id);
 }

 private find(p:SecurityPrincipal,id:string){
  return withTenant(this.pool,p.tenantId,async c=>(await c.query(`SELECT b.* FROM map_reinforcements b
   JOIN class_sections cs ON cs.tenant_id=b.tenant_id AND cs.id=b.section_id AND cs.teacher_id=b.teacher_id
   WHERE b.tenant_id=$1 AND b.id=$2 AND b.teacher_id=$3 AND cs.retired_at IS NULL
    AND EXISTS(SELECT 1 FROM section_teacher_assignments a WHERE a.tenant_id=cs.tenant_id AND a.section_id=cs.id
     AND a.teacher_id=$3 AND a.revoked_at IS NULL AND a.valid_from<=$4 AND a.valid_to IS NULL)`,[p.tenantId,id,p.userId,Date.now()])).rows[0]);
 }

 async summary(p:SecurityPrincipal,id:string){
  const row=await this.find(p,id);
  if(!row)throw problem('Propuesta no disponible.','NOT_FOUND',404);
  const proposal:Proposal=row.proposal;
  checkPermissions(p,proposal.resources);
  const deliveries=await withTenant(this.pool,p.tenantId,async c=>(await c.query(`
    SELECT d.student_id AS "studentId",d.resource,d.status,d.message,d.resource_id AS "resourceId",d.assignment_id AS "assignmentId",
     COALESCE(ta.status,ls.status) AS progress,st.independent_checks AS checks,st.stage,
     CASE WHEN d.resource='workshop' AND rp.policy_snapshot->'reconciliation'->>'assignmentId'=d.assignment_id
       THEN rp.policy_snapshot->'reconciliation'->'results'->0->>'outcome' END AS outcome,
     st.comprehension_bps AS mastery,
     COALESCE(st.updated_at,ls.updated_at,ta.updated_at,d.updated_at)::float8 AS "lastAt",
     CASE WHEN d.resource='workshop' THEN ls.total_hints ELSE
       (SELECT count(*)::int FROM subject_tutor_progress_events ev WHERE ev.tenant_id=ta.tenant_id
        AND ev.assignment_id=ta.id AND ev.independence='ASSISTED' AND ev.event_source='REINFORCEMENT_CHECK') END AS helps
    FROM map_reinforcement_deliveries d
    LEFT JOIN remediation_plans rp ON rp.tenant_id=d.tenant_id AND rp.id=d.plan_id AND rp.student_id=d.student_id
      AND rp.source_revision=d.source_revision AND rp.status IN ('ACTIVE','COMPLETED')
    LEFT JOIN subject_tutor_assignments ta ON ta.tenant_id=d.tenant_id AND ta.id=d.assignment_id AND d.resource='tutor'
    LEFT JOIN subject_tutor_learning_states st ON st.tenant_id=ta.tenant_id AND st.assignment_id=ta.id
    LEFT JOIN LATERAL (SELECT status,total_hints,COALESCE(last_activity_at,started_at) AS updated_at FROM learning_sessions s WHERE s.tenant_id=d.tenant_id AND s.assignment_id=d.assignment_id
      AND s.student_id=d.student_id AND d.resource='workshop' ORDER BY started_at DESC LIMIT 1) ls ON true
    WHERE d.tenant_id=$1 AND d.batch_id=$2 ORDER BY d.student_id,d.resource`,[p.tenantId,id])).rows);
  return {batchId:id,approved:!!row.approval_hash,proposal,deliveries};
 }

 async confirm(p:SecurityPrincipal,x:z.infer<typeof groupConfirm>|z.infer<typeof groupRetry>){
  const id=x.batchId,row=await this.find(p,id);
  if(!row)throw problem('Propuesta no disponible.','NOT_FOUND',404);
  const b:Proposal=row.proposal;
  checkPermissions(p,b.resources);
  const live=await readFocus(this.pool,p,b);
  if(live.subjectId!==b.subjectId||live.offeringId!==b.offeringId)throw problem('La asignatura cambió.');
  if('material' in x){
   if(b.people.some(s=>requested(b,s,'workshop')&&s.draftId)&&!x.reviseDraft)throw problem('Confirma la revisión de los borradores anteriores.');
   validateMaterial(x.material,[...b.seen,...b.people.filter(s=>s.unlinked).map(s=>s.oldQuestion||'')],b.target);
   const extra=x.material.checks||[];
   const required=b.resources.includes('workshop')?Math.max(...b.people.map(p=>p.decision?.settings.closure||1))-(x.material.guidedFirst?0:1):0;
   if(extra.length!==required)throw problem('Revisa las comprobaciones independientes requeridas.');
   const used=[...b.seen,x.material.question];
   for(const check of extra){
     validateMaterial({...x.material,...check},used,b.target);
     used.push(check.question);
   }
   b.material=x.material;
   if(row.approval_hash&&row.approval_hash!==hash(b))throw problem('Esta propuesta ya se aprobó con otro contenido.');
  }else if(!row.approval_hash)throw problem('Primero revisa y aprueba el contenido.');
  if(!row.approval_hash){
   const now=Date.now();
   if(fingerprint(live.people.filter(m=>b.people.some(s=>s.id===m.id)))!==fingerprint(b.people)||b.dueDate<=now)
    throw problem('Cambió la evidencia, un borrador o el plazo. Vuelve a preparar el refuerzo.');
   await withTenant(this.pool,p.tenantId,async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['mastery:'+p.tenantId]);
    const scope=(await c.query('SELECT period_id FROM class_sections WHERE tenant_id=$1 AND id=$2 AND teacher_id=$3',
      [p.tenantId,b.sectionId,p.userId])).rows[0];
    if(!scope||(await effectiveMastery(c,p.tenantId,scope.period_id,b.subjectId,b.sectionId)).revision!==(b.people[0].decision?.revision||0))
      throw problem('La política cambió. Vuelve a preparar el refuerzo.');
    const approved=await c.query(`UPDATE map_reinforcements SET proposal=$3,approval_hash=$4,approved_at=COALESCE(approved_at,$5)
      WHERE tenant_id=$1 AND id=$2 AND teacher_id=$6 AND (approval_hash IS NULL OR approval_hash=$4) RETURNING id`,
      [p.tenantId,id,JSON.stringify(b),hash(b),now,p.userId]);
    if(!approved.rowCount)throw problem('Esta propuesta está aprobada con otros cambios.');
    for(const s of b.people)for(const r of b.resources)if(requested(b,s,r)){
     const claim=await c.query(`INSERT INTO map_reinforcement_deliveries AS d
       (tenant_id,batch_id,plan_id,student_id,source_revision,resource,status,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'PENDING',$7) ON CONFLICT (tenant_id,plan_id,source_revision,resource)
       DO UPDATE SET batch_id=d.batch_id WHERE d.batch_id=EXCLUDED.batch_id RETURNING batch_id`,
       [p.tenantId,id,s.planId,s.id,s.revision,r,now]);
     if(!claim.rowCount)throw problem('Otra intervención ya atiende este plan. Revisa las entregas en el mapa.');
    }
   });
  }
  for(const s of b.people)for(const r of b.resources)if(requested(b,s,r)){
   const current=live.people.find(m=>m.id===s.id);
   await this.issue(p,id,b,s,r,!!current&&!current.blocked&&current.planId===s.planId&&current.revision===s.revision&&current.evaluationId===s.evaluationId);
  }
  return this.summary(p,id);
 }

 private async issue(p:SecurityPrincipal,id:string,b:Proposal,s:Proposal['people'][number],r:Resource,valid:boolean){
  const token=crypto.randomUUID(),args=[p.tenantId,id,s.planId,r,token];
  const claim=await withTenant(this.pool,p.tenantId,c=>c.query(`UPDATE map_reinforcement_deliveries
    SET status='RUNNING',token=$5,updated_at=$6,message=NULL WHERE tenant_id=$1 AND batch_id=$2 AND plan_id=$3 AND resource=$4
    AND (status IN ('PENDING','FAILED') OR (status='RUNNING' AND updated_at<$7)) RETURNING plan_id`,[...args,Date.now(),Date.now()-180000]));
  if(!claim.rowCount)return;
  let message:string|null=null,result:{resourceId:string;assignmentId:string}|undefined;
  try{
   if(!valid)throw problem('Cambió el diagnóstico. Revisa el plan individual.');
   result=await new GroupDelivery(this.pool)[r](p,b,id,s);
  }catch(e:any){
   message=e?.status>=400&&e.status<500?String(e.message).slice(0,300):'No se pudo entregar. Revisa el recurso y reintenta.';
   console.warn('group_delivery_failed',{id,r,code:e?.code||e?.name,issues:e?.issues?.map((i:any)=>[i.path,i.code])});
  }
  await withTenant(this.pool,p.tenantId,c=>c.query(`UPDATE map_reinforcement_deliveries
    SET status=$6,message=$7,resource_id=$8,assignment_id=$9,updated_at=$10,token=NULL
    WHERE tenant_id=$1 AND batch_id=$2 AND plan_id=$3 AND resource=$4 AND token=$5`,
    [...args,result?'ASSIGNED':'FAILED',message,result?.resourceId||null,result?.assignmentId||null,Date.now()]));
 }
}
