import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { PgAcademicRolloverRepository } from '../../infrastructure/pg/academic-rollover.repo.js';
import { bindKnowledgeSourceToOffering } from '../../infrastructure/pg/knowledge.repo.js';
import { AuthoringDraftService, type DraftActor } from '../authoring/draft-service.js';
import type { WorkshopInheritanceMaps } from './workshop-inheritance-mapper.js';

const failure=(code:string,message=code)=>Object.assign(new Error(message),{code});
const stable=(value:any):string=>Array.isArray(value)?`[${value.map(stable).join(',')}]`:value&&typeof value==='object'
  ?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`:JSON.stringify(value)??'null';
const sha=(value:unknown)=>crypto.createHash('sha256').update(stable(value)).digest('hex');
const resourceOrder:Record<string,number>={COMPETENCY:1,CONCEPT:2,LEARNING_OBJECTIVE:3,ACHIEVEMENT_CRITERION:4,SECTION:5,WORKSHOP:6,WORKSHOP_DRAFT:7,TUTOR_PROFILE:8,KNOWLEDGE_BINDING:9};

/** Processes one academic rollover under a tenant scoped, durable fencing lease. */
export class AcademicRolloverExecutionService {
  private readonly repo=new PgAcademicRolloverRepository();
  private readonly drafts:AuthoringDraftService;
  constructor(private readonly pool:pg.Pool,private readonly now:()=>number=()=>Date.now()) { this.drafts=new AuthoringDraftService(pool); }

  async run(input:{tenantId:string;actorId:string;operationId:string}):Promise<{operationId:string;status:string;completed:number;failed:number;claimed:boolean}> {
    const {tenantId,actorId,operationId}=input;
    if(!tenantId||!actorId||!operationId)throw failure('ACADEMIC_ROLLOVER_JOB_INVALID');
    const workerId=`rollworker_${crypto.randomUUID()}`;
    const claim=await withTenant(this.pool,tenantId,async client=>{
      await this.repo.setActorContext(client,actorId);
      const operation=await this.repo.loadOperation(client,tenantId,actorId,operationId,true);
      if(!operation)throw failure('ACADEMIC_ROLLOVER_OPERATION_NOT_FOUND');
      if(['COMPLETED','CANCELLED'].includes(operation.status))return {claimed:false,fence:Number(operation.fencing_token),status:operation.status};
      if(operation.lease_owner&&Number(operation.lease_until)>this.now())return {claimed:false,fence:Number(operation.fencing_token),status:operation.status};
      if(operation.cancel_requested_at) {
        await client.query(`UPDATE academic_rollover_items SET status='CANCELLED',error_code=NULL,updated_at=$4
          WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status IN ('PLANNED','QUEUED','RUNNING')`,[tenantId,actorId,operationId,this.now()]);
        await client.query(`UPDATE academic_rollover_operations SET status='CANCELLED',lease_owner=NULL,lease_until=NULL,
          fencing_token=fencing_token+1,updated_at=$4 WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[tenantId,actorId,operationId,this.now()]);
        return {claimed:false,fence:Number(operation.fencing_token)+1,status:'CANCELLED'};
      }
      if(!['QUEUED','RUNNING'].includes(operation.status))throw failure('ACADEMIC_ROLLOVER_OPERATION_NOT_QUEUED');
      if(!await this.repo.isActiveInstitutionalAdmin(client,tenantId,actorId)) {
        await client.query(`UPDATE academic_rollover_items SET status='CANCELLED',error_code=NULL,updated_at=$4
          WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status IN ('PLANNED','QUEUED','RUNNING')`,[tenantId,actorId,operationId,this.now()]);
        await client.query(`UPDATE academic_rollover_operations SET status='CANCELLED',cancel_requested_at=COALESCE(cancel_requested_at,$4),lease_owner=NULL,lease_until=NULL,
          error_code='ADMIN_NO_LONGER_ACTIVE',updated_at=$4 WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[tenantId,actorId,operationId,this.now()]);
        return {claimed:false,fence:Number(operation.fencing_token),status:'CANCELLED'};
      }
      const update=await client.query(`UPDATE academic_rollover_operations SET lease_owner=$4,lease_until=$5,
        fencing_token=fencing_token+1,status='RUNNING',updated_at=$6
        WHERE tenant_id=$1 AND actor_id=$2 AND id=$3 RETURNING fencing_token`,
        [tenantId,actorId,operationId,workerId,this.now()+60_000,this.now()]);
      return {claimed:true,fence:Number(update.rows[0].fencing_token),status:'RUNNING'};
    });
    if(!claim.claimed)return this.summary(tenantId,actorId,operationId,false,claim.status);

    const initial=await withTenant(this.pool,tenantId,async client=>{
      await this.repo.setActorContext(client,actorId);
      return this.repo.loadItems(client,tenantId,actorId,operationId);
    });
    const items=initial.sort((a:any,b:any)=>(resourceOrder[a.resource_type]||99)-(resourceOrder[b.resource_type]||99)||String(a.source_id).localeCompare(String(b.source_id)));
    let stopped=false;
    for(const item of items) {
      if(!['QUEUED','FAILED','RUNNING'].includes(item.status))continue;
      try {
        const cancellationObserved=await withTenant(this.pool,tenantId,async client=>{
          await this.repo.setActorContext(client,actorId);
          const op=await this.repo.loadOperation(client,tenantId,actorId,operationId,true);
          this.assertFence(op,workerId,claim.fence);
          if(op.cancel_requested_at) {
            await client.query(`UPDATE academic_rollover_items SET status='CANCELLED',error_code=NULL,updated_at=$4
              WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status IN ('PLANNED','QUEUED','RUNNING')`,[tenantId,actorId,operationId,this.now()]);
            await client.query(`UPDATE academic_rollover_operations SET status='CANCELLED',lease_owner=NULL,lease_until=NULL,updated_at=$4
              WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[tenantId,actorId,operationId,this.now()]);
            return true;
          }
          if(!await this.repo.isActiveInstitutionalAdmin(client,tenantId,actorId))throw failure('ADMIN_NO_LONGER_ACTIVE');
          const locked=(await client.query(`SELECT * FROM academic_rollover_items
            WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND id=$4 FOR UPDATE`,[tenantId,actorId,operationId,item.id])).rows[0];
          if(!locked||locked.status==='COMPLETED'||locked.status==='SKIPPED'||locked.status==='CANCELLED')return false;
          if(!locked.snapshot_payload||!locked.snapshot_hash||sha(locked.snapshot_payload)!==String(locked.snapshot_hash).trim())
            throw failure('ACADEMIC_ROLLOVER_SNAPSHOT_INVALID');
          await client.query(`UPDATE academic_rollover_operations SET lease_until=$5,updated_at=$6
            WHERE tenant_id=$1 AND actor_id=$2 AND id=$3 AND lease_owner=$4 AND fencing_token=$7`,
            [tenantId,actorId,operationId,workerId,this.now()+60_000,this.now(),claim.fence]);
          const targetId=await this.copyItem(client,{operation:op,item:locked,tenantId,actorId});
          await client.query(`UPDATE academic_rollover_items SET status=$5,target_id=$6,error_code=NULL,attempts=attempts+1,updated_at=$7
            WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND id=$4`,
            [tenantId,actorId,operationId,locked.id,targetId===null?'SKIPPED':'COMPLETED',targetId,this.now()]);
          return false;
        });
        if(cancellationObserved){stopped=true;break;}
      } catch(error:any) {
        const code=String(error?.code||'ACADEMIC_ROLLOVER_COPY_FAILED').slice(0,80);
        await withTenant(this.pool,tenantId,async client=>{
          await this.repo.setActorContext(client,actorId);
          const op=await this.repo.loadOperation(client,tenantId,actorId,operationId,true);
          this.assertFence(op,workerId,claim.fence);
          await client.query(`UPDATE academic_rollover_items SET status='FAILED',error_code=$5,attempts=attempts+1,updated_at=$6
            WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND id=$4 AND status<>'COMPLETED'`,
            [tenantId,actorId,operationId,item.id,code,this.now()]);
          await client.query(`UPDATE academic_rollover_operations SET status='PARTIAL',error_code=$4,lease_owner=NULL,lease_until=NULL,updated_at=$5
            WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[tenantId,actorId,operationId,code,this.now()]);
        });
        stopped=true;
        break;
      }
    }
    if(!stopped) await withTenant(this.pool,tenantId,async client=>{
      await this.repo.setActorContext(client,actorId);
      const op=await this.repo.loadOperation(client,tenantId,actorId,operationId,true);
      this.assertFence(op,workerId,claim.fence);
      const counts=(await client.query(`SELECT count(*) FILTER(WHERE status='FAILED')::int AS failed,
        count(*) FILTER(WHERE status IN ('QUEUED','RUNNING','PLANNED'))::int AS pending
        FROM academic_rollover_items WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3`,[tenantId,actorId,operationId])).rows[0];
      let status=Number(counts.failed)>0?'PARTIAL':Number(counts.pending)>0?'QUEUED':'COMPLETED';
      if(op.cancel_requested_at&&Number(counts.pending)>0){
        await client.query(`UPDATE academic_rollover_items SET status='CANCELLED',error_code=NULL,updated_at=$4
          WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status IN ('PLANNED','QUEUED','RUNNING')`,[tenantId,actorId,operationId,this.now()]);
        status='CANCELLED';
      }
      await client.query(`UPDATE academic_rollover_operations SET status=$4,lease_owner=NULL,lease_until=NULL,error_code=NULL,updated_at=$5
        WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[tenantId,actorId,operationId,status,this.now()]);
    });
    return this.summary(tenantId,actorId,operationId,true,stopped?'PARTIAL':'COMPLETED');
  }

  private assertFence(operation:any,workerId:string,fence:number):void {
    if(!operation||operation.lease_owner!==workerId||Number(operation.fencing_token)!==fence||Number(operation.lease_until)<=this.now())
      throw failure('ACADEMIC_ROLLOVER_FENCE_LOST');
  }

  private async summary(tenantId:string,actorId:string,operationId:string,claimed:boolean,status:string) {
    return withTenant(this.pool,tenantId,async client=>{
      await this.repo.setActorContext(client,actorId);
      const row=(await client.query(`SELECT status FROM academic_rollover_operations WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[tenantId,actorId,operationId])).rows[0];
      const counts=(await client.query(`SELECT count(*) FILTER(WHERE status IN ('COMPLETED','SKIPPED'))::int AS completed,
        count(*) FILTER(WHERE status='FAILED')::int AS failed FROM academic_rollover_items
        WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3`,[tenantId,actorId,operationId])).rows[0];
      const cancelled=(await client.query(`SELECT count(*)::int AS count FROM academic_rollover_items WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status='CANCELLED'`,[tenantId,actorId,operationId])).rows[0];
      return {operationId,status:row?.status||status,completed:Number(counts?.completed||0),failed:Number(counts?.failed||0),cancelled:Number(cancelled?.count||0),claimed};
    });
  }

  private async copyItem(client:pg.PoolClient,input:{operation:any;item:any;tenantId:string;actorId:string}):Promise<string|null> {
    const {operation,item,tenantId,actorId}=input;
    const snapshot=item.snapshot_payload;
    const targetId=snapshot.targetId as string;
    const actor:DraftActor={tenantId,userId:actorId,role:'admin'};
    const curriculumTables:Record<string,string>={COMPETENCY:'competencies',CONCEPT:'concepts',LEARNING_OBJECTIVE:'learning_objectives',ACHIEVEMENT_CRITERION:'curriculum_criteria'};
    if(curriculumTables[item.resource_type]) {
      const row={...snapshot.source,id:targetId,tenant_id:tenantId,subject_id:operation.subject_id,offering_id:operation.target_offering_id,scope_resolution:'RESOLVED',retired_at:null};
      const writable=(await client.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema=current_schema() AND table_name=$1 AND is_generated='NEVER'`,[curriculumTables[item.resource_type]])).rows;
      const allowed=new Set(writable.map(column=>column.column_name));
      const columns=Object.keys(row).filter(column=>allowed.has(column)).sort();
      const quoted=columns.map(column=>`"${column.replace(/"/g,'""')}"`).join(',');
      const placeholders=columns.map((_,index)=>`$${index+1}`).join(',');
      await client.query(`INSERT INTO ${curriculumTables[item.resource_type]}(${quoted}) VALUES(${placeholders})`,columns.map(key=>row[key]));
      const relations=snapshot.relations||{};
      const copyLinks=async(table:string,sourceColumn:string,targetColumn:string,links:any[],role?:string)=>{
        for(const link of links||[]) {
          const targetType=targetColumn==='competency_id'?'COMPETENCY':targetColumn==='concept_id'?'CONCEPT':'LEARNING_OBJECTIVE';
          const target=await this.mappedTarget(client,tenantId,actorId,operation.id,targetType,String(link.id));
          if(!target)throw failure('ACADEMIC_ROLLOVER_CURRICULUM_DEPENDENCY_MISSING');
          const relationRole=role||null;
          if(table==='criterion_concepts') await client.query(`INSERT INTO ${table}(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn},relation_role,origin,evidence,confidence,status,revision,approved_by_id,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE',$10,$11,$12) ON CONFLICT DO NOTHING`,
            [tenantId,operation.subject_id,`OFFER:${operation.target_offering_id}`,targetId,target,relationRole,link.origin||'EXPLICIT',link.evidence||null,link.confidence??null,Math.max(1,Number(link.revision)||1),link.approvedById||null,Number(link.createdAt)||this.now()]);
          else await client.query(`INSERT INTO ${table}(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn},origin,evidence,confidence,status,revision,approved_by_id,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ACTIVE',$9,$10,$11) ON CONFLICT DO NOTHING`,
            [tenantId,operation.subject_id,`OFFER:${operation.target_offering_id}`,targetId,target,link.origin||'EXPLICIT',link.evidence||null,link.confidence??null,Math.max(1,Number(link.revision)||1),link.approvedById||null,Number(link.createdAt)||this.now()]);
        }
      };
      if(item.resource_type==='CONCEPT') await copyLinks('competency_concepts','concept_id','competency_id',relations.competency_id||[]);
      if(item.resource_type==='LEARNING_OBJECTIVE') {
        await copyLinks('objective_competencies','objective_id','competency_id',relations.competency_id||[]);
        await copyLinks('objective_concepts','objective_id','concept_id',relations.concept_id||[]);
      }
      if(item.resource_type==='ACHIEVEMENT_CRITERION') {
        await copyLinks('criterion_competencies','criterion_id','competency_id',relations.competency_id||[]);
        await copyLinks('criterion_objectives','criterion_id','objective_id',relations.objective_id||[]);
        await copyLinks('criterion_concepts','criterion_id','concept_id',relations.LEARNING_ASSESSMENT||[],'LEARNING_ASSESSMENT');
        await copyLinks('criterion_concepts','criterion_id','concept_id',relations.CONTEXT||[],'CONTEXT');
      }
      return targetId;
    }
    if(item.resource_type==='SECTION') {
      const source=snapshot.source;
      await client.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,NULL,$7,0,$8,'RESOLVED')`,[targetId,tenantId,operation.subject_id,
          String(source.group_name).slice(0,32),operation.target_period_id,JSON.stringify(source.schedule),source.capacity,operation.target_offering_id]);
      return targetId;
    }
    if(item.resource_type==='WORKSHOP'||item.resource_type==='WORKSHOP_DRAFT') {
      const target={tenantId,subjectId:operation.subject_id,offeringId:operation.target_offering_id};
      let title='',config:any={},publication:any={};
      if(item.resource_type==='WORKSHOP') {
        const workshop=snapshot.workshop,version=snapshot.version;
        const original=version.config||{};
        const maps=await this.workshopMaps(client,tenantId,actorId,operation.id,original);
        const source={tenantId,workshopId:workshop.id,subjectId:operation.subject_id,offeringId:operation.source_offering_id,
          versionNumber:Number(version.version_number),contentHash:String(version.content_hash||item.source_hash).trim(),title:workshop.title,config:original};
        const inherited=await this.drafts.createInheritedInTransaction(client,actor,{source,target,maps,draftId:targetId});
        await client.query(`UPDATE workshop_drafts SET source_workshop_id=$4,base_published_version=$5
          WHERE tenant_id=$1 AND id=$2 AND offering_id=$3`,[tenantId,targetId,operation.target_offering_id,workshop.id,Number(version.version_number)]);
        return inherited.draft.id||targetId;
      } else {
        const source=snapshot.source; title=source.title; config=source.config||{};
        const maps=await this.workshopMaps(client,tenantId,actorId,operation.id,config);
        for(const [field,kind] of [['competencyIds','competencies'],['compIds','competencies'],['conceptIds','concepts'],['learningObjectiveIds','learningObjectives'],['curriculumCriterionIds','curriculumCriteria']] as const) {
          if(Array.isArray(config[field])) config[field]=config[field].map((id:string)=>maps[kind][id]);
        }
        publication={};
      }
      const created=await this.drafts.createInTransaction(client,actor, {title,subjectId:operation.subject_id,offeringId:operation.target_offering_id,config,publication},targetId);
      return created.id||targetId;
    }
    if(item.resource_type==='TUTOR_PROFILE') {
      const source=snapshot.profile,version=snapshot.version,config=version.config||{};
      const now=this.now();
      await client.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,
        profile_type,origin,audience_scope,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,'DRAFT',FALSE,1,$5,$6,$6,$7,$8,$9,$10,'RESOLVED')`,
        [targetId,tenantId,operation.subject_id,source.name,actorId,now,source.profile_type||'SUBJECT',source.origin||'TEACHER',source.audience_scope||'ALL',operation.target_offering_id]);
      await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
        VALUES($1,$2,$3,1,$4::jsonb,$5,$6)`,[tenantId,operation.subject_id,targetId,JSON.stringify(config),actorId,now]);
      await client.query(`INSERT INTO subject_tutor_profile_drafts(tenant_id,subject_id,profile_id,revision,base_version_number,config,metadata,created_by,updated_by,created_at,updated_at)
        VALUES($1,$2,$3,1,1,$4::jsonb,$5::jsonb,$6,$6,$7,$7)`,[tenantId,operation.subject_id,targetId,JSON.stringify(config),JSON.stringify({inheritedFromProfileId:source.id,inheritedFromVersion:Number(version.version_number)}),actorId,now]);
      const sourceIds:string[]=Array.isArray(config.knowledgeSourceIds)?[...new Set<string>((config.knowledgeSourceIds as unknown[]).filter((id):id is string=>typeof id==='string'))]:[];
      for(const sourceId of sourceIds) await bindKnowledgeSourceToOffering(client,{tenantId,subjectId:operation.subject_id,sourceId,
        offeringId:operation.target_offering_id,tutorProfileId:targetId,purpose:'COURSE_CONTENT',actorId});
      return targetId;
    }
    if(item.resource_type==='KNOWLEDGE_BINDING') {
      const source=snapshot.binding;
      let draftId:string|undefined,tutorProfileId:string|undefined;
      if(source.draft_id) {
        draftId=await this.mappedTarget(client,tenantId,actorId,operation.id,'WORKSHOP_DRAFT',source.draft_id)
          || await this.mappedTarget(client,tenantId,actorId,operation.id,'WORKSHOP',source.draft_id) || undefined;
        if(!draftId)return null;
      }
      if(source.tutor_profile_id) {
        tutorProfileId=await this.mappedTarget(client,tenantId,actorId,operation.id,'TUTOR_PROFILE',source.tutor_profile_id)||undefined;
        if(!tutorProfileId)return null;
      }
      const purpose=['AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE'].includes(source.use_purpose)?source.use_purpose:'COURSE_CONTENT';
      const created=await bindKnowledgeSourceToOffering(client,{tenantId,subjectId:operation.subject_id,sourceId:source.source_id,
        offeringId:operation.target_offering_id,draftId,tutorProfileId,purpose,actorId});
      return created.id||targetId;
    }
    throw failure('ACADEMIC_ROLLOVER_RESOURCE_UNSUPPORTED');
  }

  private async mappedTarget(client:pg.PoolClient,tenantId:string,actorId:string,operationId:string,resourceType:string,sourceId:string):Promise<string|null> {
    if(!sourceId)return null;
    const row=(await client.query(`SELECT target_id FROM academic_rollover_items WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3
      AND resource_type=$4 AND source_id=$5 AND status='COMPLETED'`,[tenantId,actorId,operationId,resourceType,sourceId])).rows[0];
    return row?.target_id||null;
  }

  private async workshopMaps(client:pg.PoolClient,tenantId:string,actorId:string,operationId:string,config:any):Promise<WorkshopInheritanceMaps> {
    const types:[keyof WorkshopInheritanceMaps,string][]=[['competencies','COMPETENCY'],['concepts','CONCEPT'],['learningObjectives','LEARNING_OBJECTIVE'],['curriculumCriteria','ACHIEVEMENT_CRITERION']];
    const maps:any={competencies:{},concepts:{},learningObjectives:{},curriculumCriteria:{},knowledgeSources:{}};
    for(const [kind,type] of types) {
      const rows=await client.query(`SELECT source_id,target_id FROM academic_rollover_items WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND resource_type=$4 AND status='COMPLETED'`,[tenantId,actorId,operationId,type]);
      for(const row of rows.rows) maps[kind][row.source_id]=row.target_id;
    }
    const ids=new Set<string>(Array.isArray(config.knowledgeSourceIds)?(config.knowledgeSourceIds as unknown[]).filter((id):id is string=>typeof id==='string'):[]);
    if(config.knowledgeSourceRoles&&typeof config.knowledgeSourceRoles==='object') for(const id of Object.keys(config.knowledgeSourceRoles))ids.add(id);
    for(const id of ids) maps.knowledgeSources[id]=id;
    return maps as WorkshopInheritanceMaps;
  }
}
