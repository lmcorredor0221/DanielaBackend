import type pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { withTenant } from '../../db/tenant-context.js';
import { OutboxService } from '../../jobs/outbox.js';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';
import { AuthoringImportService } from './import.service.js';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const fail=(status:number,code:string,message:string)=>Object.assign(new Error(message),{status,code});
const CURRICULUM_PIPELINE_VERSION='curriculum-import-v2';

export interface CurriculumImportPrincipal {tenantId:string;userId:string;role:string;isSuperAdmin?:boolean;}
export interface StartCurriculumImportInput {subjectId:string;fileId:string;requestId:string;offeringId?:string;offeringMode:'LEGACY'|'PREPARING'|'ACTIVE';}

/** Durable coordinator for one complete course-program import. Provider calls run outside SQL transactions. */
export class CurriculumImportOperationService {
  constructor(private readonly pool:pg.Pool){}

  async start(actor:CurriculumImportPrincipal,input:StartCurriculumImportInput){
    const now=Date.now();
    if(input.offeringMode==='LEGACY'&&input.offeringId)throw fail(409,'ACADEMIC_CONTEXT_STALE','El catálogo LEGACY no admite una edición académica.');
    if(input.offeringMode!=='LEGACY'&&!input.offeringId)throw fail(409,'ACADEMIC_CONTEXT_REQUIRED','Selecciona la edición de la materia antes de importar.');
    if(input.offeringId){
      const access=new AcademicOfferingAccessService(this.pool);
      const context=input.offeringMode==='PREPARING'
        ?await access.resolve({tenantId:actor.tenantId,userId:actor.userId,role:actor.role as any},{subjectId:input.subjectId,offeringId:input.offeringId})
        :await access.resolve({tenantId:actor.tenantId,userId:actor.userId,role:actor.role as any},{subjectId:input.subjectId,offeringId:input.offeringId});
      if(context.mode!==input.offeringMode||context.offering?.subjectId!==input.subjectId)throw fail(409,'ACADEMIC_CONTEXT_STALE','La materia o edición académica cambió. Recarga y vuelve a intentarlo.');
    }
    const requestHash=hash(JSON.stringify({tenantId:actor.tenantId,userId:actor.userId,subjectId:input.subjectId,fileId:input.fileId,offeringId:input.offeringId||null,mode:input.offeringMode,pipeline:CURRICULUM_PIPELINE_VERSION,prompt:'1.2.0'}));
    const id=`cimp_${hash(`${actor.tenantId}:${requestHash}`).slice(0,32)}`;
    return withTenant(this.pool,actor.tenantId,async client=>{
      const subject=await client.query(`SELECT s.id FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2
        AND ($3='admin' OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$4))`,
        [actor.tenantId,input.subjectId,actor.role,actor.userId]);
      if(!subject.rowCount)throw fail(403,'AUTHORING_CONTEXT_NOT_AUTHORIZED','No tienes acceso al catálogo de esta materia.');
      const file=await client.query(`SELECT id FROM files WHERE tenant_id=$1 AND id=$2
        AND (course_subject_id=$3 OR (course_subject_id IS NULL AND uploaded_by=$4))`,[actor.tenantId,input.fileId,input.subjectId,actor.userId]);
      if(!file.rowCount)throw fail(404,'CURRICULUM_SOURCE_FILE_NOT_FOUND','El documento no pertenece a esta institución, usuario y materia.');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`${actor.tenantId}:${input.subjectId}:${requestHash}`]);
      const existing=await client.query('SELECT * FROM curriculum_import_operations WHERE tenant_id=$1 AND subject_id=$2 AND request_hash=$3 FOR UPDATE',[actor.tenantId,input.subjectId,requestHash]);
      if(existing.rows[0])return this.view(existing.rows[0]);
      await client.query(`INSERT INTO curriculum_import_operations(tenant_id,id,subject_id,offering_id,actor_id,file_id,request_id,request_hash,status,stage,coverage,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'QUEUED','QUEUED','{}',$9,$9)`,[actor.tenantId,id,input.subjectId,input.offeringId||null,actor.userId,input.fileId,input.requestId,requestHash,now]);
      await OutboxService.add(client,{tenantId:actor.tenantId,eventType:'curriculum_import',payload:{operationId:id}});
      return {id,status:'QUEUED',stage:'QUEUED',subjectId:input.subjectId,offeringId:input.offeringId||null,fileId:input.fileId,attemptCount:0,createdAt:now};
    });
  }

  async get(actor:CurriculumImportPrincipal,id:string){
    return withTenant(this.pool,actor.tenantId,async client=>{
      const row=(await client.query(`SELECT o.*,f.filename FROM curriculum_import_operations o JOIN subjects s ON s.tenant_id=o.tenant_id AND s.id=o.subject_id
        JOIN files f ON f.tenant_id=o.tenant_id AND f.id=o.file_id
        WHERE o.tenant_id=$1 AND o.id=$2 AND (o.actor_id=$3 OR $4='admin')
          AND ($4='admin' OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$3))`,
        [actor.tenantId,id,actor.userId,actor.role])).rows[0];
      if(!row)throw fail(404,'CURRICULUM_IMPORT_NOT_FOUND','No se encontró una importación autorizada.');
      return this.view(row,true);
    });
  }

  async retry(actor:CurriculumImportPrincipal,id:string){
    return withTenant(this.pool,actor.tenantId,async client=>{
      const row=(await client.query(`SELECT * FROM curriculum_import_operations WHERE tenant_id=$1 AND id=$2 AND actor_id=$3 FOR UPDATE`,[actor.tenantId,id,actor.userId])).rows[0];
      if(!row)throw fail(404,'CURRICULUM_IMPORT_NOT_FOUND','No se encontró una importación autorizada.');
      if(row.status==='READY_FOR_REVIEW')return this.view(row,true);
      if(row.status!=='FAILED_RETRYABLE'||Number(row.attempt_count)>=5)throw fail(409,'CURRICULUM_IMPORT_NOT_RETRYABLE','Esta importación no admite otro reintento. Conservamos el documento y el avance confirmado.');
      const now=Date.now();
      await client.query(`UPDATE curriculum_import_operations SET status='QUEUED',stage='QUEUED',error_code=NULL,error_message=NULL,updated_at=$3 WHERE tenant_id=$1 AND id=$2`,[actor.tenantId,id,now]);
      await OutboxService.add(client,{tenantId:actor.tenantId,eventType:'curriculum_import',payload:{operationId:id}});
      return {id,status:'QUEUED',stage:'QUEUED',attemptCount:Number(row.attempt_count)};
    });
  }

  async run(tenantId:string,id:string){
    const token=randomUUID(),now=Date.now();
    const operation=await withTenant(this.pool,tenantId,async client=>{
      const row=(await client.query('SELECT * FROM curriculum_import_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id])).rows[0];
      if(!row||['READY_FOR_REVIEW','CANCELLED','APPLIED'].includes(row.status))return null;
      if(row.status==='RUNNING'&&Number(row.lease_until||0)>now)return null;
      if(Number(row.attempt_count)>=5){await client.query("UPDATE curriculum_import_operations SET status='FAILED_FINAL',stage='FAILED',error_code='CURRICULUM_ATTEMPTS_EXHAUSTED',updated_at=$3 WHERE tenant_id=$1 AND id=$2",[tenantId,id,now]);return null;}
      const claimed=(await client.query(`UPDATE curriculum_import_operations SET status='RUNNING',stage='EXTRACTING',lease_token=$3,lease_until=$4,
        attempt_count=attempt_count+1,error_code=NULL,error_message=NULL,updated_at=$5 WHERE tenant_id=$1 AND id=$2 RETURNING *`,[tenantId,id,token,now+180000,now])).rows[0];
      return claimed;
    });
    if(!operation)return {status:'UNCHANGED'};
    const actor=await withTenant(this.pool,tenantId,async client=>{
      const row=(await client.query('SELECT role FROM users WHERE tenant_id=$1 AND id=$2',[tenantId,operation.actor_id])).rows[0];
      if(!row)throw fail(404,'CURRICULUM_ACTOR_NOT_FOUND','El docente que inició la importación ya no está disponible.');
      return {tenantId,userId:operation.actor_id,role:row.role};
    });
    const leaseHeartbeat=setInterval(()=>{void withTenant(this.pool,tenantId,client=>client.query(
      "UPDATE curriculum_import_operations SET lease_until=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='RUNNING'",
      [tenantId,id,token,Date.now()+180000,Date.now()]).then(()=>undefined)).catch(()=>undefined);},20000);
    try{
      const context=await withTenant(this.pool,tenantId,async client=>{
        const subject=(await client.query('SELECT name FROM subjects WHERE tenant_id=$1 AND id=$2',[tenantId,operation.subject_id])).rows[0];
        const file=(await client.query('SELECT filename FROM files WHERE tenant_id=$1 AND id=$2',[tenantId,operation.file_id])).rows[0];
        const offer=operation.offering_id?'AND offering_id=$3 AND scope_resolution=\'RESOLVED\'':"AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'";
        const params=operation.offering_id?[tenantId,operation.subject_id,operation.offering_id]:[tenantId,operation.subject_id];
        const competencies=(await client.query(`SELECT id,name FROM competencies WHERE tenant_id=$1 AND subject_id=$2 ${offer} AND retired_at IS NULL ORDER BY name`,params)).rows;
        return {subjectName:subject?.name||'Materia',fileName:file?.filename||'programa-asignatura.pdf',competencies};
      });
      const checkpoint={
        load:async(partKey:string,inputHash:string)=>withTenant(this.pool,tenantId,async client=>{
          const row=(await client.query(`SELECT proposal,usage,model,input_hash FROM curriculum_import_parts WHERE tenant_id=$1 AND operation_id=$2 AND part_key=$3`,[tenantId,id,partKey])).rows[0];
          if(!row||row.input_hash!==inputHash)return null;
          return {proposal:row.proposal,usage:row.usage,model:row.model};
        }),
        save:async(partKey:string,inputHash:string,proposal:any,usage:any,model:string)=>withTenant(this.pool,tenantId,async client=>{
          await client.query(`INSERT INTO curriculum_import_parts(tenant_id,operation_id,part_key,input_hash,proposal,usage,model,completed_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,operation_id,part_key) DO UPDATE SET
            input_hash=EXCLUDED.input_hash,proposal=EXCLUDED.proposal,usage=EXCLUDED.usage,model=EXCLUDED.model,completed_at=EXCLUDED.completed_at`,
            [tenantId,id,partKey,inputHash,JSON.stringify(proposal),JSON.stringify(usage),model,Date.now()]);
        })
      };
      const result=await new AuthoringImportService(this.pool).importDocument(actor,{
        purpose:'course_curriculum_catalog',fileId:operation.file_id,fileName:context.fileName,subjectId:operation.subject_id,
        subjectName:context.subjectName,competencies:context.competencies,offeringId:operation.offering_id||undefined,
        curriculumCheckpoint:checkpoint
      });
      await withTenant(this.pool,tenantId,async client=>{
        const saved=await client.query(`UPDATE curriculum_import_operations SET status='READY_FOR_REVIEW',stage='READY_FOR_REVIEW',proposal=$4,markdown_text=$5,
          model=$6,usage=$7,coverage=$8,error_code=NULL,error_message=NULL,lease_token=NULL,lease_until=NULL,finished_at=$9,updated_at=$9
          WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='RUNNING'`,
          [tenantId,id,token,JSON.stringify(result.proposal),result.markdownText,result.model,JSON.stringify(result.usage),JSON.stringify({complete:true,pages:result.pageCount,extractedCharacters:result.extractedCharacters,warnings:result.warnings||[]}),Date.now()]);
        if(!saved.rowCount)throw fail(409,'CURRICULUM_IMPORT_LEASE_LOST','La operación cambió mientras se guardaba. Reanuda para recuperar el avance.');
      });
      clearInterval(leaseHeartbeat);
      return {status:'READY_FOR_REVIEW'};
    }catch(error:any){
      clearInterval(leaseHeartbeat);
      const code=String(error?.code||'CURRICULUM_IMPORT_FAILED').slice(0,80),message=String(error?.message||'No se pudo completar el análisis del programa.').slice(0,1000);
      const retryable=Number(error?.status||0)>=500||['TIMEOUT','RATE_LIMIT','SERVER','CURRICULUM_SEGMENT_TRUNCATED','AI_OUTPUT_TRUNCATED'].includes(code);
      await withTenant(this.pool,tenantId,client=>client.query(`UPDATE curriculum_import_operations SET status=$4,stage='FAILED',error_code=$5,error_message=$6,
        lease_token=NULL,lease_until=NULL,updated_at=$7 WHERE tenant_id=$1 AND id=$2 AND lease_token=$3`,
        [tenantId,id,token,retryable?'FAILED_RETRYABLE':'FAILED_FINAL',code,message,Date.now()]).then(()=>undefined));
      return {status:retryable?'FAILED_RETRYABLE':'FAILED_FINAL',errorCode:code};
    }
  }

  private view(row:any,includeResult=false){
    const view={id:row.id,status:row.status,stage:row.stage,subjectId:row.subject_id,offeringId:row.offering_id||null,fileId:row.file_id,
      attemptCount:Number(row.attempt_count||0),errorCode:row.error_code||null,errorMessage:row.error_message||null,fileName:row.filename||null,createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),
      coverage:row.coverage||{},canRetry:row.status==='FAILED_RETRYABLE'&&Number(row.attempt_count)<5};
    return includeResult&&row.status==='READY_FOR_REVIEW'?{...view,proposal:row.proposal,markdownText:row.markdown_text,model:row.model,usage:row.usage}:view;
  }
}
