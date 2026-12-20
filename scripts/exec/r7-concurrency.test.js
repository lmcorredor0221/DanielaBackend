// Opt-in via npm test -- scripts/exec/r7-concurrency.test.js --timeout=1800000
// Disposable PG only. No app keys, external services or user files.
import pg from 'pg';
import {AsyncLocalStorage} from 'node:async_hooks';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {E2EHarness} from '../../e2e/fixtures/harness.js';
import {seedTenantAiConfig} from '../../apps/api/test/helpers/tenant-ai-config.js';
import {AuthoringGenerationService} from '../../apps/api/dist/application/authoring/generation.service.js';
import {snapshotAiAccounting} from '../../e2e/fixtures/workshop-lifecycle.js';
const opts=process.argv[1].split(/[\\/]/).pop();
const run=/^r7-round-([123])\.test\.js$/.exec(opts);
const rep=Number(run?.[1]||0);
const ramp=rep?300000:0,plateau=rep?1200000:12000;
const dir='test-results/fixtures/daniela-r7';
const now=Date.now();
const report=process.env.R7_LOAD_REPORT;
if(report)assert.match(report,/^test-results\/fixtures\/daniela-r7\/pair-\d+-[0123]-(?:base|candidate)\.json$/);
const file=report||dir+'/load-'+rep+'-'+now+'.json';
const h=new E2EHarness();
const pctl=(xs,p)=>Math.round(xs.slice().sort((a,b)=>a-b)[Math.ceil(xs.length*p)-1]||0);
const output={rep,ramp,plateau,start:now,actors:33,samples:{},errors:[],students:0,teachers:0,cycles:{},resources:[]};
let collecting=false;
// Count SQL invocations inside the actual HTTP handler, excluding setup, timers and worker jobs.
const sql=new AsyncLocalStorage(),requests=new Map();
function traceRequests(){
 const query=pg.Client.prototype.query;
 const [handler]=h.apiServer.listeners('request');
 assert.equal(h.apiServer.listenerCount('request'),1);
 pg.Client.prototype.query=function(...args){
  const entry=sql.getStore();
  if(entry)entry.count++;
  return query.apply(this,args);
 };
 h.apiServer.removeListener('request',handler);
 h.apiServer.on('request',function(req,res){
  const entry=requests.get(req.headers['x-r7-request']);
  return sql.run(entry,()=>handler.call(this,req,res));
 });
 return ()=>{pg.Client.prototype.query=query};
}
function measure(tag,ms,bytes){
 if(!collecting)return;
 const row=output.samples[tag]??={ms:[],bytes:0};
 row.ms.push(ms);row.bytes+=bytes;
}
const auth='/api/v1/authoring/',tut='/api/v1/tutor/sessions/';
const sections=[];
async function createActor(tenantId,role,i){
 const userId='r7_'+i,identity={userId,tenantId,role,email:userId+'@r7.invalid'};
 let token,t;
 async function call(name,url,data,method=data?'POST':'GET',key=randomUUID(),allowed=[]){
  if(!token||Date.now()-t>660000){token=await h.createSessionToken(identity);t=Date.now()}
  const start=performance.now(),multipart=data instanceof FormData;
  const headers={Authorization:'Bearer '+token,'x-idempotency-key':key,...(!multipart?{'Content-Type':'application/json'}:{})};
  const id=randomUUID(),entry={count:0};
  requests.set(id,entry);headers['x-r7-request']=id;
  const res=await fetch(h.apiUrl+url,{method,headers,body:multipart?data:JSON.stringify(data),signal:AbortSignal.timeout(20000)});
  const raw=await res.text();measure(name,Math.round(performance.now()-start),Buffer.byteLength(raw));
  requests.delete(id);
  if(collecting)(output.samples[name].sql??=[]).push(entry.count);
  let j;try{j=JSON.parse(raw)}catch{j={}}
  if(!res.ok&&!allowed.includes(res.status))throw Error([name,res.status,j.code,j.error?.code,j.message||j.error?.message||String(j.error||'').slice(0,90)].join(' '));
  return j;
 }
 token=await h.createSessionToken(identity);t=Date.now();
 return {...identity,call};
}
async function course(tenantId,i){
 const who=await createActor(tenantId,'docente','d'+i),teacher=who.userId;
 const section='sec_'+teacher,subject='sub_'+teacher,period='period_'+teacher,faculty='fac_'+teacher,comp='comp_'+teacher;
 const q=(s,...a)=>h.pool.query(s,a);
 await q("INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,'Ciencias',$1)",faculty,tenantId);
 await q("INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,false,$3,$4)",period,tenantId,now-3600000,now+86400000);
 await q("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES($1,$2,$3,$1,'Relaciones',3,'Grado 9')",subject,tenantId,faculty);
 await q("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'A',$4,'[]',$5)",section,tenantId,subject,period,teacher);
 await q("INSERT INTO section_teacher_assignments (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at) VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)",tenantId,'gr_'+teacher,section,teacher,now);
 await q("INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,'Relacionar','Justificar.')",comp,tenantId,subject);
 const config={creationMode:'MANUAL',knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],objective:'Interpretar y resolver una ecuación.',competencyIds:[comp],
 rubricCriteria:[{id:'crit1',name:'Justificación',weight:100,desc:'Relaciona ambas operaciones.'}],
 phases:[{name:'Lectura',items:[{id:'question1',question:'¿Qué valor de x satisface x + 2 = 5? Justifica el resultado.',expectedSolution:'x=3 porque 3+2=5',explanation:'Despeja y verifica la igualdad.',hints:['Considera la operación inversa.','Resta dos en ambos lados.','Sustituye el resultado.']}]}]};
 const publication={targetSectionIds:[section],dueDate:now+7200000,weight:0,isGraded:false,evalMode:'Manual'};
 const data={subjectId:subject,title:'Relaciones',publication,config};
 return {...who,subject,section,data};
}
async function publish(teacher,draft){
 const {call}=teacher,path=auth+'drafts/'+draft.id;
 const reviewed=(await call('revisar',path+'/review',{expectedRevision:draft.revision,method:'TEACHER',teacherConfirmed:true})).draft;
 const approved=(await call('aprobar',path+'/approve',{expectedRevision:reviewed.revision,contentHash:reviewed.contentHash})).draft;
 const pub=await call('publicar',path+'/publish',{expectedRevision:approved.revision});
 assert.equal(pub.assignments.length,1);
 return pub.assignments[0].id;
}
async function teach(who,i,n,queuePool=h.pool){
 const {call,data}=who;
 let d=(await call('crear',auth+'drafts',data)).draft;
 const path=auth+'drafts/'+d.id;
 d=(await call('abrir',path)).draft;
 assert.equal(d.subjectId,data.subjectId);
 d=(await call('guardar',path,{...data,title:'Relaciones '+n,expectedRevision:d.revision},'PUT')).draft;
 if(i===0)who.latest=await publish(who,d);
 if(i===1){
  const op=(await call('generar',path+'/generate',{scope:'HINTS',expectedRevision:d.revision,instruction:'Generar tres pistas.',idempotencyKey:randomUUID()})).operation;
  const t=performance.now();
  if(who.tenantId!=='inst_andina')await new AuthoringGenerationService(queuePool).runQueuedOperation(who.tenantId,op.id);
  let state=op;
  for(let j=0;j<80&&['PENDING','RUNNING','PROCESSING'].includes(state.status);j++){
   await wait(100);state=(await call('estado',auth+'operations/'+op.id)).operation;
  }
  measure('esperaGeneracion',Math.round(performance.now()-t),0);
  assert.equal(state.status,'COMPLETED',state.errorMessage||state.errorCode||state.status);
  const applied=await call('aplicar',auth+'operations/'+op.id+'/apply',{expectedRevision:d.revision,draftId:d.id});
  assert.ok(applied.draft.revision>d.revision);
 }
 if(i===2){
  const form=new FormData();form.append('file',new Blob(['Relaciones '+n+'\nPregunta 1: ¿Qué valor de x satisface x + 2 = 5? Justifica el resultado.'],{type:'text/plain'}),'guia.txt');
  const {file}=await call('subir','/api/v1/files/upload',form);
  const result=await call('convertir',auth+'parse-document',{purpose:'workshop',fileId:file.id,fileName:'guia.txt',subjectId:data.subjectId,subjectName:'Relaciones',competencies:[],knowledgeMode:'AI_ONLY',language:'es',persistChunks:true,draftId:d.id,baseRevision:d.revision});
  assert.ok(result.config);assert.equal((await call('retomar',path)).draft.id,d.id);
 }
}

