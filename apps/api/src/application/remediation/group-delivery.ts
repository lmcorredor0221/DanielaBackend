import type pg from 'pg';
import type {SecurityPrincipal} from '@plataforma/domain';
import {withTenant} from '../../db/tenant-context.js';
import {PgRemediationRepository} from '../../infrastructure/pg/remediation.repo.js';
import {AuthoringDraftService} from '../authoring/draft-service.js';
import {PedagogicalWelcomeService} from '../authoring/pedagogical-welcome.service.js';
import {SubjectTutorService} from '../subject-tutor.js';
import {TutorLibraryService} from '../tutor-library.service.js';
import {problem,workshopPayload,type Material,type Target} from './group-material.js';
import {hash,type Scope,type Person,type Resource} from './group-scope.js';

export type Proposal=Scope&{
 people:Person[];resources:Resource[];subjectId:string;offeringId:string|null;dueDate:number;
 target:Target;seen:string[];material:Material;strategy:string;mode:'guided'|'ai';
};
export const requested=(b:Proposal,s:Person,r:Resource)=>b.resources.includes(r)&&!s[r]&&!s.blocked;

export class GroupDelivery {
 constructor(private pool:pg.Pool){}

 async workshop(p:SecurityPrincipal,b:Proposal,id:string,s:Person){
  const repo=new PgRemediationRepository(this.pool);
  const plan=await repo.findById(p.tenantId,s.planId);
  if(!plan||plan.studentId!==s.id||plan.sourceRevision!==s.revision||plan.subjectId!==b.subjectId||
     plan.gaps.length!==1||plan.gaps[0].sourceItemId!==s.itemId)throw problem('El diagnóstico cambió.');
  const drafts=new AuthoringDraftService(this.pool);
  const payload=workshopPayload(plan,b.target,b.material,b.sectionId,b.dueDate,b.offeringId,b.seen,s.lost);
  const draftId=await withTenant(this.pool,p.tenantId,async c=>{
   const row=(await c.query(`SELECT status,policy_snapshot->'remediationWorkshop' AS meta FROM remediation_plans
    WHERE tenant_id=$1 AND id=$2 AND source_revision=$3 FOR UPDATE`,[p.tenantId,s.planId,s.revision])).rows[0];
   if(!row||!['ACTIVE','AWAITING_APPROVAL'].includes(row.status))throw problem('El diagnóstico ya no está activo.');
   if(row.meta?.groupBatchId===id)return String(row.meta.draftId);
   if((row.meta?.draftId||null)!==s.draftId||row.meta?.publishedAssignmentId||row.meta?.groupBatchId)
    throw problem('Ya existe otro taller para esta revisión.');
   if(b.dueDate<=Date.now())throw problem('Actualiza la fecha de entrega.');
   if(s.archived){
    const old=await c.query(`SELECT 1 FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND version=$3 AND teacher_id=$4
     AND deleted_at IS NOT NULL AND publication->>'remediationPlanId'=$5 FOR UPDATE`,[p.tenantId,s.draftId,s.draftVersion,p.userId,s.planId]);
    if(!old.rowCount)throw problem('Cambió el borrador archivado.');
   }
   const d=s.draftId&&!s.archived?await drafts.reviseReinforcement(c,p,s.draftId,{...payload,expectedRevision:s.draftVersion})
    :await drafts.createInTransaction(c,p,payload);
   const meta={masteryRevision:s.decision?.revision||0,requiredChecks:s.decision?.settings.closure||1,draftId:d.id,draftRevision:d.revision,status:'AWAITING_APPROVAL',groupBatchId:id,sourceRevision:s.revision,
    practiceItemIds:b.material.guidedFirst?['transfer_1']:[],
    previousDraftId:s.draftId,previousRevision:s.draftVersion,recoveryBlueprint:payload.publication.recoveryBlueprint};
   await c.query(`UPDATE remediation_plans SET status='AWAITING_APPROVAL',
    policy_snapshot=jsonb_set(COALESCE(policy_snapshot,'{}'::jsonb),'{remediationWorkshop}',$3::jsonb)
    WHERE tenant_id=$1 AND id=$2`,[p.tenantId,s.planId,JSON.stringify(meta)]);
   return d.id;
  });
  let d=await drafts.get(p,draftId);
  const item=d.config.phases?.[0]?.items?.[0];
  if(d.status!=='PUBLISHED'){
   if(d.config.phases?.[0]?.items?.length!==payload.config.phases[0].items.length||
      payload.config.phases[0].items.some((expected,index)=>{
        const actual=d.config.phases[0].items[index];
        return actual?.question!==expected.question||actual?.scenario!==expected.scenario||
          actual?.expectedSolution!==expected.expectedSolution||hash(actual?.hints||[])!==hash(expected.hints);
      })||d.publication.remediationPlanId!==s.planId||
      !item?.curriculum?.curriculumCriterionIds?.includes(b.target.links.criteria[0].id)||
      d.revision>(s.archived?0:s.draftVersion||0)+3)throw problem('El borrador cambió. Revisa el contenido antes de publicar.');
   if(d.status==='DRAFT'){
    const welcome=await new PedagogicalWelcomeService(this.pool).saveManual(p,draftId,{expectedRevision:d.revision,opening:b.material.opening});
    d=await drafts.review(p,draftId,welcome.draft.revision,'TEACHER');
   }
   if(d.status==='IN_REVIEW')d=await drafts.approve(p,draftId,d.revision,d.contentHash!);
   await drafts.publish(p,draftId,d.revision);
  }
  const meta=(await repo.findById(p.tenantId,s.planId))?.policySnapshot?.remediationWorkshop;
  if(meta?.groupBatchId!==id||!meta.publishedAssignmentId)throw problem('Comprueba la publicación del taller.');
  return {resourceId:meta.publishedWorkshopId,assignmentId:meta.publishedAssignmentId};
 }

