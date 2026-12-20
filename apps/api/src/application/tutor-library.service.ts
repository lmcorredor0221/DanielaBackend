import crypto from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTenant } from '../db/tenant-context.js';
import { resolveWorkshopLanguage } from '@plataforma/contracts';
import { TutorRuntimeError } from './tutor-runtime.js';

export interface TutorLibraryPrincipal {tenantId:string;userId:string;role:string;isSuperAdmin?:boolean}
const admin=(p:TutorLibraryPrincipal)=>p.role==='admin'||p.isSuperAdmin===true;
const DEFAULT_REINFORCEMENT_POLICY={enabled:false,autoAssignConfirmedGaps:false,maxActivePerStudent:5,requireTeacherReview:true,shareProfileByScope:true,readinessThresholdBps:8000,minIndependentChecks:2,requireTransferCheck:false,cohortMinLearners:2,cohortMinPrevalenceBps:2000};

/** Administrative read/write model shared by subject tutors and scoped reinforcement assignments. */
export class TutorLibraryService {
  constructor(private readonly pool:pg.Pool){}

  private async profileScope(client:pg.PoolClient,p:TutorLibraryPrincipal,subjectId:string,profileId:string){
    const profile=(await client.query(`SELECT offering_id,scope_resolution,offering_scope_key FROM subject_tutor_profiles
      WHERE tenant_id=$1 AND subject_id=$2 AND id=$3`,[p.tenantId,subjectId,profileId])).rows[0];
    if(!profile||profile.scope_resolution==='UNRESOLVED')throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor.',404);
    await this.canReadSubject(client,p,subjectId,profile.offering_id||undefined);
    return profile;
  }

  private async canReadSubject(client:pg.PoolClient,p:TutorLibraryPrincipal,subjectId:string,offeringId?:string){
    const row=(await client.query(`SELECT s.id,s.name FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2 AND
      ($5::varchar IS NULL OR EXISTS(SELECT 1 FROM subject_offerings o WHERE o.tenant_id=s.tenant_id AND o.subject_id=s.id AND o.id=$5)) AND
      ($3 OR EXISTS(SELECT 1 FROM class_sections c WHERE c.tenant_id=s.tenant_id AND c.subject_id=s.id AND c.teacher_id=$4
        AND c.offering_id IS NOT DISTINCT FROM $5 AND c.scope_resolution=CASE WHEN $5::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END))`,
      [p.tenantId,subjectId,admin(p),p.userId,offeringId||null])).rows[0];
    if(!row)throw new TutorRuntimeError('NOT_FOUND','Materia no encontrada.',404);
    return row;
  }

