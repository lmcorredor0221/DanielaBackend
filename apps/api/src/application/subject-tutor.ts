import crypto from 'node:crypto';
import { recordStudentInteractionAccepted } from './licensing/record-student-interaction.js';
import { AcademicOfferingAccessService } from './academic/subject-offering-access.service.js';
import type pg from 'pg';
import { z } from 'zod';
import { withTenant } from '../db/tenant-context.js';
import { createTutorRuntime, TutorRuntime, TutorRuntimeError } from './tutor-runtime.js';
import { CourseKnowledgeService } from './course-knowledge.service.js';
import { bindKnowledgeSourceToOffering } from '../infrastructure/pg/knowledge.repo.js';

import {assignedPractices} from './remediation/assigned-practice.js';

export const SubjectTutorConfigSchema = z.object({
  knowledgeMode:z.enum(['STRICT_DOCS','HYBRID','AI_ONLY']),
  knowledgeSourceIds:z.array(z.string().min(1).max(64)).max(100).default([]),
  tutorRules:z.array(z.object({kind:z.string().max(80).default('Interacción'),rule:z.string().trim().min(1).max(2000)})).max(20).default([]),
  hintGenerationMode:z.enum(['TEACHER','DANIELA_AI','HYBRID']).default('HYBRID'),
  language:z.enum(['es','en']).default('es'),
  objective:z.string().max(4000).default(''),
  concepts:z.string().max(4000).default(''),
  prerequisites:z.string().max(4000).default(''),
  explainWhen:z.string().max(4000).default('Cuando el estudiante necesite comprender un concepto.'),
  feedbackPolicy:z.string().max(4000).default('Relaciona la orientación con la pregunta del estudiante.'),
  adaptationPolicy:z.string().max(4000).default('Ajusta el detalle de la explicación a lo que el estudiante manifiesta.'),
  interactionPolicy:z.string().max(4000).default('Una pregunta orientadora por turno.'),
  outOfScope:z.string().max(4000).default(''),
  hintsPolicy:z.string().max(2000).default('Pistas graduales sin resolver la actividad.')
}).strict();

