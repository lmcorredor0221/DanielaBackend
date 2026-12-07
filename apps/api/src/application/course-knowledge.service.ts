import crypto from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { exhaustiveDocumentChunks as chunkText } from './documents/document-chunks.js';
import { withTenant } from '../db/tenant-context.js';
import { bindKnowledgeSourceToOffering, PgKnowledgeRepository } from '../infrastructure/pg/knowledge.repo.js';
import { TutorRuntimeError } from './tutor-runtime.js';
import { DOCUMENT_FORMATS } from './documents/document-policy.js';
import { DocumentPolicyService } from './documents/document-policy.service.js';
import { RetrievalPolicyService } from './knowledge/retrieval-policy.js';
import { queueEmbeddingSource } from './knowledge/embedding-index.js';
import { EMBEDDING_PROFILE } from './knowledge/embedding-client.js';
import { HybridSearchService } from './knowledge/hybrid-search.js';
import { RagService } from './rag.js';


export interface CourseKnowledgePrincipal { tenantId:string; userId:string; role:string; }
const TextSourceSchema=z.object({title:z.string().trim().min(1).max(255),type:z.string().max(80).default('Guía'),reference:z.string().max(1000).default(''),content:z.string().trim().min(20).max(200000),requestId:z.string().trim().min(1).max(128).optional(),supersedesSourceId:z.string().trim().min(1).max(64).optional(),offeringId:z.string().trim().min(1).max(64).optional()}).strict();

/** Course-owned catalog and ingestion metadata. Tutor/workshop services keep only their independent selections. */
export class CourseKnowledgeService {
  constructor(private readonly pool:pg.Pool){}

  async retrievalSettings(p:CourseKnowledgePrincipal,subjectId:string,offeringId?:string){
    await withTenant(this.pool,p.tenantId,c=>this.authorizeCourse(c,p,subjectId,offeringId));
    return new RetrievalPolicyService(this.pool).get(p.tenantId,subjectId,offeringId);
  }
  async saveRetrievalSettings(p:CourseKnowledgePrincipal,subjectId:string,revision:number,policy:unknown,offeringId?:string){
    await withTenant(this.pool,p.tenantId,c=>this.authorizeCourse(c,p,subjectId,offeringId));
    return new RetrievalPolicyService(this.pool).save(p.tenantId,subjectId,p.userId,revision,policy,offeringId);
  }
  async compareRetrieval(p:CourseKnowledgePrincipal,subjectId:string,query:string,offeringId?:string){
    const catalog=await this.listSources(p,subjectId,offeringId);
    const sourceIds=catalog.sources.filter(s=>s.verified&&s.sourceStatus==='ACTIVE'&&s.tutorSelectable).map(s=>s.id);
    const {policy}=await this.retrievalSettings(p,subjectId,offeringId);
    const start=Date.now();
    const lexical=await new RagService(this.pool).retrieve({tenantId:p.tenantId,offeringId,workshopVersion:{subjectId,config:{knowledgeMode:'STRICT_DOCS',knowledgeSourceIds:sourceIds}},query});
    const textualMs=Date.now()-start;
    const hybrid=await new HybridSearchService(this.pool).search({tenantId:p.tenantId,subjectId,offeringId,sourceIds,purpose:'TUTOR',actorId:p.userId},query,{...policy,strategy:'HYBRID_V1'});
    return {textual:{chunks:lexical.retrieved,elapsedMs:textualMs},hybrid,llmCalls:0};
  }
  async semanticIndex(p:CourseKnowledgePrincipal,subjectId:string,sourceId:string,action:'index'|'pause'|'cancel',offeringId?:string){
    return withTenant(this.pool,p.tenantId,async c=>{
      await this.authorizeCourse(c,p,subjectId,offeringId);
      if(offeringId){const bound=(await c.query(`SELECT 1 FROM knowledge_source_bindings b JOIN knowledge_sources s ON s.tenant_id=b.tenant_id AND s.subject_id=b.subject_id AND s.id=b.source_id
        WHERE b.tenant_id=$1 AND b.subject_id=$2 AND b.source_id=$3 AND b.offering_id=$4 AND b.binding_type='REFERENCE'
          AND b.binding_status='ACTIVE' AND b.pinned_content_hash=s.content_hash AND s.verified=TRUE AND s.source_status='ACTIVE' LIMIT 1`,[p.tenantId,subjectId,sourceId,offeringId])).rowCount;
        if(!bound)throw new TutorRuntimeError('SOURCE_NOT_AUTHORIZED','La fuente no está vinculada a esta edición académica.',404);}
      if(action==='pause'||action==='cancel'){
        await c.query(`UPDATE knowledge_embedding_runs SET status=$6,lease_token=NULL,lease_until=NULL,updated_at=$5 WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4 AND status IN ('QUEUED','RUNNING','FAILED','PAUSED')`,[p.tenantId,subjectId,sourceId,EMBEDDING_PROFILE,Date.now(),action==='pause'?'PAUSED':'CANCELLED']);
        return {sourceId,paused:action==='pause',cancelled:action==='cancel'};
      }
      if(!(await c.query("SELECT to_regclass('knowledge_embedding_vectors') AS ready")).rows[0]?.ready)throw Object.assign(new Error('El índice semántico aún no está instalado.'),{status:409,code:'VECTOR_NOT_INSTALLED'});
      return queueEmbeddingSource(c,p.tenantId,subjectId,sourceId);
    });
  }

