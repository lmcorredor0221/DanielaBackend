import { randomUUID } from 'node:crypto';
export async function seedGradingFixture(pool,tenant='grading_'+randomUUID().slice(0,8),options={}) {
 const now=Date.now(),id=name=>tenant+'_'+name;
 const f={tenant,admin:id('admin'),teacher:id('teacher'),student:id('student'),subject:id('subject'),section:id('section'),competency:id('competency'),concept:id('concept'),objective:id('objective')};
 await pool.query("INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,'Grading fixture','grading.invalid','ACTIVE',$2,$2) ON CONFLICT DO NOTHING",[tenant,now]);
 for(const [role,user] of [['admin',f.admin],['docente',f.teacher],['estudiante',f.student]]) await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$4,$4,'local','ACTIVE',$5)",[user,tenant,user+'@fixture.invalid',role,now]);
 await pool.query("INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,'G','Ciencias')",[id('faculty'),tenant]);
 await pool.query("INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,'2026',true,$3,$4)",[id('period'),tenant,now-86400000,now+86400000]);
 await pool.query("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES($1,$2,$3,'GR','Materia de notas',3,'10')",[f.subject,tenant,id('faculty')]);
 await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'A',$4,'[]',$5)",[f.section,tenant,f.subject,id('period'),f.teacher]);
 await pool.query("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",[id('enrollment'),tenant,f.student,f.subject,f.section,now]);
 await pool.query("INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,'Razonamiento')",[f.competency,tenant,f.subject]);
 await pool.query("INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,'Sumas','Sumas')",[f.concept,tenant,f.subject]);
 await pool.query("INSERT INTO learning_objectives(id,tenant_id,subject_id,text) VALUES($1,$2,$3,'Resolver sumas')",[f.objective,tenant,f.subject]);
 await pool.query("INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)",[tenant,f.subject,f.competency,f.concept]);
 await pool.query("INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)",[tenant,f.subject,f.objective,f.competency]);
 f.assignments=[];
 for(let i=1;i<=(options.workshopCount??4);i++){
  await pool.query("INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,$4,'PUBLISHED',1,'{}')",[id('w'+i),tenant,f.subject,'Taller '+i]);
  await pool.query("INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,25,true,'Manual',80,$5,'PUBLISHED')",[id('a'+i),tenant,id('w'+i),f.section,now+86400000]);
  f.assignments.push({assignmentId:id('a'+i),weight:[35,35,30,100][i-1],isGraded:true});
 }
 f.policy={schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,7000,5000],helpPenaltyBasis:'DELIVERED_COUNT',scaleMax:5,decimals:2,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:80,delegation:{helpFactors:true,helpPenaltyBasis:true,minFactorBps:1,maxFactorBps:9999,minConfidence:true}};
 f.scheme={schemaVersion:1,cuts:[{id:'c1',name:'Corte 1',weightBps:4000,workshopShareBps:5000},{id:'c2',name:'Corte 2',weightBps:6000,workshopShareBps:6000}],assignmentCuts:Object.fromEntries(f.assignments.map((a,i)=>[a.assignmentId,i===3?'c2':'c1']))};
 f.config={schemaVersion:2,creationMode:'MANUAL',scoringPolicy:'QUESTION_HELP_V1',academicContext:{subjectId:f.subject,gradeLevel:'10'},knowledgeMode:'AI_ONLY',hintGenerationMode:'TEACHER',maxHints:3,rubricCriteria:[{id:'crit1',name:'Resultado',weight:100}],phases:[{name:'Sumas',items:[{id:'q1',question:'¿Cuánto es 2 + 2?',maxPoints:20,expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},hints:['Revisa los sumandos.','Identifica los dos grupos.','Cuenta cada grupo.'],curriculum:{competencyIds:[f.competency],learningObjectiveIds:[f.objective],conceptIds:[f.concept],criterionIds:['crit1']}}]}]};
 return f;
}