const InitialTutorConfig = SubjectTutorConfigSchema.parse({knowledgeMode:'HYBRID'});
export interface TutorPrincipal { tenantId:string; userId:string; role:string; }
type TutorProfile = {id:string;tenant_id:string;subject_id:string;name:string;status:string;is_default:boolean;current_version_number:number;profile_type?:string;audience_scope?:string;offering_id?:string|null;scope_resolution?:string;offering_scope_key?:string};
const stableJson=(value:any):string=>Array.isArray(value)?`[${value.map(stableJson).join(',')}]`:value&&typeof value==='object'?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`:JSON.stringify(value);

export class SubjectTutorService {
  constructor(private readonly pool:pg.Pool,private readonly runtime:TutorRuntime=createTutorRuntime(pool)){}

  async listSubjects(principal:TutorPrincipal,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      if(principal.role==='estudiante'){
        const result=await client.query(`SELECT s.id,s.name,s.code,s.tutor_config->>'knowledgeMode' AS "knowledgeMode",
            e.id AS "enrollmentId",e.status AS "enrollmentStatus",e.section_id AS "sectionId",cs.group_name AS "groupName",
            e.offering_id AS "offeringId",cs.period_id AS "periodId",ap.name AS "periodName",
            ap.lifecycle_status AS "periodStatus",so.status AS "offeringStatus",
            (e.status='ACTIVE' AND ((e.offering_id IS NULL AND COALESCE(ats.offering_mode,'LEGACY')<>'ACTIVE')
              OR (e.offering_id IS NOT NULL AND COALESCE(ats.offering_mode,'LEGACY')='ACTIVE'
                AND so.status='ACTIVE' AND ap.lifecycle_status='ACTIVE'))) AS "canInteract",
            (e.status='ACTIVE' AND ((e.offering_id IS NULL AND COALESCE(ats.offering_mode,'LEGACY')<>'ACTIVE')
              OR (e.offering_id IS NOT NULL AND so.status='ACTIVE' AND ap.lifecycle_status='ACTIVE'))) AS "isCurrent",
            history.conversation_id AS "conversationId",history.tutor_id AS "tutorId",
            (history.conversation_id IS NOT NULL) AS "hasHistory"
          FROM enrollments e
          JOIN subjects s ON s.tenant_id=e.tenant_id AND s.id=e.subject_id
          LEFT JOIN class_sections cs ON cs.tenant_id=e.tenant_id AND cs.id=e.section_id
            AND cs.subject_id=e.subject_id AND cs.offering_id IS NOT DISTINCT FROM e.offering_id
          LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
          LEFT JOIN subject_offerings so ON so.tenant_id=e.tenant_id AND so.subject_id=e.subject_id AND so.id=e.offering_id
          LEFT JOIN academic_tenant_settings ats ON ats.tenant_id=e.tenant_id
          LEFT JOIN LATERAL(SELECT c.id AS conversation_id,c.profile_id AS tutor_id
            FROM subject_tutor_conversations c WHERE c.tenant_id=e.tenant_id AND c.subject_id=e.subject_id
              AND c.user_id=e.student_id AND c.offering_id IS NOT DISTINCT FROM e.offering_id
              AND c.scope_resolution=e.scope_resolution AND c.is_current=TRUE ORDER BY c.updated_at DESC,c.id LIMIT 1) history ON TRUE
          WHERE e.tenant_id=$1 AND e.student_id=$2
            AND ((e.offering_id IS NULL AND $3::varchar IS NULL AND e.scope_resolution='LEGACY_TEMPLATE')
              OR (e.offering_id IS NOT NULL AND e.scope_resolution='RESOLVED' AND ($3::varchar IS NULL OR e.offering_id=$3)))
            AND (e.status='ACTIVE' OR history.conversation_id IS NOT NULL)
          ORDER BY (e.status='ACTIVE') DESC,ap.start_date DESC NULLS LAST,cs.group_name,e.id;`,
          [principal.tenantId,principal.userId,offeringId||null]);
        return {subjects:result.rows};
      }
      const result=await client.query(`SELECT DISTINCT s.id,s.name,s.code,s.tutor_config->>'knowledgeMode' AS "knowledgeMode",
          o.id AS "offeringId",o.period_id AS "periodId",o.status AS "offeringStatus"
        FROM subjects s
        LEFT JOIN subject_offerings o ON o.tenant_id=s.tenant_id AND o.subject_id=s.id AND o.id=$4
        WHERE s.tenant_id=$1 AND (
          ($3='estudiante' AND EXISTS(SELECT 1 FROM enrollments e WHERE e.tenant_id=s.tenant_id AND e.subject_id=s.id AND e.student_id=$2 AND e.status='ACTIVE'
            AND (($4::varchar IS NULL AND e.offering_id IS NULL AND e.scope_resolution='LEGACY_TEMPLATE') OR ($4::varchar IS NOT NULL AND e.offering_id=$4 AND e.scope_resolution='RESOLVED'))))
          OR ($3='docente' AND EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$2
            AND (($4::varchar IS NULL AND cs.offering_id IS NULL AND cs.scope_resolution='LEGACY_TEMPLATE') OR ($4::varchar IS NOT NULL AND cs.offering_id=$4 AND cs.scope_resolution='RESOLVED'))))
          OR ($3='admin' AND ($4::varchar IS NULL OR o.id IS NOT NULL))) ORDER BY s.name;`,[principal.tenantId,principal.userId,principal.role,offeringId||null]);
      return {subjects:result.rows};
    });
  }

  private async subject(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,write=false,offeringId?:string):Promise<any> {
    if(write&&!['admin','docente'].includes(principal.role)) throw new TutorRuntimeError('FORBIDDEN','No puedes configurar este tutor.',403);
    const res=await client.query(`SELECT s.* FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2 AND (
      ($4='admin' AND ($5::varchar IS NULL OR EXISTS(SELECT 1 FROM subject_offerings o WHERE o.tenant_id=s.tenant_id AND o.subject_id=s.id AND o.id=$5))) OR ($4='docente' AND EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=s.tenant_id AND cs.subject_id=s.id AND cs.teacher_id=$3
        AND ($5::varchar IS NULL OR (cs.offering_id=$5 AND cs.scope_resolution='RESOLVED'))))
      OR ($4='estudiante' AND EXISTS(SELECT 1 FROM enrollments e WHERE e.tenant_id=s.tenant_id AND e.subject_id=s.id AND e.student_id=$3 AND e.status='ACTIVE'
        AND (($5::varchar IS NULL AND e.offering_id IS NULL AND e.scope_resolution='LEGACY_TEMPLATE') OR ($5::varchar IS NOT NULL AND e.offering_id=$5 AND e.scope_resolution='RESOLVED')))));`,[principal.tenantId,subjectId,principal.userId,principal.role,offeringId||null]);
    if(!res.rows.length) throw new TutorRuntimeError('NOT_FOUND','Asignatura no encontrada.',404);
    return res.rows[0];
  }

  private async assertStudentOfferingAccess(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,offeringId?:string|null,requireOpen=false){
    if(principal.role!=='estudiante')return;
    const result=offeringId
      ?await client.query(`SELECT o.status AS "offeringStatus",s.offering_mode AS "offeringMode",e.status AS "enrollmentStatus"
          FROM subject_offerings o LEFT JOIN academic_tenant_settings s ON s.tenant_id=o.tenant_id
          JOIN enrollments e ON e.tenant_id=o.tenant_id AND e.subject_id=o.subject_id AND e.offering_id=o.id
            AND e.student_id=$4 AND e.scope_resolution='RESOLVED' AND ($5::boolean=FALSE OR e.status='ACTIVE')
          WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.id=$3 AND EXISTS(
            SELECT 1 FROM enrollments own WHERE own.tenant_id=o.tenant_id AND own.subject_id=o.subject_id AND own.offering_id=o.id
              AND own.student_id=$4 AND own.scope_resolution='RESOLVED' AND ($5::boolean=FALSE OR own.status='ACTIVE'))`,[principal.tenantId,subjectId,offeringId,principal.userId,requireOpen])
      :await client.query(`SELECT s.offering_mode AS "offeringMode",e.status AS "enrollmentStatus" FROM tenants t LEFT JOIN academic_tenant_settings s ON s.tenant_id=t.id
          JOIN enrollments e ON e.tenant_id=t.id AND e.subject_id=$2 AND e.student_id=$3 AND e.offering_id IS NULL
            AND e.scope_resolution='LEGACY_TEMPLATE' AND ($4::boolean=FALSE OR e.status='ACTIVE')
          WHERE t.id=$1 AND EXISTS(SELECT 1 FROM enrollments e WHERE e.tenant_id=t.id AND e.subject_id=$2
            AND e.student_id=$3 AND e.offering_id IS NULL AND e.scope_resolution='LEGACY_TEMPLATE'
            AND ($4::boolean=FALSE OR e.status='ACTIVE'))`,[principal.tenantId,subjectId,principal.userId,requireOpen]);
    const row=result.rows[0];
    if(!row||(offeringId&&requireOpen&&(row.offeringStatus!=='ACTIVE'||row.offeringMode!=='ACTIVE'))||(!offeringId&&requireOpen&&row.offeringMode==='ACTIVE'))
      throw new TutorRuntimeError('NOT_FOUND','Asignatura o tutor no encontrado.',404);
  }

  private async assertProfileScope(client:pg.PoolClient,principal:TutorPrincipal,profile:TutorProfile,write=false){
    const resolution=profile.scope_resolution||'LEGACY_TEMPLATE';
    if(resolution==='LEGACY_TEMPLATE'&&!profile.offering_id)return;
    if(resolution!=='RESOLVED'||!profile.offering_id)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor solicitado.',404);
    const result=await client.query(`SELECT o.status AS "offeringStatus",settings.offering_mode AS "offeringMode",
        EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=o.tenant_id AND cs.subject_id=o.subject_id
          AND cs.offering_id=o.id AND cs.scope_resolution='RESOLVED' AND cs.teacher_id=$4) AS "teacherAssigned"
      FROM subject_offerings o LEFT JOIN academic_tenant_settings settings ON settings.tenant_id=o.tenant_id
      WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.id=$3;`,[principal.tenantId,profile.subject_id,profile.offering_id,principal.userId]);
    if(!result.rows.length)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor solicitado.',404);
    const scope=result.rows[0];
    if(principal.role==='estudiante')return;
    if(principal.role==='docente'&&!scope.teacherAssigned)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor solicitado.',404);
    if(write&&(!['PREPARING','ACTIVE'].includes(scope.offeringStatus)||!['PREPARING','ACTIVE'].includes(scope.offeringMode)))
      throw new TutorRuntimeError('TUTOR_OFFERING_CLOSED','No se puede cambiar el tutor de una edición cerrada o no habilitada.',409);
  }

  private async profile(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,profileId?:string,forUpdate=false,offeringId?:string,write=false):Promise<TutorProfile>{
    const result=await client.query(`SELECT p.id,p.tenant_id,p.subject_id,p.name,p.status,p.is_default,p.current_version_number,p.profile_type,p.audience_scope,p.offering_id,p.scope_resolution,p.offering_scope_key
      FROM subject_tutor_profiles p WHERE p.tenant_id=$1 AND p.subject_id=$2 AND
        (($3::text IS NOT NULL AND p.id=$3 AND ($4::text IS NULL OR p.offering_id=$4)) OR
         ($3::text IS NULL AND (($4::text IS NULL AND p.offering_id IS NULL AND p.scope_resolution='LEGACY_TEMPLATE') OR
           ($4::text IS NOT NULL AND p.offering_id=$4 AND p.scope_resolution='RESOLVED'))))
      ORDER BY p.is_default DESC,p.id LIMIT 1 ${forUpdate?'FOR UPDATE':''};`,[principal.tenantId,subjectId,profileId||null,offeringId||null]);
    if(!result.rows.length) throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor de esta asignatura.',404);
    const profile=result.rows[0] as TutorProfile;
    await this.assertProfileScope(client,principal,profile,write);
    return profile;
  }

  private async versionConfig(client:pg.PoolClient,tenantId:string,subjectId:string,profileId:string,versionNumber:number){
    const result=await client.query(`SELECT config FROM subject_tutor_profile_versions
      WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND version_number=$4;`,[tenantId,subjectId,profileId,versionNumber]);
    if(!result.rows.length) throw new TutorRuntimeError('TUTOR_VERSION_NOT_FOUND','No se encontró la versión fijada del tutor.',409);
    return result.rows[0].config||{};
  }

  async listTutors(principal:TutorPrincipal,subjectId:string,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,false,offeringId);
      await this.assertStudentOfferingAccess(client,principal,subjectId,offeringId||null,true);
      const result=await client.query(`SELECT p.id,p.name,p.status,p.profile_type AS type,p.origin,p.audience_scope AS "audienceScope",p.is_default AS "isDefault",p.current_version_number AS "currentVersionNumber",
          d.revision AS "draftRevision",(d.profile_id IS NOT NULL) AS "hasDraft",
          EXISTS(SELECT 1 FROM subject_tutor_assignments a JOIN remediation_plans r
            ON r.tenant_id=a.tenant_id AND r.id=a.source_plan_id AND r.source_revision=a.source_revision AND r.student_id=a.student_id
            WHERE a.tenant_id=p.tenant_id AND a.profile_id=p.id AND a.student_id=$4 AND a.scope_snapshot ? 'groupBatchId'
            AND a.status IN ('ASSIGNED','IN_PROGRESS') AND r.status IN ('ACTIVE','AWAITING_APPROVAL')) AS "assignedPractice"
        FROM subject_tutor_profiles p LEFT JOIN subject_tutor_profile_drafts d
          ON d.tenant_id=p.tenant_id AND d.subject_id=p.subject_id AND d.profile_id=p.id
        WHERE p.tenant_id=$1 AND p.subject_id=$2 AND
        (($5::text IS NULL AND p.offering_id IS NULL AND p.scope_resolution='LEGACY_TEMPLATE') OR
         ($5::text IS NOT NULL AND p.offering_id=$5 AND p.scope_resolution='RESOLVED')) AND ($3<>'estudiante' OR (p.status='ACTIVE' AND (
          (p.profile_type='SUBJECT' AND p.audience_scope='ALL_SUBJECT') OR
          EXISTS(SELECT 1 FROM subject_tutor_assignments a WHERE a.tenant_id=p.tenant_id AND a.subject_id=p.subject_id AND a.profile_id=p.id AND a.student_id=$4
            AND a.offering_scope_key=p.offering_scope_key AND a.status IN ('ASSIGNED','IN_PROGRESS')))))
        ORDER BY p.is_default DESC,p.name,p.id;`,[principal.tenantId,subjectId,principal.role,principal.userId,offeringId||null]);
      return {subjectId,tutors:result.rows};
    });
  }

  async listSources(principal:TutorPrincipal,subjectId:string){
    return new CourseKnowledgeService(this.pool).listSources(principal,subjectId);
  }

  async createTutor(principal:TutorPrincipal,subjectId:string,input:unknown){
    const data=z.object({name:z.string().trim().min(1).max(120),audienceScope:z.enum(['ALL_SUBJECT','SELECTED_STUDENTS']).default('ALL_SUBJECT'),offeringId:z.string().trim().min(1).max(64).optional()}).strict().parse(input);
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true,data.offeringId);
      if(data.offeringId)await this.assertOfferingWriteAllowed(client,principal,subjectId,data.offeringId);
      const id=`stp_${crypto.randomUUID()}`,now=Date.now();
      await client.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,'DRAFT',FALSE,1,$5,$6,$6,'SUBJECT','TEACHER',$7,$8,$9);`,[id,principal.tenantId,subjectId,data.name,principal.userId,now,data.audienceScope,data.offeringId||null,data.offeringId?'RESOLVED':'LEGACY_TEMPLATE']);
      await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
        VALUES($1,$2,$3,1,$4::jsonb,$5,$6);`,[principal.tenantId,subjectId,id,JSON.stringify(InitialTutorConfig),principal.userId,now]);
      return {subjectId,offeringId:data.offeringId||null,profile:{id,name:data.name,status:'DRAFT',type:'SUBJECT',audienceScope:data.audienceScope,isDefault:false,currentVersionNumber:1},config:InitialTutorConfig};
    });
  }

  /** Creates the scoped default as a draft inside the rollover/preparation transaction. */
  async prepareDefaultForOfferingInTransaction(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,offeringId:string){
    if(!['admin','docente'].includes(principal.role))throw new TutorRuntimeError('FORBIDDEN','No puedes preparar el tutor de esta edición.',403);
    await this.subject(client,principal,subjectId,true,offeringId);
    const offeringResult=await client.query(`SELECT o.status AS "offeringStatus",settings.offering_mode AS "offeringMode"
      FROM subject_offerings o JOIN academic_tenant_settings settings ON settings.tenant_id=o.tenant_id
      WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.id=$3 FOR UPDATE OF o;`,[principal.tenantId,subjectId,offeringId]);
    if(!offeringResult.rows.length)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró la edición solicitada.',404);
    if(offeringResult.rows[0].offeringStatus!=='PREPARING'||offeringResult.rows[0].offeringMode!=='PREPARING')
      throw new TutorRuntimeError('TUTOR_OFFERING_NOT_PREPARING','La edición debe estar en preparación para crear su tutor predeterminado.',409);
    const existing=await client.query(`SELECT id,name,status,is_default,current_version_number AS "currentVersionNumber",profile_type AS type,origin,audience_scope AS "audienceScope"
      FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND scope_resolution='RESOLVED' AND is_default FOR UPDATE;`,[principal.tenantId,subjectId,offeringId]);
    if(existing.rows.length)return {subjectId,offeringId,profile:existing.rows[0],created:false};
    const template=await client.query(`SELECT p.id,p.name,p.profile_type,p.origin,p.audience_scope,p.current_version_number,v.config
      FROM subject_tutor_profiles p JOIN subject_tutor_profile_versions v ON v.tenant_id=p.tenant_id AND v.subject_id=p.subject_id
        AND v.profile_id=p.id AND v.version_number=p.current_version_number
      WHERE p.tenant_id=$1 AND p.subject_id=$2 AND p.offering_id IS NULL AND p.scope_resolution='LEGACY_TEMPLATE' AND p.is_default
      FOR SHARE OF p;`,[principal.tenantId,subjectId]);
    if(!template.rows.length)throw new TutorRuntimeError('TUTOR_TEMPLATE_NOT_FOUND','No se encontró la plantilla legacy del tutor.',409);
    const base=template.rows[0],config=SubjectTutorConfigSchema.parse({...base.config,knowledgeSourceIds:[]});
    const id=`stp_${crypto.randomUUID()}`,now=Date.now(),configJson=JSON.stringify(config);
    await client.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,offering_id,scope_resolution)
      VALUES($1,$2,$3,$4,'DRAFT',TRUE,1,$5,$6,$6,$7,$8,$9,$10,'RESOLVED');`,[id,principal.tenantId,subjectId,base.name,principal.userId,now,base.profile_type,base.origin,base.audience_scope,offeringId]);
    await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
      VALUES($1,$2,$3,1,$4::jsonb,$5,$6);`,[principal.tenantId,subjectId,id,configJson,principal.userId,now]);
    await client.query(`INSERT INTO subject_tutor_profile_drafts(tenant_id,subject_id,profile_id,revision,base_version_number,config,metadata,created_by,updated_by,created_at,updated_at)
      VALUES($1,$2,$3,1,1,$4::jsonb,$5::jsonb,$6,$6,$7,$7);`,[principal.tenantId,subjectId,id,configJson,JSON.stringify({sourceTemplateProfileId:base.id,sourceTemplateVersionNumber:Number(base.current_version_number),sourceIdsPendingOfferingBinding:true}),principal.userId,now]);
    return {subjectId,offeringId,profile:{id,name:base.name,status:'DRAFT',is_default:true,currentVersionNumber:1,type:base.profile_type,origin:base.origin,audienceScope:base.audience_scope},draft:{revision:1,baseVersionNumber:1,config},created:true};
  }

  private async assertOfferingWriteAllowed(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,offeringId:string){
    const result=await client.query(`SELECT o.status AS "offeringStatus",settings.offering_mode AS "offeringMode",
        EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=o.tenant_id AND cs.subject_id=o.subject_id AND cs.offering_id=o.id
          AND cs.scope_resolution='RESOLVED' AND cs.teacher_id=$4) AS "teacherAssigned"
      FROM subject_offerings o JOIN academic_tenant_settings settings ON settings.tenant_id=o.tenant_id
      WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.id=$3;`,[principal.tenantId,subjectId,offeringId,principal.userId]);
    if(!result.rows.length)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró la edición solicitada.',404);
    if(principal.role==='docente'&&!result.rows[0].teacherAssigned)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró la edición solicitada.',404);
    if(!['PREPARING','ACTIVE'].includes(result.rows[0].offeringStatus)||!['PREPARING','ACTIVE'].includes(result.rows[0].offeringMode))
      throw new TutorRuntimeError('TUTOR_OFFERING_CLOSED','No se puede crear un tutor en una edición cerrada o no habilitada.',409);
  }

  async getConfig(principal:TutorPrincipal,subjectId:string,tutorId?:string,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true,offeringId);
      const profile=await this.profile(client,principal,subjectId,tutorId,false,offeringId);
      const config=await this.versionConfig(client,principal.tenantId,subjectId,profile.id,profile.current_version_number);
      const sources=await client.query(`SELECT s.id,s.title,s.type,s.reference,s.verified,s.source_status AS "sourceStatus",
          s.tutor_profile_id AS "legacyTutorId",s.owner_draft_id AS "legacyDraftId",
          NOT EXISTS(SELECT 1 FROM knowledge_source_bindings private_use WHERE private_use.tenant_id=s.tenant_id AND private_use.subject_id=s.subject_id
            AND private_use.source_id=s.id AND private_use.binding_type='REFERENCE' AND private_use.use_purpose='PRIVATE_REFERENCE') AS "tutorSelectable",
          count(c.id)::int AS chunk_count
        FROM knowledge_sources s LEFT JOIN knowledge_chunks c ON c.tenant_id=s.tenant_id AND c.source_id=s.id
        WHERE s.tenant_id=$1 AND s.subject_id=$2 AND ($3::varchar IS NULL OR EXISTS(SELECT 1 FROM knowledge_source_bindings scoped
          WHERE scoped.tenant_id=s.tenant_id AND scoped.subject_id=s.subject_id AND scoped.source_id=s.id AND scoped.offering_id=$3
            AND scoped.binding_type='REFERENCE' AND scoped.binding_status='ACTIVE' AND scoped.pinned_content_hash=s.content_hash
            AND (scoped.draft_id IS NULL AND (scoped.tutor_profile_id IS NULL OR scoped.tutor_profile_id=$4))))
        GROUP BY s.id ORDER BY s.source_status,s.title,s.id;`,[principal.tenantId,subjectId,profile.offering_id||null,profile.id]);
      return {subjectId,offeringId:profile.offering_id||null,profile:{id:profile.id,name:profile.name,status:profile.status,isDefault:profile.is_default,currentVersionNumber:profile.current_version_number},config,sources:sources.rows};
    });
  }

  async getDraft(principal:TutorPrincipal,subjectId:string,tutorId:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true);
      const profile=await this.profile(client,principal,subjectId,tutorId);
      const draft=await client.query(`SELECT revision,base_version_number AS "baseVersionNumber",config,metadata,created_at AS "createdAt",updated_at AS "updatedAt"
        FROM subject_tutor_profile_drafts WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3;`,[principal.tenantId,subjectId,profile.id]);
      if(draft.rows.length)return {subjectId,profile:{id:profile.id,name:profile.name,status:profile.status,isDefault:profile.is_default,currentVersionNumber:profile.current_version_number},exists:true,draft:draft.rows[0]};
      const config=await this.versionConfig(client,principal.tenantId,subjectId,profile.id,profile.current_version_number);
      return {subjectId,profile:{id:profile.id,name:profile.name,status:profile.status,isDefault:profile.is_default,currentVersionNumber:profile.current_version_number},exists:false,draft:{revision:0,baseVersionNumber:profile.current_version_number,config,metadata:{},createdAt:null,updatedAt:null}};
    });
  }

  private async authorizedTutorSources(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,ids:string[],offeringId?:string|null,tutorProfileId?:string){
    if(!ids.length)return [];
    const found=await client.query<{id:string,title:string}>(`SELECT s.id,s.title FROM knowledge_sources s WHERE s.tenant_id=$1 AND s.subject_id=$2
        AND s.verified=TRUE AND s.source_status='ACTIVE' AND s.id=ANY($3)
          AND NOT EXISTS(SELECT 1 FROM knowledge_source_bindings b WHERE b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id
            AND b.source_id=s.id AND b.binding_type='REFERENCE' AND b.use_purpose='PRIVATE_REFERENCE')
          AND ($4::varchar IS NULL OR EXISTS(SELECT 1 FROM knowledge_source_bindings scoped WHERE scoped.tenant_id=s.tenant_id AND scoped.subject_id=s.subject_id
            AND scoped.source_id=s.id AND scoped.offering_id=$4 AND scoped.binding_type='REFERENCE' AND scoped.binding_status='ACTIVE'
            AND scoped.pinned_content_hash=s.content_hash AND (scoped.tutor_profile_id=$5 OR (scoped.tutor_profile_id IS NULL AND scoped.draft_id IS NULL))))
        ORDER BY s.title`,
        [principal.tenantId,subjectId,ids,offeringId||null,tutorProfileId||null]);
    return found.rows;
  }

  private async assertConfigSources(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,config:any,offeringId?:string|null,tutorProfileId?:string){
    const ids=[...new Set<string>(config.knowledgeSourceIds||[])];
    const found=await this.authorizedTutorSources(client,principal,subjectId,ids,offeringId,tutorProfileId);
    if(found.length!==ids.length) throw new TutorRuntimeError('SOURCE_NOT_AUTHORIZED','Selecciona únicamente fuentes verificadas y activas del repositorio de esta asignatura.',400);
    return ids;
  }

  async saveDraft(principal:TutorPrincipal,subjectId:string,tutorId:string,input:unknown,expectedRevision:number,expectedBaseVersionNumber:number){
    const config=SubjectTutorConfigSchema.parse(input);
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true);
      const profile=await this.profile(client,principal,subjectId,tutorId,true,undefined,true);
      if(profile.status==='ARCHIVED') throw new TutorRuntimeError('TUTOR_ARCHIVED','No se puede editar un tutor archivado.',409);
      if(Number(profile.current_version_number)!==expectedBaseVersionNumber)throw new TutorRuntimeError('TUTOR_DRAFT_BASE_CONFLICT','La versión activa cambió desde que abriste este borrador. Recarga antes de guardar para no sobrescribir cambios.',409);
      const existing=await client.query(`SELECT revision,base_version_number AS "baseVersionNumber",config FROM subject_tutor_profile_drafts
        WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 FOR UPDATE;`,[principal.tenantId,subjectId,profile.id]);
      const current=existing.rows[0],currentRevision=Number(current?.revision||0);
      if(currentRevision!==expectedRevision)throw new TutorRuntimeError('TUTOR_DRAFT_REVISION_CONFLICT','El borrador del tutor cambió en otra pestaña. Conservé tu edición local; recarga el borrador vigente y vuelve a aplicar tus cambios.',409);
      const ids=await this.assertConfigSources(client,principal,subjectId,config,profile.offering_id,profile.id);
      const normalized={...config,knowledgeSourceIds:ids};
      if(current&&Number(current.baseVersionNumber)===expectedBaseVersionNumber&&stableJson(current.config)===stableJson(normalized))return {subjectId,profile:{id:profile.id,name:profile.name,status:profile.status,isDefault:profile.is_default,currentVersionNumber:profile.current_version_number},draft:{revision:currentRevision,baseVersionNumber:expectedBaseVersionNumber,config:normalized},unchanged:true};
      const now=Date.now(),revision=currentRevision+1;
      await client.query(`INSERT INTO subject_tutor_profile_drafts(tenant_id,subject_id,profile_id,revision,base_version_number,config,metadata,created_by,updated_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,'{}'::jsonb,$7,$7,$8,$8)
        ON CONFLICT(tenant_id,subject_id,profile_id) DO UPDATE SET revision=EXCLUDED.revision,base_version_number=EXCLUDED.base_version_number,
          config=EXCLUDED.config,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at;`,[principal.tenantId,subjectId,profile.id,revision,expectedBaseVersionNumber,JSON.stringify(normalized),principal.userId,now]);
      await this.syncTutorSourceBindings(client,principal,subjectId,profile.id,ids,profile.offering_id);
      return {subjectId,profile:{id:profile.id,name:profile.name,status:profile.status,isDefault:profile.is_default,currentVersionNumber:profile.current_version_number},draft:{revision,baseVersionNumber:expectedBaseVersionNumber,config:normalized,createdAt:current?undefined:now,updatedAt:now},unchanged:false};
    });
  }

  private async syncTutorSourceBindings(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,profileId:string,sourceIds:string[],offeringId?:string|null){
    const ids=[...new Set(sourceIds)].sort();
    await client.query(`DELETE FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2 AND tutor_profile_id=$3
      AND binding_type='REFERENCE' AND ($4::varchar[] IS NULL OR NOT(source_id=ANY($4::varchar[])))`,
      [principal.tenantId,subjectId,profileId,ids.length?ids:null]);
    for(const sourceId of ids){
      if(offeringId){
        await bindKnowledgeSourceToOffering(client,{tenantId:principal.tenantId,subjectId,sourceId,offeringId,tutorProfileId:profileId,purpose:'COURSE_CONTENT',actorId:principal.userId});
        await bindKnowledgeSourceToOffering(client,{tenantId:principal.tenantId,subjectId,sourceId,offeringId,purpose:'COURSE_CONTENT',actorId:principal.userId});
      }else{
        const id=`ksb_tutorref_${crypto.createHash('sha256').update(`${profileId}:${sourceId}`).digest('hex').slice(0,32)}`;
        await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,tutor_profile_id,binding_type,use_purpose,created_by,created_at)
          VALUES($1,$2,$3,$4,$5,'REFERENCE','COURSE_CONTENT',$6,$7) ON CONFLICT DO NOTHING`,
          [id,principal.tenantId,subjectId,sourceId,profileId,principal.userId,Date.now()]);
      }
    }
  }

  async readiness(principal:TutorPrincipal,subjectId:string,tutorId:string){
    const state=await this.getDraft(principal,subjectId,tutorId),config=SubjectTutorConfigSchema.parse(state.draft.config),blockers:string[]=[],warnings:string[]=[];
    if(config.knowledgeMode==='STRICT_DOCS'&&!config.knowledgeSourceIds.length)blockers.push('Agrega y selecciona una fuente verificada.');
    if(!config.objective.trim())warnings.push('Define el objetivo de acompañamiento para orientar mejor al tutor.');
    return {subjectId,tutorId,revision:state.draft.revision,baseVersionNumber:state.draft.baseVersionNumber,ready:state.draft.revision>0&&blockers.length===0,blockers,warnings,requiresSave:state.draft.revision===0};
  }

  async activateDraft(principal:TutorPrincipal,subjectId:string,tutorId:string,expectedRevision:number,requestId:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true);
      const profile=await this.profile(client,principal,subjectId,tutorId,true,undefined,true);
      const payloadHash=crypto.createHash('sha256').update(stableJson({subjectId,tutorId:profile.id,expectedRevision})).digest('hex');
      const claim=await client.query(`INSERT INTO subject_tutor_profile_operations(tenant_id,user_id,request_id,subject_id,profile_id,payload_sha256,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,user_id,request_id) DO NOTHING RETURNING request_id;`,[principal.tenantId,principal.userId,requestId,subjectId,profile.id,payloadHash,Date.now()]);
      if(!claim.rows.length){
        const prior=await client.query(`SELECT payload_sha256,result_json FROM subject_tutor_profile_operations WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3;`,[principal.tenantId,principal.userId,requestId]);
        if(prior.rows[0]?.payload_sha256!==payloadHash)throw new TutorRuntimeError('TUTOR_OPERATION_IDEMPOTENCY_CONFLICT','Este identificador de operación ya se utilizó con otra activación.',409);
        if(prior.rows[0]?.result_json)return {...prior.rows[0].result_json,replayed:true};
        throw new TutorRuntimeError('TUTOR_ACTIVATION_IN_PROGRESS','La activación ya se está procesando. Consulta su estado antes de repetirla.',409);
      }
      if(profile.status==='ARCHIVED')throw new TutorRuntimeError('TUTOR_ARCHIVED','No se puede activar un tutor archivado.',409);
      const draftResult=await client.query(`SELECT revision,base_version_number AS "baseVersionNumber",config FROM subject_tutor_profile_drafts
        WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 FOR UPDATE;`,[principal.tenantId,subjectId,profile.id]);
      if(!draftResult.rows.length)throw new TutorRuntimeError('TUTOR_DRAFT_NOT_FOUND','Guarda primero la configuración como borrador.',409);
      const draft=draftResult.rows[0];
      if(Number(draft.revision)!==expectedRevision)throw new TutorRuntimeError('TUTOR_DRAFT_REVISION_CONFLICT','El borrador cambió; recárgalo antes de activar.',409);
      if(Number(draft.baseVersionNumber)!==Number(profile.current_version_number))throw new TutorRuntimeError('TUTOR_DRAFT_BASE_CONFLICT','La versión activa cambió; revisa y guarda el borrador de nuevo antes de activar.',409);
      const config=SubjectTutorConfigSchema.parse(draft.config);
      const sourceIds=await this.assertConfigSources(client,principal,subjectId,config,profile.offering_id,profile.id);
      if(config.knowledgeMode==='STRICT_DOCS'&&!sourceIds.length)throw new TutorRuntimeError('TUTOR_NOT_READY','Agrega y selecciona al menos una fuente verificada para activar un tutor de fuentes exclusivas.',422);
      const duplicate=await client.query(`SELECT version_number AS "versionNumber" FROM subject_tutor_profile_versions
        WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND config=$4::jsonb ORDER BY version_number DESC LIMIT 1;`,[principal.tenantId,subjectId,profile.id,JSON.stringify(config)]);
      let versionNumber:number;
      if(duplicate.rows.length&&profile.status==='ACTIVE')versionNumber=Number(duplicate.rows[0].versionNumber);
      else{
        const next=await client.query(`SELECT COALESCE(MAX(version_number),0)+1 AS value FROM subject_tutor_profile_versions WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3;`,[principal.tenantId,subjectId,profile.id]);
        versionNumber=Number(next.rows[0].value);
        await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
          VALUES($1,$2,$3,$4,$5::jsonb,$6,$7);`,[principal.tenantId,subjectId,profile.id,versionNumber,JSON.stringify(config),principal.userId,Date.now()]);
      }
      await client.query(`UPDATE subject_tutor_profiles SET current_version_number=$4,status='ACTIVE',updated_at=$5 WHERE tenant_id=$1 AND subject_id=$2 AND id=$3;`,[principal.tenantId,subjectId,profile.id,versionNumber,Date.now()]);
      if(profile.is_default&&!profile.offering_id)await client.query('UPDATE subjects SET tutor_config=$3::jsonb WHERE tenant_id=$1 AND id=$2;',[principal.tenantId,subjectId,JSON.stringify(config)]);
      await client.query(`DELETE FROM subject_tutor_profile_drafts WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND revision=$4;`,[principal.tenantId,subjectId,profile.id,expectedRevision]);
      const response={subjectId,requestId,profile:{id:profile.id,name:profile.name,status:'ACTIVE',isDefault:profile.is_default,currentVersionNumber:versionNumber},config,activated:true};
      await client.query(`UPDATE subject_tutor_profile_operations SET result_json=$4::jsonb WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3;`,[principal.tenantId,principal.userId,requestId,JSON.stringify(response)]);
      return response;
    });
  }

  async discardDraft(principal:TutorPrincipal,subjectId:string,tutorId:string,expectedRevision:number){
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true);const profile=await this.profile(client,principal,subjectId,tutorId,true,undefined,true);
      const result=await client.query(`DELETE FROM subject_tutor_profile_drafts WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND revision=$4 RETURNING profile_id;`,[principal.tenantId,subjectId,profile.id,expectedRevision]);
      if(!result.rows.length)throw new TutorRuntimeError('TUTOR_DRAFT_REVISION_CONFLICT','El borrador cambió o ya fue descartado; no se eliminó ningún cambio nuevo.',409);
      return {subjectId,tutorId:profile.id,discarded:true};
    });
  }

  /** Opens a teacher-only sandbox pinned to the exact saved draft revision (or active config when no draft exists). */
  async createPreview(principal:TutorPrincipal,subjectId:string,tutorId:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      const subject=await this.subject(client,principal,subjectId,true);
      const profile=await this.profile(client,principal,subjectId,tutorId,true,undefined,true);
      if(profile.status==='ARCHIVED')throw new TutorRuntimeError('TUTOR_ARCHIVED','No se puede probar un tutor archivado.',409);
      const draft=await client.query(`SELECT revision,config FROM subject_tutor_profile_drafts
        WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3;`,[principal.tenantId,subjectId,profile.id]);
      const draftRevision=draft.rows.length?Number(draft.rows[0].revision):0;
      const config=SubjectTutorConfigSchema.parse(draft.rows[0]?.config||await this.versionConfig(client,principal.tenantId,subjectId,profile.id,profile.current_version_number));
      await this.assertConfigSources(client,principal,subjectId,config,profile.offering_id,profile.id);
      const id=`stpv_${crypto.randomUUID()}`,now=Date.now(),expiresAt=now+2*60*60*1000;
      await client.query(`INSERT INTO subject_tutor_previews(tenant_id,id,subject_id,profile_id,teacher_id,draft_revision,config_snapshot,expires_at,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$9);`,[principal.tenantId,id,subjectId,profile.id,principal.userId,draftRevision,JSON.stringify(config),expiresAt,now]);
      return {success:true,subjectId,tutorId:profile.id,tutorName:profile.name,previewId:id,draftRevision,expiresAt,config};
    });
  }

  async getPreview(principal:TutorPrincipal,subjectId:string,tutorId:string,previewId:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true);
      const preview=await client.query(`SELECT p.id,p.profile_id AS "tutorId",p.draft_revision AS "draftRevision",p.expires_at AS "expiresAt",
          p.created_at AS "createdAt",t.name AS "tutorName"
        FROM subject_tutor_previews p JOIN subject_tutor_profiles t ON t.tenant_id=p.tenant_id AND t.subject_id=p.subject_id AND t.id=p.profile_id
        WHERE p.tenant_id=$1 AND p.subject_id=$2 AND p.profile_id=$3 AND p.id=$4 AND p.teacher_id=$5;`,
        [principal.tenantId,subjectId,tutorId,previewId,principal.userId]);
      if(!preview.rows.length)throw new TutorRuntimeError('TUTOR_PREVIEW_NOT_FOUND','No se encontró una prueba propia de este borrador.',404);
      if(Number(preview.rows[0].expiresAt)<=Date.now())throw new TutorRuntimeError('TUTOR_PREVIEW_EXPIRED','Esta prueba venció. Abre una nueva para continuar.',410);
      const [messages,turns]=await Promise.all([
        client.query(`SELECT role,content,request_id AS "requestId",created_at AS "createdAt" FROM subject_tutor_preview_messages
          WHERE tenant_id=$1 AND preview_id=$2 ORDER BY sequence_number;`,[principal.tenantId,previewId]),
        client.query(`SELECT request_id AS "requestId",status,updated_at AS "updatedAt" FROM subject_tutor_preview_turns
          WHERE tenant_id=$1 AND preview_id=$2 ORDER BY created_at;`,[principal.tenantId,previewId])
      ]);
      return {success:true,preview:preview.rows[0],messages:messages.rows,turns:turns.rows};
    });
  }

  async previewTurn(principal:TutorPrincipal,subjectId:string,tutorId:string,previewId:string,input:{requestId:string;studentMessage:string}){
    const studentMessage=input.studentMessage.trim();
    if(!studentMessage||studentMessage.length>4000)throw new TutorRuntimeError('TUTOR_PREVIEW_MESSAGE_INVALID','Escribe un mensaje de hasta 4.000 caracteres para probar el tutor.',400);
    const requestId=input.requestId.trim(),payloadSha256=crypto.createHash('sha256').update(stableJson({studentMessage})).digest('hex');
    const prepared=await withTenant(this.pool,principal.tenantId,async client=>{
      await this.subject(client,principal,subjectId,true);
      const found=await client.query(`SELECT p.id,p.config_snapshot,p.expires_at,t.offering_id,s.name AS subject_name,t.name AS tutor_name
        FROM subject_tutor_previews p JOIN subjects s ON s.tenant_id=p.tenant_id AND s.id=p.subject_id
        JOIN subject_tutor_profiles t ON t.tenant_id=p.tenant_id AND t.subject_id=p.subject_id AND t.id=p.profile_id
        WHERE p.tenant_id=$1 AND p.subject_id=$2 AND p.profile_id=$3 AND p.id=$4 AND p.teacher_id=$5 FOR UPDATE OF p;`,
        [principal.tenantId,subjectId,tutorId,previewId,principal.userId]);
      if(!found.rows.length)throw new TutorRuntimeError('TUTOR_PREVIEW_NOT_FOUND','No se encontró una prueba propia de este borrador.',404);
      const preview=found.rows[0],now=Date.now();
      if(Number(preview.expires_at)<=now)throw new TutorRuntimeError('TUTOR_PREVIEW_EXPIRED','Esta prueba venció. Abre una nueva para continuar.',410);
      const inflight=await client.query(`SELECT request_id,status FROM subject_tutor_preview_turns
        WHERE tenant_id=$1 AND preview_id=$2 AND status IN ('PENDING','UNKNOWN') ORDER BY created_at LIMIT 1;`,[principal.tenantId,previewId]);
      if(inflight.rows.length&&inflight.rows[0].request_id!==requestId)
        throw new TutorRuntimeError(inflight.rows[0].status==='UNKNOWN'?'TUTOR_PREVIEW_RESULT_UNKNOWN':'TUTOR_PREVIEW_TURN_IN_PROGRESS',
          inflight.rows[0].status==='UNKNOWN'?'Hay un turno anterior sin resultado confirmado. Recupera ese estado antes de continuar.':'El tutor sigue procesando el turno anterior. Espera o recupera su estado antes de enviar otro.',409);
      const inserted=await client.query(`INSERT INTO subject_tutor_preview_turns(tenant_id,preview_id,request_id,payload_sha256,status,created_at,updated_at)
        VALUES($1,$2,$3,$4,'PENDING',$5,$5) ON CONFLICT(tenant_id,preview_id,request_id) DO NOTHING RETURNING request_id;`,
        [principal.tenantId,previewId,requestId,payloadSha256,now]);
      if(!inserted.rows.length){
        const prior=await client.query(`SELECT payload_sha256,status,response_json FROM subject_tutor_preview_turns
          WHERE tenant_id=$1 AND preview_id=$2 AND request_id=$3;`,[principal.tenantId,previewId,requestId]);
        if(prior.rows[0]?.payload_sha256!==payloadSha256)throw new TutorRuntimeError('TUTOR_PREVIEW_IDEMPOTENCY_CONFLICT','Este identificador de envío ya está asociado a otro mensaje.',409);
        if(prior.rows[0]?.status==='COMPLETED'&&prior.rows[0].response_json)return {replay:{...prior.rows[0].response_json,replayed:true}};
        throw new TutorRuntimeError(prior.rows[0]?.status==='UNKNOWN'?'TUTOR_PREVIEW_RESULT_UNKNOWN':'TUTOR_PREVIEW_TURN_IN_PROGRESS',
          prior.rows[0]?.status==='UNKNOWN'?'La respuesta pudo llegar al proveedor, pero no se confirmó. Consulta la prueba antes de enviar otra vez.':'Daniela sigue procesando este mensaje. Consulta la prueba sin volver a enviarlo.',409);
      }
      const history=await client.query(`SELECT role,content FROM subject_tutor_preview_messages WHERE tenant_id=$1 AND preview_id=$2
        ORDER BY sequence_number DESC LIMIT 6;`,[principal.tenantId,previewId]);
      const seq=await client.query(`SELECT COALESCE(MAX(sequence_number),0)+1 AS value FROM subject_tutor_preview_messages WHERE tenant_id=$1 AND preview_id=$2;`,[principal.tenantId,previewId]);
      await client.query(`INSERT INTO subject_tutor_preview_messages(tenant_id,id,preview_id,sequence_number,role,content,request_id,created_at)
        VALUES($1,$2,$3,$4,'student',$5,$6,$7);`,[principal.tenantId,`stpm_${crypto.randomUUID()}`,previewId,Number(seq.rows[0].value),studentMessage,requestId,now]);
      return {preview,history:history.rows.reverse(),sequenceNumber:Number(seq.rows[0].value)};
    });
    if(prepared.replay)return prepared.replay;
    try{
      const config=SubjectTutorConfigSchema.parse(prepared.preview.config_snapshot);
      const result=await this.runtime.respondFormative({tenantId:principal.tenantId,userId:principal.userId,subjectId,title:prepared.preview.subject_name,
        config,studentMessage,history:prepared.history,retrievalSessionId:previewId,offeringId:prepared.preview.offering_id||undefined,tutorProfileId:tutorId,
        usageContext:{workflowType:'TUTOR_PREVIEW',workflowId:previewId,stage:'RESPONSE'}});
      return await withTenant(this.pool,principal.tenantId,async client=>{
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2));',[principal.tenantId,previewId]);
        const next=await client.query(`SELECT COALESCE(MAX(sequence_number),0)+1 AS value FROM subject_tutor_preview_messages WHERE tenant_id=$1 AND preview_id=$2;`,[principal.tenantId,previewId]);
        const now=Date.now(),response={success:true,previewId,requestId,tutorId,tutorName:prepared.preview.tutor_name,reply:result.reply,
          interventionType:result.action,referencedSources:result.referencedSources,sourceIds:result.sourceIds,generatedBy:result.generatedBy,knowledgeMode:config.knowledgeMode};
        await client.query(`INSERT INTO subject_tutor_preview_messages(tenant_id,id,preview_id,sequence_number,role,content,request_id,created_at)
          VALUES($1,$2,$3,$4,'assistant',$5,$6,$7);`,[principal.tenantId,`stpm_${crypto.randomUUID()}`,previewId,Number(next.rows[0].value),result.reply,requestId,now]);
        await client.query(`UPDATE subject_tutor_preview_turns SET status='COMPLETED',response_json=$4::jsonb,updated_at=$5
          WHERE tenant_id=$1 AND preview_id=$2 AND request_id=$3 AND status='PENDING';`,[principal.tenantId,previewId,requestId,JSON.stringify(response),now]);
        await client.query('UPDATE subject_tutor_previews SET updated_at=$3 WHERE tenant_id=$1 AND id=$2;',[principal.tenantId,previewId,now]);
        return response;
      });
    }catch(error){
      try{await withTenant(this.pool,principal.tenantId,client=>client.query(`UPDATE subject_tutor_preview_turns SET status='UNKNOWN',updated_at=$4
        WHERE tenant_id=$1 AND preview_id=$2 AND request_id=$3 AND status='PENDING';`,[principal.tenantId,previewId,requestId,Date.now()]).then(()=>undefined))}catch{}
      throw error;
    }
  }

  // Compatibility endpoint: legacy clients may still PUT /config, but it now saves an editable draft only.
  async saveConfig(principal:TutorPrincipal,subjectId:string,input:unknown,tutorId?:string){
    const state=await this.getDraft(principal,subjectId,tutorId||'');
    return this.saveDraft(principal,subjectId,tutorId||state.profile.id,input,Number(state.draft.revision),Number(state.draft.baseVersionNumber));
  }

  async addSource(principal:TutorPrincipal,subjectId:string,input:unknown,tutorId?:string){
    const source=await new CourseKnowledgeService(this.pool).addTextSource(principal,subjectId,input,tutorId);
    return {...source,...(tutorId?{tutorId}:{}),chunk_count:source.chunkCount};
  }

  async setSourceStatus(principal:TutorPrincipal,subjectId:string,sourceId:string,status:'ACTIVE'|'ARCHIVED'){
    return new CourseKnowledgeService(this.pool).setSourceStatus(principal,subjectId,sourceId,status);
  }

  private async createConversation(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,profile:TutorProfile){
    if(profile.status!=='ACTIVE') throw new TutorRuntimeError('TUTOR_NOT_CONFIGURED','Este tutor aún no está publicado para estudiantes.',409);
    const assignment=(await client.query(`SELECT a.id,a.source_plan_id,a.source_revision,a.status,r.status AS "planStatus",r.source_revision AS "currentPlanRevision",r.gaps
      FROM subject_tutor_assignments a LEFT JOIN remediation_plans r ON r.tenant_id=a.tenant_id AND r.id=a.source_plan_id AND r.student_id=a.student_id
      WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.profile_id=$3 AND a.student_id=$4 AND a.offering_scope_key=$5 AND a.status IN ('ASSIGNED','IN_PROGRESS')
      ORDER BY a.assigned_at DESC LIMIT 1 FOR UPDATE OF a`,[principal.tenantId,subjectId,profile.id,principal.userId,profile.offering_scope_key])).rows[0];
    if((profile.profile_type==='REINFORCEMENT'||profile.audience_scope==='SELECTED_STUDENTS')&&!assignment)
      throw new TutorRuntimeError('TUTOR_ASSIGNMENT_REQUIRED','Este tutor requiere una asignación activa para tu cuenta.',403);
    if(assignment?.source_plan_id&&(!['ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL'].includes(assignment.planStatus)||Number(assignment.source_revision)!==Number(assignment.currentPlanRevision)||!assignment.gaps?.length))
      throw new TutorRuntimeError('TUTOR_ASSIGNMENT_STALE','El diagnóstico de refuerzo cambió o ya no tiene brechas confirmadas. Consulta con tu docente.',409);
    const now=Date.now(),id=`stc_${crypto.randomUUID()}`;
    await client.query(`UPDATE subject_tutor_conversations SET is_current=FALSE,updated_at=$6
      WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND user_id=$4 AND offering_scope_key=$5 AND is_current=TRUE;`,[principal.tenantId,subjectId,profile.id,principal.userId,profile.offering_scope_key,now]);
    const result=await client.query(`INSERT INTO subject_tutor_conversations(id,tenant_id,subject_id,profile_id,version_number,user_id,is_current,created_at,updated_at,assignment_id,offering_id,scope_resolution,profile_scope_key)
      VALUES($1,$2,$3,$4,$5,$6,TRUE,$7,$7,$8,$9,$10,$11) RETURNING id,profile_id AS "tutorId",version_number AS "versionNumber",assignment_id AS "assignmentId",offering_id AS "offeringId";`,
      [id,principal.tenantId,subjectId,profile.id,profile.current_version_number,principal.userId,now,assignment?.id||null,profile.offering_id||null,profile.scope_resolution||'LEGACY_TEMPLATE',profile.offering_scope_key]);
    return {...result.rows[0],conversationId:result.rows[0].id};
  }

  private async resolveInteractionProfile(client:pg.PoolClient,principal:TutorPrincipal,subjectId:string,tutorId?:string,offeringId?:string,conversationId?:string,requireActive=true){
    let profile:TutorProfile,conversation:any=null;
    if(conversationId){
      const found=await client.query(`SELECT id,profile_id AS "tutorId",version_number AS "versionNumber",assignment_id AS "assignmentId",offering_id AS "offeringId",scope_resolution AS "scopeResolution"
        FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2 AND user_id=$3 AND id=$4;`,[principal.tenantId,subjectId,principal.userId,conversationId]);
      if(!found.rows.length)throw new TutorRuntimeError('CONVERSATION_NOT_FOUND','No se encontró una conversación propia con este tutor.',404);
      conversation=found.rows[0];
      if(offeringId&&offeringId!==conversation.offeringId)throw new TutorRuntimeError('CONVERSATION_SCOPE_MISMATCH','La conversación pertenece a otra edición.',404);
      if(tutorId&&tutorId!==conversation.tutorId)throw new TutorRuntimeError('CONVERSATION_TUTOR_MISMATCH','La conversación pertenece a otro tutor.',400);
      profile=await this.profile(client,principal,subjectId,conversation.tutorId,false,conversation.offeringId||undefined);
      if(conversation.scopeResolution==='UNRESOLVED')throw new TutorRuntimeError('TUTOR_SCOPE_UNRESOLVED','La conversación histórica no tiene una edición verificable.',409);
    }else{
      profile=await this.profile(client,principal,subjectId,tutorId,false,offeringId);
      if(offeringId&&profile.offering_id!==offeringId)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor solicitado.',404);
      if(!offeringId&&profile.scope_resolution==='UNRESOLVED')throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor solicitado.',404);
    }
    const resolvedOfferingId=profile.offering_id||null;
    await this.subject(client,principal,subjectId,false,resolvedOfferingId||undefined);
    await this.assertStudentOfferingAccess(client,principal,subjectId,resolvedOfferingId,requireActive);
    if(principal.role==='estudiante'&&profile.status!=='ACTIVE')throw new TutorRuntimeError('TUTOR_NOT_AVAILABLE','Este tutor aún no está disponible para estudiantes.',404);
    return {profile,conversation,offeringId:resolvedOfferingId,scopeId:resolvedOfferingId||null};
  }

  async startConversation(principal:TutorPrincipal,subjectId:string,tutorId:string,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      const {profile,offeringId:resolvedOfferingId}=await this.resolveInteractionProfile(client,principal,subjectId,tutorId,offeringId,undefined,true);
      const scopeKey=profile.offering_scope_key||'NULL:LEGACY_TEMPLATE';
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2));',[principal.tenantId,`${principal.userId}:${subjectId}:${profile.id}:${scopeKey}`]);
      const conversation=await this.createConversation(client,principal,subjectId,profile);
      return {success:true,subjectId,offeringId:resolvedOfferingId,...conversation};
    });
  }

  async chat(principal:TutorPrincipal,subjectId:string,studentMessage:string,conversationId?:string,tutorId?:string,requestId?:string,workflowType:'SUBJECT_TUTOR'|'REMEDIATION_TUTOR'='SUBJECT_TUTOR',offeringId?:string){
    const operationId=requestId?.trim()||`legacy_${crypto.randomUUID()}`;
    const claim=await withTenant(this.pool,principal.tenantId,async client=>{
      const priorResult=await client.query(`SELECT subject_id,message_sha256,status,response_json,updated_at,workflow_type,scope_id,conversation_id
        FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 FOR UPDATE`,
        [principal.tenantId,principal.userId,operationId]);
      const prior=priorResult.rows[0];
      if(prior&&(prior.subject_id!==subjectId||prior.workflow_type!==workflowType||
        (offeringId&&prior.scope_id!==offeringId)))
        throw new TutorRuntimeError('TURN_IDEMPOTENCY_CONFLICT','Este identificador ya está ligado a otra materia, flujo o edición.',409);
      const candidateScope=prior?prior.scope_id:(offeringId||null);
      const priorRequestHash=prior?crypto.createHash('sha256').update(stableJson({studentMessage:studentMessage.trim(),workflowType,tutorId:tutorId||null,
        ...(candidateScope?{offeringId:candidateScope,conversationId:conversationId||null}:{})})).digest('hex'):null;
      if(prior&&prior.message_sha256!==priorRequestHash)
        throw new TutorRuntimeError('TURN_IDEMPOTENCY_CONFLICT','Este identificador ya está ligado a otro mensaje o edición. Conservé tu texto; inicia un envío nuevo si lo editaste.',409);
      if(prior?.status==='COMPLETED'&&prior.response_json)return {result:{...prior.response_json,replayed:true},offeringId:prior.scope_id,messageHash:priorRequestHash,previouslyAccepted:true,conversationId:prior.conversation_id||conversationId};
      if(prior?.status==='UNKNOWN')throw new TutorRuntimeError('TURN_RESULT_UNKNOWN','No se confirmó el resultado de esta solicitud. Consulta su estado; no se repetirá automáticamente.',409);
      const previouslyAccepted=Boolean(prior&&prior.scope_id&&await new AcademicOfferingAccessService(this.pool).hasAcceptedOperationInTransaction(client,{
        tenantId:principal.tenantId,actorId:principal.userId,operationKind:'TUTOR_TURN',canonicalOperationKey:operationId,
        offeringId:prior.scope_id,requestHash:priorRequestHash!
      }));
      // An exact durable receipt is the sole exception that lets an interrupted operation
      // resume after close. Existing conversations alone never authorize a fresh turn.
      const resolved=await this.resolveInteractionProfile(client,principal,subjectId,tutorId,candidateScope||offeringId,
        prior?.conversation_id||conversationId, !previouslyAccepted);
      const scopeId=resolved.scopeId;
      if(scopeId!==candidateScope&&prior)throw new TutorRuntimeError('TURN_IDEMPOTENCY_CONFLICT','La edición de la operación ya no coincide con la solicitud.',409);
      const messageHash=crypto.createHash('sha256').update(stableJson({studentMessage:studentMessage.trim(),workflowType,tutorId:tutorId||null,
        ...(scopeId?{offeringId:scopeId,conversationId:conversationId||null}:{})})).digest('hex');
      if(prior&&messageHash!==priorRequestHash)throw new TutorRuntimeError('TURN_IDEMPOTENCY_CONFLICT','La solicitud ya no coincide con el contexto académico original.',409);
      const now=Date.now();
      if(!prior){
        const inserted=await client.query(`INSERT INTO subject_tutor_turn_operations
          (tenant_id,user_id,request_id,subject_id,conversation_id,student_message,message_sha256,status,created_at,updated_at,workflow_type,scope_id)
          VALUES($1,$2,$3,$4,NULL,$5,$6,'PENDING',$7,$7,$8,$9) ON CONFLICT(tenant_id,user_id,request_id) DO NOTHING RETURNING request_id`,
          [principal.tenantId,principal.userId,operationId,subjectId,studentMessage,messageHash,now,workflowType,scopeId]);
        if(!inserted.rows.length)throw new TutorRuntimeError('TURN_IDEMPOTENCY_CONFLICT','La operación cambió en otra solicitud. Consulta su estado antes de reintentar.',409);
      }else{
        const stale=prior.status==='PENDING'&&now-Number(prior.updated_at)>120000;
        if(prior.status==='PENDING'&&!stale)throw new TutorRuntimeError('TURN_IN_PROGRESS','Daniela todavía está procesando esta solicitud. Consulta su estado antes de volver a enviarla.',409);
        if(stale)await client.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,
          [principal.tenantId,principal.userId,operationId,now]);
      }
      return {result:null,offeringId:resolved.offeringId,messageHash,previouslyAccepted,conversationId:prior?.conversation_id||conversationId};
    });
    if(claim.result)return claim.result;
    try{const prepared=await withTenant(this.pool,principal.tenantId,async client=>{
      const subject=await this.subject(client,principal,subjectId,false,claim.offeringId||undefined);
      const resolved=await this.resolveInteractionProfile(client,principal,subjectId,tutorId,claim.offeringId||undefined,claim.conversationId,!claim.previouslyAccepted);
      let conversation:any;
      if(conversationId){
        const found=await client.query(`SELECT id,profile_id AS "tutorId",version_number AS "versionNumber",assignment_id AS "assignmentId",offering_id AS "offeringId",scope_resolution AS "scopeResolution"
          FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2 AND user_id=$3 AND id=$4 FOR UPDATE;`,
          [principal.tenantId,subjectId,principal.userId,conversationId]);
        if(!found.rows.length||found.rows[0].scopeResolution==='UNRESOLVED'||found.rows[0].offeringId!==resolved.offeringId)
          throw new TutorRuntimeError('CONVERSATION_SCOPE_MISMATCH','La conversación no pertenece a esta edición.',404);
        conversation=found.rows[0];
      }else{
        const profile=resolved.profile;
        const scopeKey=profile.offering_scope_key||'NULL:LEGACY_TEMPLATE';
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2));',[principal.tenantId,`${principal.userId}:${subjectId}:${profile.id}:${scopeKey}`]);
        const current=await client.query(`SELECT id,profile_id AS "tutorId",version_number AS "versionNumber",assignment_id AS "assignmentId",offering_id AS "offeringId",scope_resolution AS "scopeResolution"
          FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2 AND user_id=$3 AND profile_id=$4 AND offering_scope_key=$5 AND is_current=TRUE FOR UPDATE;`,
          [principal.tenantId,subjectId,principal.userId,profile.id,scopeKey]);
        const pinned=current.rows[0];
        // Old clients keep their legacy current conversation; scoped clients never cross an offering boundary.
        conversation=pinned&&Number(pinned.versionNumber)===Number(profile.current_version_number)
          ?pinned:await this.createConversation(client,principal,subjectId,profile);
      }
      const profile=resolved.profile;
      if((profile.profile_type==='REINFORCEMENT'||profile.audience_scope==='SELECTED_STUDENTS')&&!conversation.assignmentId)
        throw new TutorRuntimeError('TUTOR_ASSIGNMENT_REQUIRED','Este tutor necesita una asignación vigente para tu cuenta.',403);
      if(conversation.assignmentId){
        const access=(await client.query(`SELECT a.status,r.status AS "planStatus",r.source_revision AS "currentPlanRevision",a.source_revision AS "assignmentRevision",r.gaps
          FROM subject_tutor_assignments a LEFT JOIN remediation_plans r ON r.tenant_id=a.tenant_id AND r.id=a.source_plan_id AND r.student_id=a.student_id
          WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.id=$3 AND a.student_id=$4 AND a.offering_scope_key=$5`,
          [principal.tenantId,subjectId,conversation.assignmentId,principal.userId,profile.offering_scope_key])).rows[0];
        if(!access||!['ASSIGNED','IN_PROGRESS'].includes(access.status)|| (access.assignmentRevision!==null&&(!['ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL'].includes(access.planStatus)||Number(access.assignmentRevision)!==Number(access.currentPlanRevision)||!access.gaps?.length)))
          throw new TutorRuntimeError('TUTOR_ASSIGNMENT_INACTIVE','La asignación de este tutor ya no está activa.',403);
      }
      const config=await this.versionConfig(client,principal.tenantId,subjectId,profile.id,Number(conversation.versionNumber));
      const parsed=SubjectTutorConfigSchema.safeParse(config);
      if(!parsed.success) throw new TutorRuntimeError('TUTOR_NOT_CONFIGURED','El docente aún no ha configurado este tutor.',409);
      const previous=await client.query(`SELECT role,content FROM subject_tutor_messages WHERE tenant_id=$1 AND subject_id=$2 AND conversation_id=$3
        ORDER BY created_at DESC,id DESC LIMIT 6;`,[principal.tenantId,subjectId,conversation.id]);
      const active=(await client.query(`SELECT request_id FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND conversation_id=$3
        AND workflow_type=$5 AND scope_id IS NOT DISTINCT FROM $6 AND status='PENDING' AND request_id<>$4 LIMIT 1`,[principal.tenantId,principal.userId,conversation.id,operationId,workflowType,claim.offeringId||null])).rows[0];
      if(active)throw new TutorRuntimeError('TURN_IN_PROGRESS','Hay otra respuesta en proceso en esta conversación. Consulta su estado antes de continuar.',409);
      await client.query(`UPDATE subject_tutor_turn_operations SET conversation_id=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 AND status='PENDING'`,[principal.tenantId,principal.userId,operationId,conversation.id]);
      const interactionId=`tut_${crypto.createHash('sha256').update(`${principal.tenantId}:${principal.userId}:${operationId}`).digest('hex')}`;
      const snapshotHash=crypto.createHash('sha256').update(stableJson({subjectId,offeringId:profile.offering_id||null,profileId:profile.id,
        versionNumber:Number(conversation.versionNumber),conversationId:conversation.id,config:parsed.data,workflowType})).digest('hex');
      const acceptance=await recordStudentInteractionAccepted(this.pool,{tenantId:principal.tenantId,userId:principal.userId,role:principal.role},
        {interactionId,origin:workflowType==='REMEDIATION_TUTOR'?'REINFORCEMENT':'TUTOR',resourceId:profile.id,...(profile.offering_id?{academicOperation:{offeringId:profile.offering_id,
          operationKind:'TUTOR_TURN' as const,canonicalOperationKey:operationId,requestHash:claim.messageHash!,snapshotHash}}:{})});
      return {conversation,profile,config:parsed.data,subjectName:subject.name,history:previous.rows.reverse(),acceptance};
    });
    const {conversation,profile,config}=prepared;
    const result=await this.runtime.respondFormative({tenantId:principal.tenantId,userId:principal.userId,subjectId,title:prepared.subjectName,
      config,studentMessage,history:prepared.history,retrievalSessionId:conversation.id,offeringId:profile.offering_id||undefined,tutorProfileId:profile.id,
      usageContext:{workflowType,workflowId:conversation.id,stage:'RESPONSE',
        interactionId:prepared.acceptance?.interactionId,licensePeriodId:prepared.acceptance?.licensePeriodId||undefined}});
    return await withTenant(this.pool,principal.tenantId,async client=>{
      await client.query('SELECT id FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 FOR UPDATE',[principal.tenantId,subjectId,conversation.id]);
      const now=Date.now();
      const assistantMessageId=`stm_${crypto.randomUUID()}`;
      await client.query(`INSERT INTO subject_tutor_messages(id,tenant_id,subject_id,user_id,conversation_id,role,content,created_at) VALUES
        ($1,$2,$3,$4,$5,'student',$6,$7),($8,$2,$3,$4,$5,'assistant',$9,$10);`,
        [`stm_${crypto.randomUUID()}`,principal.tenantId,subjectId,principal.userId,conversation.id,studentMessage,now,assistantMessageId,result.reply,now+1]);
      await client.query('UPDATE subject_tutor_conversations SET updated_at=$4 WHERE tenant_id=$1 AND subject_id=$2 AND id=$3;',[principal.tenantId,subjectId,conversation.id,now+1]);
      const response={success:true,agent:'TutorAgent',profile:'SUBJECT_TUTOR',requestId:operationId,assistantMessageId,tutorId:profile.id,tutorName:profile.name,conversationId:conversation.id,offeringId:profile.offering_id||null,
        versionNumber:Number(conversation.versionNumber),reply:result.reply,interventionType:result.action,referencedSources:result.referencedSources,
        sourceIds:result.sourceIds,generatedBy:result.generatedBy,knowledgeMode:config.knowledgeMode};
      await client.query(`UPDATE subject_tutor_turn_operations SET conversation_id=$4,status='COMPLETED',response_json=$5::jsonb,updated_at=$6
        WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 AND status IN ('PENDING','UNKNOWN')`,
        [principal.tenantId,principal.userId,operationId,conversation.id,JSON.stringify(response),now+1]);
      return response;
    })}catch(error){
      try{await withTenant(this.pool,principal.tenantId,client=>client.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4
        WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 AND status='PENDING'`,[principal.tenantId,principal.userId,operationId,Date.now()]).then(()=>undefined))}catch{}
      throw error;
    }
  }

  async turnStatus(principal:TutorPrincipal,subjectId:string,requestId:string,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      const result=await client.query(`SELECT subject_id,status,response_json,updated_at,scope_id FROM subject_tutor_turn_operations
        WHERE tenant_id=$1 AND user_id=$2 AND subject_id=$3 AND request_id=$4 AND scope_id IS NOT DISTINCT FROM $5`,[principal.tenantId,principal.userId,subjectId,requestId,offeringId||null]);
      if(!result.rows.length)throw new TutorRuntimeError('TURN_NOT_FOUND','No se encontró esa solicitud de tutoría.',404);
      const row=result.rows[0],stale=row.status==='PENDING'&&Date.now()-Number(row.updated_at)>120000;
      if(stale){await client.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,[principal.tenantId,principal.userId,requestId,Date.now()]);}
      const status=stale?'UNKNOWN':row.status;
      return {requestId,status,result:status==='COMPLETED'?row.response_json:null,retrySafe:status==='UNKNOWN'?false:undefined};
    });
  }

  async pendingTurns(principal:TutorPrincipal,subjectId:string,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      const rows=await client.query(`SELECT request_id AS "requestId",student_message AS "studentMessage",status,conversation_id AS "conversationId",updated_at AS "updatedAt"
        FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND subject_id=$3 AND workflow_type='SUBJECT_TUTOR'
          AND scope_id IS NOT DISTINCT FROM $4 AND status IN ('PENDING','UNKNOWN')
        ORDER BY updated_at DESC LIMIT 20`,[principal.tenantId,principal.userId,subjectId,offeringId||null]);
      const now=Date.now(),turns=[];
      for(const row of rows.rows){
        const stale=row.status==='PENDING'&&now-Number(row.updatedAt)>120000;
        if(stale)await client.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,
          [principal.tenantId,principal.userId,row.requestId,now]);
        turns.push({...row,status:stale?'UNKNOWN':row.status});
      }
      return {turns};
    });
  }

  async history(principal:TutorPrincipal,subjectId:string,conversationId?:string,tutorId?:string,offeringId?:string){
    return withTenant(this.pool,principal.tenantId,async client=>{
      const subject=conversationId
        ?(await client.query('SELECT id,name,code FROM subjects WHERE tenant_id=$1 AND id=$2',[principal.tenantId,subjectId])).rows[0]
        :await this.subject(client,principal,subjectId,false,offeringId);
      if(!subject)throw new TutorRuntimeError('NOT_FOUND','Materia no encontrada.',404);
      let conversation:any=null,profile:TutorProfile,config:any;
      if(conversationId){
        const found=await client.query(`SELECT id,profile_id AS "tutorId",version_number AS "versionNumber",offering_id AS "offeringId",scope_resolution AS "scopeResolution"
          FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2 AND user_id=$3 AND id=$4;`,
          [principal.tenantId,subjectId,principal.userId,conversationId]);
        if(!found.rows.length) throw new TutorRuntimeError('CONVERSATION_NOT_FOUND','No se encontró una conversación propia con este tutor.',404);
        conversation=found.rows[0];
        if(conversation.scopeResolution==='UNRESOLVED'||(offeringId&&conversation.offeringId!==offeringId))throw new TutorRuntimeError('CONVERSATION_SCOPE_MISMATCH','La conversación no corresponde a esa edición.',404);
        profile=await this.profile(client,principal,subjectId,conversation.tutorId,false,conversation.offeringId||undefined);
        await this.assertStudentOfferingAccess(client,principal,subjectId,conversation.offeringId||null,false);
        config=await this.versionConfig(client,principal.tenantId,subjectId,profile.id,Number(conversation.versionNumber));
      }else{
        profile=await this.profile(client,principal,subjectId,tutorId,false,offeringId);
        if(principal.role==='estudiante'&&profile.status!=='ACTIVE') throw new TutorRuntimeError('TUTOR_NOT_AVAILABLE','Este tutor aún no está disponible para estudiantes.',404);
        await this.assertStudentOfferingAccess(client,principal,subjectId,profile.offering_id||null,true);
        if(principal.role==='estudiante'&&(profile.profile_type==='REINFORCEMENT'||profile.audience_scope==='SELECTED_STUDENTS')){
          const allowed=await client.query(`SELECT 1 FROM subject_tutor_assignments a
            JOIN enrollments e ON e.tenant_id=a.tenant_id AND e.section_id=a.section_id AND e.student_id=a.student_id AND e.status='ACTIVE'
            LEFT JOIN remediation_plans r ON r.tenant_id=a.tenant_id AND r.id=a.source_plan_id AND r.student_id=a.student_id
            WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.student_id=$3 AND a.profile_id=$4 AND a.offering_scope_key=$5
             AND a.status IN ('ASSIGNED','IN_PROGRESS') AND (a.source_plan_id IS NULL OR
              (r.source_revision=a.source_revision AND r.status IN ('ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL'))) LIMIT 1`,
            [principal.tenantId,subjectId,principal.userId,profile.id,profile.offering_scope_key]);
          if(!allowed.rowCount)throw new TutorRuntimeError('TUTOR_NOT_AVAILABLE','Este tutor no está disponible.',404);
        }
        const current=await client.query(`SELECT id,profile_id AS "tutorId",version_number AS "versionNumber",offering_id AS "offeringId"
          FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2 AND user_id=$3 AND profile_id=$4 AND offering_scope_key=$5 AND is_current=TRUE;`,
          [principal.tenantId,subjectId,principal.userId,profile.id,profile.offering_scope_key]);
        conversation=current.rows[0]||null;
        config=await this.versionConfig(client,principal.tenantId,subjectId,profile.id,conversation?Number(conversation.versionNumber):Number(profile.current_version_number));
      }
      const parsed=SubjectTutorConfigSchema.safeParse(config);
      const ids=parsed.success&&parsed.data.knowledgeMode!=='AI_ONLY'?parsed.data.knowledgeSourceIds:[];
      const sources=await this.authorizedTutorSources(client,principal,subjectId,ids,profile.offering_id,profile.id);
      const rows=conversation?await client.query(`SELECT id,role,content,created_at FROM subject_tutor_messages
        WHERE tenant_id=$1 AND subject_id=$2 AND conversation_id=$3 AND user_id=$4 ORDER BY created_at DESC,id DESC LIMIT 100;`,
        [principal.tenantId,subjectId,conversation.id,principal.userId]):{rows:[]};
      // A turn and its message share a durable ID. Older messages without that ID
      // have no per-reply citations. Never guess by matching text or timestamps.
      const replyIds=rows.rows.filter(row=>row.role==='assistant').map(row=>row.id);
      if(sources.length&&replyIds.length){
        const turns=await client.query<{id:string,sourceIds:unknown}>(`SELECT response_json->>'assistantMessageId' AS id,
            response_json->'sourceIds' AS "sourceIds"
          FROM subject_tutor_turn_operations
          WHERE tenant_id=$1 AND subject_id=$2 AND conversation_id=$3 AND user_id=$4
            AND scope_id IS NOT DISTINCT FROM $5 AND status='COMPLETED' AND workflow_type='SUBJECT_TUTOR'
            AND response_json->>'tutorId'=$6 AND response_json->>'assistantMessageId'=ANY($7::text[])`,
          [principal.tenantId,subjectId,conversation.id,principal.userId,conversation.offeringId||null,profile.id,replyIds]);
        const byId=new Map(sources.map(source=>[source.id,source.title]));
        const citations=new Map(turns.rows.map(turn=>[turn.id,turn.sourceIds]));
        for(const message of rows.rows){
          const cited=citations.get(message.id);
          if(message.role!=='assistant'||!Array.isArray(cited))continue;
          message.referencedSources=[...new Set(cited.map(id=>byId.get(id)).filter(Boolean))];
        }
      }
      const practice=principal.role==='estudiante'&&profile.profile_type==='REINFORCEMENT'?
        (await assignedPractices(client,principal,{profile:profile.id}))[0]:undefined;
      return {subjectId,practice,offeringId:conversation?.offeringId??profile.offering_id??null,subject:{id:subject.id,name:subject.name,code:subject.code},tutor:{id:profile.id,name:profile.name,status:profile.status,
        versionNumber:conversation?Number(conversation.versionNumber):Number(profile.current_version_number)},conversationId:conversation?.id||null,
        knowledgeMode:parsed.success?parsed.data.knowledgeMode:null,sources,messages:rows.rows.reverse()};
    });
  }
}
