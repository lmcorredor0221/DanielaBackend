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
