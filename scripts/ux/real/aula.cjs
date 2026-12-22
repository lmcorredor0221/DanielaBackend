// Institutional prerequisites only. No workshops, solutions, grades or activity.
const {hash}=require('@node-rs/argon2'),{randomBytes}=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
module.exports=async c=>{
  const tenant='inst_andina',now=Date.now(),accounts={},q=(s,...a)=>c.query(s,a);
  await q('BEGIN');
  try{
    await q("INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,'Aula de matemáticas','aula.test','ACTIVE',$2,$2)",tenant,now);
    for(const id of ['admin','D','E1','E2','E3','E4','E5']){
      const email=id.toLowerCase()+'@aula.test',password=randomBytes(18).toString('hex')+'!8Az',user='usr_'+id;
      const role=id==='admin'?'admin':id==='D'?'docente':'estudiante';
      await q("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$4,$5,'local','ACTIVE',$6)",user,tenant,email,role==='estudiante'?'Estudiante '+id[1]:role==='admin'?'Administración':'Docente Álvarez',role,now);
      await q("INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at) VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)",'auth_'+id,tenant,user,email,await hash(password),now);
      accounts[id]={email,password};
      if(id!=='admin')for(let i=1;i<=3;i++)await q("INSERT INTO notifications(id,tenant_id,user_id,title,body,read,type,link,metadata,created_at) VALUES($1,$2,$3,$4,$5,false,'info',$6,$7,$8)",'msg_'+id+i,tenant,user,'Actividad '+i+' · '+id,'Practica la igualdad y comprueba el resultado.',id==='D'?'docente/sections':'estudiante/subjects',JSON.stringify({inAppEnabled:true}),now+i);
    }
    await q("INSERT INTO faculties(id,tenant_id,code,name) VALUES('fac_1',$1,'FC','Facultad de Ciencias')",tenant);
    await q("INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES('sem_1',$1,'2026-2',true,$2,$3)",tenant,now-86400000*30,now+86400000*90);
    await q("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES('sub_math',$1,'fac_1','MAT','Matemáticas',3,'Pregrado')",tenant);
    for(const i of [1,3]){
      await q("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count) VALUES($1,$2,'sub_math',$3,'sem_1','[]','usr_D',30,$4)",'ux_section_'+i,tenant,'G'+i,i===1?5:0);
      await q("INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at) VALUES($1,$2,$3,'usr_D','CURRENT_ASSIGNMENT','SECTION_WRITE',$4,$4)",tenant,'teacher_'+i,'ux_section_'+i,now);
    }
    for(let i=1;i<=5;i++)await q("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,'sub_math','ux_section_1','ACTIVE',$4)",'enr_'+i,tenant,'usr_E'+i,now);
    await q("INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES('c1',$1,'sub_math','Resolver ecuaciones','Comprobar soluciones por sustitución.')",tenant);
    await q("INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES('con1',$1,'sub_math','Igualdad','Los dos miembros tienen el mismo valor.')",tenant);
    await q("INSERT INTO learning_objectives(id,tenant_id,subject_id,text) VALUES('obj1',$1,'sub_math','Despejar la incógnita y verificar la igualdad por sustitución.')",tenant);
    await q(fs.readFileSync(path.join(__dirname,'politicas.sql'),'utf8').replace(/^\uFEFF/,''));
    await q('COMMIT');return accounts;
  }catch(e){await q('ROLLBACK');throw e}
};