 async tutor(p:SecurityPrincipal,b:Proposal,id:string,s:Person){
  const lib=new TutorLibraryService(this.pool),tutors=new SubjectTutorService(this.pool);
  const {target:t,material:m,subjectId}=b;
  const concept=t.links.concepts[0].name;
  const name=((t.language==='en'?'Practice':'Refuerzo')+' · '+concept+' · '+hash(s.planId).slice(0,5)).slice(0,120);
  const created=await lib.createReinforcementProfile(p,subjectId,s.planId,name,
    {id,revision:s.revision,studentId:s.id,sectionId:b.sectionId});
  if(!created.assignment||created.sourceRevision!==s.revision)throw problem('Verifica el tutor de este plan.');
  const tutorId=created.profile.id;
  const snapshot=await tutors.getDraft(p,subjectId,tutorId);
  if(snapshot.profile.status==='DRAFT'){
   const draft=snapshot.draft;
   if(draft.revision>1)throw problem('Se modificó el tutor. Revisa su configuración individual.');
   const guidance=`${b.strategy}\nCriterio: ${t.links.criteria[0].name.slice(0,450)}\nComienza con esta pregunta: ${m.opening}\nHaz una pregunta por turno. No des la respuesta.`;
   const config={...draft.config,language:t.language,objective:t.links.objectives[0].name,concepts:concept,
    interactionPolicy:guidance+'\nCaso: '+m.scenario,hintsPolicy:m.hints.join('\n')};
   if(draft.revision&&hash(config)!==hash(draft.config))throw problem('Revisa la edición individual del tutor.');
   const saved=await tutors.saveDraft(p,subjectId,tutorId,config,draft.revision,draft.baseVersionNumber);
   await tutors.activateDraft(p,subjectId,tutorId,saved.draft.revision,'rg_'+hash([id,s.planId]).slice(0,32));
  }
  const a=await withTenant(this.pool,p.tenantId,async c=>(await c.query(`SELECT a.id,a.status,a.updated_at FROM subject_tutor_assignments a
   JOIN subject_tutor_profiles tp ON tp.tenant_id=a.tenant_id AND tp.id=a.profile_id AND tp.status='ACTIVE'
   WHERE a.tenant_id=$1 AND a.profile_id=$2 AND a.source_plan_id=$3 AND a.source_revision=$4 AND a.student_id=$5
   AND a.scope_snapshot->>'groupBatchId'=$6 AND a.section_id=$7 AND a.status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','COMPLETED')`,
   [p.tenantId,tutorId,s.planId,s.revision,s.id,id,b.sectionId])).rows[0]);
  if(!a)throw problem('Revisa el estado de la tutoría individual.');
  if(a.status==='PENDING_REVIEW')await lib.updateAssignment(p,subjectId,a.id,{status:'ASSIGNED',expectedUpdatedAt:Number(a.updated_at),offeringId:b.offeringId||undefined});
  return {resourceId:tutorId,assignmentId:a.id};
 }
}
