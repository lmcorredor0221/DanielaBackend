import test from 'node:test';
import assert from 'node:assert/strict';
import { EvaluationQueryService } from '../dist/application/evaluation/evaluation-query.js';

function poolFor({teacherId='teacher-a'}={}) {
  const calls=[];
  const client={
    async query(sql,params=[]) {
      calls.push({sql,params});
      if(sql.includes('current_setting'))return {rows:[{value:'public'}]};
      if(sql.includes('SELECT valid_from AS "validFrom"')&&sql.includes('FROM section_teacher_assignments'))return {rows:params[2]===teacherId?[{validFrom:1,validTo:null,grantKind:'CURRENT_ASSIGNMENT'}]:[]};
      if(sql.includes('FROM class_sections c JOIN subjects'))return {rows:[{id:'section-a',group_name:'G1',subject_id:'subject-a',subject_name:'Materia A',period_id:'p1',capacity:30,teacher_id:teacherId,active_enrollments:1}]};
      if(sql.includes('FROM workshop_assignments a JOIN workshops'))return {rows:[{id:'assignment-a',workshop_id:'workshop-a',published_version_number:3,weight:40,is_graded:true,due_date:1000,title:'Taller A'}]};
      if(sql.includes('FROM enrollments en JOIN users'))return {rows:[{student_id:'student-a',student_name:'Estudiante A',student_email:'a@example.test',assignment_id:'assignment-a',workshop_id:'workshop-a',published_version_number:3,weight:40,is_graded:true,due_date:1000,workshop_title:'Taller A',session_id:'session-a',session_started_at:800,session_status:'COMPLETED',last_activity_at:900,total_attempts:4,total_hints:1,resolved_count:2,total_count:2,evaluation_id:'evaluation-a',evaluation_status:'PUBLISHED',evaluation_decision:'AUTO_APPROVED',published_score:'4.25',grade_revision:2}]};
      return {rows:[],rowCount:0};
    },release(){this.released=true;}
  };
  return {calls,connect:async()=>client,client};
}

test('sectionResults returns persisted participation and only official published grades',async()=>{
  const pool=poolFor(),service=new EvaluationQueryService(pool);
  const result=await service.sectionResults({tenantId:'tenant-a',userId:'teacher-a',role:'docente'},'section-a');
  assert.deepEqual(result.section,{id:'section-a',groupName:'G1',subjectId:'subject-a',subjectName:'Materia A',periodId:'p1',capacity:30,activeEnrollments:1});
  assert.equal(result.assignments.length,1);
  assert.equal(result.students.length,1);
  assert.equal(result.students[0].assignments[0].sessionStatus,'COMPLETED');
  assert.equal(result.students[0].assignments[0].publishedGrade,4.25);
  assert.equal(result.students[0].assignments[0].evaluationId,'evaluation-a');
  const resultsQuery=pool.calls.find(call=>call.sql.includes('FROM enrollments en JOIN users'))?.sql||'';
  assert.match(resultsQuery,/gr\.id=g\.grade_revision_id AND gr\.session_id=ses\.id/,
    'La nota publicada debe pertenecer a la revisión de esta sesión, no a la nota más reciente del alumno en otra sesión.');
  assert.ok(pool.calls.every(call=>!call.sql.includes('student_response')&&!call.sql.includes('expected_solution')),
    'El resumen del panel no necesita cargar transcripciones ni soluciones privadas.');
});

test('sectionResults hides a section owned by another teacher',async()=>{
  const pool=poolFor({teacherId:'teacher-b'}),service=new EvaluationQueryService(pool);
  await assert.rejects(()=>service.sectionResults({tenantId:'tenant-a',userId:'teacher-a',role:'docente'},'section-a'),error=>error.status===404);
  assert.equal(pool.calls.some(call=>call.sql.includes('FROM enrollments en JOIN users')),false,
    'No consulta resultados individuales antes de comprobar el docente responsable.');
});

test('sectionResults pages students by stable name/id cursor before loading their result rows',async()=>{
  const pool=poolFor(),baseQuery=pool.client.query.bind(pool.client);
  pool.client.query=async(sql,params=[])=>{
    if(sql.includes('SELECT DISTINCT u.id,u.name')){pool.calls.push({sql,params});return {rows:[{id:'student-a',name:'Estudiante A'},{id:'student-b',name:'Estudiante B'}]};}
    return baseQuery(sql,params);
  };
  const service=new EvaluationQueryService(pool);
  const result=await service.sectionResults({tenantId:'tenant-a',userId:'teacher-a',role:'docente'},'section-a',undefined,{limit:1});
  assert.deepEqual(result.page,{limit:1,hasMore:true,nextCursor:{name:'Estudiante A',id:'student-a'}});
  const pageQuery=pool.calls.find(call=>call.sql.includes('SELECT DISTINCT u.id,u.name'));
  assert.match(pageQuery.sql,/ORDER BY u\.name,u\.id LIMIT/);
  const resultsQuery=pool.calls.find(call=>call.sql.includes('LEFT JOIN LATERAL(SELECT ls.*'));
  assert.match(resultsQuery.sql,/u\.id=ANY\(\$7::varchar\[\]\)/);
  assert.deepEqual(resultsQuery.params.slice(5),[null,['student-a']]);
});

test('student detail filters result rows to the requested student without materializing the section matrix',async()=>{
  const pool=poolFor(),service=new EvaluationQueryService(pool);
  await service.sectionResults({tenantId:'tenant-a',userId:'teacher-a',role:'docente'},'section-a','student-a');
  const resultsQuery=pool.calls.find(call=>call.sql.includes('LEFT JOIN LATERAL(SELECT ls.*'));
  assert.match(resultsQuery.sql,/\$6::varchar IS NULL OR u\.id=\$6/);
  assert.deepEqual(resultsQuery.params.slice(5),['student-a',null]);
});

test('sectionPage returns a bounded teacher inbox projection for the selected review list page',async()=>{
  const pool=poolFor(),baseQuery=pool.client.query.bind(pool.client);
  pool.client.query=async(sql,params=[])=>{
    if(sql.includes('FROM final_evaluations e')){pool.calls.push({sql,params});return {rows:[
      {id:'evaluation-a',studentId:'student-a',studentName:'Estudiante A',studentEmail:'a@example.test',assignmentId:'assignment-a',sessionId:'session-a',status:'PENDING_REVIEW',revision:1,createdAt:'200',workshopTitle:'Taller A'},
      {id:'evaluation-b',studentId:'student-b',studentName:'Estudiante B',studentEmail:'b@example.test',assignmentId:'assignment-b',sessionId:'session-b',status:'PENDING_REVIEW',revision:1,createdAt:'100',workshopTitle:'Taller B'}
    ]};}
    return baseQuery(sql,params);
  };
  const service=new EvaluationQueryService(pool);
  const result=await service.sectionPage({tenantId:'tenant-a',userId:'teacher-a',role:'docente'},'section-a',{limit:1});
  assert.equal(result.evaluations.length,1);
  assert.equal(result.evaluations[0].id,'evaluation-a');
  assert.deepEqual(result.page,{limit:1,hasMore:true,nextCursor:{createdAt:'200',id:'evaluation-a'}});
  const inboxQuery=pool.calls.find(call=>call.sql.includes('FROM final_evaluations e'));
  assert.match(inboxQuery.sql,/LIMIT/);
  assert.doesNotMatch(inboxQuery.sql,/proposal|audit_trail|item_results/i,'el listado inicial evita cargar el detalle de evaluación');
});