  private async authorizeCourse(client:pg.PoolClient,p:CourseKnowledgePrincipal,subjectId:string,offeringId?:string,options:{allowAllOfferings?:boolean}={}){
    if(!['admin','docente'].includes(p.role))throw new TutorRuntimeError('FORBIDDEN','Solo un docente autorizado puede administrar fuentes del curso.',403);
    const subject=(await client.query(`SELECT s.id,s.name FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2 AND (
      $3='admin' OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$4))`,
      [p.tenantId,subjectId,p.role,p.userId])).rows[0];
    if(!subject)throw new TutorRuntimeError('NOT_FOUND','No se encontró el curso o no tienes acceso.',404);
    const mode=(await client.query('SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1',[p.tenantId])).rows[0]?.offering_mode||'LEGACY';
    if(mode==='ACTIVE'&&!offeringId&&!(options.allowAllOfferings&&p.role==='admin'))throw new TutorRuntimeError('ACADEMIC_CONTEXT_REQUIRED','Selecciona la edición académica para administrar o recuperar las fuentes.',409);
    if(offeringId){
      const offering=(await client.query('SELECT period_id FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,offeringId])).rows[0];
      if(!offering)throw new TutorRuntimeError('ACADEMIC_CONTEXT_NOT_FOUND','La edición académica no corresponde a la materia o institución.',404);
      if(p.role!=='admin'){
        const assigned=(await client.query(`SELECT 1 FROM class_sections cs WHERE cs.tenant_id=$1 AND cs.subject_id=$2 AND cs.period_id=$3 AND cs.teacher_id=$4
          AND (cs.offering_id=$5 OR (cs.offering_id IS NULL AND cs.scope_resolution='LEGACY_TEMPLATE')) LIMIT 1`,[p.tenantId,subjectId,offering.period_id,p.userId,offeringId])).rowCount;
        if(!assigned)throw new TutorRuntimeError('NOT_FOUND','No tienes acceso a esta edición académica.',404);
      }
    }
    return subject;
  }

  async listSources(p:CourseKnowledgePrincipal,subjectId:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId);
      const result=await client.query(`SELECT s.id,s.subject_id AS "subjectId",s.tutor_profile_id AS "tutorId",s.owner_draft_id AS "ownerDraftId",
          s.title,s.type,s.reference,s.verified,s.source_status AS "sourceStatus",s.content_hash AS "contentHash",s.file_id AS "fileId",s.supersedes_source_id AS "supersedesSourceId",
          NOT EXISTS(SELECT 1 FROM knowledge_source_bindings private_use WHERE private_use.tenant_id=s.tenant_id AND private_use.subject_id=s.subject_id
            AND private_use.source_id=s.id AND private_use.binding_type='REFERENCE' AND private_use.use_purpose='PRIVATE_REFERENCE') AS "tutorSelectable",
          (SELECT jsonb_build_object('status',r.status,'completed',r.completed_chunks,'total',r.total_chunks,'errorCode',r.error_code)
            FROM knowledge_embedding_runs r WHERE r.tenant_id=s.tenant_id AND r.subject_id=s.subject_id AND r.source_id=s.id AND r.profile_id='e5-small-614241f-int8-v1') AS "semanticIndex",
          p.name AS "legacyTutorName",p.status AS "legacyTutorStatus",count(DISTINCT c.id)::int AS "chunkCount",
          (count(DISTINCT b.id) FILTER (WHERE b.binding_type='REFERENCE'))::int AS "consumerCount"
        FROM knowledge_sources s LEFT JOIN subject_tutor_profiles p ON p.tenant_id=s.tenant_id AND p.subject_id=s.subject_id AND p.id=s.tutor_profile_id
        LEFT JOIN knowledge_chunks c ON c.tenant_id=s.tenant_id AND c.source_id=s.id
        LEFT JOIN knowledge_source_bindings b ON b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id AND b.source_id=s.id
          AND ($3::varchar IS NULL OR b.offering_id=$3) AND ($3::varchar IS NULL OR b.binding_status='ACTIVE')
        WHERE s.tenant_id=$1 AND s.subject_id=$2 AND ($3::varchar IS NULL OR EXISTS(SELECT 1 FROM knowledge_source_bindings scoped
          WHERE scoped.tenant_id=s.tenant_id AND scoped.subject_id=s.subject_id AND scoped.source_id=s.id AND scoped.offering_id=$3
            AND scoped.binding_type='REFERENCE' AND scoped.binding_status='ACTIVE' AND scoped.pinned_content_hash=s.content_hash
            AND scoped.use_purpose<>'PRIVATE_REFERENCE'))
        GROUP BY s.id,p.name,p.status ORDER BY s.source_status,s.title,s.id;`,[p.tenantId,subjectId,offeringId||null]);
      return {subjectId,sources:result.rows};
    });
  }

  async bindSourceToOffering(p:CourseKnowledgePrincipal,subjectId:string,sourceId:string,offeringId:string){
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId);
      const binding=await bindKnowledgeSourceToOffering(client,{tenantId:p.tenantId,subjectId,sourceId,offeringId,purpose:'COURSE_CONTENT',actorId:p.userId});
      return {subjectId,sourceId,...binding,createdOrReused:true};
    });
  }

  async getSourceUsage(p:CourseKnowledgePrincipal,subjectId:string,sourceId:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId,{allowAllOfferings:true});
      const source=(await client.query(`SELECT id,title,source_status AS "sourceStatus",verified,content_hash AS "contentHash",file_id AS "fileId",supersedes_source_id AS "supersedesSourceId"
        FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3`,[p.tenantId,subjectId,sourceId])).rows[0];
      if(!source)throw new TutorRuntimeError('SOURCE_NOT_FOUND','No se encontró la fuente en este curso.',404);
      const current=(await client.query(`SELECT b.use_purpose AS "usePurpose",
          CASE WHEN b.tutor_profile_id IS NOT NULL THEN 'TUTOR' ELSE 'WORKSHOP_DRAFT' END AS "consumerType",
          COALESCE(tp.name,wd.title) AS "consumerName",COALESCE(tp.status,wd.status,'DRAFT') AS "consumerStatus",
          COALESCE(tp.id,wd.id) AS "consumerId",b.offering_id AS "offeringId",b.binding_status AS "bindingStatus",b.created_at AS "selectedAt"
        FROM knowledge_source_bindings b
        LEFT JOIN subject_tutor_profiles tp ON tp.tenant_id=b.tenant_id AND tp.subject_id=b.subject_id AND tp.id=b.tutor_profile_id
        LEFT JOIN workshop_drafts wd ON wd.tenant_id=b.tenant_id AND wd.subject_id=b.subject_id AND wd.id=b.draft_id
        WHERE b.tenant_id=$1 AND b.subject_id=$2 AND b.source_id=$3 AND b.binding_type='REFERENCE'
          AND ($4::varchar IS NULL OR b.offering_id=$4) ORDER BY b.created_at DESC`,[p.tenantId,subjectId,sourceId,offeringId||null])).rows;
      const tutorHistory=(await client.query(`SELECT 'TUTOR_VERSION' AS "consumerType",p.id AS "consumerId",p.name AS "consumerName",p.status AS "consumerStatus",p.offering_id AS "offeringId",
          v.version_number AS "versionNumber",v.created_at AS "usedAt"
        FROM subject_tutor_profile_versions v JOIN subject_tutor_profiles p ON p.tenant_id=v.tenant_id AND p.subject_id=v.subject_id AND p.id=v.profile_id
        WHERE v.tenant_id=$1 AND v.subject_id=$2 AND v.config->'knowledgeSourceIds' ? $3 AND ($4::varchar IS NULL OR p.offering_id=$4)
        ORDER BY v.created_at DESC`,[p.tenantId,subjectId,sourceId,offeringId||null])).rows;
      const workshopHistory=(await client.query(`SELECT 'WORKSHOP_VERSION' AS "consumerType",w.id AS "consumerId",w.title AS "consumerName",w.offering_id AS "offeringId",
          'PUBLISHED' AS "consumerStatus",v.version_number AS "versionNumber",v.created_at AS "usedAt"
        FROM workshop_versions v JOIN workshops w ON w.tenant_id=$1 AND w.id=v.workshop_id
        WHERE w.subject_id=$2 AND v.config->'knowledgeSourceIds' ? $3 AND ($4::varchar IS NULL OR w.offering_id=$4)
        ORDER BY v.created_at DESC`,[p.tenantId,subjectId,sourceId,offeringId||null])).rows;
      const historical=[...tutorHistory,...workshopHistory];
      return {subjectId,source,usages:current,historical,usageSummary:{activeBindings:current.filter((item:any)=>item.bindingStatus==='ACTIVE').length,
        revokedBindings:current.filter((item:any)=>item.bindingStatus==='REVOKED').length,historicalConsumers:historical.length}};
    });
  }

  async capabilities(p:CourseKnowledgePrincipal,subjectId:string,offeringId?:string){
    const snapshot=await new DocumentPolicyService(this.pool).get(p.tenantId);
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId);
      return {subjectId,offeringId:offeringId||null,documentPolicy:snapshot.policy,policyRevision:snapshot.revision,asyncIngestion:process.env.DOCUMENT_INGESTION_ENABLED!=='false',formats:DOCUMENT_FORMATS.map(f=>({...f,maxPdfPages:f.extension==='pdf'?snapshot.policy.maxPdfPages:undefined})),llmCallsForIngestion:0,manualTextMaxCharacters:200000};
    });
  }

  /** Resolves a byte-identical file already registered for this course before a new blob is written. */
  async findCourseFileByHash(p:CourseKnowledgePrincipal,subjectId:string,sha256:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId);
      const row=(await client.query(`SELECT f.id,f.filename,f.mime_type AS "mimeType",f.size_bytes AS "sizeBytes",f.storage_key AS "storageKey",f.sha256,
          s.id AS "sourceId",s.title AS "sourceTitle",s.source_status AS "sourceStatus"
        FROM files f LEFT JOIN knowledge_sources s ON s.tenant_id=f.tenant_id AND s.subject_id=f.course_subject_id AND s.file_id=f.id
        WHERE f.tenant_id=$1 AND f.course_subject_id=$2 AND f.sha256=$3
        ORDER BY (s.id IS NOT NULL) DESC,f.created_at ASC LIMIT 1`,[p.tenantId,subjectId,sha256])).rows[0];
      if(!row)return null;
      if(row.sourceStatus==='ARCHIVED')throw new TutorRuntimeError('SOURCE_ARCHIVED','Este archivo ya pertenece a una fuente archivada. Restáurala desde el repositorio antes de volver a incorporarla.',409);
      if(offeringId&&row.sourceId)await bindKnowledgeSourceToOffering(client,{tenantId:p.tenantId,subjectId,sourceId:row.sourceId,offeringId,purpose:'COURSE_CONTENT',actorId:p.userId});
      return {file:{id:row.id,filename:row.filename,mimeType:row.mimeType,sizeBytes:Number(row.sizeBytes),storageKey:row.storageKey,sha256:row.sha256?.trim()},
        source:row.sourceId?{id:row.sourceId,title:row.sourceTitle,status:row.sourceStatus}:null};
    });
  }

  async addTextSource(p:CourseKnowledgePrincipal,subjectId:string,input:unknown,legacyTutorId?:string){
    const data=TextSourceSchema.parse(input);
    const normalizedContent=data.content.replace(/\r\n?/g,'\n').normalize('NFC').trim();
    const contentHash=crypto.createHash('sha256').update(normalizedContent).digest('hex');
    const sourceId=`src_course_${crypto.createHash('sha256').update(`${p.tenantId}:${subjectId}:${contentHash}:course-v1`).digest('hex').slice(0,32)}`;
    const chunks=chunkText(normalizedContent,data.title,{sourceId,idPrefix:'chk',maxChunks:1000,maxChars:2000}).flatMap(chunk=>{
      const parts=[];for(let start=0;start<chunk.content.length;start+=2000)parts.push({...chunk,content:chunk.content.slice(start,start+2000)});return parts;
    });
    if(!chunks.length)throw new TutorRuntimeError('SOURCE_EMPTY','No hay texto suficiente para indexar.',400);
    await withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,data.offeringId);
      if(data.supersedesSourceId){
        if(data.supersedesSourceId===sourceId)throw new TutorRuntimeError('SOURCE_REVISION_INVALID','Una fuente no puede reemplazarse a sí misma.',400);
        const prior=(await client.query('SELECT id FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,data.supersedesSourceId])).rows[0];
        if(!prior)throw new TutorRuntimeError('SOURCE_REVISION_INVALID','La fuente anterior no pertenece a este curso.',400);
      }
      if(legacyTutorId){const profile=(await client.query('SELECT status FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,legacyTutorId])).rows[0];
        if(!profile)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor seleccionado.',404);
        if(profile.status==='ARCHIVED')throw new TutorRuntimeError('TUTOR_ARCHIVED','No se puede agregar una fuente desde un tutor archivado.',409);}
    });
    const rawRequestId=data.requestId||`course-text-${crypto.createHash('sha256').update(`${sourceId}:${data.title}:${data.type}:${data.reference}`).digest('hex').slice(0,40)}`;
    const requestId=data.offeringId?`off_${crypto.createHash('sha256').update(`${data.offeringId}:${rawRequestId}`).digest('hex').slice(0,40)}`:rawRequestId;
    const payloadSha256=crypto.createHash('sha256').update(JSON.stringify({subjectId,offeringId:data.offeringId||null,sourceId,title:data.title,type:data.type,reference:data.reference,contentHash})).digest('hex');
    const ingestionId=`king_${crypto.createHash('sha256').update(`${p.tenantId}:${subjectId}:${requestId}`).digest('hex').slice(0,32)}`;
    const claim=await withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,data.offeringId);
      const inserted=await client.query(`INSERT INTO knowledge_ingestions(tenant_id,id,subject_id,offering_id,actor_id,request_id,payload_sha256,source_id,stage,status,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'RECEIVED','PENDING',$9,$9) ON CONFLICT(tenant_id,subject_id,request_id) DO NOTHING RETURNING id`,
        [p.tenantId,ingestionId,subjectId,data.offeringId||null,p.userId,requestId,payloadSha256,null,Date.now()]);
      const prior=(await client.query(`SELECT id,payload_sha256,stage,status,source_id,offering_id FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND request_id=$3 FOR UPDATE`,
        [p.tenantId,subjectId,requestId])).rows[0];
      if(!prior||prior.payload_sha256!==payloadSha256||(prior.offering_id||null)!==(data.offeringId||null))throw new TutorRuntimeError('KNOWLEDGE_INGESTION_IDEMPOTENCY_CONFLICT','El identificador de incorporación ya se utilizó con otro contenido o edición académica.',409);
      if(prior.status==='COMPLETED')return {completed:true,sourceId:prior.source_id||sourceId};
      if(!inserted.rowCount&&prior.status==='FAILED')await client.query(`UPDATE knowledge_ingestions SET stage='RECEIVED',status='PENDING',error_code=NULL,updated_at=$3 WHERE tenant_id=$1 AND id=$2`,[p.tenantId,prior.id,Date.now()]);
      return {completed:false,sourceId};
    });
    if(claim.completed){
      if(data.offeringId)await withTenant(this.pool,p.tenantId,client=>bindKnowledgeSourceToOffering(client,{tenantId:p.tenantId,subjectId,sourceId:claim.sourceId,offeringId:data.offeringId!,purpose:'COURSE_CONTENT',actorId:p.userId}).then(()=>undefined));
      const source=(await this.listSources(p,subjectId,data.offeringId)).sources.find((item:any)=>item.id===claim.sourceId);
      if(!source)throw new TutorRuntimeError('KNOWLEDGE_INGESTION_RESULT_MISSING','La incorporación figura completada, pero la fuente no está disponible.',409);
      return { ...source, ingestionId, reused:true, llmCalls:0 };
    }
    try{
      const saved=await new PgKnowledgeRepository(this.pool).saveSourceWithChunks({
        id:sourceId,tenantId:p.tenantId,subjectId,title:data.title,type:'GUIDE',reference:data.reference,verified:true,
        sourceStatus:'ACTIVE',contentHash,pipelineVersion:'course-v1',supersedesSourceId:data.supersedesSourceId,createdBy:p.userId,verifiedBy:p.userId,verifiedAt:Date.now(),createdAt:Date.now()
      },chunks.map((chunk,index)=>({id:`chk_${crypto.createHash('sha256').update(`${sourceId}:${index}`).digest('hex').slice(0,32)}`,tenantId:p.tenantId,sourceId,
        chunkIndex:index,title:`Parte ${index+1}`,content:chunk.content,tokenCount:Math.ceil(chunk.content.length/4),createdAt:Date.now()})),
        data.offeringId?{referenceOfferingId:data.offeringId,usePurpose:'COURSE_CONTENT'}:undefined);
      await withTenant(this.pool,p.tenantId,client=>client.query(`UPDATE knowledge_ingestions SET stage='COMPLETED',status='COMPLETED',source_id=$3,error_code=NULL,updated_at=$4,completed_at=$4 WHERE tenant_id=$1 AND id=$2`,
        [p.tenantId,ingestionId,sourceId,Date.now()]).then(()=>undefined));
      return {id:sourceId,subjectId,title:data.title,type:data.type,reference:data.reference,verified:true,sourceStatus:'ACTIVE',chunkCount:saved.chunkCount,reused:saved.reused,ingestionId,llmCalls:0};
    }catch(error:any){
      await withTenant(this.pool,p.tenantId,client=>client.query(`UPDATE knowledge_ingestions SET stage='FAILED',status='FAILED',error_code=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2`,
        [p.tenantId,ingestionId,String(error?.code||'KNOWLEDGE_INGESTION_FAILED').slice(0,80),Date.now()]).then(()=>undefined)).catch(()=>{});
      throw error;
    }
  }

  async setSourceStatus(p:CourseKnowledgePrincipal,subjectId:string,sourceId:string,status:'ACTIVE'|'ARCHIVED',offeringId?:string){
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId);
      const source=(await client.query('SELECT id,source_status FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 FOR UPDATE',[p.tenantId,subjectId,sourceId])).rows[0];
      if(!source)throw new TutorRuntimeError('SOURCE_NOT_FOUND','No se encontró la fuente en el repositorio de esta materia.',404);
      if(offeringId){
        if(status==='ACTIVE'&&source.source_status!=='ACTIVE')throw new TutorRuntimeError('SOURCE_ARCHIVED','La fuente está archivada en el repositorio; restáurala antes de activarla para esta edición.',409);
        const bindings=(await client.query(`SELECT id,binding_status FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3
          AND offering_id=$4 AND binding_type='REFERENCE' ORDER BY id FOR UPDATE`,[p.tenantId,subjectId,sourceId,offeringId])).rows;
        if(!bindings.length)throw new TutorRuntimeError('SOURCE_NOT_AUTHORIZED','No se encontró un vínculo de fuente para esta edición académica.',404);
        const nextBindingStatus=status==='ACTIVE'?'ACTIVE':'REVOKED';
        const unchanged=bindings.every((binding:any)=>binding.binding_status===nextBindingStatus);
        if(!unchanged){
          await client.query(`UPDATE knowledge_source_bindings SET binding_status=$5 WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3
            AND offering_id=$4 AND binding_type='REFERENCE' AND binding_status IS DISTINCT FROM $5`,[p.tenantId,subjectId,sourceId,offeringId,nextBindingStatus]);
          const eventId=`aud_course_source_${crypto.randomUUID().replace(/-/g,'').slice(0,24)}`;
          await client.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
            VALUES($1,$2,$3,$4,$5,'KnowledgeSource',$6,$7,$8,$9::jsonb)`,[eventId,p.tenantId,p.userId,p.role,
            status==='ARCHIVED'?'KNOWLEDGE_SOURCE_OFFERING_UNLINKED':'KNOWLEDGE_SOURCE_OFFERING_RESTORED',sourceId,`corr_${eventId}`,Date.now(),
            JSON.stringify({subjectId,sourceId,offeringId,status:nextBindingStatus,bindingCount:bindings.length})]);
        }
        return {subjectId,offeringId,sourceId,status,scope:'OFFERING_BINDING',affectedBindings:bindings.length,archived:status==='ARCHIVED',unchanged};
      }else if(source.source_status!==status){
        if(status==='ARCHIVED'){
          const activeBindings=Number((await client.query(`SELECT count(*)::int AS count FROM knowledge_source_bindings
            WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND binding_type='REFERENCE' AND binding_status='ACTIVE'`,
            [p.tenantId,subjectId,sourceId])).rows[0]?.count||0);
          if(activeBindings>0)throw new TutorRuntimeError('SOURCE_SCOPE_REQUIRED',
            `La fuente tiene ${activeBindings} vínculo(s) activo(s). Retírala de cada edición desde su contexto antes de archivarla globalmente.`,409);
        }
        await client.query('UPDATE knowledge_sources SET source_status=$4 WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,sourceId,status]);
        const eventId=`aud_course_source_${crypto.randomUUID().replace(/-/g,'').slice(0,24)}`;
        await client.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
          VALUES($1,$2,$3,$4,$5,'KnowledgeSource',$6,$7,$8,$9::jsonb)`,[eventId,p.tenantId,p.userId,p.role,status==='ARCHIVED'?'KNOWLEDGE_SOURCE_ARCHIVED':'KNOWLEDGE_SOURCE_RESTORED',sourceId,`corr_${eventId}`,Date.now(),JSON.stringify({subjectId,status})]);
      }
      return {subjectId,offeringId:null,sourceId,status,scope:'GLOBAL_SOURCE',archived:status==='ARCHIVED',unchanged:source.source_status===status};
    });
  }

  async getIngestion(p:CourseKnowledgePrincipal,subjectId:string,ingestionId:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async client=>{
      await this.authorizeCourse(client,p,subjectId,offeringId);
      const row=(await client.query(`SELECT id,request_id AS "requestId",payload_sha256 AS "payloadSha256",file_id AS "fileId",source_id AS "sourceId",
          offering_id AS "offeringId",stage,status,error_code AS "errorCode",created_at AS "createdAt",updated_at AS "updatedAt",completed_at AS "completedAt"
        FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 AND ($4::varchar IS NULL OR offering_id=$4)`,[p.tenantId,subjectId,ingestionId,offeringId||null])).rows[0];
      if(!row)throw new TutorRuntimeError('KNOWLEDGE_INGESTION_NOT_FOUND','No se encontró esa operación de incorporación.',404);
      return {subjectId,ingestion:row};
    });
  }
}
