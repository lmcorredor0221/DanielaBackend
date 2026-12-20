import type pg from 'pg';
import { aggregateSectionWorkshopGrade } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { evaluationDto,EvaluationNotFoundError } from './review-context.js';
import { PgItemResultRepository,publicItemResult } from '../../infrastructure/pg/item-result.repo.js';
import { PgRecoveryRepository } from '../../infrastructure/pg/recovery.repo.js';
import { PgCohortCalibrationRepository } from '../../infrastructure/pg/cohort-calibration.repo.js';
import { AcademicOfferingAccessService } from '../academic/subject-offering-access.service.js';
export interface EvaluationReader {tenantId:string;userId:string;role:string;isSuperAdmin?:boolean}
const isAdmin=(p:EvaluationReader)=>p.role==='admin'||p.isSuperAdmin===true;
const decimalUnits=(value:string)=>{const match=String(value).match(/^(-?)(\d+)(?:\.(\d{1,4}))?$/);if(!match)return 0n;const units=BigInt(match[2])*10000n+BigInt((match[3]||'').padEnd(4,'0'));return match[1]==='-'?-units:units};
const decimalText=(units:bigint)=>{const sign=units<0n?'-':'',absolute=units<0n?-units:units;return `${sign}${absolute/10000n}.${String(absolute%10000n).padStart(4,'0')}`};
const calibrationDto=(increments:Array<{appliedDelta:string}> = [])=>({
  adjusted:increments.length>0,activeAdjustmentCount:increments.length,
  activeDeltaExact:decimalText(increments.reduce((total,item)=>total+decimalUnits(item.appliedDelta),0n))
});
const query=`SELECT e.*,s.scoring_policy,s.version AS session_revision,s.started_at AS session_started_at,a.section_id,w.title AS workshop_title,c.teacher_id,
  g.id AS grade_id,g.score AS published_grade,g.grade_revision,g.base_score,u.name AS student_name,u.email AS student_email,
  latest.proposal,latest.audit_trail
  FROM final_evaluations e JOIN learning_sessions s ON s.tenant_id=e.tenant_id AND s.id=e.session_id
  JOIN workshop_assignments a ON a.tenant_id=e.tenant_id AND a.id=e.assignment_id
  JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
  JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
  JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id
  LEFT JOIN grades g ON g.tenant_id=e.tenant_id AND g.assignment_id=e.assignment_id AND g.student_id=e.student_id AND g.is_published=TRUE
    AND EXISTS(SELECT 1 FROM grade_revisions gr WHERE gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id AND gr.session_id=e.session_id)
  LEFT JOIN LATERAL(SELECT proposal,audit_trail FROM evaluation_runs r WHERE r.tenant_id=e.tenant_id AND r.session_id=e.session_id
    ORDER BY CASE WHEN r.policy_version='question-help-1' THEN (r.audit_trail->>'sessionRevision')::integer ELSE 0 END DESC,r.created_at DESC,r.id DESC LIMIT 1) latest ON TRUE`;

