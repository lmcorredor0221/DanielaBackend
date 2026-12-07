import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { SubjectTutorService } from '../src/application/subject-tutor.ts';
import { TutorRuntime } from '../src/application/tutor-runtime.ts';
import { TutorLibraryService } from '../src/application/tutor-library.service.ts';

const TEST_URL='postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';

test('biblioteca administra perfiles, asignaciones individuales y evidencias idempotentes dentro del alcance docente', {timeout:60000}, async()=>{
  const runtime=new TutorRuntime({
    retrieve:async()=>({knowledgeMode:'AI_ONLY',retrieved:[],coverage:0,ragContextBlock:'',governanceClause:'',isBlockedByStrictDocs:false,refusalMessage:''}),
    dispatch:async()=>({status:'COMPLETED',modelMetadata:{provider:'fixture'},output:{reply:JSON.stringify({reply:'Respuesta de prueba',action:'socratic_question'})}})
  } as any);
  await withTestDb(async pool=>{
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const tenant=`library_${suffix}`,teacher=`teacher_${suffix}`,otherTeacher=`other_teacher_${suffix}`;
    const student=`student_${suffix}`,peer=`peer_${suffix}`,subject=`subject_${suffix}`,faculty=`faculty_${suffix}`,period=`period_${suffix}`;
    const section=`section_${suffix}`,otherSection=`other_section_${suffix}`;
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,'fixture.invalid',$2,$2)`,[tenant,now]);
    for(const [id,role] of [[teacher,'docente'],[otherTeacher,'docente'],[student,'estudiante'],[peer,'estudiante']] as const)
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`,[id,tenant,`${id}@fixture.invalid`,role,now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)`,[faculty,tenant]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,$1,'Biblioteca',3,'{}')`,[subject,tenant,faculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,TRUE,$3,$4)`,[period,tenant,now-10000,now+100000]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'A',$4,'{}',$5),($6,$2,$3,'B',$4,'{}',$7)`,[section,tenant,subject,period,teacher,otherSection,otherTeacher]);
    for(const [user,sec] of [[student,section],[peer,section]] as const)
      await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)`,[`enrollment_${user}`,tenant,user,subject,sec,now]);

    const teacherPrincipal={tenantId:tenant,userId:teacher,role:'docente'};
    const studentPrincipal={tenantId:tenant,userId:student,role:'estudiante'};
    const peerPrincipal={tenantId:tenant,userId:peer,role:'estudiante'};
    const tutorService=new SubjectTutorService(pool as any,runtime as any),library=new TutorLibraryService(pool as any);
    const created=await tutorService.createTutor(teacherPrincipal,subject,{name:'Refuerzo individual de prueba',audienceScope:'SELECTED_STUDENTS'});
    await tutorService.createTutor(teacherPrincipal,subject,{name:'Segundo tutor para paginación',audienceScope:'ALL_SUBJECT'});
    const config={knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],objective:'Explicar una idea de forma gradual',concepts:'Idea clave',tutorRules:[],language:'es'};
    await tutorService.saveConfig(teacherPrincipal,subject,config,created.profile.id);
    const draft=await tutorService.getDraft(teacherPrincipal,subject,created.profile.id);
    await tutorService.activateDraft(teacherPrincipal,subject,created.profile.id,Number(draft.draft.revision),crypto.randomUUID());

    const catalog=await library.list(teacherPrincipal,{subjectId:subject,type:'SUBJECT'});
    assert.ok(catalog.tutors.some((item:any)=>item.id===created.profile.id),'el tutor aparece en la biblioteca filtrada por tipo y materia');
    const firstPage=await library.list(teacherPrincipal,{subjectId:subject,limit:1});
    assert.equal(firstPage.tutors.length,1);
    assert.ok(firstPage.nextCursor,'la biblioteca expone un cursor cuando existen más perfiles');
    const secondPage=await library.list(teacherPrincipal,{subjectId:subject,limit:1,cursor:firstPage.nextCursor});
    assert.equal(secondPage.tutors.length,1);
    assert.notEqual(firstPage.tutors[0].id,secondPage.tutors[0].id,'las páginas no repiten el mismo tutor');
    assert.deepEqual((await library.eligibleStudents(teacherPrincipal,subject)).students.map((row:any)=>row.studentId).sort(),[student,peer].sort());
    assert.equal((await library.eligibleStudents({tenantId:tenant,userId:otherTeacher,role:'docente'},subject)).students.length,0,
      'un docente de otra sección no recibe estudiantes que no están en su sección');

    const assigned=await library.assign(teacherPrincipal,subject,created.profile.id,{studentIds:[student],sectionId:section});
    assert.equal(assigned.assignments.length,1);
    const assignmentId=assigned.assignments[0].id;
    const pausedProfile=await library.lifecycle(teacherPrincipal,subject,created.profile.id,'pause','pausa de prueba');
    assert.equal(pausedProfile.status,'PAUSED');
    assert.equal((await library.assignments(teacherPrincipal,subject,created.profile.id)).assignments[0].status,'PAUSED','pausar el perfil suspende las asignaciones activas');
    const resumedProfile=await library.lifecycle(teacherPrincipal,subject,created.profile.id,'resume','reanudar prueba');
    assert.equal(resumedProfile.status,'ACTIVE','reanudar hace disponible el perfil');
    assert.equal((await library.assignments(teacherPrincipal,subject,created.profile.id)).assignments[0].status,'PAUSED','reanudar no reactiva asignaciones automáticamente');
    await assert.rejects(library.lifecycle(teacherPrincipal,subject,created.profile.id,'restore','restaurar prueba'),{code:'TUTOR_INVALID_LIFECYCLE_TRANSITION'});
    const pausedAssignment=(await library.assignments(teacherPrincipal,subject,created.profile.id)).assignments[0];
    await library.updateAssignment(teacherPrincipal,subject,assignmentId,{status:'IN_PROGRESS',expectedUpdatedAt:Number(pausedAssignment.updatedAt)});
    assert.equal((await library.assignments({tenantId:tenant,userId:otherTeacher,role:'docente'},subject,created.profile.id)).assignments.length,0,
      'el progreso individual solo aparece a docentes de la sección asignada');
    await assert.rejects(tutorService.startConversation(peerPrincipal,subject,created.profile.id),{code:'TUTOR_ASSIGNMENT_REQUIRED'});
    const conversation=await tutorService.startConversation(studentPrincipal,subject,created.profile.id);
    assert.ok(conversation.conversationId,'el estudiante asignado puede iniciar su conversación');

    const evidence={objectiveId:'objective_1',evidenceId:'workshop_item_result_1',sourceRevision:1,achievementBps:8000,independence:'ASSISTED',eventSource:'REINFORCEMENT_CHECK'};
    const recorded=await library.recordProgress(teacherPrincipal,subject,assignmentId,evidence);
    const replay=await library.recordProgress(teacherPrincipal,subject,assignmentId,evidence);
    assert.equal(recorded.recorded,true);
    assert.equal(replay.reused,true,'repetir el mismo recibo no duplica evidencia');
    assert.equal((await library.assignments(teacherPrincipal,subject,created.profile.id)).assignments[0].checkedObjectives,1);
    const progress=await library.progress(teacherPrincipal,subject,created.profile.id);
    assert.equal(progress.summary.withEvidence,1);
    assert.equal(progress.progress.length,1);
    const appendOnly=await pool.query(`SELECT has_table_privilege('app_rw','subject_tutor_progress_events','UPDATE') AS can_update,has_table_privilege('app_rw','subject_tutor_progress_events','DELETE') AS can_delete`);
    assert.equal(appendOnly.rows[0].can_update,false,'el rol de aplicación no puede modificar evidencias ya registradas');
    assert.equal(appendOnly.rows[0].can_delete,false,'el rol de aplicación no puede borrar evidencias ya registradas');
    const assignment=(await library.assignments(teacherPrincipal,subject,created.profile.id)).assignments[0];
    const completed=await library.updateAssignment(teacherPrincipal,subject,assignmentId,{status:'COMPLETED',expectedUpdatedAt:Number(assignment.updatedAt)});
    assert.equal(completed.status,'COMPLETED');
    const audit=await pool.query(`SELECT count(*)::int n FROM audit_events WHERE tenant_id=$1 AND entity='SUBJECT_TUTOR_ASSIGNMENT' AND entity_id=$2 AND action='TUTOR_ASSIGNMENT_STATUS_CHANGED'`,[tenant,assignmentId]);
    assert.equal(audit.rows[0].n,2,'las transiciones de reanudación y cierre conservan actor, alcance y auditoría');
    await assert.rejects(library.recordProgress(teacherPrincipal,subject,assignmentId,{...evidence,evidenceId:'late_evidence'}),{code:'ASSIGNMENT_NOT_ACTIVE'});
    const archivedProfile=await library.lifecycle(teacherPrincipal,subject,created.profile.id,'archive','archivo de prueba');
    assert.equal(archivedProfile.status,'ARCHIVED');
    const restoredProfile=await library.lifecycle(teacherPrincipal,subject,created.profile.id,'restore','restauracion prueba');
    assert.equal(restoredProfile.status,'PAUSED','restaurar un perfil archivado lo deja pausado para revisión explícita');
    assert.equal((await library.lifecycle(teacherPrincipal,subject,created.profile.id,'resume','reanudar prueba')).status,'ACTIVE');
  },{testUrl:TEST_URL});
});

test('HA06b-T02: tutor assignments and append-only progress remain isolated per offering', {timeout:180000}, async()=>{
  await withTestDb(async pool=>{
    const suffix=crypto.randomBytes(5).toString('hex'),at=Date.now();
    const f={tenant:`ha06b_lib_${suffix}`,teacherA:`ha06b_ta_${suffix}`,teacherB:`ha06b_tb_${suffix}`,student:`ha06b_st_${suffix}`,faculty:`ha06b_fac_${suffix}`,subject:`ha06b_sub_${suffix}`,periodA:`ha06b_pa_${suffix}`,periodB:`ha06b_pb_${suffix}`,offeringA:`ha06b_oa_${suffix}`,offeringB:`ha06b_ob_${suffix}`,sectionA:`ha06b_sa_${suffix}`,sectionB:`ha06b_sb_${suffix}`,profileA:`ha06b_ta_${suffix}`,profileB:`ha06b_tb_${suffix}`};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,'fixture.invalid',$2,$2)`,[f.tenant,at]);
    for(const [id,role] of [[f.teacherA,'docente'],[f.teacherB,'docente'],[f.student,'estudiante']] as const)
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`,[id,f.tenant,`${id}@fixture.invalid`,role,at]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)`,[f.faculty,f.tenant]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,'HA06B','Biblioteca por edición',3,'{}')`,[f.subject,f.tenant,f.faculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$3,'Periodo A',false,$4,$5),($2,$3,'Periodo B',false,$4,$5)`,[f.periodA,f.periodB,f.tenant,at,at+86400000]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)`,[f.tenant,at]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$9,$6,$6)`,[f.offeringA,f.tenant,f.subject,f.periodA,f.teacherA,at,f.offeringB,f.periodB,f.teacherB]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution) VALUES
      ($1,$2,$3,'A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'B',$8,'{}',$9,30,0,$10,'RESOLVED')`,[f.sectionA,f.tenant,f.subject,f.periodA,f.teacherA,f.offeringA,f.sectionB,f.periodB,f.teacherB,f.offeringB]);
    await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution) VALUES
      ($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED'),($8,$2,$3,$4,$9,'ACTIVE',$6,$10,'RESOLVED')`,[`ha06b_ea_${suffix}`,f.tenant,f.student,f.subject,f.sectionA,at,f.offeringA,`ha06b_eb_${suffix}`,f.sectionB,f.offeringB]);
    for(const [profile,offering,creator] of [[f.profileA,f.offeringA,f.teacherA],[f.profileB,f.offeringB,f.teacherB]] as const)
      await pool.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,offering_id,scope_resolution)
        VALUES($1,$2,$3,'Tutor edición','ACTIVE',TRUE,1,$4,$5,$5,'SUBJECT','TEACHER','SELECTED_STUDENTS',$6,'RESOLVED')`,[profile,f.tenant,f.subject,creator,at,offering]);
    const library=new TutorLibraryService(pool as any),teacherA={tenantId:f.tenant,userId:f.teacherA,role:'docente'},teacherB={tenantId:f.tenant,userId:f.teacherB,role:'docente'};
    const assignedA=await library.assign(teacherA,f.subject,f.profileA,{studentIds:[f.student],sectionId:f.sectionA,offeringId:f.offeringA});
    const assignedB=await library.assign(teacherB,f.subject,f.profileB,{studentIds:[f.student],sectionId:f.sectionB,offeringId:f.offeringB});
    const assignmentA=assignedA.assignments[0].id,assignmentB=assignedB.assignments[0].id;
    assert.equal(assignedA.offeringId,f.offeringA);assert.equal(assignedB.offeringId,f.offeringB);
    await assert.rejects(library.assign(teacherA,f.subject,f.profileA,{studentIds:[f.student],sectionId:f.sectionA,offeringId:f.offeringB}),{code:'TUTOR_OFFERING_MISMATCH'});
    assert.deepEqual((await library.list(teacherA,{subjectId:f.subject,offeringId:f.offeringA})).tutors.map((x:any)=>x.id),[f.profileA]);
    assert.deepEqual((await library.list(teacherB,{subjectId:f.subject,offeringId:f.offeringB})).tutors.map((x:any)=>x.id),[f.profileB]);
    await assert.rejects(library.assignments(teacherB,f.subject,f.profileA),{code:'NOT_FOUND'});
    const event={objectiveId:'objective_a',evidenceId:'evidence_a',sourceRevision:1,achievementBps:8500,independence:'INDEPENDENT',eventSource:'TEACHER_REVIEW',offeringId:f.offeringA};
    await assert.rejects(library.recordProgress(teacherB,f.subject,assignmentA,event),{code:'NOT_FOUND'});
    const recorded=await library.recordProgress(teacherA,f.subject,assignmentA,event);
    assert.equal(recorded.recorded,true);
    assert.equal((await library.recordProgress(teacherA,f.subject,assignmentA,event)).reused,true,'append-only evidence keeps idempotency within its assignment');
    await assert.rejects(library.recordProgress(teacherA,f.subject,assignmentB,{...event,offeringId:f.offeringA}),{code:'ASSIGNMENT_NOT_FOUND'});
    const progress=await library.progress(teacherA,f.subject,f.profileA,f.offeringA);
    assert.equal(progress.offeringId,f.offeringA);assert.equal(progress.progress.length,1);assert.equal(progress.progress[0].assignmentId,assignmentA);
    await assert.rejects(library.progress(teacherA,f.subject,f.profileB,f.offeringB),{code:'NOT_FOUND'});
    const stored=await pool.query(`SELECT a.offering_id,a.scope_resolution,c.count FROM subject_tutor_assignments a LEFT JOIN LATERAL
      (SELECT count(*)::int AS count FROM subject_tutor_progress_events pe WHERE pe.tenant_id=a.tenant_id AND pe.assignment_id=a.id) c ON TRUE
      WHERE a.tenant_id=$1 AND a.id=ANY($2::varchar[]) ORDER BY a.offering_id`,[f.tenant,[assignmentA,assignmentB]]);
    assert.deepEqual(stored.rows.map((x:any)=>[x.offering_id,x.scope_resolution,Number(x.count)]),[[f.offeringA,'RESOLVED',1],[f.offeringB,'RESOLVED',0]]);
  },{testUrl:TEST_URL});
});
