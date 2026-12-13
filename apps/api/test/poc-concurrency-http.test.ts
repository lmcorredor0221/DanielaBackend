import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

const TEST_URL=process.env.TEST_DATABASE_URL;
const percentile=(values:number[],p:number)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]||0;

test('PoC: 30 estudiantes y 3 docentes consultan sus áreas en paralelo sin 5xx ni cruces de tenant',{timeout:180000},async()=>{
  assert.equal(process.env.TEST_DATABASE_URL,TEST_URL);
  const original=Object.fromEntries(['DATABASE_URL','TEST_DATABASE_URL','NODE_ENV','AUTH_MODE','APP_DATABASE_URL','DB_POOL_MAX','APP_KEK'].map(key=>[key,process.env[key]]));
  await withTestDb(async(ownerPool,{schemaName,testUrl})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`poc_load_t_${suffix}`,faculty:`poc_load_f_${suffix}`,subject:`poc_load_sub_${suffix}`,period:`poc_load_p_${suffix}`};
    const students=Array.from({length:30},(_,i)=>({id:`poc_load_s${String(i).padStart(2,'0')}_${suffix}`,session:`poc_load_ss${String(i).padStart(2,'0')}_${suffix}`,role:'estudiante'}));
    const teachers=Array.from({length:3},(_,i)=>({id:`poc_load_d${i}_${suffix}`,session:`poc_load_ds${i}_${suffix}`,role:'docente'}));
    const users=[...students,...teachers];
    await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,$1,$2,'ACTIVE',$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,now]);
    await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
      SELECT x.id,$1,x.id||'@fixture.invalid',x.id,x.role,'local','ACTIVE',$2 FROM jsonb_to_recordset($3::jsonb) AS x(id text,role text)`,
      [f.tenant,now,JSON.stringify(users.map(({id,role})=>({id,role})))]);
    await ownerPool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)',[f.faculty,f.tenant]);
    await ownerPool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)',[f.subject,f.tenant,f.faculty]);
    await ownerPool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date,lifecycle_status)
      VALUES($1,$2,'PoC 2026',false,$3,$4,'ACTIVE')`,[f.period,f.tenant,now,now+30*86400000]);
    await ownerPool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
      VALUES($1,'LEGACY',1,$2)`,[f.tenant,now]);
    const sectionRows=teachers.map((teacher,i)=>({id:`poc_load_sec${i}_${suffix}`,teacher:teacher.id,group:`G${i}`}));
    await ownerPool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,scope_resolution)
      SELECT x.id,$1,$2,x.group_name,$3,'{}'::jsonb,x.teacher_id,30,10,'LEGACY_TEMPLATE'
      FROM jsonb_to_recordset($4::jsonb) AS x(id text,teacher_id text,group_name text)`,
      [f.tenant,f.subject,f.period,JSON.stringify(sectionRows.map(x=>({id:x.id,teacher_id:x.teacher,group_name:x.group})))]);
    await ownerPool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,scope_resolution)
      SELECT x.id,$1,x.student_id,$2,x.section_id,'ACTIVE',$3,'LEGACY_TEMPLATE'
      FROM jsonb_to_recordset($4::jsonb) AS x(id text,student_id text,section_id text)`,
      [f.tenant,f.subject,now,JSON.stringify(students.map((student,i)=>({id:`poc_load_e${i}_${suffix}`,student_id:student.id,section_id:sectionRows[i%3].id})))]);
    // Exercise the real post-reset N:M catalog shape at the full reconstructed
    // Andina volume while all 33 users query it concurrently.
    const competencyIds=Array.from({length:28},(_,i)=>`poc_load_comp${i}_${suffix}`);
    const conceptIds=Array.from({length:55},(_,i)=>`poc_load_concept${i}_${suffix}`);
    const objectiveIds=Array.from({length:42},(_,i)=>`poc_load_objective${i}_${suffix}`);
    const criterionIds=Array.from({length:32},(_,i)=>`poc_load_criterion${i}_${suffix}`);
    const scopeKey='NULL:LEGACY_TEMPLATE';
    await ownerPool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,scope_resolution)
      SELECT id,$1,$2,id,'Concurrency catalog fixture','LEGACY_TEMPLATE' FROM unnest($3::text[]) AS x(id)`,[f.tenant,f.subject,competencyIds]);
    await ownerPool.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description,scope_resolution)
      SELECT id,$1,$2,id,'Concurrency catalog fixture','LEGACY_TEMPLATE' FROM unnest($3::text[]) AS x(id)`,[f.tenant,f.subject,conceptIds]);
    await ownerPool.query(`INSERT INTO learning_objectives(id,tenant_id,subject_id,text,scope_resolution)
      SELECT id,$1,$2,id,'LEGACY_TEMPLATE' FROM unnest($3::text[]) AS x(id)`,[f.tenant,f.subject,objectiveIds]);
    await ownerPool.query(`INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text,scope_resolution)
      SELECT id,$1,$2,id,'LEGACY_TEMPLATE' FROM unnest($3::text[]) AS x(id)`,[f.tenant,f.subject,criterionIds]);
    const pairs=(sources:string[],targets:string[],count:number)=>Array.from({length:count},(_,i)=>({source:sources[i%sources.length],target:targets[Math.floor(i/sources.length)%targets.length]}));
    const insertPairs=async(table:string,sourceColumn:string,targetColumn:string,rows:{source:string;target:string}[])=>ownerPool.query(`
      INSERT INTO ${table}(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn})
      SELECT $1,$2,$3,x.source_id,x.target_id FROM jsonb_to_recordset($4::jsonb) AS x(source_id text,target_id text)`,
    [f.tenant,f.subject,scopeKey,JSON.stringify(rows.map(row=>({source_id:row.source,target_id:row.target})))]);
    await insertPairs('competency_concepts','competency_id','concept_id',pairs(competencyIds,conceptIds,62));
    await insertPairs('objective_competencies','objective_id','competency_id',pairs(objectiveIds,competencyIds,48));
    await insertPairs('objective_concepts','objective_id','concept_id',pairs(objectiveIds,conceptIds,45));
    await insertPairs('criterion_competencies','criterion_id','competency_id',pairs(criterionIds,competencyIds,37));
    await insertPairs('criterion_objectives','criterion_id','objective_id',pairs(criterionIds,objectiveIds,20));
    await ownerPool.query(`INSERT INTO criterion_concepts(tenant_id,subject_id,offering_scope_key,criterion_id,concept_id,relation_role)
      SELECT $1,$2,$3,x.source_id,x.target_id,'LEARNING_ASSESSMENT'
      FROM jsonb_to_recordset($4::jsonb) AS x(source_id text,target_id text)`,
    [f.tenant,f.subject,scopeKey,JSON.stringify(pairs(criterionIds,conceptIds,29).map(row=>({source_id:row.source,target_id:row.target})))]);
    await ownerPool.query(`INSERT INTO curriculum_revisions(tenant_id,subject_id,offering_scope_key,revision,updated_at)
      VALUES($1,$2,$3,1,$4)`,[f.tenant,f.subject,scopeKey,now]);
    await ownerPool.query(`INSERT INTO auth_sessions(id,tenant_id,user_id,family_id,refresh_token_hash,user_agent,expires_at,revoked,created_at,last_used_at,auth_method,auth_policy_version)
      SELECT x.session_id,$1,x.user_id,x.session_id,md5(x.session_id),'PoC concurrency validation',$2,false,$3,$3,'DEMO',1
      FROM jsonb_to_recordset($4::jsonb) AS x(session_id text,user_id text)`,
      [f.tenant,now+3600000,now,JSON.stringify(users.map(user=>({session_id:user.session,user_id:user.id})))]);

    await withAppRuntimeRole(testUrl,schemaName,async({databaseUrl})=>{
      const scopedUrl=new URL(databaseUrl);scopedUrl.searchParams.set('options',`-c search_path=${schemaName},public`);
      process.env.DATABASE_URL=scopedUrl.href;process.env.TEST_DATABASE_URL=scopedUrl.href;process.env.NODE_ENV='test';process.env.AUTH_MODE='local';
      process.env.DB_POOL_MAX='3';process.env.STUDENT_INTERACTION_POOL_MAX='2';process.env.APP_KEK=crypto.randomBytes(32).toString('base64url');delete process.env.APP_DATABASE_URL;
      const [{app},{closeDbPool},{signAccessToken}]=await Promise.all([import('../dist/server.js'),import('../dist/db/pool.js'),import('../dist/security/tokens.js')]);
      const tokens=await Promise.all(users.map(user=>signAccessToken({sub:user.id,tid:f.tenant,role:user.role,email:`${user.id}@fixture.invalid`,sid:user.session})));
      const server=http.createServer(app);await new Promise<void>((resolve,reject)=>server.listen(0,'127.0.0.1',error=>error?reject(error):resolve()));
      const address=server.address();assert.ok(address&&typeof address!=='string');const origin=`http://127.0.0.1:${address.port}`;
      try{
        const requests=users.map(async(user,index)=>{
          const started=performance.now(),headers={Authorization:`Bearer ${tokens[index]}`};
          if(user.role==='estudiante'){
            const response=await fetch(`${origin}/api/v1/student/enrollments`,{headers});
            const payload=await response.json();
            return {role:user.role,status:response.status,elapsedMs:performance.now()-started,count:payload.enrollments?.length||0,error:payload.error||payload.message};
          }
          const query='offeringMode=LEGACY';
          const [curriculum,competencies]=await Promise.all([
            fetch(`${origin}/api/v1/academic/subjects/${f.subject}/curriculum?${query}`,{headers}),
            fetch(`${origin}/api/v1/academic/competencies?subjectId=${f.subject}&${query}`,{headers})
          ]);
          const [curriculumBody,competencyBody]=await Promise.all([curriculum.json(),competencies.json()]);
          const linkCount=(curriculumBody.concepts||[]).reduce((n:any,row:any)=>n+(row.competencyIds?.length||0),0)
            +(curriculumBody.objectives||[]).reduce((n:any,row:any)=>n+(row.competencyIds?.length||0)+(row.conceptIds?.length||0),0)
            +(curriculumBody.curriculumCriteria||[]).reduce((n:any,row:any)=>n+(row.competencyIds?.length||0)+(row.objectiveIds?.length||0)+(row.conceptIds?.length||0),0);
          return {role:user.role,statuses:[curriculum.status,competencies.status],elapsedMs:performance.now()-started,
            competencies:competencyBody.competencies?.length||0,curriculumSuccess:curriculumBody.success===true,
            catalogCounts:[curriculumBody.competencies?.length||0,curriculumBody.concepts?.length||0,curriculumBody.objectives?.length||0,curriculumBody.curriculumCriteria?.length||0],linkCount};
        });
        const started=performance.now(),results=await Promise.all(requests),durationMs=performance.now()-started;
        assert.equal(results.length,33);
        assert.ok(results.filter(row=>row.role==='estudiante').every(row=>row.status===200&&row.count===1),JSON.stringify(results.filter(row=>row.role==='estudiante')));
        assert.ok(results.filter(row=>row.role==='docente').every(row=>row.statuses.every(status=>status===200)&&row.competencies===28&&row.curriculumSuccess
          &&JSON.stringify(row.catalogCounts)==='[28,55,42,32]'&&row.linkCount===241),JSON.stringify(results.filter(row=>row.role==='docente')));
        const p95Ms=percentile(results.map(row=>row.elapsedMs),0.95);
        assert.ok(p95Ms<5000,`p95 ${p95Ms.toFixed(1)} ms superó el umbral local de 5000 ms`);
        console.log(JSON.stringify({event:'poc_concurrency_result',virtualUsers:33,students:30,teachers:3,httpRequests:36,failedRequests:0,p95Ms:Number(p95Ms.toFixed(1)),durationMs:Number(durationMs.toFixed(1)),poolMax:3,studentInteractionPoolMax:2,externalAiCalls:0}));
      }finally{
        await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
        await closeDbPool();
      }
    });
  },{testUrl:TEST_URL});
  for(const [key,value] of Object.entries(original)){if(value===undefined)delete (process.env as any)[key];else process.env[key]=value}
});