  async list(p:TutorLibraryPrincipal,options:{subjectId?:string;offeringId?:string;type?:string;status?:string;query?:string;limit?:number;cursor?:string}={}){
    return withTenant(this.pool,p.tenantId,async client=>{
      const values:any[]=[p.tenantId,p.userId,admin(p)];let where=`p.tenant_id=$1 AND ($3 OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=p.tenant_id AND cs.subject_id=p.subject_id AND cs.teacher_id=$2
        AND cs.offering_id IS NOT DISTINCT FROM p.offering_id AND cs.scope_resolution=p.scope_resolution))`;
      if(options.subjectId){values.push(options.subjectId);where+=` AND p.subject_id=$${values.length}`}
      values.push(options.offeringId||null);where+=` AND p.offering_scope_key=CASE WHEN $${values.length}::varchar IS NULL THEN 'NULL:LEGACY_TEMPLATE' ELSE 'OFFER:'||$${values.length} END`;
      if(options.type&&['SUBJECT','REINFORCEMENT'].includes(options.type)){values.push(options.type);where+=` AND p.profile_type=$${values.length}`}
      if(options.status&&['DRAFT','ACTIVE','PAUSED','ARCHIVED'].includes(options.status)){values.push(options.status);where+=` AND p.status=$${values.length}`}
      if(options.query?.trim()){values.push(`%${options.query.trim().replace(/[\\%_]/g,'\\$&')}%`);where+=` AND (p.name ILIKE $${values.length} ESCAPE '\\' OR COALESCE(v.config->>'objective','') ILIKE $${values.length} ESCAPE '\\')`}
      if(options.cursor){values.push(options.cursor);where+=` AND (p.updated_at,p.id)<(SELECT updated_at,id FROM subject_tutor_profiles WHERE tenant_id=$1 AND id=$${values.length})`}
      values.push(Math.min(100,Math.max(1,options.limit||50)));
      const rows=await client.query(`SELECT p.id,p.subject_id AS "subjectId",s.name AS "subjectName",p.offering_id AS "offeringId",p.name,p.profile_type AS "type",p.origin,p.status,p.is_default AS "isDefault",
        p.current_version_number AS "currentVersionNumber",p.updated_at AS "updatedAt",d.revision AS "draftRevision",d.config->>'objective' AS "draftObjective",
        v.config->>'objective' AS objective,
        (SELECT count(*)::int FROM subject_tutor_assignments a LEFT JOIN class_sections acs ON acs.tenant_id=a.tenant_id AND acs.id=a.section_id
          WHERE a.tenant_id=p.tenant_id AND a.subject_id=p.subject_id AND a.profile_id=p.id AND a.status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED')
          AND a.offering_scope_key=p.offering_scope_key AND a.scope_resolution=p.scope_resolution
          AND ($3 OR (acs.teacher_id=$2 AND acs.offering_id IS NOT DISTINCT FROM p.offering_id AND acs.scope_resolution=p.scope_resolution))) AS "assignedStudents",
        (SELECT count(DISTINCT c.user_id)::int FROM subject_tutor_conversations c WHERE c.tenant_id=p.tenant_id AND c.subject_id=p.subject_id AND c.profile_id=p.id
          AND c.offering_scope_key=p.offering_scope_key AND c.scope_resolution=p.scope_resolution
          AND ($3 OR EXISTS(SELECT 1 FROM subject_tutor_assignments a JOIN class_sections acs ON acs.tenant_id=a.tenant_id AND acs.id=a.section_id
            WHERE a.tenant_id=c.tenant_id AND a.subject_id=c.subject_id AND a.profile_id=c.profile_id AND a.student_id=c.user_id AND a.offering_scope_key=c.offering_scope_key
              AND acs.teacher_id=$2 AND acs.offering_id IS NOT DISTINCT FROM p.offering_id AND acs.scope_resolution=p.scope_resolution)
            OR EXISTS(SELECT 1 FROM class_sections cs JOIN enrollments e ON e.tenant_id=cs.tenant_id AND e.section_id=cs.id
              WHERE cs.tenant_id=c.tenant_id AND cs.subject_id=c.subject_id AND cs.teacher_id=$2 AND cs.offering_id IS NOT DISTINCT FROM p.offering_id AND cs.scope_resolution=p.scope_resolution
                AND e.offering_id IS NOT DISTINCT FROM p.offering_id AND e.scope_resolution=p.scope_resolution AND e.student_id=c.user_id AND e.status='ACTIVE'))) AS participants,
        (SELECT max(c.updated_at) FROM subject_tutor_conversations c WHERE c.tenant_id=p.tenant_id AND c.subject_id=p.subject_id AND c.profile_id=p.id
          AND c.offering_scope_key=p.offering_scope_key AND c.scope_resolution=p.scope_resolution
          AND ($3 OR EXISTS(SELECT 1 FROM subject_tutor_assignments a JOIN class_sections acs ON acs.tenant_id=a.tenant_id AND acs.id=a.section_id
            WHERE a.tenant_id=c.tenant_id AND a.subject_id=c.subject_id AND a.profile_id=c.profile_id AND a.student_id=c.user_id AND a.offering_scope_key=c.offering_scope_key
              AND acs.teacher_id=$2 AND acs.offering_id IS NOT DISTINCT FROM p.offering_id AND acs.scope_resolution=p.scope_resolution)
            OR EXISTS(SELECT 1 FROM class_sections cs JOIN enrollments e ON e.tenant_id=cs.tenant_id AND e.section_id=cs.id
              WHERE cs.tenant_id=c.tenant_id AND cs.subject_id=c.subject_id AND cs.teacher_id=$2 AND cs.offering_id IS NOT DISTINCT FROM p.offering_id AND cs.scope_resolution=p.scope_resolution
                AND e.offering_id IS NOT DISTINCT FROM p.offering_id AND e.scope_resolution=p.scope_resolution AND e.student_id=c.user_id AND e.status='ACTIVE'))) AS "lastActivityAt"
        FROM subject_tutor_profiles p JOIN subjects s ON s.tenant_id=p.tenant_id AND s.id=p.subject_id
        LEFT JOIN subject_tutor_profile_versions v ON v.tenant_id=p.tenant_id AND v.subject_id=p.subject_id AND v.profile_id=p.id AND v.version_number=p.current_version_number
        LEFT JOIN subject_tutor_profile_drafts d ON d.tenant_id=p.tenant_id AND d.subject_id=p.subject_id AND d.profile_id=p.id
        WHERE ${where} ORDER BY p.updated_at DESC,p.id DESC LIMIT $${values.length}`,values);
      const legacy=options.type&&options.type!=='REINFORCEMENT'?[]:(await client.query(`SELECT r.id,r.subject_id AS "subjectId",s.name AS "subjectName",r.student_id AS "studentId",u.name AS "studentName",
        r.source_session_id AS "sourceSessionId",r.source_revision AS "sourceRevision",r.status,r.gaps,r.policy_snapshot AS "policySnapshot",r.created_at AS "updatedAt"
        FROM remediation_plans r JOIN subjects s ON s.tenant_id=r.tenant_id AND s.id=r.subject_id JOIN users u ON u.tenant_id=r.tenant_id AND u.id=r.student_id
        JOIN learning_sessions ls ON ls.tenant_id=r.tenant_id AND ls.id=r.source_session_id
        JOIN workshop_assignments wa ON wa.tenant_id=ls.tenant_id AND wa.id=ls.assignment_id
        JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id AND cs.subject_id=r.subject_id
        WHERE r.tenant_id=$1 AND r.status IN ('ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL') AND jsonb_array_length(r.gaps)>0
          AND cs.offering_id IS NOT DISTINCT FROM $4 AND cs.scope_resolution=CASE WHEN $4::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END
          AND NOT EXISTS(SELECT 1 FROM subject_tutor_assignments a WHERE a.tenant_id=r.tenant_id AND a.source_plan_id=r.id AND a.source_revision=r.source_revision)
          AND ($3 OR cs.teacher_id=$2) AND ($5::text IS NULL OR r.subject_id=$5)
        ORDER BY r.created_at DESC LIMIT 100`,[p.tenantId,p.userId,admin(p),options.offeringId||null,options.subjectId||null])).rows;
      return {tutors:rows.rows,unmanagedReinforcementPlans:legacy,nextCursor:rows.rows.length===values[values.length-1]?rows.rows.at(-1)?.id||null:null};
    });
  }

  async assignments(p:TutorLibraryPrincipal,subjectId:string,profileId:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async c=>{
      const profile=(await c.query('SELECT id,profile_type,offering_id,scope_resolution,offering_scope_key FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,profileId])).rows[0];
      if(!profile||profile.scope_resolution==='UNRESOLVED'||(offeringId!==undefined&&(profile.offering_id||null)!==offeringId))throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor.',404);
      await this.canReadSubject(c,p,subjectId,profile.offering_id||undefined);
      const rows=await c.query(`SELECT a.id,a.student_id AS "studentId",u.name AS "studentName",u.email AS "studentEmail",a.section_id AS "sectionId",cs.group_name AS "groupName",
        a.offering_id AS "offeringId",a.source_plan_id AS "sourcePlanId",a.source_revision AS "sourceRevision",a.status,a.assigned_at AS "assignedAt",a.started_at AS "startedAt",a.completed_at AS "completedAt",a.updated_at AS "updatedAt",a.scope_snapshot AS "scopeSnapshot",
        pe."checkedObjectives",pe."averageAchievementBps",pe."lastEvidenceAt"
        FROM subject_tutor_assignments a JOIN users u ON u.tenant_id=a.tenant_id AND u.id=a.student_id LEFT JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
        LEFT JOIN LATERAL (SELECT count(DISTINCT objective_id)::int AS "checkedObjectives",COALESCE(avg(achievement_bps),0)::int AS "averageAchievementBps",max(observed_at) AS "lastEvidenceAt"
          FROM subject_tutor_progress_events WHERE tenant_id=a.tenant_id AND assignment_id=a.id) pe ON TRUE
        WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.profile_id=$3 AND a.offering_scope_key=$4 AND a.scope_resolution<>'UNRESOLVED'
          AND ($5 OR (cs.teacher_id=$6 AND cs.offering_id IS NOT DISTINCT FROM a.offering_id AND cs.scope_resolution=a.scope_resolution)) ORDER BY a.assigned_at DESC,a.id`,[p.tenantId,subjectId,profileId,profile.offering_scope_key,admin(p),p.userId]);
      return {subjectId,profileId,offeringId:profile.offering_id||null,assignments:rows.rows};
    });
  }

  async eligibleStudents(p:TutorLibraryPrincipal,subjectId:string,sectionId?:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async c=>{
      await this.canReadSubject(c,p,subjectId,offeringId);
      const rows=await c.query(`SELECT DISTINCT u.id AS "studentId",u.name AS "studentName",u.email AS "studentEmail",cs.id AS "sectionId",cs.group_name AS "groupName"
        FROM enrollments e JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id
        JOIN class_sections cs ON cs.tenant_id=e.tenant_id AND cs.id=e.section_id
        WHERE e.tenant_id=$1 AND e.subject_id=$2 AND e.status='ACTIVE' AND ($3::varchar IS NULL OR cs.id=$3)
          AND e.offering_id IS NOT DISTINCT FROM $4 AND cs.offering_id IS NOT DISTINCT FROM $4
          AND e.scope_resolution=CASE WHEN $4::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END
          AND cs.scope_resolution=CASE WHEN $4::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END
          AND ($5 OR cs.teacher_id=$6) ORDER BY cs.group_name,u.name,u.id LIMIT 500`,[p.tenantId,subjectId,sectionId||null,offeringId||null,admin(p),p.userId]);
      return {subjectId,offeringId:offeringId||null,students:rows.rows};
    });
  }

