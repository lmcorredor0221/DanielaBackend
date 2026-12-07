import crypto from 'node:crypto';
import path from 'node:path';
import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { CourseKnowledgeService, type CourseKnowledgePrincipal } from '../course-knowledge.service.js';
import { bindKnowledgeSourceToOffering } from '../../infrastructure/pg/knowledge.repo.js';
import { LocalDiskBlobStore, decryptBuffer } from '../files/index.js';
import { OutboxService } from '../../jobs/outbox.js';
import { DocumentPolicyService } from './document-policy.service.js';
import { DOCUMENT_PIPELINE, DocumentPolicySchema, DOCUMENT_FORMATS } from './document-policy.js';
import { executeIsolatedExtraction } from './document-job.service.js';
import { contextualPageChunks } from './document-chunks.js';

const hash=(s:string|Buffer)=>crypto.createHash('sha256').update(s).digest('hex');
const fail=(message:string,code:string,status=409)=>Object.assign(new Error(message),{code,status});
const retryable=(code:string)=>/WORKER_|DOCUMENT_(TIME_BUDGET|PERSISTENCE|CANCELLED)|LEASE|^ECONN|^57|^08/.test(code);
export interface IngestionMetadata {title:string;type:string;reference:string;supersedesSourceId?:string;}

/** One durable operation per course/file. No LLM, no academic mutations. */
export class DocumentIngestionService {
  constructor(private pool:pg.Pool){}
  private async authorize(p:CourseKnowledgePrincipal,subjectId:string,offeringId?:string){
    await new CourseKnowledgeService(this.pool).capabilities(p,subjectId,offeringId);
  }
  private async enqueue(c:pg.PoolClient,tenantId:string,id:string){
    await OutboxService.add(c,{tenantId,eventType:'document_ingestion',payload:{ingestionId:id}});
  }
  async start(p:CourseKnowledgePrincipal,subjectId:string,input:{fileId:string;requestId:string;metadata:IngestionMetadata;offeringId?:string}){
    await this.authorize(p,subjectId,input.offeringId);
    if(process.env.DOCUMENT_INGESTION_ENABLED==='false')throw fail('Las nuevas incorporaciones están pausadas. Los documentos y avances guardados se conservan.','DOCUMENT_INGESTION_DISABLED',503);
    const snapshot=await new DocumentPolicyService(this.pool).get(p.tenantId);
    return withTenant(this.pool,p.tenantId,async c=>{
      const fingerprint=hash(JSON.stringify(input));
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`${p.tenantId}:${subjectId}:request:${input.requestId}`]);
      const same=(await c.query('SELECT * FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND request_id=$3 FOR UPDATE',[p.tenantId,subjectId,input.requestId])).rows[0];
      if(same){if(same.payload_sha256.trim()!==fingerprint)throw fail('La solicitud ya corresponde a otro contenido.','KNOWLEDGE_INGESTION_IDEMPOTENCY_CONFLICT');return this.view(same);}
      // Serialize duplicate uploads and source creation for this course/file.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`${p.tenantId}:${subjectId}:${input.fileId}`]);
      const file=(await c.query('SELECT * FROM files WHERE tenant_id=$1 AND id=$2 AND (course_subject_id=$3 OR (course_subject_id IS NULL AND uploaded_by=$4))',[p.tenantId,input.fileId,subjectId,p.userId])).rows[0];
      if(!file)throw fail('No se encontró un archivo autorizado para este curso.','FILE_NOT_FOUND',404);
      const format=DOCUMENT_FORMATS.find(f=>file.filename.toLowerCase().endsWith('.'+f.extension));
      if(!format||Number(file.size_bytes)>format.maxBytes)throw fail('El formato o tamaño no está permitido.','DOCUMENT_FILE_LIMIT',422);
      const existing=(await c.query('SELECT id,source_status FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND file_id=$3 LIMIT 1',[p.tenantId,subjectId,input.fileId])).rows[0];
      if(existing){if(existing.source_status==='ARCHIVED')throw fail('La fuente está archivada; restáurala desde el repositorio.','SOURCE_ARCHIVED');
        if(input.offeringId)await bindKnowledgeSourceToOffering(c,{tenantId:p.tenantId,subjectId,sourceId:existing.id,offeringId:input.offeringId,purpose:'COURSE_CONTENT',actorId:p.userId});
        return {id:null,status:'COMPLETED',stage:'COMPLETED',sourceId:existing.id,reused:true,offeringId:input.offeringId||null,llmCalls:0};}
      const prior=(await c.query("SELECT * FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND file_id=$3 AND pipeline_version=$4 AND status<>'CANCELLED'",[p.tenantId,subjectId,input.fileId,DOCUMENT_PIPELINE])).rows[0];
      if(prior){
        if(prior.status==='COMPLETED'&&prior.source_id){
          if(input.offeringId)await bindKnowledgeSourceToOffering(c,{tenantId:p.tenantId,subjectId,sourceId:prior.source_id,offeringId:input.offeringId,purpose:'COURSE_CONTENT',actorId:p.userId});
          return {...this.view(prior),offeringId:input.offeringId||null,reused:true};
        }
        if((prior.offering_id||null)!==(input.offeringId||null))throw fail('La misma extracción ya está en curso para otra edición. Reintenta cuando finalice para vincular el contenido sin repetir OCR.','KNOWLEDGE_INGESTION_SCOPE_BUSY');
        return this.view(prior);
      }
      if(input.metadata.supersedesSourceId){const prev=await c.query('SELECT id FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,input.metadata.supersedesSourceId]);if(!prev.rowCount)throw fail('La revisión anterior no pertenece a este curso.','SOURCE_REVISION_INVALID',422);}
      const id=`king_${crypto.randomUUID()}`;
      const row=(await c.query(`INSERT INTO knowledge_ingestions(tenant_id,id,subject_id,offering_id,actor_id,request_id,payload_sha256,file_id,stage,status,pipeline_version,metadata,policy,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'QUEUED','PENDING',$9,$10,$11,$12,$12) RETURNING *`,[p.tenantId,id,subjectId,input.offeringId||null,p.userId,input.requestId,fingerprint,input.fileId,DOCUMENT_PIPELINE,input.metadata,{...snapshot.policy,revision:snapshot.revision},Date.now()])).rows[0];
      await this.enqueue(c,p.tenantId,id);return this.view(row);
    });
  }
  private view(row:any){return {id:row.id,status:row.status,stage:row.stage,fileId:row.file_id,sourceId:row.source_id,offeringId:row.offering_id||null,metadata:row.metadata,
    totalUnits:row.total_units,completedUnits:row.completed_units,extractedCharacters:Number(row.extracted_characters||0),manifestHash:row.manifest_hash,
    errorCode:row.error_code,error:row.error_message,updatedAt:Number(row.updated_at),leaseUntil:Number(row.lease_until||0),
    canRetry:row.status==='FAILED'||(row.status==='PAUSED'&&row.stage!=='AWAITING_REVIEW')||(row.status==='RUNNING'&&Number(row.lease_until)<Date.now()),
    canCancel:!['COMPLETED','CANCELLED'].includes(row.status),llmCalls:0};}
  async get(p:CourseKnowledgePrincipal,subjectId:string,id:string,offeringId?:string){
    await this.authorize(p,subjectId,offeringId);
    return withTenant(this.pool,p.tenantId,async c=>{const row=await this.row(c,p.tenantId,subjectId,id);if(offeringId&&(row.offering_id||null)!==offeringId)throw fail('La incorporación no pertenece a esta edición académica.','KNOWLEDGE_INGESTION_SCOPE_MISMATCH',404);return this.view(row);});
  }
  async list(p:CourseKnowledgePrincipal,subjectId:string,offeringId?:string){
    await this.authorize(p,subjectId,offeringId);
    return withTenant(this.pool,p.tenantId,async c=>{
      const current=(await c.query('SELECT * FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND pipeline_version=$3 AND ($4::varchar IS NULL OR offering_id=$4) ORDER BY created_at DESC LIMIT 20',[p.tenantId,subjectId,DOCUMENT_PIPELINE,offeringId||null])).rows.map(r=>this.view(r));
      const previous=offeringId?[]:(await c.query(`SELECT f.id,f.filename FROM files f WHERE f.tenant_id=$1 AND f.course_subject_id=$2
        AND NOT EXISTS(SELECT 1 FROM knowledge_ingestions i WHERE i.tenant_id=f.tenant_id AND i.subject_id=$2 AND i.file_id=f.id AND i.status<>'CANCELLED')
        AND NOT EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.tenant_id=f.tenant_id AND s.subject_id=$2 AND s.file_id=f.id) ORDER BY f.created_at DESC LIMIT 20`,[p.tenantId,subjectId])).rows;
      return [...current,...previous.map(f=>({id:null,fileId:f.id,legacy:true,metadata:{title:f.filename.replace(/\.[^.]+$/,''),reference:f.filename,type:/\.pdf$/i.test(f.filename)?'PDF':'GUIDE'},stage:'Archivo recibido: pendiente de procesamiento',status:'FAILED',completedUnits:0,totalUnits:null}))];
    });
  }
  private async row(c:pg.PoolClient,tenantId:string,subjectId:string,id:string,lock=false){
    const row=(await c.query(`SELECT * FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 ${lock?'FOR UPDATE':''}`,[tenantId,subjectId,id])).rows[0];
    if(!row)throw fail('No se encontró la incorporación en este curso.','KNOWLEDGE_INGESTION_NOT_FOUND',404);return row;
  }
  async unit(p:CourseKnowledgePrincipal,subjectId:string,id:string,index:number,offset=0,offeringId?:string){
    await this.authorize(p,subjectId,offeringId);
    return withTenant(this.pool,p.tenantId,async c=>{
      const row=await this.row(c,p.tenantId,subjectId,id);
      if(offeringId&&(row.offering_id||null)!==offeringId)throw fail('La incorporación no pertenece a esta edición académica.','KNOWLEDGE_INGESTION_SCOPE_MISMATCH',404);
      const unit=(await c.query(`SELECT unit_index AS index,unit_kind AS kind,substring(content FROM $4+1 FOR 16000) AS text,characters,issue,issue_acknowledged AS "issueAcknowledged" FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 AND unit_index=$3`,[p.tenantId,id,index,offset])).rows[0];
      const issues=(await c.query('SELECT unit_index FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 AND issue IS NOT NULL AND NOT issue_acknowledged ORDER BY unit_index',[p.tenantId,id])).rows.map(r=>r.unit_index);
      return {ingestion:this.view(row),unit:unit?{...unit,offset,nextOffset:offset+16000<unit.characters?offset+16000:null}:null,issues};
    });
  }
  async confirm(p:CourseKnowledgePrincipal,subjectId:string,id:string,manifest:string,acknowledgePages:number[],metadata?:IngestionMetadata,offeringId?:string){
    await this.authorize(p,subjectId,offeringId);
    return withTenant(this.pool,p.tenantId,async c=>{
      const row=await this.row(c,p.tenantId,subjectId,id,true);
      if(offeringId&&(row.offering_id||null)!==offeringId)throw fail('La incorporación no pertenece a esta edición académica.','KNOWLEDGE_INGESTION_SCOPE_MISMATCH',404);
      if(row.status==='COMPLETED'||row.stage==='INDEXING')return this.view(row);
      if(row.stage!=='AWAITING_REVIEW'||row.status!=='PAUSED'||manifest!==row.manifest_hash)throw fail('El documento cambió o aún no terminó la extracción.','DOCUMENT_REVIEW_STALE');
      if(Number(row.extracted_characters)<20)throw fail('No hay texto suficiente. Este documento puede necesitar OCR; no se publicará una fuente vacía.','INSUFFICIENT_TEXT',422);
      await c.query('UPDATE document_job_units SET issue_acknowledged=TRUE WHERE tenant_id=$1 AND ingestion_id=$2 AND issue IS NOT NULL AND unit_index=ANY($3::int[])',[p.tenantId,id,acknowledgePages]);
      const issues=(await c.query('SELECT count(*)::int AS n FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 AND issue IS NOT NULL AND NOT issue_acknowledged',[p.tenantId,id])).rows[0].n;
      if(issues)throw fail('Revisa las páginas sin texto suficiente y confirma explícitamente sus incidencias.','DOCUMENT_PAGES_REVIEW_REQUIRED',422);
      if(metadata?.supersedesSourceId){const found=await c.query('SELECT id FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,metadata.supersedesSourceId]);if(!found.rowCount)throw fail('La revisión anterior no pertenece al curso.','SOURCE_REVISION_INVALID',422);}
      const updated=(await c.query(`UPDATE knowledge_ingestions SET stage='INDEXING',status='PENDING',confirmed_at=$3,confirmed_by=$4,metadata=$5,updated_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *`,[p.tenantId,id,Date.now(),p.userId,metadata||row.metadata])).rows[0];
      await this.enqueue(c,p.tenantId,id);return this.view(updated);
    });
  }
  async action(p:CourseKnowledgePrincipal,subjectId:string,id:string,action:'retry'|'cancel',offeringId?:string){
    await this.authorize(p,subjectId,offeringId);
    const snapshot=action==='retry'?await new DocumentPolicyService(this.pool).get(p.tenantId):null;
    return withTenant(this.pool,p.tenantId,async c=>{
      const row=await this.row(c,p.tenantId,subjectId,id,true);
      if(offeringId&&(row.offering_id||null)!==offeringId)throw fail('La incorporación no pertenece a esta edición académica.','KNOWLEDGE_INGESTION_SCOPE_MISMATCH',404);
      if(row.status==='COMPLETED'||row.status==='CANCELLED')return this.view(row);
      if(action==='cancel')return this.view((await c.query("UPDATE knowledge_ingestions SET status='CANCELLED',lease_token=NULL,lease_until=NULL,updated_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *",[p.tenantId,id,Date.now()])).rows[0]);
      if(row.stage==='AWAITING_REVIEW')return this.view(row);
      if(row.status==='RUNNING'&&Number(row.lease_until)>Date.now())return this.view(row);
      // An explicit retry can pick up an increased admission limit; text pipeline stays fixed.
      const updated=(await c.query(`UPDATE knowledge_ingestions SET status='PENDING',stage=CASE WHEN confirmed_at IS NOT NULL THEN 'INDEXING' ELSE 'QUEUED' END,
        policy=$3,error_code=NULL,error_message=NULL,retry_count=0,lease_token=NULL,lease_until=NULL,updated_at=$4 WHERE tenant_id=$1 AND id=$2 RETURNING *`,[p.tenantId,id,{...snapshot!.policy,revision:snapshot!.revision},Date.now()])).rows[0];
      await this.enqueue(c,p.tenantId,id);return this.view(updated);
    });
  }
  async run(tenantId:string,id:string):Promise<{status:string;retryable?:boolean}>{
    // Process-independent global concurrency cap. No long-lived SQL transaction.
    const guard=await this.pool.connect();let locked=false;
    try{
      locked=(await guard.query("SELECT pg_try_advisory_lock(hashtext('document_ingestion_capacity')) AS ok")).rows[0].ok;
      if(!locked)return {status:'BUSY',retryable:true};
      const token=crypto.randomUUID();
      const row=await withTenant(this.pool,tenantId,async c=>{
        const row=(await c.query('SELECT * FROM knowledge_ingestions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id])).rows[0];
        if(!row||['COMPLETED','CANCELLED'].includes(row.status)||row.stage==='AWAITING_REVIEW'||row.status==='FAILED')return null;
        if(row.lease_token&&Number(row.lease_until)>Date.now())return {held:true};
        return (await c.query("UPDATE knowledge_ingestions SET status='RUNNING',lease_token=$3,lease_until=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2 RETURNING *",[tenantId,id,token,Date.now()+90000,Date.now()])).rows[0];
      });
      if(!row)return {status:'UNCHANGED'};
      if(row.held)return {status:'LEASED',retryable:true};
      const {revision,...config}=row.policy;const policy=DocumentPolicySchema.parse(config);
      const controller=new AbortController();
      const heartbeat=setInterval(()=>{void withTenant(this.pool,tenantId,async c=>{
        const r=await c.query("UPDATE knowledge_ingestions SET lease_until=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='RUNNING'",[tenantId,id,token,Date.now()+90000,Date.now()]);if(!r.rowCount)controller.abort();
      }).catch(()=>controller.abort());},10000);
      try{
        if(row.confirmed_at){await this.index(row,token);return {status:'COMPLETED'};}
        const file=await withTenant(this.pool,tenantId,async c=>(await c.query('SELECT * FROM files WHERE tenant_id=$1 AND id=$2',[tenantId,row.file_id])).rows[0]);
        if(!file)throw fail('El archivo ya no está disponible.','FILE_NOT_FOUND',404);
        const encrypted=await new LocalDiskBlobStore(process.env.BLOB_STORAGE_PATH||path.resolve(process.cwd(),'storage/blobs')).get(file.storage_key);
        const buffer=decryptBuffer(encrypted);
        if(file.sha256?.trim()&&hash(buffer)!==file.sha256.trim())throw fail('El archivo no supera la verificación de integridad.','FILE_CHECKSUM_MISMATCH',422);
        await withTenant(this.pool,tenantId,c=>c.query("UPDATE knowledge_ingestions SET stage='EXTRACTING' WHERE tenant_id=$1 AND id=$2 AND lease_token=$3",[tenantId,id,token]).then(()=>undefined));
        const result=await executeIsolatedExtraction({buffer,fileName:file.filename,isPdf:/\.pdf$/i.test(file.filename),isDocx:/\.docx$/i.test(file.filename),isText:/\.(txt|md)$/i.test(file.filename),streamUnits:true,startUnit:row.completed_units+1,maxPdfPages:policy.maxPdfPages,maxUnitCharacters:policy.maxUnitCharacters,maxExtractedCharacters:policy.maxExtractedCharacters},
          {signal:controller.signal,pageTimeoutMs:policy.pageTimeoutMs,jobTimeoutMs:policy.jobTimeoutMs,onUnit:async unit=>{
            await withTenant(this.pool,tenantId,async c=>{
              const current=(await c.query("SELECT completed_units,extracted_characters FROM knowledge_ingestions WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='RUNNING' AND lease_until>$4 FOR UPDATE",[tenantId,id,token,Date.now()])).rows[0];
              if(!current)throw fail('La operación cambió; se conserva el avance anterior.','DOCUMENT_LEASE_LOST');
              if(unit.index!==current.completed_units+1)throw fail('La secuencia de páginas no está completa.','DOCUMENT_UNIT_SEQUENCE');
              if(Number(current.extracted_characters)+unit.text.length>policy.maxExtractedCharacters)throw fail('El texto supera la política institucional. No se omitió contenido.','DOCUMENT_TEXT_LIMIT',422);
              await c.query('INSERT INTO document_job_units(tenant_id,ingestion_id,unit_index,unit_kind,content,content_hash,characters,issue,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[tenantId,id,unit.index,unit.kind,unit.text,hash(unit.text),unit.text.length,unit.issue||null,Date.now()]);
              await c.query('UPDATE knowledge_ingestions SET completed_units=$3,total_units=$4,extracted_characters=extracted_characters+$5,updated_at=$6,lease_until=$7 WHERE tenant_id=$1 AND id=$2',[tenantId,id,unit.index,unit.total,unit.text.length,Date.now(),Date.now()+90000]);
            });
          }});
        if(!result.success)throw fail(result.error||'No se pudo extraer el documento.',result.errorCode||'EXTRACTION_ERROR',422);
        await withTenant(this.pool,tenantId,async c=>{
          const current=await this.row(c,tenantId,row.subject_id,id,true);
          if(current.lease_token!==token||current.status!=='RUNNING')throw fail('La operación fue cancelada o cambió de proceso.','DOCUMENT_LEASE_LOST');
          const units=(await c.query('SELECT unit_index,content_hash,characters FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 ORDER BY unit_index',[tenantId,id])).rows;
          if(units.length!==result.unitCount||units.some((u,i)=>u.unit_index!==i+1))throw fail('Faltan páginas por confirmar.','DOCUMENT_COVERAGE_INCOMPLETE');
          const manifest=hash(JSON.stringify(units));
          await c.query("UPDATE knowledge_ingestions SET stage='AWAITING_REVIEW',status='PAUSED',manifest_hash=$3,metrics=$4,lease_token=NULL,lease_until=NULL,updated_at=$5 WHERE tenant_id=$1 AND id=$2",[tenantId,id,manifest,(result as any).metrics||{},Date.now()]);
        });return {status:'AWAITING_REVIEW'};
      }catch(error:any){
        const code=String(error.code||'DOCUMENT_PERSISTENCE_FAILED');
        const mayRetry=retryable(code)&&row.retry_count<2;
        await withTenant(this.pool,tenantId,c=>c.query(`UPDATE knowledge_ingestions SET status=$4,error_code=$5,error_message=$6,retry_count=retry_count+1,lease_token=NULL,lease_until=NULL,updated_at=$7
          WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='RUNNING'`,[tenantId,id,token,mayRetry?'PENDING':'FAILED',code,String(error.message).slice(0,1000),Date.now()]).then(()=>undefined));
        return {status:mayRetry?'PENDING':'FAILED',retryable:mayRetry};
      }finally{clearInterval(heartbeat);}
    }finally{if(locked)await guard.query("SELECT pg_advisory_unlock(hashtext('document_ingestion_capacity'))");guard.release();}
  }
  private async index(row:any,token:string){
    const tenantId=row.tenant_id,id=row.id;const {revision,...config}=row.policy;const policy=DocumentPolicySchema.parse(config);
    // Staging is never queried by RAG. Rebuilding it is deterministic and cannot duplicate final chunks.
    await withTenant(this.pool,tenantId,async c=>{
      const current=await this.row(c,tenantId,row.subject_id,id,true);
      if(current.lease_token!==token||current.status!=='RUNNING')throw fail('Se detuvo la indexación.','DOCUMENT_LEASE_LOST');
      await c.query('DELETE FROM knowledge_ingestion_chunks WHERE tenant_id=$1 AND ingestion_id=$2',[tenantId,id]);
    });
    let count=0,covered=0;
    let previous:{text:string;page:number|null}|undefined;
    for(let page=1;page<=row.total_units;page++){
      await withTenant(this.pool,tenantId,async c=>{
        const current=await this.row(c,tenantId,row.subject_id,id,true);
        if(current.lease_token!==token||current.status!=='RUNNING')throw fail('Se detuvo la indexación.','DOCUMENT_LEASE_LOST');
        const unit=(await c.query('SELECT * FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 AND unit_index=$3',[tenantId,id,page])).rows[0];
        if(!unit||hash(unit.content)!==unit.content_hash)throw fail('No se pudo verificar la página guardada.','DOCUMENT_COVERAGE_INCOMPLETE');
        const batch=[...contextualPageChunks(unit.content,unit.unit_kind==='PAGE'?page:null,previous)].map(chunk=>({index:count++,...chunk}));
        previous={text:unit.content.slice(-199),page:unit.unit_kind==='PAGE'?page:null};
        if(count>policy.maxChunks)throw fail('El documento supera el máximo de fragmentos. Aumenta la política y reintenta; no se publicó texto incompleto.','DOCUMENT_CHUNK_LIMIT',422);
        covered+=batch.reduce((n,b)=>n+b.coveredCharacters,0);
        if(batch.length)await c.query(`INSERT INTO knowledge_ingestion_chunks(tenant_id,ingestion_id,chunk_index,content,page_start,page_end)
          SELECT $1,$2,x.index,x.content,x."pageStart",x."pageEnd" FROM jsonb_to_recordset($3::jsonb) AS x(index int,content text,"pageStart" int,"pageEnd" int)`,[tenantId,id,JSON.stringify(batch)]);
        await c.query('UPDATE knowledge_ingestions SET updated_at=$3,lease_until=$4 WHERE tenant_id=$1 AND id=$2',[tenantId,id,Date.now(),Date.now()+90000]);
      });
    }
    if(!count||covered!==Number(row.extracted_characters))throw fail('El índice no cubre todo el texto extraído.','DOCUMENT_COVERAGE_INCOMPLETE');
    await withTenant(this.pool,tenantId,async c=>{
      const current=await this.row(c,tenantId,row.subject_id,id,true);
      if(current.lease_token!==token||current.status!=='RUNNING')throw fail('La operación cambió antes de completar.','DOCUMENT_LEASE_LOST');
      const file=(await c.query('SELECT sha256 FROM files WHERE tenant_id=$1 AND id=$2',[tenantId,row.file_id])).rows[0];
      const sourceId=`src_course_${hash(`${tenantId}:${row.subject_id}:${file.sha256.trim()}:${DOCUMENT_PIPELINE}`).slice(0,32)}`;
      const existing=(await c.query('SELECT id FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND file_id=$3 LIMIT 1',[tenantId,row.subject_id,row.file_id])).rows[0];
      const actual=existing?.id||sourceId;
      if(!existing){
        await c.query(`INSERT INTO knowledge_sources(id,tenant_id,subject_id,title,type,reference,verified,source_status,content_hash,pipeline_version,file_id,supersedes_source_id,created_by,verified_by,verified_at,created_at)
          VALUES($1,$2,$3,$4,$5,$6,TRUE,'ACTIVE',$7,$8,$9,$10,$11,$12,$13,$13)`,[sourceId,tenantId,row.subject_id,row.metadata.title,row.metadata.type,row.metadata.reference,file.sha256,DOCUMENT_PIPELINE,row.file_id,row.metadata.supersedesSourceId||null,row.actor_id,row.confirmed_by,Date.now()]);
        await c.query(`INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at,page_start,page_end)
          SELECT 'chk_'||md5($3::text||':'||chunk_index),$1::varchar,$3::varchar,chunk_index,CASE WHEN page_start IS NULL THEN 'Parte '||(chunk_index+1) ELSE 'Página '||page_start END,
            content,ceil(length(content)/4.0)::int,$4::bigint,page_start,page_end FROM knowledge_ingestion_chunks WHERE tenant_id=$1::varchar AND ingestion_id=$2::varchar ORDER BY chunk_index`,[tenantId,id,sourceId,Date.now()]);
      }
      if(row.offering_id)await bindKnowledgeSourceToOffering(c,{tenantId,subjectId:row.subject_id,sourceId:actual,offeringId:row.offering_id,purpose:'COURSE_CONTENT',actorId:row.actor_id||undefined});
      await c.query("UPDATE knowledge_ingestions SET status='COMPLETED',stage='COMPLETED',source_id=$3,completed_at=$4,updated_at=$4,lease_token=NULL,lease_until=NULL,error_code=NULL,error_message=NULL WHERE tenant_id=$1 AND id=$2",[tenantId,id,actual,Date.now()]);
      await c.query('DELETE FROM knowledge_ingestion_chunks WHERE tenant_id=$1 AND ingestion_id=$2',[tenantId,id]);
    });
  }
}