export class EvaluationQueryService {
  private readonly academicAccess:AcademicOfferingAccessService;
  constructor(private readonly pool:pg.Pool){this.academicAccess=new AcademicOfferingAccessService(pool);}
  private calibrationMap(client:pg.PoolClient,tenantId:string,rows:any[]){
    const gradeIds=[...new Set(rows.map(row=>Object.hasOwn(row,'grade_id')?row.grade_id:row.id).filter((id:any)=>typeof id==='string'))];
    return PgCohortCalibrationRepository.activeIncrementsForGradesWithinTransaction(client,tenantId,gradeIds);
  }
  async sectionResults(p:EvaluationReader,sectionId:string,studentId?:string,paging?:{limit:number;cursor?:{name:string;id:string}}) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const ranges=isAdmin(p)?[]:await this.academicAccess.teacherReadRangesInTransaction(client,p.tenantId,p.userId,sectionId);
      if(!isAdmin(p)&&!ranges.length)throw new EvaluationNotFoundError('Sección no encontrada');
      const currentTeacher=ranges.some(range=>range.grantKind==='CURRENT_ASSIGNMENT'&&range.validTo===null);
      if(studentId&&paging)throw new EvaluationNotFoundError('La consulta por estudiante no admite paginación de grupo.');
      let pageStudentIds:string[]|null=null;
      let page:{limit:number;hasMore:boolean;nextCursor:{name:string;id:string}|null}|undefined;
      if(paging){
        const pageParams:any[]=[p.tenantId,sectionId,currentTeacher,isAdmin(p),p.userId];
        let cursorFilter='';
        if(paging.cursor){pageParams.push(paging.cursor.name,paging.cursor.id);cursorFilter=`AND (u.name,u.id)>($${pageParams.length-1}::varchar,$${pageParams.length}::varchar)`}
        pageParams.push(paging.limit+1);
        const pageResult=await client.query(`SELECT DISTINCT u.id,u.name
          FROM enrollments en JOIN users u ON u.tenant_id=en.tenant_id AND u.id=en.student_id
          WHERE en.tenant_id=$1 AND en.section_id=$2
            AND ((($3::boolean OR $4::boolean) AND en.status='ACTIVE') OR EXISTS(
              SELECT 1 FROM learning_sessions ls JOIN workshop_assignments sa ON sa.tenant_id=ls.tenant_id AND sa.id=ls.assignment_id
              WHERE ls.tenant_id=en.tenant_id AND ls.student_id=en.student_id AND sa.section_id=en.section_id
                AND ($4::boolean OR EXISTS(SELECT 1 FROM section_teacher_assignments sta WHERE sta.tenant_id=ls.tenant_id
                  AND sta.section_id=sa.section_id AND sta.teacher_id=$5 AND sta.revoked_at IS NULL
                  AND ls.started_at>=sta.valid_from AND (sta.valid_to IS NULL OR ls.started_at<sta.valid_to)))
            ))
            AND EXISTS(SELECT 1 FROM workshop_assignments pa WHERE pa.tenant_id=en.tenant_id AND pa.section_id=en.section_id AND pa.status='PUBLISHED'
              AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients par WHERE par.tenant_id=pa.tenant_id AND par.assignment_id=pa.id)
                OR EXISTS(SELECT 1 FROM workshop_assignment_recipients par WHERE par.tenant_id=pa.tenant_id AND par.assignment_id=pa.id AND par.student_id=en.student_id)))
            ${cursorFilter}
          ORDER BY u.name,u.id LIMIT $${pageParams.length}`,pageParams);
        const hasMore=pageResult.rows.length>paging.limit,pageRows=pageResult.rows.slice(0,paging.limit),last=pageRows[pageRows.length-1];
        pageStudentIds=pageRows.map((row:any)=>row.id);
        page={limit:paging.limit,hasMore,nextCursor:hasMore&&last?{name:String(last.name),id:String(last.id)}:null};
      }
      const section=(await client.query(`SELECT c.id,c.group_name,c.subject_id,s.name AS subject_name,c.period_id,c.capacity,c.teacher_id,
        COUNT(e.id) FILTER(WHERE e.status='ACTIVE')::int AS active_enrollments
        FROM class_sections c JOIN subjects s ON s.tenant_id=c.tenant_id AND s.id=c.subject_id
        LEFT JOIN enrollments e ON e.tenant_id=c.tenant_id AND e.section_id=c.id
        WHERE c.tenant_id=$1 AND c.id=$2 GROUP BY c.id,s.name`,[p.tenantId,sectionId])).rows[0];
      if(!section)throw new EvaluationNotFoundError('Sección no encontrada');
      const assignmentsRows=(await client.query(`SELECT a.id,a.workshop_id,a.published_version_number,a.weight,a.is_graded,a.due_date,w.title
        FROM workshop_assignments a JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
        WHERE a.tenant_id=$1 AND a.section_id=$2 AND a.status='PUBLISHED' ORDER BY a.due_date,a.id`,[p.tenantId,sectionId])).rows;
      const rows=(await client.query(`SELECT u.id AS student_id,u.name AS student_name,u.email AS student_email,
        a.id AS assignment_id,a.workshop_id,a.published_version_number,a.weight,a.is_graded,a.due_date,
        w.title AS workshop_title,ses.id AS session_id,ses.status AS session_status,ses.started_at AS session_started_at,ses.last_activity_at,ses.total_attempts,ses.total_hints,
        COALESCE(item_counts.resolved_count,0)::int AS resolved_count,COALESCE(item_counts.total_count,0)::int AS total_count,
        ev.id AS evaluation_id,ev.status AS evaluation_status,ev.decision AS evaluation_decision,
        g.id AS grade_id,g.score AS published_score,g.grade_revision,g.base_score
        FROM enrollments en JOIN users u ON u.tenant_id=en.tenant_id AND u.id=en.student_id
        JOIN workshop_assignments a ON a.tenant_id=en.tenant_id AND a.section_id=en.section_id AND a.status='PUBLISHED'
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
        LEFT JOIN LATERAL(SELECT ls.* FROM learning_sessions ls WHERE ls.tenant_id=a.tenant_id AND ls.assignment_id=a.id AND ls.student_id=u.id
          AND ($5::boolean OR EXISTS(SELECT 1 FROM section_teacher_assignments sta WHERE sta.tenant_id=ls.tenant_id AND sta.section_id=a.section_id
            AND sta.teacher_id=$3 AND sta.revoked_at IS NULL AND ls.started_at>=sta.valid_from AND (sta.valid_to IS NULL OR ls.started_at<sta.valid_to)))
          ORDER BY ls.started_at DESC,ls.id DESC LIMIT 1) ses ON TRUE
        LEFT JOIN LATERAL(SELECT count(*) FILTER(WHERE r.status IN('CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED')) AS resolved_count,
          count(*) AS total_count FROM workshop_item_results r WHERE r.tenant_id=a.tenant_id AND r.session_id=ses.id) item_counts ON TRUE
        LEFT JOIN LATERAL(SELECT f.id,f.status,f.decision FROM final_evaluations f WHERE f.tenant_id=a.tenant_id AND f.session_id=ses.id
          ORDER BY f.created_at DESC,f.id DESC LIMIT 1) ev ON TRUE
        LEFT JOIN grades g ON g.tenant_id=a.tenant_id AND g.assignment_id=a.id AND g.student_id=u.id AND g.is_published=TRUE
          AND ses.id IS NOT NULL AND EXISTS(SELECT 1 FROM grade_revisions gr WHERE gr.tenant_id=g.tenant_id
            AND gr.id=g.grade_revision_id AND gr.session_id=ses.id)
        WHERE en.tenant_id=$1 AND en.section_id=$2 AND ($6::varchar IS NULL OR u.id=$6)
          AND ($7::varchar[] IS NULL OR u.id=ANY($7::varchar[]))
          AND (en.status='ACTIVE' OR ses.id IS NOT NULL)
          AND ($4::boolean OR $5::boolean OR ses.id IS NOT NULL)
          AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients ar WHERE ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id)
            OR EXISTS(SELECT 1 FROM workshop_assignment_recipients ar WHERE ar.tenant_id=a.tenant_id AND ar.assignment_id=a.id AND ar.student_id=u.id))
        ORDER BY u.name,a.due_date,a.id`,[p.tenantId,sectionId,p.userId,currentTeacher,isAdmin(p),studentId||null,pageStudentIds])).rows;
      const calibrations=await this.calibrationMap(client,p.tenantId,rows);
      const visibleAssignmentIds=new Set(rows.map((row:any)=>row.assignment_id));
      const assignments=new Map<string,any>(assignmentsRows.filter((row:any)=>visibleAssignmentIds.has(row.id)).map((row:any)=>[row.id,{id:row.id,workshopId:row.workshop_id,title:row.title,
        publishedVersion:Number(row.published_version_number),weight:Number(row.weight),isGraded:Boolean(row.is_graded),dueAt:Number(row.due_date)}]));
      const students=new Map<string,any>();
      for(const row of rows){
        if(!students.has(row.student_id))students.set(row.student_id,{id:row.student_id,name:row.student_name,email:row.student_email,assignments:[]});
        students.get(row.student_id).assignments.push({assignmentId:row.assignment_id,title:row.workshop_title,sessionId:row.session_id||null,
          sessionStatus:row.session_status||'NOT_STARTED',lastActivityAt:row.last_activity_at==null?null:Number(row.last_activity_at),
          totalAttempts:Number(row.total_attempts||0),totalHints:Number(row.total_hints||0),resolvedItems:Number(row.resolved_count||0),totalItems:Number(row.total_count||0),
          evaluationId:row.evaluation_id||null,evaluationStatus:row.evaluation_status||null,evaluationDecision:row.evaluation_decision||null,
          publishedGrade:row.published_score==null?null:Number(row.published_score),gradeRevision:row.grade_revision==null?null:Number(row.grade_revision),
          baseScore:row.base_score==null?null:Number(row.base_score),calibration:calibrationDto(calibrations.get(row.grade_id)||[])});
      }
      return {section:{id:section.id,groupName:section.group_name,subjectId:section.subject_id,subjectName:section.subject_name,periodId:section.period_id,
        capacity:Number(section.capacity),activeEnrollments:currentTeacher||isAdmin(p)?Number(section.active_enrollments):(studentId||paging?null:students.size)},assignments:[...assignments.values()],students:[...students.values()],...(page?{page}:{})};
    });
  }
  private async teacherDto(client:pg.PoolClient,row:any,calibrations:Array<{appliedDelta:string}> = []) {
    return {...evaluationDto(row),studentName:row.student_name,studentEmail:row.student_email,workshopTitle:row.workshop_title,
      publishedGrade:row.published_grade==null?null:Number(row.published_grade),gradeRevision:Number(row.grade_revision||0),
      baseScore:row.base_score==null?null:Number(row.base_score),
      calibration:calibrationDto(calibrations),
      proposal:row.scoring_policy==='QUESTION_HELP_V1'&&Number(row.audit_trail?.sessionRevision)!==Number(row.session_revision)?null:row.proposal||null,
      automaticDecision:row.audit_trail?.result?.automaticDecision||null,
      itemResults:row.scoring_policy==='QUESTION_HELP_V1'?(await PgItemResultRepository.list(client,row.tenant_id,row.session_id)).map(publicItemResult):[]};
  }
  async detail(p:EvaluationReader,id:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const row=(await client.query(`${query} WHERE e.tenant_id=$1 AND e.id=$2`,[p.tenantId,id])).rows[0];
      if(!row) throw new EvaluationNotFoundError();
      const calibrations=(await this.calibrationMap(client,p.tenantId,[row])).get(row.grade_id)||[];
      if(p.role==='estudiante') {
        if(row.student_id!==p.userId||row.published_grade==null) throw new EvaluationNotFoundError();
        return {id:row.id,assignmentId:row.assignment_id,sessionId:row.session_id,status:'PUBLISHED',finalScore:Number(row.published_grade),
          finalScoreExact:String(row.published_grade),gradeRevision:Number(row.grade_revision||0),baseScore:row.base_score==null?null:Number(row.base_score),
          calibration:calibrationDto(calibrations),teacherNote:row.status==='PUBLISHED'?row.teacher_note:null,
          revisionPending:row.status!=='PUBLISHED'};
      }
      if(!isAdmin(p))await this.academicAccess.assertHistoricalReadAllowedInTransaction(client,{tenantId:p.tenantId,teacherId:p.userId,
        sectionId:row.section_id,occurredAt:Number(row.session_started_at)});
      return this.teacherDto(client,row,calibrations);
    });
  }
  async section(p:EvaluationReader,sectionId:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const ranges=isAdmin(p)?[]:await this.academicAccess.teacherReadRangesInTransaction(client,p.tenantId,p.userId,sectionId);
      if(!isAdmin(p)&&!ranges.length)throw new EvaluationNotFoundError('Sección no encontrada');
      const rows=(await client.query(`${query} WHERE e.tenant_id=$1 AND a.section_id=$2 ORDER BY e.created_at DESC`,[p.tenantId,sectionId])).rows
        .filter((row:any)=>isAdmin(p)||ranges.some((range:any)=>range.validFrom<=Number(row.session_started_at)
          &&(range.validTo===null||Number(row.session_started_at)<range.validTo)));
      const calibrations=await this.calibrationMap(client,p.tenantId,rows);
      const evaluations=[];
      for(const row of rows) evaluations.push(await this.teacherDto(client,row,calibrations.get(row.grade_id)||[]));
      return evaluations;
    });
  }
  async sectionPage(p:EvaluationReader,sectionId:string,paging:{limit:number;cursor?:{createdAt:string;id:string}}) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const ranges=isAdmin(p)?[]:await this.academicAccess.teacherReadRangesInTransaction(client,p.tenantId,p.userId,sectionId);
      if(!isAdmin(p)&&!ranges.length)throw new EvaluationNotFoundError('Sección no encontrada');
      const params:any[]=[p.tenantId,sectionId];
      let accessFilter='';
      if(!isAdmin(p)){
        const allowedRanges=ranges.map(range=>{
          params.push(range.validFrom);const fromIndex=params.length;
          const upper=range.validTo==null?'':(params.push(range.validTo),` AND s.started_at < $${params.length}`);
          return `(s.started_at >= $${fromIndex}${upper})`;
        });
        accessFilter=`AND (${allowedRanges.join(' OR ')})`;
      }
      let cursorFilter='';
      if(paging.cursor){params.push(paging.cursor.createdAt,paging.cursor.id);cursorFilter=`AND (e.created_at,e.id)<($${params.length-1}::bigint,$${params.length}::varchar)`}
      params.push(paging.limit+1);
      const result=await client.query(`SELECT e.id,e.student_id AS "studentId",u.name AS "studentName",u.email AS "studentEmail",
          e.assignment_id AS "assignmentId",e.session_id AS "sessionId",e.status,e.review_revision AS revision,
          e.created_at AS "createdAt",w.title AS "workshopTitle"
        FROM final_evaluations e
        JOIN learning_sessions s ON s.tenant_id=e.tenant_id AND s.id=e.session_id
        JOIN workshop_assignments a ON a.tenant_id=e.tenant_id AND a.id=e.assignment_id
        JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id
        JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
        WHERE e.tenant_id=$1 AND a.section_id=$2 ${accessFilter} ${cursorFilter}
        ORDER BY e.created_at DESC,e.id DESC LIMIT $${params.length}`,params);
      const hasMore=result.rows.length>paging.limit,rows=result.rows.slice(0,paging.limit),last=rows[rows.length-1];
      return {evaluations:rows,page:{limit:paging.limit,hasMore,nextCursor:hasMore&&last?{createdAt:String(last.createdAt),id:String(last.id)}:null}};
    });
  }
  async status(p:EvaluationReader,sessionId:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const row=(await client.query(`SELECT s.id,s.student_id,s.status AS session_status,s.started_at,a.section_id,c.teacher_id,e.id AS evaluation_id,e.status,e.review_revision,
        g.id AS grade_id,g.score,g.grade_revision,g.base_score FROM learning_sessions s JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        LEFT JOIN final_evaluations e ON e.tenant_id=s.tenant_id AND e.session_id=s.id
        LEFT JOIN grades g ON g.tenant_id=s.tenant_id AND g.assignment_id=s.assignment_id AND g.student_id=s.student_id AND g.is_published=TRUE
          AND EXISTS(SELECT 1 FROM grade_revisions gr WHERE gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id AND gr.session_id=s.id)
        WHERE s.tenant_id=$1 AND s.id=$2`,[p.tenantId,sessionId])).rows[0];
      if(!row||(p.role==='estudiante'?row.student_id!==p.userId:false)) throw new EvaluationNotFoundError();
      const calibrations=(await this.calibrationMap(client,p.tenantId,[row])).get(row.grade_id)||[];
      if(p.role!=='estudiante'&&!isAdmin(p))await this.academicAccess.assertHistoricalReadAllowedInTransaction(client,{tenantId:p.tenantId,
        teacherId:p.userId,sectionId:row.section_id,occurredAt:Number(row.started_at)});
      return {status:row.status||(row.session_status==='COMPLETED'?'PENDING':'NOT_STARTED'),evaluationId:row.evaluation_id||null,
        revision:Number(row.review_revision||0),finalScore:row.score==null?null:Number(row.score),finalScoreExact:row.score==null?null:String(row.score),
        gradeRevision:Number(row.grade_revision||0),baseScore:row.base_score==null?null:Number(row.base_score),
        calibration:calibrationDto(calibrations),revisionPending:row.score!=null&&row.status!=='PUBLISHED'};
    });
  }
  async myGrades(p:EvaluationReader,sectionId?:string): Promise<any[]>;
  async myGrades(p:EvaluationReader,sectionId:string|undefined,paging:{limit:number;cursor?:{publishedAt:string;id:string}}): Promise<{grades:any[];page:{limit:number;nextCursor:{publishedAt:string;id:string}|null;hasMore:boolean}}>;
  async myGrades(p:EvaluationReader,sectionId?:string,paging?:{limit:number;cursor?:{publishedAt:string;id:string}}): Promise<any[]|{grades:any[];page:{limit:number;nextCursor:{publishedAt:string;id:string}|null;hasMore:boolean}}> {
    return withTenant(this.pool,p.tenantId,async client=>{
      if(sectionId){
        if(p.role!=='estudiante')throw new EvaluationNotFoundError();
        const enrollment=(await client.query(`SELECT 1 FROM enrollments WHERE tenant_id=$1 AND student_id=$2 AND section_id=$3 LIMIT 1`,
          [p.tenantId,p.userId,sectionId])).rowCount;
        if(!enrollment)throw new EvaluationNotFoundError();
      }
      const params:any[]=[p.tenantId,p.userId,sectionId||null];
      let cursorFilter='';
      if(paging?.cursor){params.push(paging.cursor.publishedAt,paging.cursor.id);cursorFilter=`AND (g.published_at,g.id)<($${params.length-1}::bigint,$${params.length}::varchar)`}
      if(paging)params.push(paging.limit+1);
      let rows=(await client.query(`SELECT g.*,a.is_graded,e.id AS evaluation_id,e.session_id,e.status,e.confirmed_level,e.teacher_note,e.reviewed_at,w.title,s.name AS subject_name,
          ss.policy_snapshot AS source_policy_snapshot,ledger.recovery_credits,
          (SELECT jsonb_build_object('state',m.record->>'state','message',m.record->>'message',
            'target',m.record->'target','mode',m.record->>'mode','trial',m.record->'trial',
            'total',jsonb_array_length(m.record->'steps'),'closed',(SELECT count(*) FROM jsonb_array_elements(m.record->'steps') step WHERE (step->>'closed')::boolean))
           FROM mastery_recovery_events m WHERE m.tenant_id=g.tenant_id AND m.session_id=ss.id AND m.source_version=ss.version
           ORDER BY m.seq DESC LIMIT 1) AS closure
        FROM grades g JOIN workshop_assignments a ON a.tenant_id=g.tenant_id AND a.id=g.assignment_id
        JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id JOIN subjects s ON s.tenant_id=w.tenant_id AND s.id=w.subject_id
        LEFT JOIN LATERAL(SELECT * FROM final_evaluations f WHERE f.tenant_id=g.tenant_id AND f.assignment_id=g.assignment_id AND f.student_id=g.student_id
          ORDER BY f.created_at DESC LIMIT 1)e ON TRUE
        LEFT JOIN learning_sessions ss ON ss.tenant_id=e.tenant_id AND ss.id=e.session_id
        LEFT JOIN LATERAL(SELECT json_agg(json_build_object('id',rc.id,'sourceItemId',rc.source_item_id,'remediationSessionId',rc.remediation_session_id,
          'sourceRevision',rc.source_revision,'remediationRevision',rc.remediation_revision,'exactPoints',rc.exact_points::text,
          'publishedDelta',rc.published_delta::text,'compensatesId',rc.compensates_id,'createdAt',rc.created_at) ORDER BY rc.created_at,rc.id) AS recovery_credits
          FROM recovery_credits rc WHERE rc.tenant_id=g.tenant_id AND rc.source_session_id=ss.id) ledger ON TRUE
        WHERE g.tenant_id=$1 AND g.student_id=$2 AND g.is_published=TRUE
          AND ($3::varchar IS NULL OR g.section_id=$3) ${cursorFilter}
        ORDER BY g.published_at DESC,g.id DESC ${paging?`LIMIT $${params.length}`:''}` ,params)).rows;
      const hasMore=Boolean(paging&&rows.length>paging.limit);
      if(paging)rows=rows.slice(0,paging.limit);
      const calibrations=await this.calibrationMap(client,p.tenantId,rows);
      const grades=rows.map(row=>{const rawPolicy=row.source_policy_snapshot;const sourcePolicy=typeof rawPolicy==='string'?JSON.parse(rawPolicy):rawPolicy||{};
        return {id:row.evaluation_id||row.id,assignmentId:row.assignment_id,sessionId:row.session_id,sectionId:row.section_id,closure:row.closure,
        workshopTitle:row.title,subjectName:row.subject_name,isGraded:row.is_graded,finalScore:Number(row.score),finalScoreExact:String(row.score),
        baseScore:row.base_score==null?null:Number(row.base_score),baseScoreExact:row.base_score==null?null:String(row.base_score),gradeRevision:Number(row.grade_revision),revisionPending:row.status!=='PUBLISHED',
        calibration:calibrationDto(calibrations.get(row.id)||[]),
        recoveryCredits:Array.isArray(row.recovery_credits)?row.recovery_credits:[],
        recoveryPolicy:sourcePolicy?.policy?.recovery||null,
        confirmedLevel:row.confirmed_level==null?null:Number(row.confirmed_level),teacherNote:row.status==='PUBLISHED'?row.teacher_note:null,reviewedAt:row.reviewed_at==null?null:Number(row.reviewed_at)};
      });
      if(!paging)return grades;
      const last=rows[rows.length-1];
      return {grades,page:{limit:paging.limit,hasMore,nextCursor:hasMore&&last?{publishedAt:String(last.published_at),id:String(last.id)}:null}};
    });
  }
  async recovery(p:EvaluationReader,sessionId:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const row=(await client.query(`SELECT s.student_id,s.started_at,a.section_id,c.teacher_id,s.policy_snapshot FROM learning_sessions s
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
        WHERE s.tenant_id=$1 AND s.id=$2`,[p.tenantId,sessionId])).rows[0];
      if(!row||(p.role==='estudiante'?row.student_id!==p.userId:false)) throw new EvaluationNotFoundError();
      if(p.role!=='estudiante'&&!isAdmin(p))await this.academicAccess.assertHistoricalReadAllowedInTransaction(client,{tenantId:p.tenantId,
        teacherId:p.userId,sectionId:row.section_id,occurredAt:Number(row.started_at)});
      const credits=await PgRecoveryRepository.listBySourceSession(client,p.tenantId,sessionId);
      const rawPolicy=row.policy_snapshot,sourcePolicy=typeof rawPolicy==='string'?JSON.parse(rawPolicy):rawPolicy||{};
      return {sessionId,credits,recoveryPolicy:sourcePolicy?.policy?.recovery||null};
    });
  }
  async course(p:EvaluationReader,sectionId:string,studentId:string) {
    return withTenant(this.pool,p.tenantId,async client=>{
      const section=(await client.query('SELECT * FROM class_sections WHERE tenant_id=$1 AND id=$2',[p.tenantId,sectionId])).rows[0];
      if(!section||(p.role==='estudiante'&&p.userId!==studentId)) throw new EvaluationNotFoundError();
      const ranges=p.role==='estudiante'||isAdmin(p)?[]:await this.academicAccess.teacherReadRangesInTransaction(client,p.tenantId,p.userId,sectionId);
      if(p.role!=='estudiante'&&!isAdmin(p)&&!ranges.length)throw new EvaluationNotFoundError();
      const enrollment=await client.query('SELECT id FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND student_id=$3',[p.tenantId,sectionId,studentId]);
      if(!enrollment.rowCount) throw new EvaluationNotFoundError();
      const rows=(await client.query(`SELECT a.id AS "assignmentId",a.weight,a.is_graded AS "isGraded",g.score AS "publishedScore",ss.started_at AS "sessionStartedAt"
        FROM workshop_assignments a
        LEFT JOIN LATERAL(SELECT f.session_id FROM final_evaluations f WHERE f.tenant_id=a.tenant_id AND f.assignment_id=a.id AND f.student_id=$3
          ORDER BY f.created_at DESC,f.id DESC LIMIT 1) e ON TRUE
        LEFT JOIN grades g ON g.tenant_id=a.tenant_id AND g.assignment_id=a.id AND g.student_id=$3 AND g.is_published=TRUE
          AND EXISTS(SELECT 1 FROM grade_revisions gr WHERE gr.tenant_id=g.tenant_id AND gr.id=g.grade_revision_id AND gr.session_id=e.session_id)
        LEFT JOIN learning_sessions ss ON ss.tenant_id=a.tenant_id AND ss.id=e.session_id
        WHERE a.tenant_id=$1 AND a.section_id=$2 AND a.status='PUBLISHED'
          AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients r WHERE r.tenant_id=a.tenant_id AND r.assignment_id=a.id)
            OR EXISTS(SELECT 1 FROM workshop_assignment_recipients r WHERE r.tenant_id=a.tenant_id AND r.assignment_id=a.id AND r.student_id=$3))`,
        [p.tenantId,sectionId,studentId])).rows.filter((row:any)=>p.role==='estudiante'||isAdmin(p)||ranges.some((range:any)=>
          range.validFrom<=Number(row.sessionStartedAt)&&(range.validTo===null||Number(row.sessionStartedAt)<range.validTo)));
      if(p.role!=='estudiante'&&!isAdmin(p)&&!rows.length)throw new EvaluationNotFoundError();
      const snapshot=section.grading_policy_snapshot;
      const decimals=snapshot?.policy?.decimals??snapshot?.decimals??1;
      return {...aggregateSectionWorkshopGrade(rows,{decimals,scheme:snapshot?.gradingScheme}),sectionId,studentId,decimals,policyRevision:snapshot?.revision??null};
    });
  }
}