  async assign(p:TutorLibraryPrincipal,subjectId:string,profileId:string,input:{studentIds:string[];sectionId?:string;sourcePlanId?:string;sourceRevision?:number;offeringId?:string}){
    return withTenant(this.pool,p.tenantId,async c=>{
      const profile=(await c.query(`SELECT id,status,profile_type,audience_scope,offering_id,scope_resolution,offering_scope_key FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 FOR UPDATE`,[p.tenantId,subjectId,profileId])).rows[0];
      if(!profile||profile.status!=='ACTIVE')throw new TutorRuntimeError('TUTOR_NOT_ACTIVE','Activa el tutor antes de asignarlo.',409);
      if(profile.scope_resolution==='UNRESOLVED')throw new TutorRuntimeError('TUTOR_SCOPE_UNRESOLVED','No se puede asignar un tutor cuyo período histórico no se ha podido verificar.',409);
      if(input.offeringId!==undefined&&(profile.offering_id||null)!==input.offeringId)throw new TutorRuntimeError('TUTOR_OFFERING_MISMATCH','El tutor no pertenece a la edición indicada.',409);
      await this.canReadSubject(c,p,subjectId,profile.offering_id||undefined);
      if(profile.profile_type==='REINFORCEMENT'&&!input.sourcePlanId)throw new TutorRuntimeError('REINFORCEMENT_PLAN_REQUIRED','La asignación de un tutor de refuerzo debe conservar el diagnóstico y su revisión de origen.',422);
      const ids=[...new Set(input.studentIds)].slice(0,100);if(!ids.length)throw new TutorRuntimeError('EMPTY_RECIPIENTS','Selecciona al menos un estudiante.',400);
      if(profile.offering_id&&!input.sectionId&&!input.sourcePlanId)throw new TutorRuntimeError('SECTION_REQUIRED','Selecciona una sección de esta edición para asignar el tutor.',422);
      if(input.sectionId){const owned=(await c.query(`SELECT 1 FROM class_sections WHERE tenant_id=$1 AND id=$2 AND subject_id=$3 AND offering_id IS NOT DISTINCT FROM $4
          AND scope_resolution=CASE WHEN $4::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END AND ($5 OR teacher_id=$6)`,[p.tenantId,input.sectionId,subjectId,profile.offering_id||null,admin(p),p.userId])).rowCount;if(!owned)throw new TutorRuntimeError('SECTION_NOT_FOUND','La sección no pertenece a esta edición o no tienes acceso.',404)}
      let plan:any=null;
      if(input.sourcePlanId){plan=(await c.query(`SELECT r.id,r.student_id,r.source_revision,r.subject_id,r.status,r.gaps,r.policy_snapshot,cs.teacher_id,cs.id AS section_id
          ,cs.offering_id,cs.scope_resolution
          FROM remediation_plans r JOIN learning_sessions ls ON ls.tenant_id=r.tenant_id AND ls.id=r.source_session_id JOIN workshop_assignments wa ON wa.tenant_id=ls.tenant_id AND wa.id=ls.assignment_id
          JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id WHERE r.tenant_id=$1 AND r.id=$2 FOR UPDATE OF r`,[p.tenantId,input.sourcePlanId])).rows[0];
        if(!plan||plan.subject_id!==subjectId||Number(plan.source_revision)!==Number(input.sourceRevision)||!['ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL'].includes(plan.status)||!Array.isArray(plan.gaps)||!plan.gaps.length)throw new TutorRuntimeError('REMEDIATION_PLAN_NOT_ASSIGNABLE','El diagnóstico no tiene brechas confirmadas vigentes para asignar.',409);
        if(!admin(p)&&plan.teacher_id!==p.userId)throw new TutorRuntimeError('REMEDIATION_PLAN_NOT_FOUND','No tienes acceso a la sección que originó este diagnóstico.',404);
        if(input.sectionId&&input.sectionId!==plan.section_id)throw new TutorRuntimeError('REMEDIATION_SECTION_MISMATCH','El refuerzo debe quedar ligado a la sección que originó el diagnóstico.',409);
        if(plan.offering_id!==profile.offering_id||plan.scope_resolution!==profile.scope_resolution)throw new TutorRuntimeError('REMEDIATION_SCOPE_MISMATCH','El tutor de refuerzo y el diagnóstico pertenecen a ediciones distintas.',409);
        if(ids.length!==1||ids[0]!==plan.student_id)throw new TutorRuntimeError('REMEDIATION_RECIPIENT_MISMATCH','El refuerzo de un diagnóstico solo puede asignarse a su estudiante titular.',409);
      }
      const resolvedSectionId=input.sectionId||plan?.section_id||null;
      if(profile.offering_id&&!resolvedSectionId)throw new TutorRuntimeError('SECTION_REQUIRED','La asignación debe conservar la sección de la edición.',422);
      const eligible=await c.query(`SELECT u.id FROM users u JOIN enrollments e ON e.tenant_id=u.tenant_id AND e.student_id=u.id AND e.status='ACTIVE'
        JOIN class_sections cs ON cs.tenant_id=e.tenant_id AND cs.id=e.section_id WHERE u.tenant_id=$1 AND u.id=ANY($2::varchar[]) AND e.subject_id=$3
        AND e.offering_id IS NOT DISTINCT FROM $4 AND cs.offering_id IS NOT DISTINCT FROM $4
        AND e.scope_resolution=CASE WHEN $4::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END
        AND cs.scope_resolution=CASE WHEN $4::varchar IS NULL THEN 'LEGACY_TEMPLATE' ELSE 'RESOLVED' END
        AND ($5::varchar IS NULL OR cs.id=$5) AND ($6 OR cs.teacher_id=$7)`,[p.tenantId,ids,subjectId,profile.offering_id||null,resolvedSectionId,admin(p),p.userId]);
      if(eligible.rows.length!==ids.length)throw new TutorRuntimeError('RECIPIENT_NOT_ELIGIBLE','Una o más personas no están matriculadas en una sección autorizada de esta materia.',422);
      if(profile.profile_type==='REINFORCEMENT'){
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[p.tenantId,`reinforcement:${subjectId}:${ids[0]}`]);
        const policyRow=(await c.query('SELECT config FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3',[p.tenantId,subjectId,profile.offering_scope_key])).rows[0];
        const policy={...DEFAULT_REINFORCEMENT_POLICY,...(policyRow?.config||{})};
        const activeCount=Number((await c.query(`SELECT count(*)::int AS n FROM subject_tutor_assignments WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3 AND offering_scope_key=$4 AND status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED')`,[p.tenantId,ids[0],subjectId,profile.offering_scope_key])).rows[0].n);
        const existingPlan=plan?(await c.query(`SELECT 1 FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND source_revision=$3 AND status NOT IN ('REVOKED','SUPERSEDED')`,[p.tenantId,plan.id,plan.source_revision])).rowCount:0;
        if(!existingPlan&&activeCount>=policy.maxActivePerStudent)throw new TutorRuntimeError('REINFORCEMENT_ASSIGNMENT_LIMIT','El estudiante alcanzó el máximo de refuerzos activos configurado para la materia.',409);
      }
      const result=[];for(const studentId of ids){const scope={profileType:profile.profile_type,sourcePlanId:plan?.id||null,sourceRevision:plan?Number(plan.source_revision):null,gapIds:plan?.gaps?.map((g:any)=>g.sourceItemId)||[]};
        const inserted=await c.query(`INSERT INTO subject_tutor_assignments(tenant_id,id,subject_id,profile_id,student_id,section_id,source_plan_id,source_revision,status,scope_snapshot,assigned_by,assigned_at,updated_at,offering_id,scope_resolution,profile_scope_key)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'ASSIGNED',$9::jsonb,$10,$11,$11,$12,$13,$14)
          ON CONFLICT DO NOTHING RETURNING id,status`,[p.tenantId,`sta_${crypto.randomUUID()}`,subjectId,profileId,studentId,resolvedSectionId,plan?.id||null,plan?Number(plan.source_revision):null,JSON.stringify(scope),p.userId,Date.now(),profile.offering_id||null,profile.scope_resolution,profile.offering_scope_key]);
        if(inserted.rows[0])result.push(inserted.rows[0]);else{const existing=(await c.query(`SELECT id,status FROM subject_tutor_assignments WHERE tenant_id=$1 AND profile_id=$2 AND student_id=$3 AND offering_scope_key=$4 AND status NOT IN ('REVOKED','SUPERSEDED') ORDER BY assigned_at DESC LIMIT 1`,[p.tenantId,profileId,studentId,profile.offering_scope_key])).rows[0];if(existing)result.push({...existing,reused:true})}
      }return {subjectId,profileId,offeringId:profile.offering_id||null,assignments:result};
    });
  }

  async updateAssignment(p:TutorLibraryPrincipal,subjectId:string,assignmentId:string,input:{status:'ASSIGNED'|'PAUSED'|'REVOKED'|'COMPLETED'|'IN_PROGRESS';expectedUpdatedAt:number;offeringId?:string}){
    return withTenant(this.pool,p.tenantId,async c=>{
      const now=Date.now();
      const current=(await c.query(`SELECT a.status,a.updated_at,a.offering_id,a.scope_resolution,cs.teacher_id,cs.offering_id AS section_offering_id,cs.scope_resolution AS section_scope_resolution FROM subject_tutor_assignments a LEFT JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
        WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.id=$3 FOR UPDATE OF a`,[p.tenantId,subjectId,assignmentId])).rows[0];
      if(!current||current.scope_resolution==='UNRESOLVED'||(input.offeringId!==undefined&&(current.offering_id||null)!==input.offeringId))throw new TutorRuntimeError('ASSIGNMENT_NOT_FOUND','La asignación no existe o no tienes acceso.',404);
      await this.canReadSubject(c,p,subjectId,current.offering_id||undefined);
      if(!admin(p)&&(current.teacher_id!==p.userId||current.section_offering_id!==(current.offering_id||null)||current.section_scope_resolution!==current.scope_resolution))throw new TutorRuntimeError('ASSIGNMENT_NOT_FOUND','La asignación no existe o no tienes acceso.',404);
      if(Number(current.updated_at)!==input.expectedUpdatedAt)throw new TutorRuntimeError('ASSIGNMENT_REVISION_CONFLICT','La asignación cambió. Recarga antes de guardar.',409);
      const allowed:Record<string,string[]>={PENDING_REVIEW:['ASSIGNED','REVOKED'],ASSIGNED:['IN_PROGRESS','PAUSED','REVOKED'],IN_PROGRESS:['PAUSED','COMPLETED','REVOKED'],PAUSED:['IN_PROGRESS','REVOKED'],COMPLETED:[],REVOKED:[],SUPERSEDED:[]};
      if(!allowed[current.status]?.includes(input.status))throw new TutorRuntimeError('ASSIGNMENT_STATE_CONFLICT','No se permite esa transición desde el estado actual.',409);
      const row=(await c.query(`UPDATE subject_tutor_assignments a SET status=$4::varchar,updated_at=$5,started_at=CASE WHEN $4::varchar='IN_PROGRESS' THEN COALESCE(started_at,$5) ELSE started_at END,
        completed_at=CASE WHEN $4::varchar='COMPLETED' THEN COALESCE(completed_at,$5) WHEN $4::varchar IN ('PAUSED','REVOKED') THEN NULL ELSE completed_at END
        WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.id=$3 RETURNING a.id,a.status,a.updated_at AS "updatedAt"`,
        [p.tenantId,subjectId,assignmentId,input.status,now])).rows[0];
      const auditId=`aud_${crypto.randomUUID()}`;
      await c.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
        VALUES($1,$2,$3,$4,'TUTOR_ASSIGNMENT_STATUS_CHANGED','SUBJECT_TUTOR_ASSIGNMENT',$5,$6,$7,$8::jsonb)`,
        [auditId,p.tenantId,p.userId,p.role,assignmentId,auditId,now,JSON.stringify({subjectId,from:current.status,to:input.status,expectedUpdatedAt:input.expectedUpdatedAt})]);
      return row;
    });
  }

  async rename(p:TutorLibraryPrincipal,subjectId:string,profileId:string,input:{name:string;expectedUpdatedAt:number}){
    const name=input.name.trim();if(!name||name.length>120)throw new TutorRuntimeError('INVALID_TUTOR_NAME','El nombre debe tener entre 1 y 120 caracteres.',400);
    return withTenant(this.pool,p.tenantId,async c=>{const scope=await this.profileScope(c,p,subjectId,profileId);
      const row=(await c.query(`UPDATE subject_tutor_profiles p SET name=$4,origin=CASE WHEN origin='LEGACY' THEN 'TEACHER' ELSE origin END,updated_at=$5
        WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 AND updated_at=$6 AND status<>'ARCHIVED' AND ($7 OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=p.tenant_id AND cs.subject_id=p.subject_id AND cs.teacher_id=$8 AND cs.offering_id IS NOT DISTINCT FROM $9 AND cs.scope_resolution=p.scope_resolution)) RETURNING id,name,status,updated_at AS "updatedAt"`,
        [p.tenantId,subjectId,profileId,name,Date.now(),input.expectedUpdatedAt,admin(p),p.userId,scope.offering_id||null])).rows[0];
      if(!row)throw new TutorRuntimeError('TUTOR_REVISION_CONFLICT','El tutor cambió o no tienes acceso. Recarga antes de guardar.',409);return row;});
  }

  async lifecycle(p:TutorLibraryPrincipal,subjectId:string,profileId:string,action:'pause'|'archive'|'restore'|'resume',reason:string){
    if(reason.trim().length<5||reason.length>500)throw new TutorRuntimeError('LIFECYCLE_REASON_REQUIRED','Describe brevemente el motivo (5 a 500 caracteres).',400);
    return withTenant(this.pool,p.tenantId,async c=>{await this.profileScope(c,p,subjectId,profileId);const lock=(await c.query(`SELECT * FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 FOR UPDATE`,[p.tenantId,subjectId,profileId])).rows[0];
      if(!lock)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor.',404);
      const allowed:Record<typeof action,string[]>={pause:['ACTIVE'],resume:['PAUSED'],restore:['ARCHIVED'],archive:['DRAFT','ACTIVE','PAUSED']};
      if(!allowed[action].includes(lock.status))throw new TutorRuntimeError('TUTOR_INVALID_LIFECYCLE_TRANSITION',`No se puede ejecutar ${action} sobre un tutor en estado ${lock.status}.`,409);
      const status:string=action==='restore'?'PAUSED':action==='archive'?'ARCHIVED':action==='resume'?'ACTIVE':'PAUSED';
      if(action==='archive'&&lock.is_default){const others=await c.query(`SELECT 1 FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND is_default=FALSE AND status='ACTIVE' LIMIT 1`,[p.tenantId,subjectId]);if(!others.rowCount)throw new TutorRuntimeError('DEFAULT_TUTOR_REQUIRED','Activa otro tutor o deshabilita explícitamente el acompañamiento antes de archivar el predeterminado.',409)}
      const row=(await c.query(`UPDATE subject_tutor_profiles SET status=$4,updated_at=$5 WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 RETURNING id,name,status,updated_at AS "updatedAt"`,[p.tenantId,subjectId,profileId,status,Date.now()])).rows[0];
      if(action==='pause'||action==='archive')await c.query(`UPDATE subject_tutor_assignments SET status=$4,updated_at=$5 WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND status IN ('ASSIGNED','IN_PROGRESS')`,[p.tenantId,subjectId,profileId,action==='archive'?'REVOKED':'PAUSED',Date.now()]);
      const auditId=`aud_${crypto.randomUUID()}`,at=Date.now();
      await c.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
        VALUES($1,$2,$3,$4,$5,'SUBJECT_TUTOR',$6,$1,$7,$8::jsonb)`,[auditId,p.tenantId,p.userId,p.role,`TUTOR_${action.toUpperCase()}`,profileId,at,JSON.stringify({subjectId,reason:reason.trim(),from:lock.status,to:status})]);
      return row;
    });
  }

  async removeDraft(p:TutorLibraryPrincipal,subjectId:string,profileId:string,reason:string){
    if(reason.trim().length<5)throw new TutorRuntimeError('LIFECYCLE_REASON_REQUIRED','Describe el motivo de eliminación.',400);
    return withTenant(this.pool,p.tenantId,async c=>{await this.profileScope(c,p,subjectId,profileId);const profile=(await c.query(`SELECT status,is_default FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 FOR UPDATE`,[p.tenantId,subjectId,profileId])).rows[0];
      if(!profile)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor.',404);if(profile.status!=='DRAFT'||profile.is_default)throw new TutorRuntimeError('TUTOR_ARCHIVE_REQUIRED','Solo se elimina físicamente un tutor borrador no predeterminado; archiva los demás.',409);
      for(const table of ['subject_tutor_conversations','subject_tutor_assignments','subject_tutor_previews']){const column=table==='subject_tutor_previews'?'profile_id':'profile_id';const r=await c.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1 AND subject_id=$2 AND ${column}=$3 LIMIT 1`,[p.tenantId,subjectId,profileId]);if(r.rowCount)throw new TutorRuntimeError('TUTOR_HAS_HISTORY','El tutor tiene historial o asignaciones; archívalo para conservar los registros.',409)}
      const auditId=`aud_${crypto.randomUUID()}`,at=Date.now();
      await c.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata) VALUES($1,$2,$3,$4,'TUTOR_DRAFT_DELETED','SUBJECT_TUTOR',$5,$1,$6,$7::jsonb)`,[auditId,p.tenantId,p.userId,p.role,profileId,at,JSON.stringify({subjectId,reason:reason.trim()})]);
      await c.query(`DELETE FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3`,[p.tenantId,subjectId,profileId]);return {id:profileId,deleted:true};
    });
  }

  async progress(p:TutorLibraryPrincipal,subjectId:string,profileId:string,offeringId?:string){
    const a=await this.assignments(p,subjectId,profileId,offeringId);
    return withTenant(this.pool,p.tenantId,async c=>{
      const rows=await c.query(`SELECT a.id AS "assignmentId",u.id AS "studentId",u.name AS "studentName",pe.objective_id AS "objectiveId",pe.achievement_bps AS "achievementBps",pe.independence,pe.event_source AS "eventSource",pe.observed_at AS "observedAt"
        FROM subject_tutor_assignments a JOIN users u ON u.tenant_id=a.tenant_id AND u.id=a.student_id LEFT JOIN subject_tutor_progress_events pe ON pe.tenant_id=a.tenant_id AND pe.assignment_id=a.id
        WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.profile_id=$3 AND a.offering_scope_key=$4 AND a.scope_resolution<>'UNRESOLVED'
          AND ($5 OR EXISTS(SELECT 1 FROM class_sections cs WHERE cs.tenant_id=a.tenant_id AND cs.id=a.section_id AND cs.teacher_id=$6
            AND cs.offering_id IS NOT DISTINCT FROM a.offering_id AND cs.scope_resolution=a.scope_resolution))
        ORDER BY a.assigned_at DESC,pe.observed_at DESC NULLS LAST`,[p.tenantId,subjectId,profileId,a.offeringId?`OFFER:${a.offeringId}`:'NULL:LEGACY_TEMPLATE',admin(p),p.userId]);
      return {subjectId,profileId,offeringId:a.offeringId,assignments:a.assignments,progress:rows.rows,summary:{assigned:a.assignments.length,withEvidence:a.assignments.filter((x:any)=>x.checkedObjectives>0).length}};
    });
  }

  async recordProgress(p:TutorLibraryPrincipal,subjectId:string,assignmentId:string,input:unknown){
    const data=z.object({objectiveId:z.string().trim().min(1).max(64),evidenceId:z.string().trim().min(1).max(128),sourceRevision:z.number().int().min(1),achievementBps:z.number().int().min(0).max(10000),independence:z.enum(['INDEPENDENT','ASSISTED','UNCONFIRMED']),eventSource:z.enum(['TEACHER_REVIEW','REINFORCEMENT_CHECK']),offeringId:z.string().trim().min(1).max(64).optional()}).strict().parse(input);
    return withTenant(this.pool,p.tenantId,async c=>{
      const assignment=(await c.query(`SELECT a.*,cs.teacher_id,cs.offering_id AS section_offering_id,cs.scope_resolution AS section_scope_resolution FROM subject_tutor_assignments a LEFT JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
        WHERE a.tenant_id=$1 AND a.subject_id=$2 AND a.id=$3 FOR UPDATE OF a`,[p.tenantId,subjectId,assignmentId])).rows[0];
      if(!assignment||assignment.scope_resolution==='UNRESOLVED'||(data.offeringId!==undefined&&(assignment.offering_id||null)!==data.offeringId))throw new TutorRuntimeError('ASSIGNMENT_NOT_FOUND','La asignación no existe o no tienes acceso.',404);
      await this.canReadSubject(c,p,subjectId,assignment.offering_id||undefined);
      if(!admin(p)&&(assignment.teacher_id!==p.userId||assignment.section_offering_id!==(assignment.offering_id||null)||assignment.section_scope_resolution!==assignment.scope_resolution))throw new TutorRuntimeError('ASSIGNMENT_NOT_FOUND','La asignación no existe o no tienes acceso.',404);
      if(!['ASSIGNED','IN_PROGRESS','PAUSED'].includes(assignment.status))throw new TutorRuntimeError('ASSIGNMENT_NOT_ACTIVE','Solo puedes registrar evidencia para una asignación abierta.',409);
      if(data.sourceRevision!==Number(assignment.source_revision||assignment.scope_snapshot?.sourceRevision||1))throw new TutorRuntimeError('PROGRESS_REVISION_CONFLICT','La evidencia pertenece a otra revisión del objetivo.',409);
      const objectives=assignment.scope_snapshot?.objectiveIds||[];
      if(objectives.length&&!objectives.includes(data.objectiveId))throw new TutorRuntimeError('OBJECTIVE_OUT_OF_SCOPE','Ese objetivo no está incluido en el alcance de esta asignación.',422);
      const id=`stpe_${crypto.randomUUID()}`,now=Date.now();
      const inserted=await c.query(`INSERT INTO subject_tutor_progress_events(tenant_id,id,assignment_id,objective_id,evidence_id,source_revision,achievement_bps,independence,event_source,observed_at,metadata)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) ON CONFLICT(tenant_id,assignment_id,objective_id,evidence_id,source_revision) DO NOTHING RETURNING id`,
        [p.tenantId,id,assignmentId,data.objectiveId,data.evidenceId,data.sourceRevision,data.achievementBps,data.independence,data.eventSource,now,JSON.stringify({recordedBy:p.userId})]);
      if(assignment.status==='ASSIGNED')await c.query(`UPDATE subject_tutor_assignments SET status='IN_PROGRESS',started_at=COALESCE(started_at,$3),updated_at=$3 WHERE tenant_id=$1 AND id=$2`,[p.tenantId,assignmentId,now]);
      const auditId=`aud_${crypto.randomUUID()}`;
      await c.query(`INSERT INTO audit_events(id,tenant_id,actor_id,actor_role,action,entity,entity_id,correlation_id,timestamp,metadata)
        VALUES($1,$2,$3,$4,'TUTOR_PROGRESS_RECORDED','SUBJECT_TUTOR_ASSIGNMENT',$5,$6,$7,$8::jsonb)`,[auditId,p.tenantId,p.userId,p.role,assignmentId,data.evidenceId,now,JSON.stringify({...data,subjectId})]);
      return {assignmentId,objectiveId:data.objectiveId,evidenceId:data.evidenceId,recorded:Boolean(inserted.rows[0]),reused:!inserted.rows[0],observedAt:now};
    });
  }

  async reinforcementPolicy(p:TutorLibraryPrincipal,subjectId:string,offeringId?:string){
    return withTenant(this.pool,p.tenantId,async c=>{
      await this.canReadSubject(c,p,subjectId,offeringId);
      const scopeKey=offeringId?`OFFER:${offeringId}`:'NULL:LEGACY_TEMPLATE';
      const row=(await c.query('SELECT revision,config,updated_at AS "updatedAt" FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3',[p.tenantId,subjectId,scopeKey])).rows[0];
      return {subjectId,offeringId:offeringId||null,revision:Number(row?.revision||0),config:{...DEFAULT_REINFORCEMENT_POLICY,...(row?.config||{})},updatedAt:row?Number(row.updatedAt):null};
    });
  }

  async saveReinforcementPolicy(p:TutorLibraryPrincipal,subjectId:string,expectedRevision:number,input:unknown,offeringId?:string){
    if(!admin(p)&&p.role!=='docente')throw new TutorRuntimeError('FORBIDDEN','No puedes administrar políticas de refuerzo.',403);
    const config=z.object({enabled:z.boolean(),autoAssignConfirmedGaps:z.boolean(),maxActivePerStudent:z.number().int().min(1).max(20),requireTeacherReview:z.boolean(),shareProfileByScope:z.boolean(),
      readinessThresholdBps:z.number().int().min(5000).max(10000).optional().default(8000),minIndependentChecks:z.number().int().min(1).max(10).optional().default(2),requireTransferCheck:z.boolean().optional().default(false),
      cohortMinLearners:z.number().int().min(2).max(100).optional().default(2),cohortMinPrevalenceBps:z.number().int().min(500).max(10000).optional().default(2000)}).strict().parse(input);
    if(config.autoAssignConfirmedGaps&&!config.enabled)throw new TutorRuntimeError('INVALID_REINFORCEMENT_POLICY','Activa el servicio de refuerzo antes de habilitar asignaciones automáticas.',400);
    if(config.autoAssignConfirmedGaps&&config.requireTeacherReview)throw new TutorRuntimeError('INVALID_REINFORCEMENT_POLICY','La asignación automática requiere desactivar previamente la revisión docente obligatoria.',400);
    return withTenant(this.pool,p.tenantId,async c=>{
      await this.canReadSubject(c,p,subjectId,offeringId);
      const scopeKey=offeringId?`OFFER:${offeringId}`:'NULL:LEGACY_TEMPLATE';
      const current=(await c.query('SELECT revision FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 FOR UPDATE',[p.tenantId,subjectId,scopeKey])).rows[0];
      const revision=Number(current?.revision||0);if(revision!==expectedRevision)throw new TutorRuntimeError('REINFORCEMENT_POLICY_CONFLICT','La política cambió. Recarga antes de guardar.',409);
      const next=revision+1,now=Date.now();
      await c.query(`INSERT INTO subject_tutor_reinforcement_policies(tenant_id,subject_id,revision,config,updated_by,updated_at,offering_id,scope_resolution) VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8)
        ON CONFLICT(tenant_id,subject_id,offering_scope_key) DO UPDATE SET revision=EXCLUDED.revision,config=EXCLUDED.config,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,[p.tenantId,subjectId,next,JSON.stringify(config),p.userId,now,offeringId||null,offeringId?'RESOLVED':'LEGACY_TEMPLATE']);
      return {subjectId,offeringId:offeringId||null,revision:next,config,updatedAt:now};
    });
  }

  async createReinforcementProfile(p:TutorLibraryPrincipal,subjectId:string,planId:string,name:string,group?:{id:string;revision:number;sectionId:string;studentId:string}){
    const clean=name.trim();if(clean.length<2||clean.length>120)throw new TutorRuntimeError('INVALID_TUTOR_NAME','El nombre debe tener entre 2 y 120 caracteres.',400);
    return withTenant(this.pool,p.tenantId,async c=>{
      const plan=(await c.query(`SELECT r.*,cs.teacher_id,cs.id AS section_id,cs.offering_id,cs.scope_resolution FROM remediation_plans r JOIN learning_sessions ls ON ls.tenant_id=r.tenant_id AND ls.id=r.source_session_id
        JOIN workshop_assignments wa ON wa.tenant_id=ls.tenant_id AND wa.id=ls.assignment_id JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id
        WHERE r.tenant_id=$1 AND r.subject_id=$2 AND r.id=$3`,[p.tenantId,subjectId,planId])).rows[0];
      if(!plan||(!admin(p)&&plan.teacher_id!==p.userId))throw new TutorRuntimeError('REMEDIATION_PLAN_NOT_FOUND','No existe un diagnóstico autorizado para esta asignatura.',404);
      if(plan.scope_resolution==='UNRESOLVED')throw new TutorRuntimeError('TUTOR_SCOPE_UNRESOLVED','No se puede crear refuerzo para un diagnóstico cuyo período no se pudo verificar.',409);
      await this.canReadSubject(c,p,subjectId,plan.offering_id||undefined);
      const gaps=typeof plan.gaps==='string'?JSON.parse(plan.gaps):plan.gaps||[];
      if(!['ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL'].includes(plan.status)||!gaps.length)throw new TutorRuntimeError('REMEDIATION_PLAN_NOT_ASSIGNABLE','El diagnóstico no tiene brechas confirmadas vigentes.',409);
      if(group){
        if(group.sectionId!==plan.section_id||group.revision!==Number(plan.source_revision)||group.studentId!==plan.student_id||
           plan.status==='WAITING_REVIEW'||gaps.length!==1)throw new TutorRuntimeError('PLAN_CHANGED','Revisa el diagnóstico actualizado.',409);
        const enrolled=await c.query("SELECT student_id FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND student_id=$3 AND status='ACTIVE' FOR UPDATE",[p.tenantId,group.sectionId,group.studentId]);
        if(!enrolled.rowCount)throw new TutorRuntimeError('NOT_ENROLLED','Matrícula inactiva.',409);
        const counts=(await c.query(`SELECT count(*)::int AS total,
          (SELECT config->>'maxActivePerStudent' FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$4) AS maximum
          FROM subject_tutor_assignments WHERE tenant_id=$1 AND subject_id=$2 AND student_id=$3 AND offering_scope_key=$4
          AND source_plan_id IS NOT NULL AND source_plan_id<>$5 AND status IN ('ASSIGNED','IN_PROGRESS','PENDING_REVIEW')`,
          [p.tenantId,subjectId,plan.student_id,plan.offering_id?'OFFER:'+plan.offering_id:'NULL:LEGACY_TEMPLATE',plan.id])).rows[0];
        if(counts.total>=Number(counts.maximum||DEFAULT_REINFORCEMENT_POLICY.maxActivePerStudent))
          throw new TutorRuntimeError('TUTOR_LIMIT','Se alcanzó el límite de tutores de refuerzo activos.',409);
      }
      const key=crypto.createHash('sha256').update(`${p.tenantId}:${subjectId}:${plan.id}:${plan.source_revision}`).digest('hex');
      const ensurePendingAssignment=async(profileId:string)=>{
        const prior=(await c.query(`SELECT id,status FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND source_revision=$3 AND status NOT IN ('REVOKED','SUPERSEDED') LIMIT 1`,[p.tenantId,plan.id,Number(plan.source_revision)])).rows[0];
        if(prior)return prior;
        const assignmentId=`sta_${crypto.randomUUID()}`;
        const tutor=(await c.query('SELECT offering_scope_key FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[p.tenantId,subjectId,profileId])).rows[0];
        if(!tutor)throw new TutorRuntimeError('TUTOR_NOT_FOUND','No se encontró el tutor.',404);
        return (await c.query(`INSERT INTO subject_tutor_assignments(tenant_id,id,subject_id,profile_id,student_id,section_id,source_plan_id,source_revision,status,scope_snapshot,assigned_by,assigned_at,updated_at,offering_id,scope_resolution,profile_scope_key)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PENDING_REVIEW',$9::jsonb,$10,$11,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING id,status`,
          [p.tenantId,assignmentId,subjectId,profileId,plan.student_id,plan.section_id,plan.id,Number(plan.source_revision),JSON.stringify({profileType:'REINFORCEMENT',source:'TEACHER_CREATED_FROM_DIAGNOSIS',...(group?{groupBatchId:group.id}:{}),sourcePlanId:plan.id,sourceRevision:Number(plan.source_revision),gapIds:gaps.map((g:any)=>g.sourceItemId),objectiveIds:[...new Set(gaps.flatMap((g:any)=>g.learningObjectiveIds||[]))],competencyIds:[...new Set(gaps.flatMap((g:any)=>g.competencyIds||[]))],conceptIds:[...new Set(gaps.flatMap((g:any)=>g.conceptIds||[]))]}),p.userId,Date.now(),plan.offering_id||null,plan.scope_resolution,tutor.offering_scope_key])).rows[0]||null;
      };
      const existing=(await c.query('SELECT id,name,status,offering_id,scope_resolution FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND reinforcement_key=$3',[p.tenantId,subjectId,key])).rows[0];
      if(existing&&(existing.offering_id!==plan.offering_id||existing.scope_resolution!==plan.scope_resolution))throw new TutorRuntimeError('REINFORCEMENT_SCOPE_MISMATCH','El tutor de refuerzo existente pertenece a otra edición.',409);
      if(existing&&group){
        const owned=await c.query(`SELECT 1 FROM subject_tutor_assignments WHERE tenant_id=$1 AND profile_id=$2
          AND scope_snapshot->>'groupBatchId'=$3 AND status NOT IN ('REVOKED','SUPERSEDED')`,[p.tenantId,existing.id,group.id]);
        if(!owned.rowCount)throw new TutorRuntimeError('TUTOR_EXISTS','Hay un tutor previo. Revisa la biblioteca.',409);
      }
      if(existing)return {subjectId,profile:existing,assignment:await ensurePendingAssignment(existing.id),reused:true,sourcePlanId:plan.id,sourceRevision:Number(plan.source_revision)};
      const snap=typeof plan.policy_snapshot==='string'?JSON.parse(plan.policy_snapshot):plan.policy_snapshot||{},scope=snap.tutorScope||{};
      const config={knowledgeMode:['STRICT_DOCS','HYBRID','AI_ONLY'].includes(scope.knowledgeMode)?scope.knowledgeMode:'HYBRID',knowledgeSourceIds:Array.isArray(scope.knowledgeSourceIds)?scope.knowledgeSourceIds:[],tutorRules:Array.isArray(scope.tutorRules)?scope.tutorRules:[],hintGenerationMode:'HYBRID',language:resolveWorkshopLanguage(scope.language),objective:`Acompañar al estudiante en las brechas confirmadas del diagnóstico ${plan.id}.`,concepts:[...new Set(gaps.flatMap((g:any)=>g.conceptIds||[]))].join(', '),prerequisites:'',explainWhen:'Cuando el estudiante necesite avanzar en uno de los objetivos confirmados.',feedbackPolicy:'Reconoce los avances y orienta el siguiente paso sin convertir ayuda recibida en falta de aprendizaje.',adaptationPolicy:'Ajusta el apoyo a la evidencia de esta asignación individual.',interactionPolicy:scope.interactionPolicy||'Una pregunta orientadora por turno centrada en la brecha confirmada.',outOfScope:'No evaluar ni revelar información de otros estudiantes o del diagnóstico fuera de alcance.',hintsPolicy:scope.hintsPolicy||'Pistas graduales focalizadas exclusivamente en los conceptos confirmados.'};
      const id=`stp_${crypto.randomUUID()}`,now=Date.now();
      await c.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,reinforcement_key,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,'DRAFT',FALSE,1,$5,$6,$6,'REINFORCEMENT','TEACHER','SELECTED_STUDENTS',$7,$8,$9)`,[id,p.tenantId,subjectId,clean,p.userId,now,key,plan.offering_id||null,plan.scope_resolution]);
      await c.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at) VALUES($1,$2,$3,1,$4::jsonb,$5,$6)`,[p.tenantId,subjectId,id,JSON.stringify(config),p.userId,now]);
      const assignment=await ensurePendingAssignment(id);
      return {subjectId,profile:{id,name:clean,status:'DRAFT',type:'REINFORCEMENT',origin:'TEACHER',currentVersionNumber:1},assignment:assignment||null,sourcePlanId:plan.id,sourceRevision:Number(plan.source_revision),config};
    });
  }
}