async function learner(who,n){
 const {call}=who;let aid=who.aid;
 if(rep&&n>1&&n%5===0&&who.section.latest&&aid!==who.section.latest){aid=who.aid=who.section.latest;who.since=n}
 if(rep&&n>=2)n-=who.since||0;
 if(n>1){await call('material','/api/v1/student/assignments/'+aid);return}
 const start=await call('inicio',tut+'start',{assignmentId:aid});
 const path=tut+start.sessionId;
 if(n===0)await call('pista',path+'/hint',{});
 if(n===1)await call('intento',path+'/turn',{studentMessage:'El valor es 3 porque al sumar dos al tres obtengo cinco.',intent:'SUBMIT_ANSWER'});
 if(n<2){const j=await call('leerIntento',path);
 assert.ok(!JSON.stringify(j).includes('"expectedSolution"'));}
}
function simulatedProvider(){
  h.aiScriptedHandler=async(req,res,body)=>{
   await wait(80);
   const reply=/ETAPA COHERENCE_REVIEW:|Comprueba el contenido efectivo completo|reviewUnit|COHERENCE_REVIEW|Antes de redactar comprueba preparación/.test(body)?{review:{status:'PASS',issues:[]}}:
   /regenera las pistas/.test(body)?{reply:{phases:[{name:'Lectura',items:[{id:'question1',question:'¿Qué valor de x satisface x + 2 = 5? Justifica el resultado.',hints:['Revisa el signo.','Deshaz la suma.','Comprueba tu valor.']}]}]}}:
   /Extrae la configuración estructurada|Extrae una propuesta curricular/.test(body)?{title:'Relaciones',objective:'Explicar la igualdad.'}:
   /El valor es 3/.test(body)?{reply:'El resultado concuerda con la igualdad.',action:'confirm_independent',answerStatus:'correct',sourceIds:[]}:{reply:'Observa qué operación puedes deshacer.',action:'gradual_hint',answerStatus:'not_attempted',sourceIds:[]};
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({id:randomUUID(),choices:[{message:{role:'assistant',content:JSON.stringify(reply)},finish_reason:'stop'}],usage:{prompt_tokens:400,completion_tokens:100}}));
  };
}

