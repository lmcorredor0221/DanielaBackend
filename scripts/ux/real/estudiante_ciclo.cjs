// Infraestructura inicial exclusiva para un tenant nuevo. Sin actividad pedagógica sembrada.
const {Client}=require('pg');
const {randomBytes}=require('node:crypto');
const {hash}=require('@node-rs/argon2');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
async function main(){
 const tmp=path.join(os.tmpdir(),'daniela-ux3-class');
 const {roles,url}=JSON.parse(fs.readFileSync(path.join(tmp,'session.json'),'utf8'));
 if(new URL(url).hostname!=='127.0.0.1'||!Object.values(roles).every(value=>{
   const u=new URL(value); return u.hostname==='127.0.0.1'&&u.pathname==='/ux3'&&u.protocol==='postgres:'&&!u.search;
 }))throw Error('entorno');
 const output=path.join(tmp,'ciclo.json');
 if(fs.existsSync(output))throw Error('ciclo ya creado');
 const tenant='inst_ciclo',now=Date.now(),accounts={};
 const c=new Client({connectionString:roles.MIGRATION_DATABASE_URL});
 await c.connect();
 const query=(text,...args)=>c.query(text,args);
 try{
  await query('BEGIN');
  await query("INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,'Institución de ciclos académicos','ciclo.test','ACTIVE',$2,$2)",tenant,now);
  await query("INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)",tenant,now);
  for(const id of ['admin','D','E7','E8','E9']){
   const role=id==='D'?'docente':id==='admin'?'admin':'estudiante';
   const email=id.toLowerCase()+'@ciclo.test',password=randomBytes(19).toString('hex')+'Az6!';
   await query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$4,$5,'local','ACTIVE',$6)",'cycle_'+id,tenant,email,role==='estudiante'?'Estudiante '+id[1]:'Responsable '+id,role,now);
   await query("INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at) VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)",'auth_cycle_'+id,tenant,'cycle_'+id,email,await hash(password),now);
   accounts[id]={email,password};
  }
  await query("INSERT INTO faculties(id,tenant_id,code,name) VALUES('cycle_fac',$1,'FN','Facultad de Ciencias Naturales')",tenant);
  await query("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES('cycle_fis',$1,'cycle_fac','FIS','Física experimental',3,'Pregrado')",tenant);
  for(const i of [1,2]){
   await query("INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$3,$4,$5,$6)",'cycle_sem_'+i,tenant,'Ciclo '+i,i===2,now-86400000*(i===1?75:10),now+86400000*(i===1?1:75));
   await query("INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,'cycle_fis',$3,'ACTIVE',1,'cycle_admin',$4,$4)",'cycle_fis_'+i,tenant,'cycle_sem_'+i,now);
  }
  fs.writeFileSync(output,JSON.stringify({tenant,url,accounts}),{flag:'wx',mode:0o600});
  await query('COMMIT');
  console.log('Institución y dos ediciones listas para la matrícula por API.');
 }catch(e){await query('ROLLBACK'); throw e}finally{await c.end()}
}
main().catch(e=>{console.error('No se pudo inicializar la institución',e.code||'error',e.constraint||'');process.exitCode=1});
