import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { withTestDb } from './helpers/db.js';
import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';

// Deliberately independent of DATABASE_URL, .env, Andina and the public schema.
// This local disposable URL is the public fixture default in helpers/db.js.
const TEST_URL = process.env.TEST_DATABASE_URL;
const MARKER = 'HTTP_TUTOR_FIXTURE';
const sourceText = 'FRACCION_PERMITIDA: Las fracciones equivalentes representan la misma cantidad. Para sumar fracciones se busca un denominador común y se conserva la unidad de referencia.';

function assertExactTestUrl(raw) {
  const url = new URL(raw);
  assert.equal(url.hostname, '127.0.0.1');
  assert.notEqual(url.port, '5432', 'test database must use an ephemeral PostgreSQL port');
  assert.equal(url.pathname, '/plataforma_test_disposable');
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function seedFixture(pool) {
  const now = Date.now();
  const suffix = crypto.randomBytes(5).toString('hex');
  const id = name => `${name}_${suffix}`;
  const f = {
    tenant: id('http_tenant'), rival: id('http_rival'), teacher: id('teacher'), stranger: id('teacher_other'), admin: id('admin'),
    student: id('learner'), peer: id('peer'), outsider: id('outsider'), rivalStudent: id('rival_learner'),
    faculty: id('faculty'), rivalFaculty: id('rival_faculty'), period: id('period'),
    subject: id('subject'), otherSubject: id('other_subject'), rivalSubject: id('rival_subject'),
    section: id('section'), source: id('source'), excluded: id('excluded'), unverified: id('unverified'),
    otherSource: id('other_source'), rivalSource: id('rival_source'), competency: id('competency'),
    email: `learner-${suffix}@fixture.invalid`, password: `Fixture-${crypto.randomBytes(12).toString('hex')}`
  };
  for (const tenant of [f.tenant, f.rival]) {
    await pool.query('INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,$2,$3,\'ACTIVE\',$4,$4)', [tenant, `${MARKER} ${tenant}`, 'fixture.invalid', now]);
  }
  for (const [user, role, tenant] of [[f.admin,'admin',f.tenant],[f.teacher,'docente',f.tenant],[f.stranger,'docente',f.tenant],[f.student,'estudiante',f.tenant],[f.peer,'estudiante',f.tenant],[f.outsider,'estudiante',f.tenant],[f.rivalStudent,'estudiante',f.rival]]) {
    await pool.query('INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$4,$5,\'local\',\'ACTIVE\',$6)', [user,tenant,user === f.student ? f.email : `${user}@fixture.invalid`,user,role,now]);
  }
  const { hash } = await import('@node-rs/argon2');
  await pool.query('INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at) VALUES($1,$2,$3,\'LOCAL\',$4,$5,$6,$6)', [id('identity'),f.tenant,f.student,f.email,await hash(f.password),now]);
  for (const [faculty, tenant] of [[f.faculty,f.tenant],[f.rivalFaculty,f.rival]]) {
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,$3)', [faculty,tenant,faculty]);
  }
  for (const [subject, tenant, faculty] of [[f.subject,f.tenant,f.faculty],[f.otherSubject,f.tenant,f.faculty],[f.rivalSubject,f.rival,f.rivalFaculty]]) {
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES($1,$2,$3,$1,$4,3,\'10\')', [subject,tenant,faculty,`${MARKER} ${subject}`]);
  }
  const profileRows=await pool.query('SELECT tenant_id,subject_id,id FROM subject_tutor_profiles WHERE (tenant_id,subject_id) IN (($1,$2),($3,$4),($5,$6)) AND is_default',
    [f.tenant,f.subject,f.tenant,f.otherSubject,f.rival,f.rivalSubject]);
  const defaultProfile=(tenantId,subjectId)=>profileRows.rows.find(row=>row.tenant_id===tenantId&&row.subject_id===subjectId)?.id;
  const sourceProfiles=new Map([[f.subject,defaultProfile(f.tenant,f.subject)],[f.otherSubject,defaultProfile(f.tenant,f.otherSubject)],[f.rivalSubject,defaultProfile(f.rival,f.rivalSubject)]]);
  await pool.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,TRUE,$3,$4)', [f.period,f.tenant,now-86400000,now+86400000]);
  await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,scope_resolution) VALUES($1,$2,$3,'G1',$4,'{}',$5,'LEGACY_TEMPLATE')", [f.section,f.tenant,f.subject,f.period,f.teacher]);
  await pool.query(`INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
    VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,[f.tenant,`hta_${f.section}`,f.section,f.teacher,now]);
  for (const student of [f.student, f.peer]) {
    await pool.query('INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,\'ACTIVE\',$6)', [id(`enr_${student}`),f.tenant,student,f.subject,f.section,now]);
  }
  await pool.query('INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,\'Razona sobre fracciones\')', [f.competency,f.tenant,f.subject]);
  for (const [source, tenant, subject, verified, content] of [
    [f.source,f.tenant,f.subject,true,sourceText],
    [f.excluded,f.tenant,f.subject,true,'FUENTE_NO_SELECCIONADA: Las fracciones equivalentes representan la misma cantidad.'],
    [f.unverified,f.tenant,f.subject,false,'FUENTE_NO_VERIFICADA: Las fracciones equivalentes representan la misma cantidad.'],
    [f.otherSource,f.tenant,f.otherSubject,true,'OTRA_ASIGNATURA: Las fracciones equivalentes representan la misma cantidad.'],
    [f.rivalSource,f.rival,f.rivalSubject,true,'OTRA_INSTITUCION: Las fracciones equivalentes representan la misma cantidad.']
  ]) {
    await pool.query('INSERT INTO knowledge_sources(id,tenant_id,subject_id,tutor_profile_id,title,type,reference,verified) VALUES($1,$2,$3,$4,$5,\'Guía\',\'Texto de prueba propio\',$6)', [source,tenant,subject,sourceProfiles.get(subject),source === f.source ? 'Guía de fracciones permitida' : source,verified]);
    await pool.query('INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at) VALUES($1,$2,$3,0,\'Fracciones equivalentes\',$4,40,$5)', [id(`chunk_${source}`),tenant,source,content,now]);
  }
  await seedTenantAiConfig(pool, f.tenant, {
    activeProvider: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini',
    monthlyTokenLimit: 1000000, monthlyBudgetUsd: 100, tokensPerMinute: 500000,
    dailyTokensPerUser: 500000
  });
  return f;
}

test('Tutor real HTTP, RAG acotado y verificación matemática sobre esquema desechable', { timeout: 180000 }, async t => {
  assertExactTestUrl(TEST_URL);
  const concurrentQueryWarnings=[];
  const captureConcurrentQueryWarning=warning=>{
    if(warning.name==='DeprecationWarning'&&warning.message.includes('client.query() when the client is already executing a query')) concurrentQueryWarnings.push(warning);
  };
  process.on('warning',captureConcurrentQueryWarning);
  t.after(()=>process.off('warning',captureConcurrentQueryWarning));
  const originalEnv = { ...process.env };
  delete process.env.IS_DISPOSABLE_TEST_DB;
  const rawFetch = globalThis.fetch;
  const allowedOrigins = new Set();
  let fixtureLmsProxyOrigin='';
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if(url.origin==='https://lms.fixture.invalid') {
      assert.ok(fixtureLmsProxyOrigin,'El proxy LMS local debe estar activo antes de usar el host fixture.');
      const localUrl=new URL(`${url.pathname}${url.search}`,fixtureLmsProxyOrigin);
      assert.ok(allowedOrigins.has(localUrl.origin),`Proxy fixture fuera de la lista local: ${localUrl.origin}`);
      return rawFetch(localUrl,init);
    }
    assert.ok(allowedOrigins.has(url.origin), `Red no autorizada: ${url.origin}`);
    return rawFetch(input, init);
  };
  let disposedSchema;
  try {
    await withTestDb(async (pool, { schemaName }) => {
      disposedSchema=schemaName;
      assert.match(schemaName, /^test_[0-9]+_[a-f0-9]+$/);
      const scopedUrl = new URL(TEST_URL);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      Object.assign(process.env, {
        NODE_ENV:'test', DATABASE_URL:scopedUrl.toString(), TEST_DATABASE_URL:scopedUrl.toString(),
        AUTH_MODE:'local', AI_MODE:'live', ENABLE_DEMO_ENDPOINTS:'false',
        OPENAI_API_KEY:'', DEEPSEEK_API_KEY:'', GEMINI_API_KEY:'', SMTP_HOST:'',
        JWT_SECRET:'isolated_jwt_secret_for_tests_only', SESSION_SECRET:'isolated_session_secret_for_tests',
        APP_KEK:'a'.repeat(64), JWT_KEYRING:''
      });
      // Import the real route modules, not server.ts: this avoids dotenv/config entirely.
      const [{ default: express }, { tutorRouter }, { authRouter }, { evaluatorRouter }, db, { aiService }, { AiRuntime }, { OpenAiProviderAdapter }, { signAccessToken, generateKeyEntry, addKeyToKeyring, resetKeyring }, { createSession }, { problemErrorHandler }, { withTenant }, {studentRouter}, {authoringRouter}, {academicRouter}] = await Promise.all([
        import('express'), import('../src/routes/tutor.routes.ts'), import('../src/routes/auth.routes.ts'),
        import('../src/routes/evaluator.routes.ts'), import('../src/db/pool.ts'), import('../src/services/ai.service.ts'),
        import('../src/services/ai-runtime.ts'), import('@plataforma/ai-gateway'), import('../src/security/tokens.ts'), import('../src/security/sessions.ts'),
        import('../src/http/problem.ts'), import('../src/db/tenant-context.ts'), import('../src/routes/student-workshops.routes.ts'), import('../src/routes/authoring.routes.ts'), import('../src/routes/academic.routes.ts')
      ]);
      const actual = (await db.getDbPool().query('SELECT current_database() AS db,current_schema() AS schema')).rows[0];
      assert.equal(actual.db,'plataforma_test_disposable');
      assert.equal(actual.schema,schemaName);
      assert.equal(Number((await pool.query('SELECT count(*) FROM tenants')).rows[0].count),0);
      resetKeyring();addKeyToKeyring(await generateKeyEntry('isolated-http-fixture'));
      const f = await seedFixture(pool);
      const restricted = await withTenant(pool,f.tenant,async client => (await client.query('SELECT current_user AS name,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]);
      assert.deepEqual(restricted,{name:'app_rw',rolsuper:false,rolbypassrls:false});
      const requests=[];
      const ltiRequests=[];
      let mockMode='ok';
      let mockLtiStatus=200;
      let mathTranscriptReply='';
      let answerStatus='not_attempted';
      let evaluationQuote='5/6';
      let duplicateEvaluationCriterion=false;
      const mockServer=http.createServer((req,res)=>{
        if(req.url?.startsWith('/lineitems/')) {
          let raw='';req.on('data',chunk=>{raw+=chunk;});req.on('end',()=>{
            let body=null;try{body=JSON.parse(raw)}catch{}
            ltiRequests.push({url:req.url,authorization:req.headers.authorization,idempotencyKey:req.headers['idempotency-key'],body});
            const status=mockLtiStatus;res.writeHead(status,status===204?{}:{'Content-Type':'application/json'});
            res.end(status===204?undefined:JSON.stringify({accepted:status>=200&&status<300,status}));
          });return;
        }
        let raw=''; req.on('data',chunk=>{raw+=chunk;}); req.on('end',()=>{
          const body=JSON.parse(raw);
          const userPrompt=body.messages.find(m=>m.role==='user')?.content||'';
          let input; try { input=JSON.parse(userPrompt); } catch { input=null; }
          requests.push({body,input,userPrompt});
          if(mockMode==='http500'){res.writeHead(500);res.end('CONTROLLED_FAILURE');return;}
          let content;
          if(mockMode==='badjson') content='not-json';
          else if(body.messages.some(message=>message.role==='system'&&message.content.includes('Eres un revisor de coherencia'))) content=JSON.stringify({status:'PASS',issues:[]});
          else if(body.messages.some(message=>message.role==='system'&&message.content.includes('transcriptor matemático fiel'))) content=mathTranscriptReply;
          else if(body.messages.some(message=>message.role==='system'&&message.content.includes('apertura pedagógica cálida'))) content=JSON.stringify({opening:'Vamos a explorar las fracciones paso a paso.'});
          else if(!input) {
            const criterion={criterionId:'crit_math',criterionName:'Cálculo',status:duplicateEvaluationCriterion?'PARTIAL':'MET',rationale:'Cita de la evidencia',verbatimQuote:evaluationQuote,confidence:95};
            content=JSON.stringify({criteriaAlignment:duplicateEvaluationCriterion?[criterion,{...criterion}]:[criterion],extractedClaims:[],detectedMisconceptions:[]});
          }
          else if(input.profile==='SUBJECT_TUTOR') content=JSON.stringify({reply:`${MARKER}: Las fracciones equivalentes conservan la cantidad. ¿Cómo lo explicarías con dos repartos?`,action:'socratic_question',sourceIds:mockMode==='badsource'?[f.rivalSource]:(input.retrieved||[]).map(x=>x.sourceId).slice(0,1)});
          else content=JSON.stringify({reply:`${MARKER}: ¿Cómo justificas la unidad que utilizaste?`,action:input.requestHint?'gradual_hint':answerStatus==='correct'?'confirm_independent':'socratic_question',answerStatus:input.requestHint?'not_attempted':answerStatus,sourceIds:mockMode==='badsource'?[f.rivalSource]:(input.retrieved||[]).map(x=>x.sourceId).slice(0,1)});
          res.writeHead(200,{'Content-Type':'application/json'});
          res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:31,completion_tokens:17,total_tokens:48}}));
        });
      });
      const mockUrl=await listen(mockServer); allowedOrigins.add(mockUrl);fixtureLmsProxyOrigin=new URL(mockUrl).origin;
      const createAdapter=aiService.createAdapter;
      aiService.createAdapter=()=>new OpenAiProviderAdapter('test-key','gpt-4o-mini',`${mockUrl}/v1/chat/completions`);
      AiRuntime.clearCache();
      const {settingsRouter}=await import('../src/routes/settings.routes.ts');
      const {notificationsRouter}=await import('../src/routes/notifications.routes.ts');
      const {insightRouter}=await import('../src/routes/insight.routes.ts');
      const {remediationRouter}=await import('../src/routes/remediation.routes.ts');
      const {integrationsRouter}=await import('../src/routes/integrations.routes.ts');
      const app=express();app.use(express.json());app.use('/api/v1/auth',authRouter);app.use('/api/v1/tutor',tutorRouter);app.use('/api/v1/evaluator',evaluatorRouter);app.use('/api/v1/remediation',remediationRouter);app.use('/api/v1/student',studentRouter);app.use('/api/v1/authoring',authoringRouter);app.use('/api/v1/academic',academicRouter);app.use('/api/v1/settings',settingsRouter);app.use('/api/v1/notifications',notificationsRouter);app.use('/api/v1/insight',insightRouter);app.use('/api/v1/integrations',integrationsRouter);app.use(problemErrorHandler);
      if(process.env.TUTOR_HTTP_UI_SMOKE==='1') {
        app.get('/config.json',(_req,res)=>res.json({authMode:'local',apiBase:'',timeoutMs:15000,antiCsrfHeader:'x-requested-with'}));
        app.use(express.static(fileURLToPath(new URL('../../../mockup/',import.meta.url))));
      }
      const apiServer=http.createServer(app);const apiUrl=await listen(apiServer);allowedOrigins.add(apiUrl);
      const tokens={};
      for(const [key,userId,role,tenant] of [['admin',f.admin,'admin',f.tenant],['teacher',f.teacher,'docente',f.tenant],['stranger',f.stranger,'docente',f.tenant],['student',f.student,'estudiante',f.tenant],['peer',f.peer,'estudiante',f.tenant],['outsider',f.outsider,'estudiante',f.tenant],['rival',f.rivalStudent,'estudiante',f.rival]]) {
        const session=await createSession(pool,{tenantId:tenant,userId,authMethod:'LOCAL',authPolicyVersion:1});
        tokens[key]=await signAccessToken({sub:userId,tid:tenant,role,sid:session.session.id});
      }
      const request=async (role,method,path,body,headers={})=>{
        const response=await fetch(`${apiUrl}/api/v1${path}`,{method,headers:{'Content-Type':'application/json',...(role?{Authorization:`Bearer ${tokens[role]}`}:{ }),...headers},body:body===undefined?undefined:JSON.stringify(body)});
        const data=await response.json();return {status:response.status,data};
      };
      const config=mode=>({knowledgeMode:mode,knowledgeSourceIds:mode==='AI_ONLY'?[]:[f.source],tutorRules:[{kind:'Interacción',rule:'PREGUNTA_DOCENTE_CONFIGURADA'}],hintGenerationMode:'HYBRID',language:'es',objective:'Razonar sobre fracciones'});
      const {authoringHarness,runAuthoringHttpTests}=await import('./authoring-http-source.js');
      const authoring=authoringHarness({request,fixture:f,pool});
      const publishViaDraft=authoring.approveAndPublish;
      const saveConfig=async mode=>{const res=await request('teacher','PUT',`/tutor/subjects/${f.subject}/config`,config(mode));assert.equal(res.status,200,JSON.stringify(res.data));
        const activated=await request('teacher','POST',`/tutor/subjects/${f.subject}/tutors/${res.data.profile.id}/activate`,{expectedRevision:res.data.draft.revision,requestId:crypto.randomUUID()});assert.equal(activated.status,200,JSON.stringify(activated.data));};
      const chat=(message,role='student',extra={})=>request(role,'POST','/tutor/subject/chat',{subjectId:f.subject,studentMessage:message,...extra});
      const count=async table=>Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);
      const createWorkshop=async (hintGenerationMode='HYBRID',configuration={})=>{
        const uid=crypto.randomBytes(5).toString('hex');const workshopId=`ws_${uid}`,assignmentId=`asg_${uid}`;
        const cfg={...config('AI_ONLY'),hintGenerationMode,maxHints:3,competencyIds:[f.competency],rubricCriteria:[{id:'crit_math',name:'Cálculo',weight:100,description:'Justifica fracciones'}],phases:[{name:'Fracciones',items:[{question:'VERSION_UNO: ¿Cuánto es 1/2 + 1/3?',expectedSolution:'5/6',mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},competencyId:f.competency,hints:['PISTA_DOCENTE_UNO: Busca un denominador común.','Compara el tamaño de las partes.','Comprueba que conservas la unidad.']},{question:'ITEM_DOS: ¿Cuánto es 2 + 2?',expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},competencyId:f.competency,hints:['Piensa en dos pares.']}]}]};
        Object.assign(cfg,configuration);
        await pool.query('INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,$4,\'PUBLISHED\',1,$5)',[workshopId,f.tenant,f.subject,`${MARKER} taller`,JSON.stringify(cfg)]);
        await pool.query('INSERT INTO workshop_versions(id,tenant_id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash) VALUES($1,$2,$3,1,$4,$5,\'Fixture\',$6,\'Tutor\',\'Evaluator\',$7)',[`wv_${uid}`,f.tenant,workshopId,Date.now(),f.teacher,JSON.stringify(cfg),crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex')]);
        if(cfg.schemaVersion===2) for(const [pi,phase] of cfg.phases.entries()) for(const [ii,item] of phase.items.entries()) {
          await pool.query('INSERT INTO workshop_version_items(tenant_id,workshop_id,version_number,item_id,subject_id,phase_index,item_index,max_points,config) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8)',[f.tenant,workshopId,item.id,f.subject,pi,ii,item.maxPoints,JSON.stringify(item)]);
          const curriculum=item.curriculum||{},scopeKey='NULL:LEGACY_TEMPLATE';
          for(const competencyId of curriculum.competencyIds||[]) await pool.query('INSERT INTO workshop_item_competencies(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,competency_id) VALUES($1,$2,1,$3,$4,$5,$6)',[f.tenant,workshopId,item.id,f.subject,scopeKey,competencyId]);
          for(const objectiveId of curriculum.learningObjectiveIds||[]) await pool.query('INSERT INTO workshop_item_objectives(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,objective_id) VALUES($1,$2,1,$3,$4,$5,$6)',[f.tenant,workshopId,item.id,f.subject,scopeKey,objectiveId]);
          for(const conceptId of curriculum.conceptIds||[]) await pool.query('INSERT INTO workshop_item_concepts(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,concept_id) VALUES($1,$2,1,$3,$4,$5,$6)',[f.tenant,workshopId,item.id,f.subject,scopeKey,conceptId]);
          for(const criterionId of curriculum.curriculumCriterionIds||[]) await pool.query('INSERT INTO workshop_item_curriculum_criteria(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,criterion_id) VALUES($1,$2,1,$3,$4,$5,$6)',[f.tenant,workshopId,item.id,f.subject,scopeKey,criterionId]);
        }
        await pool.query('INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,100,TRUE,$5,75,$6,\'PUBLISHED\')',[assignmentId,f.tenant,workshopId,f.section,cfg.evalMode||'Híbrida',Date.now()+86400000]);
        const res=await request('student','POST','/tutor/sessions/start',{assignmentId});assert.equal(res.status,200,JSON.stringify(res.data));
        return {workshopId,assignmentId,sessionId:res.data.sessionId,config:cfg,start:res.data.session};
      };
      const snapshot=async sessionId=>(await pool.query('SELECT current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,log,version FROM learning_sessions WHERE id=$1',[sessionId])).rows[0];
      const createQuestionHelpWorkshop=async(items,overrides={})=>{
        if(!f.helpCurriculum) {
          const links={};
          for(const kind of ['concepts','objectives']) {
            const result=await request('teacher','POST',`/academic/subjects/${f.subject}/curriculum/${kind}`,{competencyIds:[f.competency],text:`Ciclo de ayuda ${kind}`});assert.equal(result.status,201,JSON.stringify(result.data));links[kind]=result.data.entry.id;
          }
          f.helpCurriculum={competencyIds:[f.competency],conceptIds:[links.concepts],learningObjectiveIds:[links.objectives],curriculumCriterionIds:[],criterionIds:['crit_math']};
        }
        const policy=await request('admin','GET','/settings/assessment-policy');assert.equal(policy.status,200);assert.ok(policy.data.snapshot);
        // Explicit runtime setup; separate publication tests exercise authoring prerequisites.
        return createWorkshop('TEACHER',{schemaVersion:2,creationMode:'MANUAL',scoringPolicy:'QUESTION_HELP_V1',assessmentPolicySnapshot:policy.data.snapshot,academicContext:{subjectId:f.subject,gradeLevel:'10'},evalMode:'Híbrida',phases:[{name:'Ciclo completo',items:items.map((item,index)=>({id:`question_${index}`,maxPoints:10,question:'¿Cuánto es 2 + 2?',expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},expectedAnswerRegexes:[],explanation:'Agrupa dos pares.',hints:['Identifica los dos grupos.','Cuenta cada grupo por separado.','Reúne los dos conteos.'],curriculum:f.helpCurriculum,...item}))}],...overrides});
      };
      const helpSession=async sessionId=>{
        const loaded=await request('student','GET',`/tutor/sessions/${sessionId}`);assert.equal(loaded.status,200,JSON.stringify(loaded.data));return loaded.data.session;
      };
      const helpTurn=async(w,intent,studentMessage='',key=crypto.randomUUID())=>{
        const session=await helpSession(w.sessionId);assert.ok(session.currentItemResult,JSON.stringify(session));
        return request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{intent,itemId:session.currentItemResult.itemId,expectedRevision:session.currentItemResult.revision,studentMessage},{'Idempotency-Key':key});
      };
      let acceptedEvidence;
      try {
        await t.test('Autenticación LOCAL real; configuración docente persistida y permisos',async()=>{
          const login=await request(null,'POST','/auth/local/login',{tenantId:f.tenant,email:f.email,password:f.password});assert.equal(login.status,200,JSON.stringify(login.data));assert.equal(login.data.user.id,f.student);assert.ok(login.data.token);
          tokens.student=login.data.token;
          const rejected=await request(null,'POST','/auth/local/login',{tenantId:f.tenant,email:f.email,password:'incorrecta'});assert.equal(rejected.status,401);
          await saveConfig('STRICT_DOCS');
          const result=await request('teacher','GET',`/tutor/subjects/${f.subject}/config`);assert.equal(result.status,200);assert.equal(result.data.config.tutorRules[0].rule,'PREGUNTA_DOCENTE_CONFIGURADA');
          assert.equal((await request('stranger','GET',`/tutor/subjects/${f.subject}/config`)).status,404);
          assert.equal((await request('student','PUT',`/tutor/subjects/${f.subject}/config`,config('AI_ONLY'))).status,403);
          for(const source of [f.unverified,f.otherSource,f.rivalSource]) assert.equal((await request('teacher','PUT',`/tutor/subjects/${f.subject}/config`,{...config('HYBRID'),knowledgeSourceIds:[source]})).status,400);
          assert.equal((await chat('Consulta válida','outsider')).status,404);assert.equal((await chat('Consulta válida','rival')).status,404);
          assert.equal((await chat('Consulta válida','student',{knowledgeMode:'AI_ONLY',sourceChunks:[{content:'FUENTE_CLIENTE'}]})).status,400);
        });
        await t.test('Fuente docente conserva contenido después de 50 mil caracteres',async()=>{
          const suffix='SUFIJO_DOCUMENTAL_POST_50K';
          const content='Contexto documental sin selección. '.repeat(1800)+suffix;
          assert.ok(content.length>50000);
          const response=await request('teacher','POST',`/tutor/subjects/${f.subject}/sources`,{title:'Documento largo no seleccionado',content});
          assert.equal(response.status,201,JSON.stringify(response.data));
          const chunks=(await pool.query('SELECT content FROM knowledge_chunks WHERE source_id=$1 ORDER BY chunk_index',[response.data.source.id])).rows;
          assert.ok(chunks.length>25);assert.ok(chunks.every(chunk=>chunk.content.length<=2000));
          assert.match(chunks.map(chunk=>chunk.content).join(''),new RegExp(suffix));
        });
        await t.test('Lista del tutor incluye sólo asignaturas de la matrícula y del tenant',async()=>{
          for(const role of ['student','peer']) {
            const result=await request(role,'GET','/tutor/subjects');
            assert.equal(result.status,200,JSON.stringify(result.data));
            assert.deepEqual(result.data.subjects.map(subject=>subject.id),[f.subject]);
            assert.equal(result.data.subjects[0].knowledgeMode,'STRICT_DOCS');
          }
          for(const role of ['outsider','rival']) {
            const result=await request(role,'GET','/tutor/subjects');
            assert.equal(result.status,200,JSON.stringify(result.data));
            assert.deepEqual(result.data.subjects,[]);
          }
          assert.equal((await request(null,'GET','/tutor/subjects')).status,401);
        });
        await t.test('STRICT_DOCS envía exclusivamente fuentes autorizadas; history por estudiante',async()=>{
          await saveConfig('STRICT_DOCS');answerStatus='not_attempted';const before=requests.length;
          const first=await chat('fracciones equivalentes misma cantidad');assert.equal(first.status,200,JSON.stringify(first.data));assert.equal(requests.length,before+1);assert.equal(first.data.generatedBy,'llm');assert.deepEqual(first.data.sourceIds,[f.source]);
          const prompt=requests.at(-1);assert.match(prompt.body.messages[0].content,/PREGUNTA_DOCENTE_CONFIGURADA/);assert.deepEqual(prompt.input.retrieved.map(x=>x.sourceId),[f.source]);assert.match(prompt.input.retrieved[0].content,/FRACCION_PERMITIDA/);assert.doesNotMatch(prompt.userPrompt,/OTRA_ASIGNATURA|OTRA_INSTITUCION|FUENTE_NO_SELECCIONADA|FUENTE_NO_VERIFICADA/);
          assert.equal((await chat('fracciones equivalentes unidad referencia')).status,200);assert.ok(requests.at(-1).input.history.some(m=>m.text==='fracciones equivalentes misma cantidad'));
          assert.equal((await chat('fracciones equivalentes misma cantidad','peer')).status,200);assert.deepEqual(requests.at(-1).input.history,[]);
          const ownHistory=await request('student','GET',`/tutor/subjects/${f.subject}/messages`);assert.equal(ownHistory.status,200);assert.equal(ownHistory.data.messages.length,4);assert.equal(ownHistory.data.messages[0].content,'fracciones equivalentes misma cantidad');
          assert.equal(ownHistory.data.subject.id,f.subject);assert.equal(ownHistory.data.knowledgeMode,'STRICT_DOCS');assert.deepEqual(ownHistory.data.sources.map(source=>source.id),[f.source]);assert.doesNotMatch(JSON.stringify(ownHistory.data),/tutorRules|expectedExpression|expectedSolution|systemPrompt/);
          const peerHistory=await request('peer','GET',`/tutor/subjects/${f.subject}/messages`);assert.equal(peerHistory.status,200);assert.equal(peerHistory.data.messages.length,2);
          assert.equal((await request('outsider','GET',`/tutor/subjects/${f.subject}/messages`)).status,404);
          const countBefore=requests.length;const blocked=await chat('paleontología dinosaurios jurásicos');assert.equal(blocked.status,200);assert.equal(blocked.data.generatedBy,'knowledge_guard');assert.equal(requests.length,countBefore);
        });
        await t.test('HYBRID admite consulta sin cobertura; AI_ONLY omite documentos',async()=>{
          await saveConfig('HYBRID');const noCoverage=await chat('paleontología dinosaurios jurásicos');assert.equal(noCoverage.status,200);assert.equal(noCoverage.data.generatedBy,'llm');assert.deepEqual(requests.at(-1).input.retrieved,[]);
          await saveConfig('AI_ONLY');const before=requests.length;assert.equal((await chat('fracciones equivalentes misma cantidad')).status,200);assert.equal(requests.length,before+1);assert.deepEqual(requests.at(-1).input.retrieved,[]);
          const aiOnlyHistory=await request('student','GET',`/tutor/subjects/${f.subject}/messages`);assert.equal(aiOnlyHistory.status,200);assert.equal(aiOnlyHistory.data.knowledgeMode,'AI_ONLY');assert.deepEqual(aiOnlyHistory.data.sources,[]);
          const calls=await pool.query('SELECT provider,input_tokens,output_tokens,simulated FROM ai_calls WHERE tenant_id=$1',[f.tenant]);assert.ok(calls.rows.length>=5);assert.ok(calls.rows.every(r=>r.provider==='openai'&&r.input_tokens===31&&r.output_tokens===17&&!r.simulated));
        });
        await t.test('Asignación inexistente no siembra universidad ni matrícula',async()=>{
          const before=await Promise.all(['subjects','workshops','workshop_assignments','enrollments'].map(count));
          assert.equal((await request('student','POST','/tutor/sessions/start',{assignmentId:'missing_fixture_assignment'})).status,404);
          assert.deepEqual(await Promise.all(['subjects','workshops','workshop_assignments','enrollments'].map(count)),before);
        });
        await t.test('Publicación conserva selección propia, valida fuentes y oculta solución matemática al alumno',async()=>{
          await saveConfig('STRICT_DOCS');
          const cfg={...config('STRICT_DOCS'),objective:'Justificar suma de fracciones',minConfidence:91,competencyIds:[f.competency],rubricCriteria:[{id:'crit_math',name:'Cálculo',weight:100,description:'Procedimiento'}],phases:[{name:'Suma',items:[{question:'¿Cuánto es 1/2 + 1/3?',expectedSolution:'PRIVATE_EXPECTED:5/6',mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},competencyId:f.competency,hints:['Busca el denominador común.']}]}]};
          const payload={subjectId:f.subject,title:`${MARKER} publicado`,config:cfg,targetSectionIds:[f.section],evalMode:'Híbrida'};
          const published=await publishViaDraft(payload);assert.equal(published.status,200,JSON.stringify(published.data));assert.equal(published.data.publishedVersionNumber,1);
          const wid=published.data.workshopId;const version=(await pool.query('SELECT config,content_hash FROM workshop_versions WHERE workshop_id=$1 AND version_number=1',[wid])).rows[0];assert.equal(version.config.knowledgeMode,'STRICT_DOCS');assert.deepEqual(version.config.knowledgeSourceIds,[f.source]);assert.equal(version.config.tutorRules[0].rule,'PREGUNTA_DOCENTE_CONFIGURADA');
          const assignment=(await pool.query('SELECT id,min_confidence FROM workshop_assignments WHERE workshop_id=$1',[wid])).rows[0];assert.equal(assignment.min_confidence,91);const view=await request('student','GET',`/student/assignments/${assignment.id}`);assert.equal(view.status,200,JSON.stringify(view.data));assert.doesNotMatch(JSON.stringify(view.data),/PRIVATE_EXPECTED|mathVerification|expectedExpression|expectedSolution/);
          for(const source of [f.unverified,f.otherSource,f.rivalSource]) {
            const before=await count('workshop_versions');const bad=await publishViaDraft({...payload,config:{...cfg,knowledgeSourceIds:[source]}});
            assert.equal(bad.status,422,JSON.stringify(bad.data));assert.equal(await count('workshop_versions'),before);
          }
          await saveConfig('AI_ONLY');const republished=await publishViaDraft({...payload,config:{...cfg,minConfidence:88},workshopId:wid});assert.equal(republished.status,200,JSON.stringify(republished.data));assert.equal(republished.data.publishedVersionNumber,2);assert.notEqual(republished.data.contentHash,version.content_hash);
          assert.equal((await pool.query('SELECT min_confidence FROM workshop_assignments WHERE id=$1',[assignment.id])).rows[0].min_confidence,88);
          assert.deepEqual((await pool.query('SELECT config,content_hash FROM workshop_versions WHERE workshop_id=$1 AND version_number=1',[wid])).rows[0],version);
          assert.equal((await pool.query('SELECT config FROM workshop_versions WHERE workshop_id=$1 AND version_number=2',[wid])).rows[0].config.knowledgeMode,'STRICT_DOCS','El taller conserva su selección independiente del tutor');
        });
        await t.test('Sesión STRICT_DOCS recupera contexto de la pregunta ante respuesta numérica',async()=>{
          const w=await createWorkshop('HYBRID',{knowledgeMode:'STRICT_DOCS',knowledgeSourceIds:[f.source],phases:[{name:'Suma de fracciones',items:[{question:'Suma de fracciones equivalentes: ¿Cuánto es 1/2 + 1/3?',mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},expectedSolution:'5/6',competencyId:f.competency,hints:['Busca un denominador común.']}]}]});
          answerStatus='correct';const before=requests.length;
          const result=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'5/6'});
          assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.generatedBy,'llm');assert.equal(result.data.nextAction,'advance_phase');assert.equal(result.data.sessionStats.status,'COMPLETED');assert.equal(requests.length,before+1);
          assert.deepEqual(requests.at(-1).input.retrieved.map(x=>x.sourceId),[f.source]);assert.deepEqual(result.data.sourceIds,[f.source]);assert.doesNotMatch(requests.at(-1).userPrompt,/OTRA_ASIGNATURA|OTRA_INSTITUCION|FUENTE_NO_SELECCIONADA|FUENTE_NO_VERIFICADA/);
          assert.deepEqual((await pool.query('SELECT context FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows[0].context.sourceIds,[f.source]);
        });
        await t.test('Versión fija, matemática prevalece sobre LLM, hints e idempotencia',async()=>{
          const w=await createWorkshop();answerStatus='correct';
          const unfinished=await snapshot(w.sessionId);assert.equal((await request('student','POST',`/tutor/sessions/${w.sessionId}/finish`,{})).status,409);assert.deepEqual(await snapshot(w.sessionId),unfinished);
          const v2=structuredClone(w.config);v2.phases[0].items[0].question='VERSION_DOS_NO_DEBE_USARSE';v2.phases[0].items[0].mathVerification.expectedExpression='999';
          await pool.query('INSERT INTO workshop_versions(id,tenant_id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash) VALUES($1,$2,$3,2,$4,$5,\'Nueva versión\',$6,\'Tutor\',\'Eval\',\'fixture-v2\')',[`wv2_${w.workshopId}`,f.tenant,w.workshopId,Date.now(),f.teacher,JSON.stringify(v2)]);
          await pool.query('UPDATE workshop_assignments SET published_version_number=2 WHERE id=$1',[w.assignmentId]);
          const pinnedView=await request('student','GET',`/student/assignments/${w.assignmentId}`);assert.equal(pinnedView.status,200,JSON.stringify(pinnedView.data));assert.equal(pinnedView.data.workshop.versionNumber,1);assert.match(pinnedView.data.workshop.phases[0].items[0].question,/VERSION_UNO/);assert.doesNotMatch(JSON.stringify(pinnedView.data),/VERSION_DOS|mathVerification|expectedExpression|expectedSolution/);
          const bad=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'2/5'});assert.equal(bad.status,200,JSON.stringify(bad.data));assert.equal(bad.data.nextAction,'wait_student_reply');assert.equal(bad.data.sessionStats.currentItemIndex,0);assert.match(requests.at(-1).input.question,/VERSION_UNO/);assert.doesNotMatch(bad.data.reply,new RegExp(MARKER));
          const hint=await request('student','POST',`/tutor/sessions/${w.sessionId}/hint`,{}, {'x-idempotency-key':'same-hint'});assert.equal(hint.status,200,JSON.stringify(hint.data));assert.equal(hint.data.hintsCount,1);assert.equal(requests.at(-1).input.teacherHint,'PISTA_DOCENTE_UNO: Busca un denominador común.');
          const afterHint=requests.length;const repeatHint=await request('student','POST',`/tutor/sessions/${w.sessionId}/hint`,{}, {'x-idempotency-key':'same-hint'});assert.deepEqual(repeatHint.data,hint.data);assert.equal(requests.length,afterHint);
          const good=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'5/6'},{'x-idempotency-key':'correct-turn'});assert.equal(good.status,200,JSON.stringify(good.data));assert.equal(good.data.nextAction,'advance_phase');assert.equal(good.data.sessionStats.currentItemIndex,1);
          const beforeReplay=requests.length;const replay=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'5/6'},{'x-idempotency-key':'correct-turn'});assert.deepEqual(replay.data,good.data);assert.equal(requests.length,beforeReplay);
          const ev=(await pool.query('SELECT * FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows;assert.equal(ev.length,2,'Se conserva el intento matemático previo y la respuesta que permitió avanzar.');
          const accepted=ev.find(row=>row.student_response==='5/6');assert.ok(accepted);assert.equal(accepted.is_independent,false);assert.equal(accepted.context.hintsUsed,1);assert.equal(accepted.context.workshopVersionNumber,1);assert.equal(accepted.context.itemIndex,0);assert.equal(accepted.context.mathVerificationResult.status,'VERIFIED');
          const event=(await pool.query('SELECT payload FROM outbox_events WHERE payload->>\'evidenceId\'=$1',[accepted.id])).rows;assert.equal(event.length,1);assert.equal(event[0].payload.evidenceId,accepted.id);
          acceptedEvidence={...w,evidence:accepted};
          const denied=await request('peer','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'5/6'},{'x-idempotency-key':'correct-turn'});assert.equal(denied.status,404);
        });
        await t.test('Pistas TEACHER y DANIELA_AI respetan modo y límite',async()=>{
          const w=await createWorkshop('TEACHER');const before=requests.length;
          for(let n=1;n<=3;n++) {
            const result=await request('student','POST',`/tutor/sessions/${w.sessionId}/hint`,{});assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.generatedBy,'teacher');assert.equal(result.data.hintsCount,n);
          }
          assert.equal(requests.length,before);const prior=await snapshot(w.sessionId);const limit=await request('student','POST',`/tutor/sessions/${w.sessionId}/hint`,{});assert.equal(limit.status,409);assert.deepEqual(await snapshot(w.sessionId),prior);
          const ai=await createWorkshop('DANIELA_AI');const aiHint=await request('student','POST',`/tutor/sessions/${ai.sessionId}/hint`,{});assert.equal(aiHint.status,200);assert.equal(aiHint.data.generatedBy,'llm');assert.equal(requests.at(-1).input.hintMode,'DANIELA_AI');assert.equal(requests.at(-1).input.teacherHint,undefined);assert.equal(requests.length,before+1);
        });
        await t.test('Respuesta numérica verificada prevalece ante diagnóstico LLM incorrecto',async()=>{
          const w=await createWorkshop();answerStatus='incorrect';
          try {const result=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'(3+2)/6'});assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.nextAction,'advance_phase');assert.equal(result.data.sessionStats.currentItemIndex,1);}
          finally {answerStatus='correct';}
        });
        await t.test('JSON inválido, fuente inventada y HTTP500 conservan estado y evidencia',async()=>{
          const w=await createWorkshop();
          try {
            for(const mode of ['badjson','badsource','http500']) {
              mockMode=mode;AiRuntime.invalidate(f.tenant);const before=await snapshot(w.sessionId);const n=await count('evidence_records');const calls=requests.length;
              const result=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'5/6'});assert.equal(result.status,503,JSON.stringify(result.data));assert.equal(result.data.code,mode==='http500'?'AI_UNAVAILABLE':'AI_INVALID_RESPONSE');assert.ok(requests.length>calls);assert.deepEqual(await snapshot(w.sessionId),before);assert.equal(await count('evidence_records'),n);
            }
          } finally {mockMode='ok';AiRuntime.invalidate(f.tenant);}
        });
        await t.test('Evaluación de evidenceId exacto conserva ítem, versión y ayudas',async()=>{
          assert.ok(acceptedEvidence,'La evidencia previa debe existir');const {sessionId,assignmentId,evidence}=acceptedEvidence;
          await pool.query("UPDATE learning_sessions SET log=log || $2::jsonb WHERE id=$1",[sessionId,JSON.stringify([{role:'student',content:'ULTIMO_LOG_NO_ES_LA_EVIDENCIA 999'}])]);
          const before=requests.length;const result=await request('teacher','POST','/evaluator/evaluate',{sessionId,assignmentId,evidenceId:evidence.id});assert.equal(result.status,200,JSON.stringify(result.data));assert.ok(requests.length>before,'Evaluación debe pasar por proveedor HTTP');
          assert.equal(result.data.status,'EVIDENCE_EVALUATED');assert.equal(result.data.score,null);assert.equal(Number((await pool.query('SELECT count(*) FROM final_evaluations WHERE session_id=$1',[sessionId])).rows[0].count),0,'Evaluación parcial nunca crea la nota del taller');
          const sent=requests.at(-1).userPrompt;assert.match(sent,/VERSION_UNO/);assert.match(sent,/5\/6/);assert.doesNotMatch(sent,/ULTIMO_LOG_NO_ES_LA_EVIDENCIA|VERSION_DOS_NO_DEBE_USARSE|ITEM_DOS/);
          const run=(await pool.query('SELECT audit_trail FROM evaluation_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',[sessionId])).rows[0];assert.ok(run);assert.equal(run.audit_trail.scope,'ITEM');assert.match(JSON.stringify(run.audit_trail),new RegExp(evidence.id));
          const denied=await request('stranger','POST','/evaluator/evaluate',{sessionId,assignmentId,evidenceId:evidence.id});assert.equal(denied.status,403);
          const foreign=await request('teacher','POST','/evaluator/evaluate',{sessionId,assignmentId,evidenceId:'missing_evidence'});assert.equal(foreign.status,400);
          assert.equal((await request('teacher','POST','/evaluator/evaluate',{sessionId,assignmentId})).status,400,'No evaluar globalmente una sesión incompleta');
        });
        await t.test('Cierre reúne todos los ítems y reintento preserva revisión docente',async()=>{
          assert.ok(acceptedEvidence);const {sessionId,assignmentId}=acceptedEvidence;answerStatus='correct';
          const last=await request('student','POST',`/tutor/sessions/${sessionId}/turn`,{studentMessage:'4'});assert.equal(last.status,200,JSON.stringify(last.data));assert.equal(last.data.sessionStats.status,'COMPLETED');
          const beforeFinal=await count('outbox_events');assert.equal((await request('student','POST',`/tutor/sessions/${sessionId}/finish`,{})).status,200);assert.equal((await request('student','POST',`/tutor/sessions/${sessionId}/finish`,{})).status,200);assert.equal(await count('outbox_events'),beforeFinal);
          const finals=await pool.query("SELECT id FROM outbox_events WHERE payload->>'sessionId'=$1 AND NOT(payload ? 'evidenceId')",[sessionId]);assert.equal(finals.rows.length,1,'Un único evento final por sesión');
          const result=await request('teacher','POST','/evaluator/evaluate',{sessionId,assignmentId});assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.status,'PENDING_REVIEW');assert.equal(result.data.score,null);assert.ok(result.data.proposal,JSON.stringify(result.data));
          const sent=requests.at(-1).userPrompt;assert.match(sent,/VERSION_UNO/);assert.match(sent,/ITEM_DOS/);assert.doesNotMatch(sent,/ULTIMO_LOG_NO_ES_LA_EVIDENCIA|VERSION_DOS_NO_DEBE_USARSE/);
          const audit=(await pool.query('SELECT audit_trail FROM evaluation_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',[sessionId])).rows[0].audit_trail;assert.equal(audit.scope,'WORKSHOP');assert.equal(audit.evidenceIds.length,2);assert.equal(audit.mathEvidenceResults.length,2);assert.ok(audit.mathEvidenceResults.every(x=>x.status==='VERIFIED'));
          const id=result.data.evaluationId;const pending=(await pool.query('SELECT * FROM final_evaluations WHERE id=$1',[id])).rows[0];assert.equal(pending.final_score,null);
          const approved=await request('teacher','POST',`/evaluator/reviews/${id}/approve`,{note:'Revisión del fixture completo'});assert.equal(approved.status,200,JSON.stringify(approved.data));
          const reviewed=(await pool.query('SELECT status,final_score,confirmed_level,reviewed_by_id,reviewed_at,teacher_note FROM final_evaluations WHERE id=$1',[id])).rows[0];assert.equal(reviewed.status,'APPROVED');assert.notEqual(reviewed.final_score,null);
          mockMode='badjson';AiRuntime.invalidate(f.tenant);
          try {const retried=await request('teacher','POST','/evaluator/evaluate',{sessionId,assignmentId});assert.equal(retried.status,200);assert.equal(retried.data.status,'APPROVED');assert.deepEqual((await pool.query('SELECT status,final_score,confirmed_level,reviewed_by_id,reviewed_at,teacher_note FROM final_evaluations WHERE id=$1',[id])).rows[0],reviewed);}
          finally {mockMode='ok';AiRuntime.invalidate(f.tenant);}
        });
        await t.test('TT02: conversación formativa mantiene contexto sin notas ni progreso de taller',async()=>{
          await saveConfig('STRICT_DOCS');
          const tables=['learning_sessions','evidence_records','final_evaluations','grades','workshop_help_deliveries'];
          const before=await Promise.all(tables.map(count));
          const first=await chat('Explica las fracciones equivalentes y la unidad de referencia');assert.equal(first.status,200,JSON.stringify(first.data));assert.equal(first.data.generatedBy,'llm');
          const followup=await chat('¿Por qué?');assert.equal(followup.status,200,JSON.stringify(followup.data));assert.equal(followup.data.generatedBy,'llm');assert.deepEqual(followup.data.sourceIds,[f.source]);assert.doesNotMatch(JSON.stringify(followup.data),/answerStatus|sessionStats|suggestedScore|advance_phase/);
          assert.deepEqual(await Promise.all(tables.map(count)),before,'La conversación general sólo persiste sus mensajes');
          assert.equal(requests.at(-1).input.profile,'SUBJECT_TUTOR');
          await saveConfig('AI_ONLY');
        });
        await t.test('TT01: política versionada, permisos, currículo y publicación canónica sin alterar legacy',async()=>{
          const requireDraft=response=>{assert.ok([200,201].includes(response.status),JSON.stringify(response.data));assert.ok(response.data.draft);return response.data.draft;};
          const policy={schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,6000,4000],scaleMax:5,decimals:1,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:80,delegation:{helpFactors:true,minFactorBps:2000,maxFactorBps:9000,minConfidence:true}};
          const initial=await request('admin','GET','/settings/assessment-policy');assert.equal(initial.status,200);assert.equal(initial.data.snapshot,null);
          assert.equal((await request('teacher','PUT','/settings/assessment-policy',{expectedRevision:0,policy})).status,403);
          assert.equal((await request('admin','PUT','/settings/assessment-policy',{expectedRevision:0,policy:{...policy,helpFactorsBps:[10000,4000,6000,8000]}})).status,400);
          const links={};
          for(const kind of ['concepts','objectives']) {
            const created=await request('teacher','POST',`/academic/subjects/${f.subject}/curriculum/${kind}`,{competencyIds:[f.competency],text:`Fixture ${kind}`});assert.equal(created.status,201,JSON.stringify(created.data));links[kind]=created.data.entry.id;
          }
          assert.equal((await request('stranger','POST',`/academic/subjects/${f.subject}/curriculum/concepts`,{competencyIds:[f.competency],text:'No permitido'})).status,403);
          assert.equal((await request('teacher','POST',`/academic/subjects/${f.subject}/curriculum/concepts`,{competencyIds:['foreign_competency'],text:'No permitido'})).status,422);
          await pool.query('UPDATE subjects SET grade_level=$1 WHERE id=$2',['10',f.subject]);
          const cfg={...config('AI_ONLY'),schemaVersion:2,creationMode:'MANUAL',academicContext:{subjectId:f.subject,gradeLevel:'10'},scoringPolicy:'RUBRIC_LEGACY',rubricCriteria:[{id:'crit_math',name:'Cálculo',weight:100,description:'Justifica'}],phases:[{name:'Canon',items:[{id:'stable_item',question:'¿Cuánto es 2 + 2?',expectedSolution:'4',maxPoints:10,mathVerification:{kind:'NUMERIC',expectedExpression:'4'},curriculum:{competencyIds:[f.competency],conceptIds:[links.concepts],learningObjectiveIds:[links.objectives],criterionIds:['crit_math']},hints:['Cuenta dos pares.'],explanation:'Dos pares suman cuatro.',expectedAnswerRegexes:[]}]}]};
          const payload={subjectId:f.subject,title:'Taller canónico F1',config:cfg,targetSectionIds:[f.section],weight:100,isGraded:true,evalMode:'Híbrida'};
          const publicationCounts=async()=>Object.fromEntries(await Promise.all(['workshops','workshop_versions','workshop_assignments','workshop_version_items','workshop_item_competencies','workshop_item_objectives','workshop_item_concepts','workshop_item_curriculum_criteria'].map(async table=>[table,await count(table)])));
          const ambiguousMath=structuredClone(cfg);
          ambiguousMath.phases[0].items[0].expectedSolution='(2,12)';
          ambiguousMath.phases[0].items[0].mathVerification={kind:'EXPRESSION',expectedExpression:'(2,12)'};
          const beforeAmbiguousMath=await publicationCounts();
          const rejectedAmbiguousMath=await publishViaDraft({...payload,title:'Referencia escalar ambigua',config:ambiguousMath});
          assert.equal(rejectedAmbiguousMath.status,422,JSON.stringify(rejectedAmbiguousMath.data));
          assert.match(JSON.stringify(rejectedAmbiguousMath.data),/referencia matem[aá]tica.*inv[aá]lida/i);
          assert.deepEqual(await publicationCounts(),beforeAmbiguousMath,'Una referencia escalar ambigua no crea publicación ni asignación.');
          const noPolicyBefore=await publicationCounts();
          const noPolicyDraft=requireDraft(await authoring.create(authoring.content({...payload,title:'Sin política institucional',config:{...cfg,scoringPolicy:'QUESTION_HELP_V1'}})));
          const noPolicyReview=await authoring.review(noPolicyDraft);
          assert.equal(noPolicyReview.status,422,JSON.stringify(noPolicyReview.data));
          assert.match(JSON.stringify(noPolicyReview.data),/factores|pol[ií]tica/i);
          assert.deepEqual(await publicationCounts(),noPolicyBefore,'Sin política no se crean talleres/versiones/asignaciones/currículo');
          assert.equal((await request('admin','GET','/settings/assessment-policy')).data.snapshot,null);
          const saved=await request('admin','PUT','/settings/assessment-policy',{expectedRevision:0,policy});assert.equal(saved.status,200,JSON.stringify(saved.data));assert.equal(saved.data.snapshot.revision,1);
          assert.equal((await request('admin','PUT','/settings/assessment-policy',{expectedRevision:0,policy})).status,409);
          const revisions=await Promise.all([request('admin','PUT','/settings/assessment-policy',{expectedRevision:1,policy}),request('admin','PUT','/settings/assessment-policy',{expectedRevision:1,policy})]);assert.deepEqual(revisions.map(r=>r.status).sort(),[200,409]);
          assert.equal(await withTenant(pool,f.rival,async client=>Number((await client.query('SELECT count(*) FROM assessment_policy_versions')).rows[0].count)),0);
          const noGradeBefore=await publicationCounts();
          const noGradeDraft=requireDraft(await authoring.create(authoring.content({...payload,title:'Sin grado explícito',config:{...cfg,academicContext:{subjectId:f.subject}}})));
          const noGradeReview=await authoring.review(noGradeDraft);
          assert.equal(noGradeReview.status,422,JSON.stringify(noGradeReview.data));
          assert.deepEqual(await publicationCounts(),noGradeBefore,'El grado de catálogo no completa el grado explícito ausente en V2');
          const noWeightBefore=await publicationCounts();
          const noWeightDraft=requireDraft(await authoring.create({subjectId:f.subject,title:'Sin peso explícito',config:cfg,publication:{targetSectionIds:[f.section],dueDate:Date.now()+86400000,isGraded:true,evalMode:'Híbrida'}}));
          assert.equal(noWeightDraft.publication.weight,undefined);
          const noWeightReview=await authoring.review(noWeightDraft);
          assert.equal(noWeightReview.status,422,JSON.stringify(noWeightReview.data));
          assert.ok(noWeightReview.data.issues?.some(issue=>issue.path==='publication.weight'),JSON.stringify(noWeightReview.data));
          assert.deepEqual(await publicationCounts(),noWeightBefore,'El peso omitido no se completa por defecto ni crea publicación');
          for(const invalid of [{...cfg,academicContext:{...cfg.academicContext,gradeLevel:'11'}},{...cfg,interaction:'distinto',interactionPolicy:'otro'},{...cfg,scoringPolicy:'QUESTION_HELP_V1',assessmentPolicyOverride:{helpFactorsBps:[10000,9500,6000,4000]}},{...cfg,phases:[{...cfg.phases[0],items:[{...cfg.phases[0].items[0],curriculum:{...cfg.phases[0].items[0].curriculum,conceptIds:['foreign_concept']}}]}]}]) {
            assert.equal((await publishViaDraft({...payload,config:invalid})).status,422);
          }
          const enabledRuntime=await publishViaDraft({...payload,config:{...cfg,scoringPolicy:'QUESTION_HELP_V1'}});assert.equal(enabledRuntime.status,200,JSON.stringify(enabledRuntime.data));
          const enabledAssignment=(await pool.query('SELECT id FROM workshop_assignments WHERE workshop_id=$1',[enabledRuntime.data.workshopId])).rows[0];const enabledStart=await request('student','POST','/tutor/sessions/start',{assignmentId:enabledAssignment.id});assert.equal(enabledStart.status,200,JSON.stringify(enabledStart.data));assert.equal(enabledStart.data.session.scoringPolicy,'QUESTION_HELP_V1');assert.equal(enabledStart.data.session.currentItemResult.itemId,'stable_item');
          const published=await publishViaDraft(payload);assert.equal(published.status,200,JSON.stringify(published.data));
          assert.equal(published.data.publishedVersionNumber,1);
          const snapshot=(await pool.query('SELECT config FROM workshop_versions WHERE workshop_id=$1 AND version_number=1',[published.data.workshopId])).rows[0].config;assert.equal(snapshot.phases[0].items[0].id,'stable_item');assert.deepEqual(snapshot.assessmentPolicySnapshot,{kind:'RUBRIC_LEGACY'});
          const assignment=(await pool.query('SELECT id,published_version_number,weight,is_graded FROM workshop_assignments WHERE workshop_id=$1',[published.data.workshopId])).rows[0];assert.equal(Number(assignment.published_version_number),1);assert.equal(Number(assignment.weight),100);assert.equal(assignment.is_graded,true);
          const studentItemIdentity=item=>({id:item.id,itemIndex:item.itemIndex,question:item.question,competencyId:item.competencyId,unlockedHints:item.unlockedHints,totalHintsAvailable:item.totalHintsAvailable});
          const v1View=await request('student','GET',`/student/assignments/${assignment.id}`);assert.equal(v1View.status,200);assert.equal(v1View.data.workshop.versionNumber,1);
          const v1Item=v1View.data.workshop.phases[0].items[0];assert.deepEqual(studentItemIdentity(v1Item),{id:'stable_item',itemIndex:0,question:'¿Cuánto es 2 + 2?',competencyId:null,unlockedHints:[],totalHintsAvailable:1});
          const reloadedV1=await request('student','GET',`/student/assignments/${assignment.id}`);assert.deepEqual(studentItemIdentity(reloadedV1.data.workshop.phases[0].items[0]),studentItemIdentity(v1Item));
          assert.doesNotMatch(JSON.stringify(v1View.data),/expectedSolution|expectedExpression|mathVerification|assessmentPolicySnapshot/);
          const pinnedSession=await request('student','POST','/tutor/sessions/start',{assignmentId:assignment.id});assert.equal(pinnedSession.status,200,JSON.stringify(pinnedSession.data));
          assert.equal(Number((await pool.query('SELECT workshop_version_number FROM learning_sessions WHERE id=$1',[pinnedSession.data.sessionId])).rows[0].workshop_version_number),1);
          const readRefs=async(version)=>pool.query(`SELECT 'competency' AS kind,item_id,competency_id AS target_id FROM workshop_item_competencies WHERE workshop_id=$1 AND version_number=$2
            UNION ALL SELECT 'objective',item_id,objective_id FROM workshop_item_objectives WHERE workshop_id=$1 AND version_number=$2
            UNION ALL SELECT 'concept',item_id,concept_id FROM workshop_item_concepts WHERE workshop_id=$1 AND version_number=$2
            UNION ALL SELECT 'curriculum_criterion',item_id,criterion_id FROM workshop_item_curriculum_criteria WHERE workshop_id=$1 AND version_number=$2
            ORDER BY kind,item_id,target_id`,[published.data.workshopId,version]);
          const v1Refs=(await readRefs(1)).rows;
          const v1ItemConfig=(await pool.query('SELECT item_id,config FROM workshop_version_items WHERE workshop_id=$1 AND version_number=1',[published.data.workshopId])).rows[0];
          const v1Hints=typeof v1ItemConfig.config==='string'?JSON.parse(v1ItemConfig.config).hints:v1ItemConfig.config.hints;assert.deepEqual(v1Hints,['Cuenta dos pares.']);
          let nextDraft=requireDraft(await request('teacher','POST',`/authoring/workshops/${published.data.workshopId}/drafts`,{}));
          assert.equal(nextDraft.config.phases[0].items[0].id,'stable_item');assert.deepEqual(nextDraft.config.phases[0].items[0].hints,v1Hints);
          nextDraft=requireDraft(await authoring.save(nextDraft,{...authoring.content({...payload,title:'Taller canónico F1 v2'}),title:'Taller canónico F1 v2'}));
          nextDraft=requireDraft(await authoring.review(nextDraft));nextDraft=requireDraft(await authoring.approve(nextDraft));
          const secondPublish=await authoring.publish(nextDraft);assert.equal(secondPublish.status,200,JSON.stringify(secondPublish.data));assert.equal(secondPublish.data.publishedVersionNumber,2);
          const v2Refs=(await readRefs(2)).rows;assert.deepEqual(v2Refs,v1Refs);
          const v2ItemConfig=(await pool.query('SELECT item_id,config FROM workshop_version_items WHERE workshop_id=$1 AND version_number=2',[published.data.workshopId])).rows[0];
          const v2Hints=typeof v2ItemConfig.config==='string'?JSON.parse(v2ItemConfig.config).hints:v2ItemConfig.config.hints;assert.equal(v2ItemConfig.item_id,'stable_item');assert.deepEqual(v2Hints,v1Hints);
          const currentAssignment=(await pool.query('SELECT published_version_number FROM workshop_assignments WHERE id=$1',[assignment.id])).rows[0];assert.equal(Number(currentAssignment.published_version_number),2);
          const pinnedView=await request('student','GET',`/student/assignments/${assignment.id}`);assert.equal(pinnedView.status,200);assert.equal(pinnedView.data.workshop.versionNumber,1);
          const latestView=await request('peer','GET',`/student/assignments/${assignment.id}`);assert.equal(latestView.status,200);assert.equal(latestView.data.workshop.versionNumber,2);
          const pinnedItem=pinnedView.data.workshop.phases[0].items[0],latestItem=latestView.data.workshop.phases[0].items[0];assert.deepEqual(studentItemIdentity(pinnedItem),studentItemIdentity(latestItem));
          const reloadedPinned=await request('student','GET',`/student/assignments/${assignment.id}`);assert.equal(reloadedPinned.data.workshop.versionNumber,1);assert.deepEqual(studentItemIdentity(reloadedPinned.data.workshop.phases[0].items[0]),studentItemIdentity(pinnedItem));
          assert.doesNotMatch(JSON.stringify(latestView.data),/expectedSolution|expectedExpression|mathVerification|assessmentPolicySnapshot/);
        });
        await t.test('TT03: cuatro respuestas, tres ayudas, cero agotado y revisión pendiente durables sin LLM matemático',async()=>{
          const w=await createQuestionHelpWorkshop([{id:'independent'},{id:'assisted'},{id:'exhausted'},{id:'pending',question:'Justifica sqrt(2)',expectedSolution:'sqrt(2)',mathVerification:{kind:'EXPRESSION',expectedExpression:'sqrt(2)'}}]);
          assert.equal(w.start.scoringPolicy,'QUESTION_HELP_V1');assert.equal(w.start.currentItemResult.status,'AWAITING_INITIAL_RESPONSE');
          const callsBefore=requests.length;
          for(const intent of ['ACKNOWLEDGE','CLARIFY_STATEMENT']) {const reply=await helpTurn(w,intent,'Entendido');assert.equal(reply.status,200,JSON.stringify(reply.data));assert.equal(reply.data.currentItemResult.cycleIndex,0);}
          let result=await helpTurn(w,'SUBMIT_ANSWER','4');assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.itemResults.find(x=>x.itemId==='independent').points,'10');assert.equal(result.data.currentItemResult.itemId,'assisted');
          result=await helpTurn(w,'SUBMIT_ANSWER','5');assert.equal(result.status,200);assert.equal(result.data.currentItemResult.status,'HELP_REQUESTED');
          assert.equal((await helpTurn(w,'SUBMIT_ANSWER','4')).status,409,'Una clave nueva no abre otra respuesta en el ciclo consumido');
          for(let cycle=1;cycle<=3;cycle++) {
            const before=await helpSession(w.sessionId),body={intent:'REQUEST_HELP',itemId:'assisted',expectedRevision:before.currentItemResult.revision,studentMessage:''};const key=`assisted_help_${cycle}`;
            const deliveries=await Promise.all([request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,body,{'Idempotency-Key':key}),request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,body,{'Idempotency-Key':key})]);assert.equal(deliveries[0].status,200,JSON.stringify(deliveries[0].data));assert.deepEqual(deliveries[0],deliveries[1]);assert.equal(deliveries[0].data.currentItemResult.cycleIndex,cycle);
            result=await helpTurn(w,'SUBMIT_ANSWER',cycle===3?'4':'5');assert.equal(result.status,200,JSON.stringify(result.data));
          }
          assert.equal(result.data.itemResults.find(x=>x.itemId==='assisted').points,'4');assert.equal(result.data.currentItemResult.itemId,'exhausted');
          result=await helpTurn(w,'SUBMIT_ANSWER','5');assert.equal(result.status,200);
          for(let cycle=1;cycle<=3;cycle++) {
            const helped=await helpTurn(w,'REQUEST_HELP');assert.equal(helped.status,200,JSON.stringify(helped.data));assert.equal(helped.data.currentItemResult.cycleIndex,cycle);
            result=await helpTurn(w,'SUBMIT_ANSWER','5');assert.equal(result.status,200,JSON.stringify(result.data));
          }
          const exhausted=result.data.itemResults.find(x=>x.itemId==='exhausted');assert.equal(exhausted.status,'INCORRECT_EXHAUSTED');assert.equal(exhausted.points,'0');assert.equal(result.data.currentItemResult.itemId,'pending');
          const fourth=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{intent:'REQUEST_HELP',itemId:'exhausted',expectedRevision:exhausted.revision,studentMessage:''},{'Idempotency-Key':'fourth_help'});assert.equal(fourth.status,409);
          result=await helpTurn(w,'SUBMIT_ANSWER','sqrt(2)');assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.completed,true);assert.equal(result.data.itemResults.find(x=>x.itemId==='pending').points,null);assert.equal(result.data.itemResults.find(x=>x.itemId==='pending').status,'REVIEW_REQUIRED');assert.equal(requests.length,callsBefore,'Aritmética/verificación y pistas docentes no requieren LLM');
          const loaded=await helpSession(w.sessionId);assert.equal(loaded.status,'COMPLETED');assert.equal(loaded.itemResults.length,4);assert.deepEqual(loaded.itemResults,result.data.itemResults);assert.doesNotMatch(JSON.stringify(loaded.itemResults),/expectedExpression|expectedSolution|mathVerification/);
          assert.equal(Number((await pool.query('SELECT count(*) FROM workshop_help_deliveries WHERE session_id=$1',[w.sessionId])).rows[0].count),6);
          assert.equal(Number((await pool.query('SELECT count(*) FROM workshop_item_responses WHERE session_id=$1',[w.sessionId])).rows[0].count),10);
          assert.equal(Number((await pool.query("SELECT count(*) FROM workshop_interventions WHERE session_id=$1 AND status='OPEN'",[w.sessionId])).rows[0].count),1);
          const events=await pool.query("SELECT payload FROM outbox_events WHERE event_type='evaluate_evidence' AND payload->>'sessionId'=$1",[w.sessionId]);assert.equal(events.rows.length,1);assert.equal(events.rows[0].payload.evidenceId,undefined,'El agregado no vuelve a evaluar cada ítem');
          const beforeAggregate=requests.length;
          const pendingAggregate=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(pendingAggregate.status,200,JSON.stringify(pendingAggregate.data));assert.equal(pendingAggregate.data.score,null);assert.equal(pendingAggregate.data.proposal,undefined);assert.equal(pendingAggregate.data.status,'PENDING_REVIEW');assert.equal(requests.length,beforeAggregate,'El cierre pendiente no vuelve a llamar al modelo');
          const pendingGrade=(await pool.query('SELECT ai_suggested_score,final_score FROM final_evaluations WHERE session_id=$1',[w.sessionId])).rows[0];assert.equal(pendingGrade.ai_suggested_score,null);assert.equal(pendingGrade.final_score,null);
          const restarted=await request('student','POST','/tutor/sessions/start',{assignmentId:w.assignmentId});assert.equal(restarted.status,200);assert.equal(restarted.data.sessionId,w.sessionId,'No reiniciar oportunidades completadas');
          assert.equal((await request('student','POST',`/tutor/sessions/${w.sessionId}/finish`,{})).status,200);assert.equal((await request('peer','GET',`/tutor/sessions/${w.sessionId}`)).status,404);
          const inbox=await request('teacher','GET','/tutor/interventions');assert.equal(inbox.status,200,JSON.stringify(inbox.data));const intervention=inbox.data.interventions.find(x=>x.sessionId===w.sessionId);assert.ok(intervention);
          assert.equal((await request('student','GET','/tutor/interventions')).status,403);
          const resolution={expectedRevision:intervention.expectedRevision,outcome:'CORRECT',note:'Comprobación docente del procedimiento en este fixture.'};
          assert.equal((await request('stranger','POST',`/tutor/interventions/${intervention.id}/resolve`,resolution)).status,404);
          const evidenceBefore=Number((await pool.query('SELECT count(*) FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows[0].count);
          const resolved=await request('teacher','POST',`/tutor/interventions/${intervention.id}/resolve`,resolution);assert.equal(resolved.status,200,JSON.stringify(resolved.data));assert.equal(resolved.data.itemResults.find(x=>x.itemId==='pending').points,'10');
          assert.equal((await request('teacher','POST',`/tutor/interventions/${intervention.id}/resolve`,resolution)).status,409);
          assert.equal(Number((await pool.query('SELECT count(*) FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows[0].count),evidenceBefore+1,'La revisión añade evidencia sin reemplazar el original');
          const runCount=async()=>Number((await pool.query('SELECT count(*) FROM evaluation_runs WHERE session_id=$1',[w.sessionId])).rows[0].count);const runsBefore=await runCount();
          const aggregates=await Promise.all([request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId}),request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId})]);
          const aggregated=aggregates[0];assert.equal(aggregated.status,200,JSON.stringify(aggregated.data));assert.equal(aggregated.data.status,'PENDING_REVIEW');assert.equal(aggregated.data.score,null);assert.ok(aggregated.data.proposal,JSON.stringify(aggregated.data));assert.equal(Number(aggregated.data.proposal.suggestedScore),3,'(10 + 4 + 0 + 10) / 40 × 5 = 3');assert.match(aggregated.data.snapshotHash,/^[a-f0-9]{64}$/);assert.equal(aggregates[1].status,200,JSON.stringify(aggregates[1].data));assert.equal(aggregates[1].data.evaluationId,aggregated.data.evaluationId);assert.equal(aggregates[1].data.snapshotHash,aggregated.data.snapshotHash);assert.equal(await runCount(),runsBefore+1,'El cierre concurrente no duplica snapshot');assert.equal(requests.length,beforeAggregate);
          const replay=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(replay.status,200);assert.equal(replay.data.evaluationId,aggregated.data.evaluationId);assert.equal(replay.data.snapshotHash,aggregated.data.snapshotHash);assert.equal(replay.data.replayed,true);assert.equal(requests.length,beforeAggregate);
          const stale=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId,sessionRevision:events.rows[0].payload.sessionRevision});assert.equal(stale.status,200,JSON.stringify(stale.data));assert.equal(stale.data.ignored,true);assert.equal(stale.data.status,'STALE_IGNORED');assert.equal(await runCount(),runsBefore+1);
        });
        await t.test('TT03: ayuda fallida no consume ciclo; respuesta abierta usa una verificación y Manual ninguna',async()=>{
          const answer='Las fracciones equivalentes representan la misma cantidad.';
          const openItem={question:'Explica por qué las fracciones equivalentes representan la misma cantidad.',expectedSolution:answer,mathVerification:undefined};
          const w=await createQuestionHelpWorkshop([openItem],{hintGenerationMode:'DANIELA_AI'});
          const before=await snapshot(w.sessionId);
          mockMode='http500';AiRuntime.invalidate(f.tenant);
          try {const failure=await helpTurn(w,'REQUEST_HELP');assert.equal(failure.status,503,JSON.stringify(failure.data));assert.deepEqual(await snapshot(w.sessionId),before);assert.equal(Number((await pool.query('SELECT count(*) FROM workshop_help_deliveries WHERE session_id=$1',[w.sessionId])).rows[0].count),0);}
          finally {mockMode='ok';AiRuntime.invalidate(f.tenant);}
          const help=await helpTurn(w,'REQUEST_HELP');assert.equal(help.status,200,JSON.stringify(help.data));assert.equal(help.data.currentItemResult.cycleIndex,1);
          const beforeAnswer=requests.length;evaluationQuote=answer;
          try {const result=await helpTurn(w,'SUBMIT_ANSWER',answer);assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.completed,true);assert.equal(result.data.itemResults[0].points,'8');assert.equal(requests.length,beforeAnswer+1,'Una única normalización, sin segunda respuesta calificadora del tutor');}
          finally {evaluationQuote='5/6';}
          const manual=await createQuestionHelpWorkshop([openItem],{evalMode:'Manual'});const beforeManual=requests.length;
          const result=await helpTurn(manual,'SUBMIT_ANSWER',answer);assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.completed,true);assert.equal(result.data.itemResults[0].status,'REVIEW_REQUIRED');assert.equal(result.data.itemResults[0].points,null);assert.equal(requests.length,beforeManual,'La evaluación manual no obliga a usar el LLM evaluador');
          const reviewManual=async outcome=>{
            const inbox=await request('teacher','GET','/tutor/interventions');assert.equal(inbox.status,200);
            const pending=inbox.data.interventions.find(x=>x.sessionId===manual.sessionId&&x.status==='OPEN');assert.ok(pending);
            return request('teacher','POST',`/tutor/interventions/${pending.id}/resolve`,{expectedRevision:pending.expectedRevision,outcome,note:'Revisión manual explícita del criterio del fixture.'});
          };
          const reopened=await reviewManual('INCORRECT');assert.equal(reopened.status,200,JSON.stringify(reopened.data));assert.equal(reopened.data.currentItemResult.status,'HELP_REQUESTED');assert.equal(reopened.data.currentItemResult.cycleIndex,0);
          assert.equal((await helpSession(manual.sessionId)).status,'ACTIVE');assert.equal((await helpTurn(manual,'REQUEST_HELP')).status,200);
          const retried=await helpTurn(manual,'SUBMIT_ANSWER',answer);assert.equal(retried.status,200);assert.equal(retried.data.itemResults[0].status,'REVIEW_REQUIRED');
          const approved=await reviewManual('CORRECT');assert.equal(approved.status,200,JSON.stringify(approved.data));assert.equal(approved.data.itemResults[0].points,'8');assert.equal(requests.length,beforeManual);
        });
        await t.test('TT05: outbox real reintenta tras reinicio y notificación local es durable e idempotente',async()=>{
          const {OutboxWorker}=await import('../src/jobs/outbox-worker.ts');const {executeJob}=await import('../src/jobs/handlers.ts');
          await pool.query('INSERT INTO notification_preferences(tenant_id,user_id,email_enabled,in_app_enabled,updated_at) SELECT tenant_id,id,FALSE,TRUE,$1 FROM users ON CONFLICT(tenant_id,user_id) DO UPDATE SET email_enabled=FALSE,in_app_enabled=TRUE',[Date.now()]);
          const first=(await pool.query("SELECT id FROM outbox_events WHERE status='PENDING' ORDER BY created_at,id LIMIT 1")).rows[0];assert.ok(first);
          const queued=new Map(),sendAttempts=[];let failOnce=true;
          const queue={send:async(eventType,data,options)=>{sendAttempts.push({eventType,data,options});if(failOnce){failOnce=false;throw new Error('CONTROLLED_QUEUE_OUTAGE');}queued.set(options.id,{eventType,data,options});return options.id;},getJobById:async(_eventType,id)=>queued.get(id)||null};
          await assert.rejects(new OutboxWorker(pool,queue,{batchSize:1000,maxRetries:3,tenantId:f.tenant}).processBatch(),/CONTROLLED_QUEUE_OUTAGE/);
          const failedId=sendAttempts[0].data.eventId;const failed=(await pool.query('SELECT status,retry_count FROM outbox_events WHERE id=$1',[failedId])).rows[0];assert.equal(failed.status,'PENDING');assert.equal(failed.retry_count,1);
          assert.ok(await new OutboxWorker(pool,queue,{batchSize:1000,maxRetries:3,tenantId:f.tenant}).processBatch()>0);assert.equal(await new OutboxWorker(pool,queue,{batchSize:1000,tenantId:f.tenant}).processBatch(),0);
          const retried=sendAttempts.find((x,index)=>index>0&&x.data.eventId===failedId);assert.ok(retried);assert.equal(retried.options.id,sendAttempts[0].options.id);
          const notice=[...queued.values()].find(x=>x.eventType==='notify'&&x.data.interventionId);assert.ok(notice,'Una solicitud real genera aviso al docente');
          const delivered=await executeJob('notify',notice.data);assert.equal(delivered.success,true);const replay=await executeJob('notify',notice.data);assert.equal(replay.notificationId,delivered.notificationId);
          const rows=(await pool.query('SELECT channel,status,attempts FROM notification_deliveries WHERE notification_id=$1',[delivered.notificationId])).rows;assert.deepEqual(rows,[{channel:'in_app',status:'SENT',attempts:1}]);
          const inbox=await request('teacher','GET','/notifications');assert.equal(inbox.status,200,JSON.stringify(inbox.data));assert.ok(inbox.data.notifications.some(n=>n.id===delivered.notificationId));
          const other=await request('student','GET','/notifications');assert.equal(other.status,200);assert.ok(!other.data.notifications.some(n=>n.id===delivered.notificationId));
        });
        await t.test('TT05: cierre Manual legacy conserva revisión sin llamada evaluadora',async()=>{
          const w=await createWorkshop('TEACHER',{evalMode:'Manual'});answerStatus='correct';
          for(const studentMessage of ['5/6','4']) {const turn=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage});assert.equal(turn.status,200,JSON.stringify(turn.data));}
          const before=requests.length;const result=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.status,'PENDING_REVIEW');assert.equal(result.data.proposal,undefined);assert.equal(result.data.score,null);assert.equal(requests.length,before);
        });
        await t.test('CT02: criterio duplicado no produce propuesta; respuesta numérica breve sí se verifica',async()=>{
          try {
            for(const duplicated of [true,false]) {
              duplicateEvaluationCriterion=duplicated;evaluationQuote=duplicated?'4.0':'4';answerStatus='correct';
              const w=await createWorkshop('TEACHER',{phases:[{name:'Número exacto',items:[{question:'¿Cuánto es 2 + 2?',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},expectedSolution:'4',competencyId:f.competency,hints:['Suma dos pares.']}]}]});
              const turn=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:evaluationQuote});assert.equal(turn.status,200,JSON.stringify(turn.data));assert.equal(turn.data.sessionStats.status,'COMPLETED');
              const evaluated=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(evaluated.status,200,JSON.stringify(evaluated.data));assert.equal(evaluated.data.score,null,'Ninguna propuesta se publica sin revisión');
              const row=(await pool.query('SELECT ai_suggested_score,final_score FROM final_evaluations WHERE session_id=$1',[w.sessionId])).rows[0];assert.equal(row.final_score,null);
              if(duplicated){assert.equal(evaluated.data.proposal,undefined);assert.equal(row.ai_suggested_score,null);}
              else {assert.ok(evaluated.data.proposal,JSON.stringify(evaluated.data));assert.notEqual(row.ai_suggested_score,null);}
            }
          } finally {duplicateEvaluationCriterion=false;evaluationQuote='5/6';}
        });
        await t.test('Matemática no verificable no avanza ni genera propuesta global',async()=>{
          const w=await createWorkshop('HYBRID',{phases:[{name:'Dominio no soportado',items:[{question:'Justifica sqrt(2)',mathVerification:{kind:'EXPRESSION',expectedExpression:'sqrt(2)'},expectedSolution:'sqrt(2)',competencyId:f.competency,hints:['Explica el dominio.']}]}]});
          answerStatus='correct';evaluationQuote='sqrt(2)';
          try {
            for(let i=0;i<3;i++){const result=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:'sqrt(2)'});assert.equal(result.status,200,JSON.stringify(result.data));assert.notEqual(result.data.nextAction,'advance_phase');assert.equal(result.data.sessionStats.status,'ACTIVE');}
            const evidence=(await pool.query('SELECT * FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows;assert.equal(evidence.length,1);assert.equal(evidence[0].context.mathVerificationResult.status,'UNVERIFIABLE');
            assert.equal((await request('student','POST',`/tutor/sessions/${w.sessionId}/finish`,{})).status,409);
            // Adversarial legacy/import fixture: even a stored COMPLETED flag cannot turn
            // unsupported math into a valid proposal. This is not the learner UI flow.
            await pool.query("UPDATE learning_sessions SET status='COMPLETED',version=version+1 WHERE id=$1",[w.sessionId]);
            const result=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(result.data.score,null);assert.equal(result.data.proposal,undefined);
            const row=(await pool.query('SELECT ai_suggested_score,final_score,reasons FROM final_evaluations WHERE session_id=$1',[w.sessionId])).rows[0];assert.equal(row.ai_suggested_score,null);assert.equal(row.final_score,null);assert.ok(row.reasons.includes('MATH_UNVERIFIABLE'),JSON.stringify(row));
          } finally {evaluationQuote='5/6';}
        });
        await t.test('NM04: transcripción LLM fiel llega al motor y la evaluación final reutiliza el resultado',async()=>{
          const spoken='un medio más un tercio';
          mathTranscriptReply=JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:spoken.length,quote:spoken,kind:'EXPRESSION',
            normalizedExpression:'1/2+1/3',polarity:'ASSERTED',relationToPrevious:'NONE'}],ambiguities:[]});
          mockMode='ok';evaluationQuote=spoken;
          const w=await createQuestionHelpWorkshop([{id:'spoken_fraction',question:'Suma un medio más un tercio.',expectedSolution:'5/6',
            mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'}}]);
          const beforeAiCalls=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND task_type='normalize_math_notation'",[f.tenant])).rows[0].count);
          const first=await helpTurn(w,'SUBMIT_ANSWER',spoken,'nm04-spoken-answer');assert.equal(first.status,200,JSON.stringify(first.data));
          const afterFirst=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND task_type='normalize_math_notation'",[f.tenant])).rows[0].count);
          assert.equal(afterFirst,beforeAiCalls+1);
          const audit=(await pool.query('SELECT verification FROM workshop_item_responses WHERE session_id=$1',[w.sessionId])).rows[0].verification.details.mathNormalization;
          assert.equal(audit.status,'LLM_VERIFIED');assert.equal(audit.result.status,'VERIFIED');assert.equal(audit.verificationResponse,'1/2+1/3');
          const call=(await pool.query("SELECT call_status,attempt_count,usage_source,input_tokens,output_tokens,correlation_id,usage_stage FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_math_notation'",[f.tenant,w.sessionId])).rows[0];
          assert.deepEqual(call,{call_status:'COMPLETED',attempt_count:1,usage_source:process.env.AI_CALL_USAGE_SOURCE==='FIXTURE'?'FIXTURE':'PROVIDER_REPORTED',input_tokens:31,output_tokens:17,
            correlation_id:call.correlation_id,usage_stage:'math_notation_normalization'});assert.match(call.correlation_id,/^mathnorm_/);
          const semanticCallsBefore=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_evidence'",[f.tenant,w.sessionId])).rows[0].count);
          const {MathEvaluatorEngine}=await import('@plataforma/domain');const realVerify=MathEvaluatorEngine.verifyResponse;let duplicateResponseChecks=0;
          MathEvaluatorEngine.verifyResponse=function(text,spec){if(text===spoken)duplicateResponseChecks++;return realVerify.call(this,text,spec);};
          try {
            const evaluated=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(evaluated.status,200,JSON.stringify(evaluated.data));
          }
          finally {MathEvaluatorEngine.verifyResponse=realVerify;}
          assert.equal(duplicateResponseChecks,0,'La evaluación final debe reutilizar el resultado ligado y persistido.');
          assert.equal(Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_evidence'",[f.tenant,w.sessionId])).rows[0].count),semanticCallsBefore,
            'La agregación QUESTION_HELP_V1 calcula la nota determinísticamente y no vuelve a llamar al evaluador semántico.');
          const publicSession=await helpSession(w.sessionId);assert.doesNotMatch(JSON.stringify(publicSession),/mathNormalization|candidateText|referenceHash/);
        });
        await t.test('NM04 legacy: la ruta clásica transcribe una vez, registra auditoría y no recalcula al evaluar',async()=>{
          const wrongSpoken='un medio más un cuarto',spoken='un medio más un tercio';
          const transcript=(text,expression)=>JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:text.length,quote:text,kind:'EXPRESSION',
            normalizedExpression:expression,polarity:'ASSERTED',relationToPrevious:'NONE'}],ambiguities:[]});
          mathTranscriptReply=transcript(wrongSpoken,'1/2+1/4');
          mockMode='ok';answerStatus='correct';evaluationQuote=spoken;
          const w=await createWorkshop('TEACHER',{competencyIds:[f.competency],phases:[{name:'Fracciones',items:[{id:'legacy_spoken_fraction',
            question:'Suma un medio más un tercio.',expectedSolution:'5/6',competencyId:f.competency,hints:['Busca una unidad común.'],
            mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},
            mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'}}]}]});
          const before=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND task_type='normalize_math_notation'",[f.tenant])).rows[0].count);
          const rejected=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:wrongSpoken});
          assert.equal(rejected.status,200,JSON.stringify(rejected.data));assert.equal(rejected.data.nextAction,'wait_student_reply');
          const firstEvidence=(await pool.query('SELECT id,context FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows;
          assert.equal(firstEvidence.length,1);assert.equal(firstEvidence[0].context.mathNormalizationAudit.result.status,'INCONSISTENT');
          assert.equal(Number((await pool.query("SELECT count(*) FROM outbox_events WHERE payload->>'evidenceId'=$1",[firstEvidence[0].id])).rows[0].count),0,
            'Un intento no aprobado conserva auditoría, pero no encola evaluación.');
          mathTranscriptReply=transcript(spoken,'1/2+1/3');
          const submitted=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage:spoken});
          assert.equal(submitted.status,200,JSON.stringify(submitted.data));assert.equal(submitted.data.nextAction,'advance_phase');
          const after=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND task_type='normalize_math_notation'",[f.tenant])).rows[0].count);
          assert.equal(after,before+2);
          const saved=(await pool.query('SELECT student_response,context FROM evidence_records WHERE session_id=$1 ORDER BY created_at DESC',[w.sessionId])).rows.find(row=>row.student_response===spoken);
          assert.equal(saved.student_response,spoken);assert.equal(saved.context.mathNormalizationAudit.status,'LLM_VERIFIED');
          assert.equal(saved.context.mathNormalizationAudit.result.status,'VERIFIED');assert.equal(saved.context.mathNormalizationAudit.verificationResponse,'1/2+1/3');
          assert.equal(saved.context.mathNormalizationAudit.binding.itemId,'legacy_spoken_fraction');
          const {MathEvaluatorEngine}=await import('@plataforma/domain');const realVerify=MathEvaluatorEngine.verifyResponse;let duplicate=0;
          MathEvaluatorEngine.verifyResponse=function(text,spec){if([wrongSpoken,spoken].includes(text))duplicate++;return realVerify.call(this,text,spec);};
          try {
            const evaluated=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});assert.equal(evaluated.status,200,JSON.stringify(evaluated.data));
            const semanticCall=(await pool.query("SELECT workflow_type,usage_stage FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_evidence' ORDER BY created_at DESC LIMIT 1",[f.tenant,w.sessionId])).rows[0];
            assert.deepEqual(semanticCall,{workflow_type:'WORKSHOP_EVALUATION',usage_stage:'semantic_evaluation'});
          }
          finally {MathEvaluatorEngine.verifyResponse=realVerify;}
          assert.equal(duplicate,0,'La evaluación legacy reutiliza la auditoría ligada a la respuesta original.');
        });
        await t.test('NM05 T15: ambigüedad pide reformular, conserva progreso y permite retomar sin penalización',async()=>{
          const spoken='un medio más un tercio';
          const ambiguous=JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:spoken.length,quote:spoken,kind:'EXPRESSION',
            polarity:'UNCERTAIN',relationToPrevious:'NONE'}],ambiguities:['La notación admite más de una lectura.']});
          mathTranscriptReply=ambiguous;mockMode='ok';
          const w=await createQuestionHelpWorkshop([{id:'nm05_clarify_item',question:'Suma un medio más un tercio.',expectedSolution:'5/6',
            mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'}}]);
          const before=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_math_notation'",[f.tenant,w.sessionId])).rows[0].count);
          const clarified=await helpTurn(w,'SUBMIT_ANSWER',spoken,'nm05-clarification-first');
          assert.equal(clarified.status,200,JSON.stringify(clarified.data));assert.equal(clarified.data.nextAction,'wait_student_reply');
          assert.match(clarified.data.reply,/Reescríbela/);assert.doesNotMatch(clarified.data.reply,/5\/6|1\/2/);
          assert.equal(clarified.data.currentItemResult.status,'AWAITING_INITIAL_RESPONSE');
          assert.equal(clarified.data.currentItemResult.cycleIndex,0);assert.equal(clarified.data.sessionStats.attemptsCount,0);
          const interim=await helpSession(w.sessionId);
          assert.doesNotMatch(JSON.stringify(interim),/mathNormalization|candidateText|transcriptPreview|5\/6/);
          const stored=(await pool.query('SELECT student_response,attempts_count,context FROM evidence_records WHERE session_id=$1',[w.sessionId])).rows;
          assert.equal(stored.length,1);assert.equal(stored[0].student_response,spoken);assert.equal(Number(stored[0].attempts_count),0);
          assert.equal(stored[0].context.turnType,'MATH_NOTATION_CLARIFICATION');
          assert.equal(Number((await pool.query('SELECT count(*) FROM workshop_item_responses WHERE session_id=$1',[w.sessionId])).rows[0].count),0);

          // A clear reformulation is checked by the existing deterministic engine without another LLM call.
          const resumed=await helpTurn(w,'SUBMIT_ANSWER','1/2+1/3','nm05-clarification-resume');
          assert.equal(resumed.status,200,JSON.stringify(resumed.data));assert.equal(resumed.data.completed,true);
          assert.equal(resumed.data.itemResults.find(row=>row.itemId==='nm05_clarify_item').status,'CORRECT');
          assert.equal(resumed.data.sessionStats.totalAttempts,1);
          const after=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_math_notation'",[f.tenant,w.sessionId])).rows[0].count);
          assert.equal(after,before+1);
        });
        await t.test('NM05 T15: ambigüedad persistente crea revisión privada y no filtra auditoría al alumno',async()=>{
          const spoken='un medio más un tercio';
          mathTranscriptReply=JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:spoken.length,quote:spoken,kind:'EXPRESSION',
            polarity:'UNCERTAIN',relationToPrevious:'NONE'}],ambiguities:['La notación admite más de una lectura.']});mockMode='ok';
          const w=await createQuestionHelpWorkshop([{id:'nm05_review_item',question:'Suma un medio más un tercio.',expectedSolution:'5/6',
            mathVerification:{kind:'NUMERIC',expectedExpression:'5/6'},mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'}}]);
          const before=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_math_notation'",[f.tenant,w.sessionId])).rows[0].count);
          const first=await helpTurn(w,'SUBMIT_ANSWER',spoken,'nm05-review-first');assert.equal(first.status,200,JSON.stringify(first.data));
          const second=await helpTurn(w,'SUBMIT_ANSWER',spoken,'nm05-review-second');assert.equal(second.status,200,JSON.stringify(second.data));
          assert.equal(second.data.nextAction,'advance_phase');assert.equal(second.data.itemResults.find(row=>row.itemId==='nm05_review_item').status,'REVIEW_REQUIRED');
          assert.equal(second.data.sessionStats.totalAttempts,0);assert.match(second.data.reply,/sin descontar intentos ni ayudas/);
          const after=Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_math_notation'",[f.tenant,w.sessionId])).rows[0].count);
          assert.equal(after,before+1,'El segundo turno idéntico reutiliza la auditoría ambigua ligada.');
          const teacher=await request('teacher','GET','/tutor/interventions');assert.equal(teacher.status,200,JSON.stringify(teacher.data));
          const intervention=teacher.data.interventions.find(row=>row.sessionId===w.sessionId);assert.ok(intervention,JSON.stringify(teacher.data));
          assert.equal(intervention.studentResponse,spoken);assert.equal(intervention.reason,'MATH_NOTATION_REMAINS_AMBIGUOUS');
          assert.equal(intervention.verification.details.mathClarificationOnly,true);
          assert.match(intervention.verification.details.mathNormalization.transcriptPreview,/no se aceptó una transcripción/i);
          const learner=await helpSession(w.sessionId),publicJson=JSON.stringify(learner);
          assert.doesNotMatch(publicJson,/mathNormalization|candidateText|transcriptPreview|referenceHash|expectedExpression|5\/6/);
        });
        await t.test('CB01A HTTP: colección ambigua pide aclaración, reusa revisión y no consume ayuda',async()=>{
          const w=await createQuestionHelpWorkshop([{id:'cb01a_direct_ambiguity',question:'Escribe el decimal dos coma doce.',expectedSolution:'2.12',
            mathVerification:{kind:'EXPRESSION',expectedExpression:'2.12'},
            mathVerificationPolicy:{version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'}}]);
          const normalizationCalls=async()=>Number((await pool.query("SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND session_id=$2 AND task_type='normalize_math_notation'",[f.tenant,w.sessionId])).rows[0].count);
          const before=await normalizationCalls();
          const first=await helpTurn(w,'SUBMIT_ANSWER','(2,12)','cb01a-direct-first');
          assert.equal(first.status,200,JSON.stringify(first.data));
          assert.equal(first.data.currentItemResult.status,'AWAITING_INITIAL_RESPONSE');
          assert.equal(first.data.currentItemResult.cycleIndex,0);
          assert.equal(first.data.sessionStats.totalAttempts,0);assert.equal(first.data.sessionStats.totalHints,0);
          assert.match(first.data.reply,/Reescríbela/);
          const saved=(await pool.query('SELECT student_response,context FROM evidence_records WHERE session_id=$1 ORDER BY created_at',[w.sessionId])).rows;
          assert.equal(saved.length,1);assert.equal(saved[0].student_response,'(2,12)');assert.equal(saved[0].context.turnType,'MATH_NOTATION_CLARIFICATION');
          assert.equal(saved[0].context.verification.details.mathNormalization.ambiguitySource,'INPUT_NOTATION');
          const second=await helpTurn(w,'SUBMIT_ANSWER','(2,12)','cb01a-direct-repeat');
          assert.equal(second.status,200,JSON.stringify(second.data));
          assert.equal(second.data.itemResults.find(row=>row.itemId==='cb01a_direct_ambiguity').status,'REVIEW_REQUIRED');
          assert.equal(second.data.sessionStats.totalAttempts,0);assert.equal(second.data.sessionStats.totalHints,0);
          assert.match(second.data.reply,/sin descontar intentos ni ayudas/);
          assert.equal(await normalizationCalls(),before,'La ambigüedad detectada por regla no llama al normalizador.');
          const learner=await helpSession(w.sessionId);
          assert.doesNotMatch(JSON.stringify(learner),/ambiguitySource|expectedExpression|mathNormalization/);
        });
        const {runGradePublicationHttpTests}=await import('./grade-publication-http-source.js');
        await runGradePublicationHttpTests({t,pool,fixture:f,request,createQuestionHelpWorkshop,createWorkshop,helpTurn,mockRequests:requests});
        const authoringPayload={subjectId:f.subject,title:'Taller manual verificable',targetSectionIds:[f.section],evalMode:'Híbrida',config:{...config('AI_ONLY'),
          schemaVersion:2,creationMode:'MANUAL',scoringPolicy:'QUESTION_HELP_V1',academicContext:{subjectId:f.subject,gradeLevel:'10'},hintGenerationMode:'TEACHER',maxHints:3,
          rubricCriteria:[{id:'crit_math',name:'Cálculo',weight:100,description:'Justifica la suma.'}],phases:[{id:'authoring_phase',name:'Razonamiento',items:[{id:'authoring_item',question:'¿Cuánto es 2 + 2?',maxPoints:10,
            expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},explanation:'Cuenta dos grupos del mismo tamaño.',hints:['Identifica los grupos.','Cuenta cada grupo.','Reúne los conteos.'],curriculum:f.helpCurriculum}]}]}};
        await runAuthoringHttpTests({t,pool,fixture:f,request,payload:authoringPayload,mockRequests:requests});
        assert.equal(Number((await pool.query("SELECT count(*) FROM tenants WHERE id='inst_andina'")).rows[0].count),0);
        if(process.env.TUTOR_HTTP_UI_SMOKE==='1') {
          const {runUiSmoke}=await import('./tutor-ui-smoke-source.js');
          const runEvaluation=async w=>{
            const {executeJob}=await import('../src/jobs/handlers.ts');
            const event=(await pool.query("SELECT id,tenant_id,payload FROM outbox_events WHERE event_type='evaluate_evidence' AND payload->>'sessionId'=$1 ORDER BY created_at DESC LIMIT 1",[w.sessionId])).rows[0];assert.ok(event,'A real completed session must enqueue evaluation');
            const result=await executeJob('evaluate_evidence',{...event.payload,tenantId:event.tenant_id,eventId:event.id});assert.equal(result.success,true,JSON.stringify(result));return result;
          };
          const observation=await runUiSmoke({apiUrl,app,fixture:f,tokens,pool,request,createWorkshop,createQuestionHelpWorkshop,mockRequests:requests,ltiRequests,ltiBaseUrl:'https://lms.fixture.invalid/lineitems/math',runEvaluation,setProviderMode:mode=>{mockMode=mode;AiRuntime.invalidate(f.tenant);},setEvaluationQuote:value=>{evaluationQuote=value;},setLtiMode:mode=>{mockLtiStatus=mode==='fail'?503:mode==='noContent'?204:200;}});
          t.diagnostic(`Aceptación UI con fixture aislado: ${JSON.stringify(observation)}`);
          assert.equal(observation.status,'PASS',`La aceptación UI falló: ${JSON.stringify(observation)}`);
        }
        t.diagnostic(`Fixture aislado ${schemaName}; llamadas HTTP controladas=${requests.length}; tenant Andina ausente; red externa bloqueada.`);
      } finally {
        aiService.createAdapter=createAdapter;AiRuntime.clearCache();aiService.inMemoryConfigs.clear();resetKeyring();
        await close(apiServer);await close(mockServer);await db.closeDbPool();
      }
    }, { testUrl: TEST_URL });
  } finally {
    try {
      if(disposedSchema) {
        const {default: pg}=await import('pg');
        const cleanupCheck=new pg.Client({connectionString:TEST_URL,connectionTimeoutMillis:3000});
        try {
          await cleanupCheck.connect();
          const result=await cleanupCheck.query('SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS leftover',[disposedSchema]);
          assert.equal(result.rows[0].leftover,false,'El esquema efímero debe haber sido eliminado');
          t.diagnostic(`Cleanup comprobado por lectura: esquema ${disposedSchema} ausente.`);
        } finally {await cleanupCheck.end();}
      }
    } finally {
      globalThis.fetch=rawFetch;
      for(const key of Object.keys(process.env)) if(!(key in originalEnv)) delete process.env[key];
      Object.assign(process.env,originalEnv);
    }
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(concurrentQueryWarnings.length,0,'queries on one pg client must be serialized across the tutor lifecycle flow');
});