const recovery=process.env.R7_RECOVERY_REPORT;
if(recovery){
 assert.match(recovery,/^test-results\/fixtures\/daniela-r7\/recovery-\d+\.json$/);
 test('R7 · reinicio de API con versión, propuesta documental pendiente y sesión activa',async()=>{
  assert.equal(process.env.IS_DISPOSABLE_TEST_DB,'true');
  assert.equal(process.env.AI_MODE,'simulated');
  const step=process.env.R7_RECOVERY_STEP,tenantId='inst_andina';
  assert.ok(['write','rollback','resume'].includes(step));
  try{
   await h.start();
   simulatedProvider();
   if(step==='write'){
    assert.ok(!fs.existsSync(recovery));
    await seedTenantAiConfig(h.pool,tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,monthlyBudgetUsd:5000});
    const teacher=await course(tenantId,0),{call,data,section,subject}=teacher;
    const published=(await call('crear',auth+'drafts',data)).draft;
    const aid=await publish(teacher,published);
    const student=await createActor(tenantId,'estudiante','s0');
    await h.pool.query("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",['e_recovery',tenantId,student.userId,subject,section,Date.now()]);
    const {sessionId}=await student.call('inicio',tut+'start',{assignmentId:aid});
    await student.call('pista',tut+sessionId+'/hint',{});
    const pending=(await call('crear',auth+'drafts',{...data,title:'Importación pendiente'})).draft;
    const form=new FormData();form.append('file',new Blob(['Relaciones\nPregunta 1: ¿Qué valor de x satisface x + 2 = 5? Justifica el resultado.'],{type:'text/plain'}),'guia.txt');
    const {file}=await call('subir','/api/v1/files/upload',form);
    const proposal=await call('convertir',auth+'parse-document',{purpose:'workshop',fileId:file.id,fileName:'guia.txt',subjectId:subject,subjectName:'Relaciones',competencies:[],knowledgeMode:'AI_ONLY',language:'es',persistChunks:true,draftId:pending.id,baseRevision:pending.revision});
    assert.ok(proposal.operationId&&proposal.config&&sessionId);
    fs.writeFileSync(recovery,JSON.stringify({published:published.id,aid,sessionId,pending:pending.id,revision:pending.revision,operation:proposal.operationId,source:proposal.sourceId,stages:[]}),{flag:'wx'});
   }
   const state=JSON.parse(fs.readFileSync(recovery,'utf8'));
   const {call}=await createActor(tenantId,'docente','d0');
   const student=await createActor(tenantId,'estudiante','s0');
   const start=h.aiRequestCount;
   const live=(await call('abrir',auth+'drafts/'+state.published)).draft;
   assert.equal(live.status,'PUBLISHED');
   assert.equal(live.id,state.published);
   const pending=(await call('abrir',auth+'drafts/'+state.pending)).draft;
   assert.equal(pending.revision,state.revision);
   assert.equal(pending.status,'DRAFT');
   const op=(await call('historial',auth+'operations/'+state.operation)).operation;
   assert.equal(op.status,'COMPLETED');
   assert.equal(op.progress.kind,'DOCUMENT_IMPORT');
   assert.equal(op.progress.sourceId,state.source);
   assert.ok(op.candidate);
   const same=await student.call('inicio',tut+'start',{assignmentId:state.aid});
   assert.equal(same.sessionId,state.sessionId);
   const session=await student.call('sesion',tut+state.sessionId);
   assert.ok(!JSON.stringify(session).includes('"expectedSolution"'));
   assert.equal(h.aiRequestCount,start);
   const audit={step,publication:live.status,document:op.status,reopenCalls:h.aiRequestCount-start,activeSession:same.sessionId===state.sessionId};
   if(step==='resume'){
    const path=auth+'drafts/'+state.pending;
    const changes=['A','B'].map(tab=>call('guardar',path,{subjectId:pending.subjectId,config:pending.config,publication:pending.publication,title:'Recuperada '+tab,expectedRevision:state.revision},'PUT'));
    const results=await Promise.allSettled(changes);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1,JSON.stringify(results.map(r=>r.reason?.message)));
    assert.match(results.find(r=>r.status==='rejected').reason.message,/guardar 409/);
    const saved=(await call('abrir',path)).draft;
    assert.equal(saved.revision,state.revision+1);
    audit.writeConflict=409;
    const key=randomUUID(),submit=()=>student.call('intento',tut+state.sessionId+'/turn',{studentMessage:'El valor es 3 porque al sumar dos al tres obtengo cinco.',intent:'SUBMIT_ANSWER'},'POST',key);
    await submit();const after=h.aiRequestCount;
    await submit();
    assert.equal(h.aiRequestCount,after);
    audit.callsOnRetry=h.aiRequestCount-after;
    // Revocar la sesión mientras el proveedor simulado tiene una operación en vuelo.
    const owner=await course(tenantId,8);
    const source='src_recovery',hash='8'.repeat(64);
    await h.pool.query(`INSERT INTO knowledge_sources(id,tenant_id,subject_id,title,type,reference,verified,source_status,content_hash,pipeline_version,created_by,verified_by,verified_at,created_at)
     VALUES($1,$2,$3,'Guía de prueba','GUIDE','fixture',true,'ACTIVE',$4,'course-v1',$5,$5,$6,$6)`,[source,tenantId,owner.subject,hash,owner.userId,now]);
    await h.pool.query(`INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at)
      VALUES('test_rec_chunk',$1,$2,0,'Igualdades','Las ecuaciones se comprueban por sustitución.',8,$3)`,[tenantId,source,now]);
    const payload={...owner.data,config:{...owner.data.config,knowledgeMode:'HYBRID',knowledgeSourceIds:[source]}};
    const work=(await owner.call('crear',auth+'drafts',payload)).draft;
    const url=auth+'drafts/'+work.id;
    let dispatch,release;
    const started=new Promise(resolve=>{dispatch=resolve}),blocked=new Promise(resolve=>{release=resolve});
    const provider=h.aiScriptedHandler;
    h.aiScriptedHandler=async(...args)=>{dispatch();await blocked;return provider(...args)};
    const gen={scope:'HINTS',expectedRevision:work.revision,instruction:'Generar tres pistas.',idempotencyKey:randomUUID()};
    const op=(await owner.call('generar',url+'/generate',gen)).operation;
    const opPath=auth+'operations/'+op.id;
    try{
     await Promise.race([started,wait(15000,null,{ref:false}).then(()=>{throw Error('No se inició la generación')})]);
     const revoked=await h.pool.query('UPDATE auth_sessions SET revoked=true WHERE user_id=$1 AND tenant_id=$2 AND NOT revoked',[owner.userId,tenantId]);
     assert.ok(revoked.rowCount>0);
     await assert.rejects(owner.call('revocada',url),/revocada 401/);
     await assert.rejects(owner.call('sesionAnterior',opPath),/sesionAnterior 401/);
     const other=await createActor(tenantId,'docente','d9');
     await assert.rejects(other.call('ajeno',url),/ajeno (403|404)/);
     await assert.rejects(other.call('opAjena',opPath),/opAjena (403|404)/);
     audit.sessionRejected=true;audit.otherRejected=true;
    }finally{release();h.aiScriptedHandler=provider}
    const again=await createActor(tenantId,'docente','d8');
    let updated=op;
    for(let i=0;i<100&&['PENDING','RUNNING','PROCESSING'].includes(updated.status);i++){
     await wait(150);updated=(await again.call('estado',opPath)).operation;
    }
    assert.equal(updated.status,'COMPLETED');
    const original=(await again.call('abrir',url)).draft;
    assert.equal(original.revision,work.revision);
    const archived=await h.pool.query("UPDATE knowledge_sources SET source_status='ARCHIVED' WHERE tenant_id=$1 AND id=$2",[tenantId,source]);
    assert.equal(archived.rowCount,1);
    const aiBefore=h.aiRequestCount;
    await assert.rejects(again.call('retirada',url+'/generate',{...gen,idempotencyKey:randomUUID()}),/retirada 422/);
    await assert.rejects(again.call('aplicarRetirada',opPath+'/apply',{draftId:work.id,expectedRevision:work.revision}),/aplicarRetirada (409|422)/);
    const sameDraft=(await again.call('abrir',url)).draft;
    assert.equal(sameDraft.revision,work.revision);
    assert.equal(h.aiRequestCount,aiBefore);
    audit.revokedSourceRejected=true;audit.sourceRetryCalls=h.aiRequestCount-aiBefore;
   }
   state.stages.push(audit);
   fs.writeFileSync(recovery,JSON.stringify(state));
  }finally{await h.stop()}
 });
}else test('R7 · 30 estudiantes y 3 docentes, dos instituciones y recepción de trabajo en curso',{timeout:1700000},async()=>{
 assert.equal(process.env.AI_MODE,'simulated');
 assert.equal(process.env.IS_DISPOSABLE_TEST_DB,'true');
 let restore,workerPool;
 const start=Date.now();
 fs.mkdirSync(dir,{recursive:true});
 try{
  await h.start();restore=traceRequests();
  if(process.env.R7_ISOLATED_WORKER==='yes'){
   // Same job handler and polling policy as the E2E fixture. Only the worker pool changes.
   assert.equal(rep,0);
   assert.ok(h.pool.options.connectionString);
   workerPool=new pg.Pool({connectionString:h.pool.options.connectionString,max:4,
     connectionTimeoutMillis:5000,statement_timeout:10000,application_name:'r7-fixture-worker'});
   const worker={pool:workerPool};
   const processJob=h.processPendingAuthoringOperation;
   h.processPendingAuthoringOperation=async()=>{
    if(h.authoringWorkerBusy)return;
    h.authoringWorkerBusy=true;
    try{await processJob.call(worker);if(worker.authoringWorkerError)h.authoringWorkerError=worker.authoringWorkerError}
    finally{h.authoringWorkerBusy=false}
   };
   output.workerPoolMax=4;
   output.workerScope='both';
  }
  const tenants=['inst_andina','r7_oeste'];
  for(const tenantId of tenants){
   await h.ensureTenant(tenantId);
   await seedTenantAiConfig(h.pool,tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,monthlyBudgetUsd:5000,dailyTokensPerUser:5000000,tokensPerMinute:5000000,purposeQuotaLimits:{}});
  }
  simulatedProvider();
  const teachers=[];
  for(const i of [0,1,2]){
   const teacher=await course(tenants[rep===3?0:(i+rep)%2],i);
   teachers.push(teacher);sections.push(teacher);
  }
  if(rep===3)sections.push(await course(tenants[1],3));
  for(const course of sections){
   const d=(await course.call('crear',auth+'drafts',course.data)).draft;
   course.aid=await publish(course,d);
  }
  const students=[];
  for(let i=0;i<30;i++){
   const {tenantId,section,subject,aid}=sections[rep===3&&i%2?3:i%3];
   const who=await createActor(tenantId,'estudiante','s'+i);who.aid=aid;who.section=sections.find(x=>x.section===section);
   await h.pool.query("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",['e_'+who.userId,tenantId,who.userId,subject,section,Date.now()]);
   students.push(who);
  }
  output.teachers=teachers.map(x=>x.tenantId);output.students=students.map(x=>x.tenantId);
  const s=students[0],other=sections.find(x=>x.tenantId!==s.tenantId);
  const hidden=await s.call('ajeno','/api/v1/student/assignments/'+other.aid,undefined,'GET',randomUUID(),[404]);
  assert.ok(!hidden.workshop);
  const t0=performance.now(),end=t0+ramp+plateau;
  const sample=()=>{output.resources.push({ms:Math.round(performance.now()-t0),rss:process.memoryUsage().rss,connections:h.pool.totalCount,waiting:h.pool.waitingCount,...(workerPool?{workerConnections:workerPool.totalCount,workerWaiting:workerPool.waitingCount}:{})});fs.writeFileSync(file,JSON.stringify(output))};
  collecting=!ramp;
  const tick=setInterval(sample,5000),begin=setTimeout(()=>{collecting=true},ramp);
  try{
   await Promise.all([...teachers,...students].map(async(who,i)=>{
    const doc=i<3;
    await wait(doc?0:ramp*(i-2)/30);
    let n=0;
    while(performance.now()<end){
     const a=performance.now();
     try{
      if(doc)await teach(who,i,n,workerPool);else await learner(who,n);
      output.cycles[who.userId]=++n;
     }catch(e){
      output.errors.push({i,n,error:e.message.slice(0,200)});break;
     }
     await wait(Math.max(0,Math.min(end-performance.now(),(rep?(doc?60000:45000):2500)-(performance.now()-a))));
    }
   }));
  }finally{clearInterval(tick);clearTimeout(begin);sample()}
  output.duration=performance.now()-t0;
  output.usage=await Promise.all(tenants.map(t=>snapshotAiAccounting(h.pool,t)));
  output.summary=Object.fromEntries(Object.entries(output.samples).map(([k,r])=>[k,{count:r.ms.length,p50:pctl(r.ms,.5),p95:pctl(r.ms,.95),bytes:r.bytes,...(r.sql?{sqlP50:pctl(r.sql,.5),sqlP95:pctl(r.sql,.95)}:{})}]));
  output.totals=(await h.pool.query("SELECT count(*)::int AS sessions, sum(total_hints) AS hints, sum(total_attempts) AS attempts FROM learning_sessions WHERE student_id LIKE 'r7_s%'")).rows[0];
  assert.ok(output.summary.abrir.sqlP50>0);
  assert.deepEqual(output.errors.slice(0,4),[]);
  assert.equal(Object.keys(output.cycles).length,33);
  assert.ok(output.totals.sessions>=30);
  assert.equal(+output.totals.hints,output.totals.sessions);
  assert.ok(+output.totals.attempts>=30&&+output.totals.attempts<=output.totals.sessions);
  assert.ok(Object.values(output.summary).every(x=>x.p95<5000));
 }finally{
  output.elapsed=Date.now()-start;fs.writeFileSync(file,JSON.stringify(output));
  restore?.();try{await h.stop()}finally{await workerPool?.end()}
 }
});
