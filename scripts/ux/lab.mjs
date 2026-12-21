import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import baseline from '../exec/baseline-environment.cjs';
import {hash} from '@node-rs/argon2';
const calibration=process.argv.includes('--calibration');
const suffix=calibration?'-calibration':'';
const continuity=process.argv.includes('--continuity');
const root=continuity?'output/ux2':'output/ux', ready=root+'/runtime'+suffix+'.json', stop=root+'/stop'+suffix;
if(process.argv[2]!=='child'){
  fs.mkdirSync(root,{recursive:true});
  if (fs.existsSync(ready)) throw Error('Laboratorio en uso');
  fs.rmSync(stop,{force:true});
  await baseline.withCluster(cluster=>new Promise((ok,fail)=>{
    const proc=spawn(process.execPath,['scripts/ux/lab.mjs','child',...process.argv.slice(2)],{env:cluster.env,stdio:'inherit',windowsHide:true});
    proc.on('exit',code=>code===0?ok():fail(Error('Child exit '+code)));
    proc.on('error',fail);
  }));
  console.log('CLEAN');
}else{
  let tenant='inst_andina';
  const now=Date.now();
  Object.assign(process.env,{DEFAULT_TENANT_ID:tenant,AUTH_ACCESS_DISCOVERY_ENABLED:'false',AUTH_ACCESS_HMAC_KEYS_JSON:JSON.stringify({ux:randomBytes(32).toString('hex')}),AUTH_ACCESS_HMAC_ACTIVE_KEY_ID:'ux'});
  const cleanup=await (await import('../../e2e/fixtures/global-setup.js')).default();
  const {E2EHarness}=await import('../../e2e/fixtures/harness.js');
  const {seedE2EData}=await import('../../e2e/fixtures/seed.js');
  const {seedTenantAiConfig}=await import('../../apps/api/test/helpers/tenant-ai-config.js');
  const {config}=await import('../../apps/api/dist/config.js');
  const h=new E2EHarness();
  let task,worker;
  try{
    await h.start();
    process.env.PUBLIC_AUTH_ORIGIN=h.webUrl;
    config.ALLOWED_ORIGINS=h.webUrl;
    const q=(sql,args)=>h.pool.query(sql,args);
    const cohort=calibration||process.argv.includes('--cohort');
    let users,data;
    if(cohort){
      const {seedCohortFixture}=await import('../../apps/api/test/helpers/cohort-fixture.ts');
      const f=await seedCohortFixture(h.pool);
      tenant=f.tenant;
      if(calibration){
        const policy={schemaVersion:1,calibrationEnabled:true,minCohortSize:5,
          allowedModes:['POSITIVE_DELTA','TARGET_MEAN'],allowDecreaseOnRevert:true,
          studentHistoryVisibility:'OWN_SUMMARY',maxOperationSize:1000};
        await q('INSERT INTO cohort_policy_versions(tenant_id,id,revision,policy,created_by_id,created_at) VALUES($1,$2,1,$3,$4,$5)',
          [tenant,tenant+'_ux_policy',JSON.stringify(policy),f.admin,Date.now()]);
      }
      users={D:f.teacher,E1:f.publishedStudents[4],E2:f.revisionPendingStudent,E3:f.student};
    }else{
      const workshopConfig={
        title:'Ecuaciones y fracciones',objective:'Resolver ecuaciones lineales y justificar la respuesta.',competencyIds:['c1'],evalMode:'Híbrida',
        rubricCriteria:[{id:'crit1',name:'Procedimiento',weight:100,description:'Mantiene la igualdad y comprueba el resultado.'}],
        phases:[
          {name:'Despeje',items:[{question:'Si 2x = 8, ¿cuánto vale x?',scenario:'Dos cajas idénticas suman ocho kg. Determina la masa en kg de una caja.',expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'},expectedAnswerRegexes:['4','cuatro'],hints:['Reparte la masa entre las dos cajas.','Divide ambos miembros de la ecuación entre dos.'],explanation:'x = 8 / 2 = 4'}]},
          {name:'Comprobación',items:[{question:'¿Por qué 4 es la solución correcta?',scenario:'Comprueba el peso total de las cajas.',expectedSolution:'2 por 4 es 8',expectedAnswerRegexes:['sustitu','reemplaz','2 por 4 es 8','comprobar'],hints:['Sustituye x por 4 en la igualdad original.'],explanation:'2(4) = 8'}]}]};
      data=await seedE2EData(h.pool,tenant,{workshopConfig});
      await seedTenantAiConfig(h.pool,tenant,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,monthlyBudgetUsd:5000});
      await q("INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at) VALUES($1,'ux_grant',$2,$3,'CURRENT_ASSIGNMENT','SECTION_WRITE',$4,$4)",[tenant,data.section1Id,data.teacher1.id,now-60000]);
      users={D:data.teacher1.id,E1:data.student1.id,E2:data.student2.id,E3:'usr_est_ux_3'};
    }
    const accounts={};
    for(const [name,id] of Object.entries(users)){
      const email=name.toLowerCase()+'@aula.test',password=randomBytes(16).toString('hex')+'!Az3';
      if(!cohort&&name==='E3')await q("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Estudiante 3','estudiante','local','ACTIVE',$4)",[id,tenant,email,now]);
      if(!cohort&&(name==='E2'||name==='E3')) await q("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",['enr_'+name,tenant,id,data.subjectId,data.section1Id,now]);
      await q('UPDATE users SET email=$2,name=$3 WHERE id=$1',[id,email,name==='D'?'Docente Álvarez':'Estudiante '+name.slice(1)]);
      await q("INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at) VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)",['uid_'+name,tenant,id,email,await hash(password),now]);
      accounts[name]={email,password};
    }
    if(continuity && !cohort){
      await q("INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES('c1',$1,$2,'Resolver ecuaciones','Comprobar el valor por sustitución.')",[tenant,data.subjectId]);
      // Exercise the real job coordinators without contacting an external provider.
      const {CurriculumImportOperationService}=await import('../../apps/api/dist/application/authoring/curriculum-import-operation.service.js');
      const {DocumentIngestionService}=await import('../../apps/api/dist/application/documents/document-ingestion.service.js');
      worker=setInterval(()=>{
        if(task)return;
        task=(async()=>{
          const job=(await q("SELECT id FROM curriculum_import_operations WHERE tenant_id=$1 AND status='QUEUED' ORDER BY created_at LIMIT 1",[tenant])).rows[0];
          if(job){
            h.setAiHandler((_req,res,body)=>{
              const name='Comparar razones y proporciones';
              if(!JSON.stringify(body).includes(name)){res.writeHead(400);res.end();return}
              const content=JSON.stringify({summary:'Descripción de la unidad.',competencies:[{name,description:'Conservar la equivalencia',origin:'EXPLICIT',evidence:name,confidence:1}]});
              res.writeHead(200,{'Content-Type':'application/json'});
              res.end(JSON.stringify({id:'ux_catalog',choices:[{message:{role:'assistant',content}}]}));
            });
            try{await new CurriculumImportOperationService(h.pool).run(tenant,job.id)}
            finally{h.resetAiHandler()}
          }
          const doc=(await q("SELECT id FROM knowledge_ingestions WHERE tenant_id=$1 AND pipeline_version='course-pages-v2' AND status='PENDING' ORDER BY created_at LIMIT 1",[tenant])).rows[0];
          if(doc)await new DocumentIngestionService(h.pool).run(tenant,doc.id);
        })().catch(err=>console.error('UX worker',err.code,err.message)).finally(()=>{task=null});
      },350);
      if(process.argv.includes('--vector')){
        await q(fs.readFileSync('db/optional/0001_pgvector.sql','utf8'));
        const {rows}=await q("SELECT extversion FROM pg_extension WHERE extname='vector'");
        console.log('pgvector',rows[0].extversion);
      }
      await q("INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at,log) VALUES('ux_diag',$1,$2,$3,1,'COMPLETED',$4,$4,'[]')",[tenant,users.E2,data.assignmentId,now]);
      await q("INSERT INTO remediation_plans(tenant_id,id,student_id,subject_id,source_session_id,source_revision,status,gaps,policy_snapshot,created_at) VALUES($1,'ux_refuerzo',$2,$3,'ux_diag',1,'ACTIVE',$4,'{}',$5)",
        [tenant,users.E2,data.subjectId,JSON.stringify([{sourceItemId:'item_1',learningObjectiveIds:['despeje'],reason:'Comprobar la operación inversa.'}]),now]);
      await q("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) SELECT 'ux_section_3',tenant_id,subject_id,'G3',period_id,schedule,teacher_id FROM class_sections WHERE id=$1",[data.section1Id]);
      await q("INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at) VALUES($1,'ux_grant_3','ux_section_3',$2,'CURRENT_ASSIGNMENT','SECTION_WRITE',$3,$4)",[tenant,data.teacher1.id,now-60000,now]);
      for(const [name,id] of Object.entries(users)){
        for(let i=1;i<=3;i++){
          await q("INSERT INTO notifications(id,tenant_id,user_id,title,body,read,type,link,metadata,created_at) VALUES($1,$2,$3,$4,$5,false,'info',$6,$7,$8)",
            ['ux_notice_'+name+'_'+i,tenant,id,'Actividad '+i+' · '+name,'Practica la igualdad y comprueba el resultado.',name==='D'?'docente/sections':'estudiante/subjects',JSON.stringify({inAppEnabled:true}),now+i]);
        }
      }
    }
    if(continuity && process.argv.includes('--practica')){
      // The stock E2E tutor only recognizes three unrelated questions.
      // Limit this response double to the exact question and synthetic reasoning under test.
      h.setAiHandler((_req,res,body)=>{
        const messages=JSON.parse(body).messages||[];
        let tutor={};
        try{tutor=JSON.parse(messages.find(m=>m.role==='user')?.content||'{}')}catch{}
        const valid=String(tutor.question||'').includes('4 es la solución correcta') &&
          tutor.studentMessage==='2 por 4 es 8. Al sustituir x por 4 se comprueba la igualdad.';
        const content=JSON.stringify(valid?
          {reply:'La comprobación confirma la igualdad.',action:'confirm_independent',answerStatus:'correct',sourceIds:[]}:
          {reply:'Comprueba los dos miembros de la igualdad.',action:'socratic_question',answerStatus:'not_attempted',sourceIds:[]});
        console.log('Comprobación de ensayo',valid);
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({id:'ux_practica',choices:[{message:{role:'assistant',content}}]}));
      });
    }
    fs.writeFileSync(ready,JSON.stringify({url:h.webUrl,accounts,tenant}));
    console.log('READY',h.webUrl);
    while(!fs.existsSync(stop)&&Date.now()-now<7200000)await new Promise(r=>setTimeout(r,500));
  }finally{
    clearInterval(worker);
    await task;
    fs.rmSync(ready,{force:true});
    try{await h.stop()}finally{await cleanup()}
  }
  process.exit(0);
}
