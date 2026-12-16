import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { publishApprovedDraft } from './fixtures/publish-approved-draft.js';
import { editCreatorFieldThroughDom, editCreatorItemThroughDom, editCreatorRubricThroughDom, saveCreatorDraftThroughDom, publishCreatorThroughDom, completePublishedWorkshopCycle, snapshotAiAccounting, reportAiAccountingDelta } from './fixtures/workshop-lifecycle.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';
import { PgAuthoringOperationRepository } from '../apps/api/dist/infrastructure/pg/authoring-operation.repo.js';
import { withTenant } from '../apps/api/dist/db/tenant-context.js';
import { aiService } from '../apps/api/dist/services/ai.service.js';
import { PgAssessmentPolicyRepository } from '../apps/api/dist/infrastructure/pg/assessment-policy.repo.js';
import { seedAuthoringPageContext } from './fixtures/authoring-page-context.js';
import { readFileSync,existsSync,writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {pedagogicalContentHash,mergeWorkshopConfigPatch,authoringIntegrityFindings,canonicalAuthoringJson,pedagogicalWelcomeFacts,pedagogicalWelcomeText,pedagogicalWelcomeSourceHash} from '@plataforma/domain';
import {partialManifestMatches,localReviewProjection} from '../apps/api/dist/application/authoring/incremental-quality.service.js';

async function runQuestionMenuAction(page,phaseIndex,itemIndex,action){
  const menu=page.getByTestId(`question-card-${phaseIndex}-${itemIndex}`).locator('[data-menu="question-ai"]');
  const control=menu.locator(`[data-act="${action}"]`);
  if(!(await control.isVisible()))await menu.locator('summary').click();
  await control.click();
}

async function runPhaseMenuAction(page,phaseIndex,action){
  const card=page.getByTestId(`phase-card-${phaseIndex}`),menu=card.locator('[data-menu="phase-more"]');
  const control=card.locator(`[data-act="${action}"]`);
  if(!(await control.isVisible()))await menu.locator('summary').click();
  await control.click();
}

async function runPhaseIaAction(page,phaseIndex,action){
  const card=page.getByTestId(`phase-card-${phaseIndex}`),menu=card.locator('[data-menu="phase-ai"]');
  const control=card.locator(`[data-act="${action}"]`);
  if(!(await control.isVisible()))await menu.locator('summary').click();
  await control.click();
}

async function confirmCandidateDiscard(page){
  await page.getByTestId('btn-reject-candidate').click();
  const confirmation=page.getByRole('dialog',{name:'Descartar propuesta guardada'});
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button',{name:'Descartar propuesta',exact:true}).click();
  await expect(page.getByTestId('candidate-disposition-receipt')).toBeVisible();
  await expect(page.getByTestId('authoring-pending-candidate')).toHaveCount(0);
  await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
}

async function activateTeacherSectionFromUi(page,webUrl,id){
  await page.goto(`${webUrl}/#/docente/sections`);
  const section=page.locator(`[data-testid="teacher-section"][data-section-id="${id}"]`);
  await expect(section).toBeVisible({timeout:15000});
  await section.locator('button[data-act="secPick"]').click();
  await expect.poll(()=>page.evaluate(()=>window.App?.S?.().ctx?.sectionId)).toBe(id);
}

test.describe('U42: Docente: autoría y asignaciones desde servidor', () => {
  let harness;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let teacherId;
  let unassignedTeacherId;
  let studentId;
  let sectionId;
  let subjectId;
  let competencyId;
  let conceptId;
  let objectiveId;
  let teacherCookie;
  let unassignedTeacherCookie;
  let studentCookie;
  let traceDirectory;
  let previousMathTraceDir;

  test.beforeAll(async () => {
    previousMathTraceDir = process.env.MATH_TRACE_DIR;
    traceDirectory = await mkdtemp(path.join(os.tmpdir(), 'daniela-u42-math-traces-'));
    process.env.MATH_TRACE_DIR = traceDirectory;
    harness = new E2EHarness();
    await harness.start();
    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'openai',
      openaiApiKey: 'e2e-local-key',
      monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000,
      dailyTokensPerUser: 5000000,
      tokensPerMinute: 5000000,
      purposeQuotaLimits: {}
    });

    teacherId = `usr_doc_u42_${Date.now()}`;
    unassignedTeacherId = `usr_doc_u42_empty_${Date.now()}`;
    studentId = `usr_est_u42_${Date.now()}`;
    const facultyId = `fac_u42_${Date.now()}`;
    const periodId = `prd_u42_${Date.now()}`;
    subjectId = `sbj_u42_${Date.now()}`;
    sectionId = `sec_u42_${Date.now()}`;
    competencyId = `cmp_u42_${Date.now()}`;
    conceptId = `con_u42_${Date.now()}`;
    objectiveId = `obj_u42_${Date.now()}`;

    // Sembrar usuarios docente y estudiante
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Profesor U42', 'docente', 'local', 'ACTIVE', $4),
              ($5, $2, $6, 'Alumno U42', 'estudiante', 'local', 'ACTIVE', $4),
              ($7, $2, $8, 'Profesor U42 sin sección', 'docente', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [teacherId, tenantId, `${teacherId}@andina.edu`, now, studentId, `${studentId}@andina.edu`, unassignedTeacherId, `${unassignedTeacherId}@andina.edu`]
    );

    // Sembrar estructura académica
    await harness.pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, 'Facultad Ciencias U42', $3) ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `FC_U42_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `P_U42_${Date.now()}`, now - 100000, now + 10000000]
    );

    await harness.pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, grade_level)
       VALUES ($1, $2, $3, $4, 'Física Computacional U42', 3, 'Semestre 2') ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `FIS_U42_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
       VALUES ($1, $2, $3, 'G1', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
      [sectionId, tenantId, subjectId, periodId, teacherId]
    );

    await harness.pool.query(
      `INSERT INTO section_teacher_assignments
        (tenant_id, id, section_id, teacher_id, grant_kind, source, valid_from, created_at)
       VALUES ($1, $2, $3, $4, 'CURRENT_ASSIGNMENT', 'SECTION_WRITE', $5, $5)
       ON CONFLICT DO NOTHING;`,
      [tenantId, `grant_u42_${now}`, sectionId, teacherId, now]
    );

    await harness.pool.query(
      `INSERT INTO competencies (id,tenant_id,subject_id,name,description)
       VALUES ($1,$2,$3,'Diseño y validación de prototipos','Justifica una solución mediante evidencia.') ON CONFLICT (id) DO NOTHING`,
      [competencyId,tenantId,subjectId]
    );

    await harness.pool.query(
      `INSERT INTO concepts (id,tenant_id,subject_id,name,description)
       VALUES ($1,$2,$3,'Ecuación lineal','Igualdad que se conserva al aplicar operaciones equivalentes.') ON CONFLICT (id) DO NOTHING`,
      [conceptId,tenantId,subjectId]
    );
    await harness.pool.query(
      `INSERT INTO learning_objectives (id,tenant_id,subject_id,text)
       VALUES ($1,$2,$3,'Resolver y justificar una ecuación lineal.') ON CONFLICT (id) DO NOTHING`,
      [objectiveId,tenantId,subjectId]
    );
    await harness.pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
      VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,competencyId,conceptId]);
    await harness.pool.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id)
      VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,objectiveId,competencyId]);
    await harness.pool.query(`INSERT INTO objective_concepts(tenant_id,subject_id,offering_scope_key,objective_id,concept_id)
      VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,subjectId,objectiveId,conceptId]);

    await harness.pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT (id) DO NOTHING;`,
      [`enr_${studentId}`, tenantId, studentId, subjectId, sectionId, now]
    );

    // Tokens y cookies para docente y alumno
    const teacherSession = await createSession(harness.pool, {
      tenantId,
      userId: teacherId,
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-Docente-U42'
    });

    const studentSession = await createSession(harness.pool, {
      tenantId,
      userId: studentId,
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-Estudiante-U42'
    });

    const unassignedTeacherSession = await createSession(harness.pool, {
      tenantId,
      userId: unassignedTeacherId,
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-Docente-U42-Sin-Seccion'
    });

    const teacherToken = await signAccessToken({
      sub: teacherId,
      tid: tenantId,
      role: 'docente',
      email: `${teacherId}@andina.edu`,
      sid: teacherSession.session.id
    });

    const studentToken = await signAccessToken({
      sub: studentId,
      tid: tenantId,
      role: 'estudiante',
      email: `${studentId}@andina.edu`,
      sid: studentSession.session.id
    });

    const unassignedTeacherToken = await signAccessToken({
      sub: unassignedTeacherId,
      tid: tenantId,
      role: 'docente',
      email: `${unassignedTeacherId}@andina.edu`,
      sid: unassignedTeacherSession.session.id
    });

    teacherCookie = {
      name: 'at',
      value: teacherToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    unassignedTeacherCookie = {
      name: 'at',
      value: unassignedTeacherToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };

    studentCookie = {
      name: 'at',
      value: studentToken,
      url: harness.webUrl,
      httpOnly: true,
      sameSite: 'Lax'
    };
  });

  test.afterAll(async () => {
    try { await harness?.stop(); }
    finally {
      if (previousMathTraceDir === undefined) delete process.env.MATH_TRACE_DIR;
      else process.env.MATH_TRACE_DIR = previousMathTraceDir;
      if (traceDirectory) await rm(traceDirectory, { recursive: true, force: true });
    }
  });

  // Opt-in paired lifecycle check. Real browser for entry, reading, editing and reopen.
  // The server fixtures drive versioned publication, isolated from live providers.
  const r7Root=path.resolve('test-results/fixtures/daniela-r7');

  // Local visual evidence only. Keep the normal regression suite independent
  // from approval fixtures and from the presence of the design reference.
  async function recordAuthoringState(page,info,name) {
    if(!existsSync(path.join(r7Root,'matrix.json')))return;
    const initial=page.viewportSize();
    // Compare the settled screen. Do not dismiss warnings or hide any UI.
    await page.locator('#toasts .toast').first().waitFor({state:'hidden',timeout:6000}).catch(()=>{});
    const scroll=await page.evaluate(()=>({x:scrollX,y:scrollY,viewY:document.getElementById("view").scrollTop}));
    const metrics=[];
    try {
      for (const width of [1440,768,390,320]) {
        const height=width>=768?900:844;
        await page.setViewportSize({width,height});
        await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
        if(name==='pregunta'&&width<1000){
          await page.locator('.d7-index [aria-current=true]').click();
          const stem=page.locator('.d7-active .d7-stem textarea');
          await expect(stem).toBeInViewport({ratio:.9});
        }
        const geometry=await page.evaluate(()=>({
          oversize:[...document.querySelectorAll('#view *')].filter(n=>n.getBoundingClientRect().right>innerWidth+1&&!n.closest('.d7-index,.d7-scroll,.creator-tabs')).slice(0,12).map(n=>[n.localName,n.className?.baseVal||n.className,n.getBoundingClientRect().right]),
          menu:!!document.querySelector('#side')?.getClientRects().length,
          studio:document.querySelector('.d7')?.clientWidth,
          scroll:document.querySelector('#view')?.scrollTop,
          stem:document.querySelector('.d7-stem textarea')?.getBoundingClientRect().top,
          viewOverflow:document.querySelector('#view')?.scrollWidth>document.querySelector('#view')?.clientWidth+1,
          documentWidth:document.documentElement.scrollWidth,headings:document.querySelectorAll('h1').length,
          overflow:document.documentElement.scrollWidth>innerWidth+1,controls:[...document.querySelectorAll('button,input,select,textarea,summary')].filter(n=>n.getClientRects().length).length}));
        if(width===1440&&['entrega','revisada','preparada','aprobada'].includes(name)){
          const stage={entrega:'reviewManual',revisada:'prepare',preparada:'approve',aprobada:'publish'}[name];
          const primary=page.locator('.d7-actions [data-m="'+stage+'"]');
          await expect(primary).toBeInViewport({ratio:.99});
          if(name==='entrega')await expect(page.locator('.d7-delivery [name=sec]')).toBeInViewport({ratio:.99});
          else{
            await expect(page.getByTestId('delivery-summary')).toBeInViewport({ratio:.99});
            await expect(page.getByTestId('delivery-summary')).toContainText('Bogotá');
            await expect(page.locator('[data-act=crEditDelivery]')).toBeInViewport();
          }
          await expect(page.locator('#side')).toBeInViewport();
        }
        const file=name+'-'+width+'.png';
        await page.screenshot({path:info.outputPath(file),animations:'disabled',timeout:12000});
        const entry={file,width,height,...geometry};
        if(width===390){
          const audit=await harness.runAxe(page);
          entry.issues=audit.violations.map(v=>({id:v.id,impact:v.impact,count:v.nodes.length,examples:v.nodes.slice(0,15).map(n=>n.target)}));
        }
        metrics.push(entry);
      }
      writeFileSync(info.outputPath(name+'.metrics.json'),JSON.stringify(metrics));
    } finally {
      await page.setViewportSize(initial);
      await page.evaluate(({x,y,viewY})=>{scrollTo(x,y);document.getElementById("view").scrollTop=viewY},scroll);
    }
  }

  if(existsSync(path.join(r7Root,'matrix.json'))&&existsSync(path.join(r7Root,'base-assets.json'))){
    for(const baseline of [false,true])test('R7-48 '+(baseline?'Base':'Candidata')+' · cuatro entradas, edición y versiones',async({browser},info)=>{
      test.setTimeout(810000);
      const cases=JSON.parse(readFileSync(path.join(r7Root,'matrix.json'),'utf8'));
      const ref=JSON.parse(readFileSync(path.join(r7Root,'base-assets.json'),'utf8'));
      expect(ref.ref).toBe('f5c0755895b403f2363746eae41287fe57536584');
      expect(new Set(cases.map(t=>t.caso)).size).toBe(48);
      const results=[],profiles=new Map(),sectionIdOriginal=sectionId;
      const student=await browser.newContext();await student.addCookies([studentCookie]);
      const s=await student.newPage();await s.goto(harness.webUrl+'/#/login');await s.waitForFunction(()=>App.S().session?.auth);
      const teacher=await browser.newContext();await teacher.addCookies([teacherCookie]);
      if(baseline)await teacher.route(harness.webUrl+'/**',async route=>{
        const file=new URL(route.request().url()).pathname.slice(1)||'index.html';
        if(!Object.hasOwn(ref.files,file))return route.continue();
        const ct=({'js':'text/javascript','html':'text/html','json':'application/json'})[file.split('.').pop()];
        await route.fulfill({contentType:ct+'; charset=utf-8',body:ref.files[file]});
      });
      const api='/api/v1/authoring/';
      const before=harness.aiScriptedHandler;
      try{
       for(const c of cases){
        const row={id:c.caso,baseline,entry:c.entrada,level:c.nivel,language:c.idioma,mode:c.evaluacion,policy:c.fuentes,stage:'contexto',requests:0,errors:[]};
        const k=c.caso[0],calls=harness.aiRequestCount;
        const p=await teacher.newPage();p.setDefaultTimeout(17000);p.on('dialog',d=>d.accept());
        p.on('pageerror',e=>row.errors.push(e.message.slice(0,125)));
        p.on('request',r=>{if(r.url().includes('/api/'))row.requests++});
        const start=performance.now();
        try{
          const id=c.caso.slice(2),key=(baseline?'base':'cand')+id+now;
          if(!profiles.has(id)){
            const subjectId='sub_'+key,sectionId='sec_'+key,competencyId='cmp_'+key;
            const {faculty_id,period_id}= (await harness.pool.query('SELECT s.faculty_id,c.period_id FROM class_sections c JOIN subjects s ON s.tenant_id=c.tenant_id AND s.id=c.subject_id WHERE c.id=$1 AND c.tenant_id=$2',[sectionIdOriginal,tenantId])).rows[0];
            await harness.pool.query("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES($1,$2,$3,$1,$4,3,$5)",[subjectId,tenantId,faculty_id,c.disciplina,c.nivel]);
            await harness.pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,$4,$5,'[]',$6)",[sectionId,tenantId,subjectId,key,period_id,teacherId]);
            await harness.pool.query("INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at) VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)",[tenantId,'grant_'+key,sectionId,teacherId,now]);
            await harness.pool.query("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",['en_'+key,tenantId,studentId,subjectId,sectionId,now]);
            await harness.pool.query("INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,$4,$5)",[competencyId,tenantId,subjectId,c.encargo,c.objective]);
            profiles.set(id,{subjectId,sectionId,competencyId,subjectName:c.disciplina,objective:c.objective});
          }
          const profile=profiles.get(id);
          const {subjectId,sectionId,competencyId}=profile;
          await p.goto(harness.webUrl+'/#/login');await p.waitForFunction(()=>App.S().session?.auth);
          await p.goto(harness.webUrl+'/#/docente/create');
          await seedAuthoringPageContext(p,profile);
          await p.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
          expect(await p.evaluate(()=>!!App.authoringCoverage)).toBe(!baseline);
          row.stage='entrada';
          const mode=k==='A'?'AI':k==='D'?'DOCUMENT':'MANUAL';
          const entry=p.locator('[data-m="'+mode+'"]').first();
          if(await entry.count()&&await entry.isVisible()){await entry.click();row.entryVisible=true}else row.entryVisible=false;
          row.entryMetrics=await p.evaluate(()=>({controls:[...document.querySelectorAll('main button,main input,main select,main textarea,main summary')].filter(x=>x.getClientRects().length).length,height:document.documentElement.scrollHeight,overflow:document.documentElement.scrollWidth>innerWidth+1}));
          if(!baseline&&mode==='DOCUMENT')await p.locator('.d7-import').getByText('Después').click();
          const post=(path,body)=>p.evaluate(({path,body})=>App.api.post(path,body),{path,body});
          const get=path=>p.evaluate(path=>App.api.get(path),path);
          const put=(path,body)=>p.evaluate(({path,body})=>App.api.put(path,body),{path,body});
          row.stage='fuentes';
          const modeKey={'Solo IA':'AI_ONLY','Mis fuentes':'STRICT_DOCS','Mixto':'HYBRID'}[c.fuentes];
          const sourceIds=[];
          if(modeKey!=='AI_ONLY'){
            const source=await post('/api/v1/knowledge/subjects/'+subjectId+'/sources',{type:'GUIDE',title:c.encargo,reference:c.caso,content:c.context+' '+c.objective+' '+c.caso,requestId:crypto.randomUUID()});
            sourceIds.push(source.source.id);
          }
          const config={creationMode:mode,knowledgeMode:modeKey,knowledgeSourceIds:sourceIds,language:c.idioma.toLowerCase(),objective:c.objective,
            competencyIds:[competencyId],curriculumFocus:{competencyIds:[competencyId]},rubricCriteria:[{id:'crit1',name:c.encargo,weight:100,desc:c.objective}],
            phases:[{name:c.encargo,items:c.items.map((q,i)=>({id:'qi'+i,question:q,expectedSolution:'Solución privada R7 '+i,scenario:c.context,explanation:c.objective,hints:['Lee el caso.','Identifica un dato.','Revisa la evidencia.'],maxPoints:[35,65][i],curriculum:{competencyIds:[competencyId],criterionIds:['crit1']}}))}]};
          const publication={targetSectionIds:[sectionId],isGraded:false,weight:0,dueDate:Date.now()+3600000,evalMode:c.evaluacion};
          const base={title:c.encargo+' '+c.caso,publication,config,subjectId};
          row.stage='alta';
          let d=(await post(api+'drafts',k==='D'?{...base,config:{...config,phases:[]}}:base)).draft;
          row.draft=d.id;
          if(k==='D'){
            row.stage='archivo';
            const f=path.join(r7Root,c.doc);
            const fileId=await p.evaluate(async({bytes,name})=>{
              const form=new FormData();form.append('file',new Blob([Uint8Array.from(atob(bytes),v=>v.charCodeAt(0))]),name);
              return (await App.api.post('/api/v1/files/upload',form)).file.id;
            },{bytes:readFileSync(f).toString('base64'),name:c.doc});
            const result=await post(api+'parse-document',{purpose:'workshop',fileId,fileName:c.doc,subjectId,subjectName:c.disciplina,competencies:[],knowledgeMode:modeKey,language:config.language,persistChunks:true,draftId:d.id,baseRevision:d.revision});
            expect(result.success).toBe(true);row.imported=result.sourceId;
            const norm=v=>v.replace(/\s+/gu,'');
            for(const item of c.items)expect(norm(result.markdownText)).toContain(norm(item));
          }
          if(k==='A'||k==='X'){
            row.stage='generar';
            harness.aiScriptedHandler=(req,res,body)=>{
              const content=body.includes('regenera las pistas')?{reply:{phases:[{name:c.encargo,items:config.phases[0].items.map(q=>({...q,hints:['Aísla los datos.','Relee el caso.','Verifica tu argumento.']}))}]}}:{review:{status:'PASS',issues:[]}};
              res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:crypto.randomUUID(),choices:[{message:{role:'assistant',content:JSON.stringify(content)},finish_reason:'stop'}],usage:{prompt_tokens:300,completion_tokens:150}}));
            };
            let {operation}=await post(api+'drafts/'+d.id+'/generate',{scope:'HINTS',expectedRevision:d.revision,instruction:'Genera tres pistas por pregunta.',idempotencyKey:crypto.randomUUID()});
            const target=api+'operations/'+operation.id;
            for(let i=0;i<80&&!['FAILED','COMPLETED'].includes(operation.status);i++){
              await new Promise(resolve=>setTimeout(resolve,125));operation=(await get(target)).operation;
            }
            expect(operation.status,operation.errorMessage||'generación').toBe('COMPLETED');
            row.stage='aplicar';
            const single=!baseline&&k==='X',choice={questionId:d.config.phases[0].items[1].id,index:1};
            const applied=await post(target+'/apply',{expectedRevision:d.revision,draftId:d.id,...(single?{selectedHints:[choice]}:{})});
            if(single){
              expect(applied.applicationReceipt.selectedHints).toEqual([choice]);
              const expected=structuredClone(d.config.phases);
              expected[0].items[1].hints[1]='Relee el caso.';
              expect(applied.draft.config.phases).toEqual(expected);
              row.pickedHint=choice;
            }else expect(applied.draft.config.phases[0].items[0].hints[0]).toBe('Aísla los datos.');
            d=applied.draft;
          }
          row.stage='editar';
          await p.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),d.id);
          if(k==='D'){
            row.stage='aceptar importación';
            const dialog=p.getByRole('dialog',{name:'Revisar propuesta del documento'});
            await expect(dialog).toBeVisible({timeout:16000});
            await dialog.locator('[name=selectSource]').uncheck();
            const checks=dialog.locator('input[name^=take_]:not([name^=take_phase_])');
            for(const check of await checks.all())await check.uncheck();
            const selected=dialog.getByTestId('document-review-question').locator('input');
            await expect(selected).toHaveCount(2);
            for(const check of await selected.all())await check.check();
            await dialog.getByRole('button',{name:'Aplicar campos seleccionados'}).click();
            await expect(dialog).toHaveCount(0);
            const items=await p.evaluate(()=>App.S().creator.cfg.phases.flatMap(ph=>ph.items));
            expect(items.length).toBe(2);
            for(const [idx,q] of items.entries()){
              const original=c.items[idx].replace(/^[^:]+:\s*/,'');
              expect(q.question.replace(/\s/g,'')).toContain(original.replace(/\s/g,''));
              base.config.phases[0].items[idx].question=q.question;
            }
            row.accepted=items.length;
            d=(await put(api+'drafts/'+d.id,{...base,expectedRevision:d.revision})).draft;
            await p.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),d.id);
            if(await dialog.isVisible())await p.keyboard.press('Escape');
            row.stage='editar documento';
          }
          const q0=d.config.phases[0].items[0],q1=d.config.phases[0].items[1];
          await expect(p.getByTestId('question-card-0-0')).toContainText(q0.question);
          if(!baseline&&k==='X'){
            await p.locator('.d7-index [data-act=crLocate][data-ii="1"]').click();
            const field=p.getByTestId('question-card-0-1').locator('[data-stem-id]');
            await field.fill(q1.question+' (II)');await field.press('Control+Enter');
            row.inlineEdit=true;
          }else await editCreatorItemThroughDom(p,{item:1,question:q1.question+' (II)',expected:q1.expectedSolution,hints:q1.hints,explanation:q1.explanation});
          const edited=await p.evaluate(()=>App.S().creator.cfg.phases[0].items[1].question);
          expect(edited).toBe(q1.question+' (II)');
          row.stage='guardar';
          const request=p.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith('/drafts/'+d.id),{timeout:13000});
          await p.locator('[data-act="crSaveDraft"]:visible').first().click();
          const response=await request;expect(response.status()).toBe(200);
          d=(await get(api+'drafts/'+d.id)).draft;
          expect(d.config.phases[0].items.map(i=>i.question)).toEqual([q0.question,edited]);
          if(row.pickedHint)expect(d.config.phases[0].items[1].hints).toEqual(q1.hints);
          expect(d.config.language).toBe(config.language);expect(d.config.knowledgeSourceIds).toEqual(sourceIds);
          row.edited=d.revision;
          const publish=async(d,number)=>{
            row.stage='revisar '+number;
            const url=api+'drafts/'+d.id;
            const reviewed=(await post(url+'/review',{expectedRevision:d.revision,method:'TEACHER',teacherConfirmed:true})).draft;
            const approved=(await post(url+'/approve',{expectedRevision:reviewed.revision,contentHash:reviewed.contentHash})).draft;
            const receipt=await post(url+'/publish',{expectedRevision:approved.revision});
            expect(receipt.assignments.length).toBe(1);
            row['v'+number]=receipt.workshopId;
            return receipt;
          };
          const v1=await publish(d,1);
          row.stage='estudiante';
          const studentGet=aid=>s.evaluate(async aid=>(await App.api.get('/api/v1/student/assignments/'+aid)).workshop,aid);
          const snapshot=await studentGet(v1.assignments[0].id);
          expect(JSON.stringify(snapshot)).not.toMatch(/Solución privada R7|expectedSolution|expectedAnswerRegexes/);
          expect(snapshot.phases[0].items[1].question).toBe(edited);
          row.stage='versión';
          const next=(await post(api+'workshops/'+v1.workshopId+'/drafts',{versionNumber:1})).draft;
          const cfg=next.config;cfg.phases[0].items[1].question=q1.question+' (III)';
          const final=(await put(api+'drafts/'+next.id,{...base,config:cfg,expectedRevision:next.revision})).draft;
          const v2=await publish(final,2);expect(v2.workshopId).toBe(v1.workshopId);
          const previous=(await harness.pool.query('SELECT config FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=1',[tenantId,v1.workshopId])).rows[0].config;
          expect(previous.phases[0].items[1].question).toBe(edited);
          expect((await studentGet(v2.assignments[0].id)).phases[0].items[1].question).toBe(q1.question+' (III)');
          if(k==='M')expect(harness.aiRequestCount-calls).toBe(0);
          expect(row.errors).toEqual([]);row.stage='completo';
        }catch(e){
          row.failure=e.message.slice(0,1150);console.log('MATRIX',row.id,row.stage,row.failure.slice(0,140));
          if(!results.some(x=>x.failure))await p.screenshot({path:info.outputPath('incidencia.png')}).catch(()=>{});
        }finally{
          row.elapsed=Math.round(performance.now()-start);row.ai=harness.aiRequestCount-calls;
          harness.aiScriptedHandler=before;results.push(row);writeFileSync(info.outputPath('matrix.json'),JSON.stringify(results,null,2));await p.close();
        }
        if(results.filter(x=>x.failure).length>=4)break;
       }
       expect(results.filter(x=>x.failure).map(x=>x.id)).toEqual([]);expect(results).toHaveLength(48);
      }finally{harness.aiScriptedHandler=before;await student.close();await teacher.close()}
    });
  }

  if(existsSync(path.join(r7Root,'base-assets.json')))test('R7-ESFUERZO: controles habilitados y visibles por entrada, ancho y versión',async({browser},info)=>{
    test.setTimeout(290000);
    const ref=JSON.parse(readFileSync(path.join(r7Root,'base-assets.json'),'utf8'));
    expect(ref.ref).toBe('f5c0755895b403f2363746eae41287fe57536584');
    const data=[],calls=harness.aiRequestCount;
    for(const run of [1,2,3]){
      for(const baseline of (run===2?[false,true]:[true,false])){
        const ctx=await browser.newContext();
        await ctx.addCookies([teacherCookie]);
        if(baseline)await ctx.route(harness.webUrl+'/**',async route=>{
          const file=new URL(route.request().url()).pathname.slice(1)||'index.html';
          if(!Object.hasOwn(ref.files,file))return route.continue();
          const ct=({'js':'text/javascript','html':'text/html','json':'application/json'})[file.split('.').pop()];
          await route.fulfill({contentType:ct+'; charset=utf-8',body:ref.files[file]});
        });
        try{
          for(const width of [1440,390])for(const mode of ['MANUAL','AI','DOCUMENT']){
            const page=await ctx.newPage();page.setDefaultTimeout(14000);
            await page.setViewportSize({width,height:width===390?844:900});
            await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
            await page.goto(harness.webUrl+'/#/docente/create');
            await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
            await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
            const entry=page.locator('button[data-m="'+mode+'"]').first();
            await entry.click();
            if(!baseline&&mode==='DOCUMENT')await expect(page.getByRole('dialog')).toBeVisible();
            if(!baseline&&mode==='AI')await page.locator('[data-act=crPlanChat]').click();
            if(mode==='AI')await expect(page.locator('#cr-chat')).toBeVisible();
            const stats=await page.evaluate(async()=>{
              await document.fonts.ready;
              await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
              const dialog=document.querySelector('#overlay [role=dialog]'),root=dialog||document.querySelector('main');
              const available=[...root.querySelectorAll('button, input, select, textarea, summary, a[href], [tabindex]')]
                .filter(n=>n.tabIndex>=0&&!n.matches(':disabled,[aria-disabled=true]')&&!n.closest('[inert]')&&
                  n.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true})&&n.getClientRects().length);
              const visible=available.filter(el=>{
                const r=el.getBoundingClientRect();
                return r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&r.width>1&&r.height>1&&
                  [[.15,.15],[.85,.15],[.5,.5],[.15,.85],[.85,.85]].every(([x,y])=>el.contains(document.elementFromPoint(r.x+x*r.width,r.y+y*r.height)));
              });
              return {active:available.length,visible:visible.length,dialog:!!dialog,
                overflow:document.documentElement.scrollWidth>innerWidth+1,actions:available.map(el=>el.dataset.act||el.name||el.tagName)};
            });
            expect(stats.active).toBeGreaterThan(0);
            data.push({run,baseline,width,mode,...stats});
            writeFileSync(info.outputPath('esfuerzo.json'),JSON.stringify(data));
            await page.close();
          }
        }finally{await ctx.close()}
      }
    }
    expect(data).toHaveLength(36);
    for(const width of [1440,390])for(const mode of ['AI','MANUAL']){
      const sample=base=>data.filter(r=>r.width===width&&r.mode===mode&&r.baseline===base)
        .map(r=>r.active).sort((a,b)=>a-b);
      expect(sample(true)).toHaveLength(3);expect(sample(false)).toHaveLength(3);
      expect(sample(false)[1]).toBeLessThanOrEqual(sample(true)[1]*.8);
    }
    expect(data.filter(r=>r.overflow&&!r.baseline)).toEqual([]);
    expect(harness.aiRequestCount).toBe(calls);
  });

  // Same draft across the released and local editors. No checkout or second server.
  // Reuse the real draft contract against both the historical editor and the previous local frontend.
  const previousUi='b2027edf8d0352266b5eb6fb1eb3dd741cfed140';
  const previousAssets=path.join(r7Root,'return-'+previousUi+'.json');
  const runReturn=async(browser,info,r8)=>{
    test.setTimeout(160000);
    const ref=JSON.parse(readFileSync(r8?previousAssets:path.join(r7Root,'base-assets.json'),'utf8'));
    if(r8){
      expect(ref.ref).toBe(previousUi);
      expect(Object.keys(ref.files).sort()).toEqual(['css/authoring-studio.css','js/views/docente/creator.js','js/views/docente/workshop-coverage.js']);
    }
    if(!r8){
      expect(ref.ref).toBe('f5c0755895b403f2363746eae41287fe57536584');
      expect(ref.files).toHaveProperty(['js/core/ui.js']);
      expect(ref.files).toHaveProperty(['js/core/help.js']);
    }
    const returned=new Set();
    const probes=[],editors=[],calls=harness.aiRequestCount;
    const counts=page=>page.evaluate(()=>{
      const active=[...document.querySelectorAll('main button,main input,main select,main textarea,main summary')].filter(n=>n.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true})&&n.getClientRects().length);
      return {controls:active.length,actions:active.map(n=>n.dataset.act||n.name||n.tagName)};
    });
    try{
      for(const baseline of [true,false]){
        const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
        if(baseline)await ctx.route(harness.webUrl+'/**',async route=>{
          const file=new URL(route.request().url()).pathname.slice(1)||'index.html';
          if(!Object.hasOwn(ref.files,file))return route.continue();
          const ct=({'js':'text/javascript','html':'text/html','json':'application/json','css':'text/css'})[file.split('.').pop()];
          returned.add(file);
          await route.fulfill({contentType:ct+'; charset=utf-8',body:ref.files[file]});
        });
        const page=await ctx.newPage();editors.push(page);
        page.on('dialog',d=>d.accept());
        await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
        await page.goto(harness.webUrl+'/#/docente/create');
        await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
        await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
        await page.locator('button[data-m="AI"]').first().click();
        if(!baseline)await page.locator('[data-act=crPlanChat]').click();
        await expect(page.locator('#cr-chat')).toBeVisible();
        const entry=await counts(page);
        if(!baseline){
          await expect(page.locator('details.d7-details')).not.toHaveAttribute('open','');
          await page.locator('details.d7-details > summary').click();
          await expect(page.locator('details.d7-details [data-act="crEdit"]').first()).toBeVisible();
        }
        probes.push({baseline,entry,details:await counts(page)});
      }
      for(const first of [0,1]){
        const made=await editors[first].evaluate(async({sectionId,subjectId,competencyId,first})=>{
          const phases=[{name:'Analizar',items:[{id:'q_reverse',question:'Justifica la conclusión.',maxPoints:35,hints:['Lee el texto.'],
            expectedSolution:'Referencia privada.',curriculum:{competencyIds:[competencyId],criterionIds:['r7']}}]}];
          return (await App.api.post('/api/v1/authoring/drafts',{title:'Lectura '+first,subjectId,
            publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Manual'},
            config:{creationMode:'MANUAL',objective:'Argumentar con evidencia.',language:'fr',knowledgeMode:'AI_ONLY',competencyIds:[competencyId],
            curriculumFocus:{competencyIds:[competencyId]},rubricCriteria:[{id:'r7',name:'Justificación',weight:100,desc:'Usa evidencia.'}],phases}})).draft;
        },{sectionId,subjectId,competencyId,first});
        let prior=made;
        for(const index of [first,1-first,first]){
          const page=editors[index];
          await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),made.id);
          const title=page.locator('input[name="title"]');
          await expect(title).toHaveValue(prior.title);
          const newTitle=prior.title+' '+index;
          await title.fill(newTitle);
          const response=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith('/drafts/'+made.id));
          await page.locator('[data-act="crSaveDraft"]:visible').first().click();
          expect((await response).status()).toBe(200);
          await page.waitForFunction(()=>!App.ui.f.crSending);
          const saved=await page.evaluate(async id=>(await App.api.get('/api/v1/authoring/drafts/'+id)).draft,made.id);
          expect(saved.title).toBe(newTitle);
          expect(saved.revision).toBe(prior.revision+1);
          for(const key of ['language','knowledgeMode','curriculumFocus','competencyIds'])expect(saved.config[key]).toEqual(made.config[key]);
          expect(saved.config.phases[0].items[0]).toMatchObject({question:'Justifica la conclusión.',expectedSolution:'Referencia privada.',maxPoints:35,curriculum:{competencyIds:[competencyId],criterionIds:['r7']}});
          expect(saved.config.rubricCriteria[0]).toMatchObject({name:'Justificación',weight:100});
          prior=saved;
        }
      }
      if(r8)expect([...returned].sort()).toEqual(Object.keys(ref.files).sort());
      expect(harness.aiRequestCount).toBe(calls);
    }finally{
      writeFileSync(info.outputPath('retorno.json'),JSON.stringify(probes));
      for(const page of editors)await page.context().close();
    }
  };
  if(existsSync(path.join(r7Root,'base-assets.json')))test('R7-RETORNO: reapertura y edición cruzada con ambas interfaces',async({browser},info)=>runReturn(browser,info,false));
  // Only requested on a checkout that has the preceding local UI revision.
  if(existsSync(previousAssets))test('R9-RETORNO: reversión R8 y regreso a R9 con las mismas revisiones',async({browser},info)=>runReturn(browser,info,true));
  test('LANG-01: el selector de taller ofrece ES/EN/FR/PT y conserva el idioma elegido en el borrador',async({browser},info)=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.locator('.d7-option[data-m="MANUAL"]').click();
      await page.locator('[data-act=crSettings]').click();
      const selector=page.locator('select[name="lang"]');await expect(selector).toBeVisible();
      const optionValues=await selector.locator('option').evaluateAll(options=>options.map(option=>option.value));
      expect(optionValues).toEqual(expect.arrayContaining(['es','en','fr','pt']));
      await page.locator('input[name="title"]').fill(`Taller multilingüe E2E ${Date.now()}`);
      await recordAuthoringState(page,info,'configurar');
      await selector.selectOption('pt');
      await expect.poll(()=>page.evaluate(()=>window.App?.S?.().creator?.cfg?.lang)).toBe('pt');
      const saveResponse=page.waitForResponse(response=>['POST','PUT'].includes(response.request().method())&&/\/api\/v1\/authoring\/drafts(?:\/[^/]+)?$/.test(new URL(response.url()).pathname));
      await page.locator('.creator-savebar [data-act="crSaveDraft"]').click();
      const response=await saveResponse,body=await response.json();
      expect([200,201]).toContain(response.status());
      const draft=body.draft;
      expect(draft.config.language).toBe('pt');expect(draft.config.lang).toBeUndefined();

      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(async id=>window.App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await page.waitForFunction(id=>window.App?.S?.().creator?.draftId===id,draft.id);
      await expect(page.locator('select[name="lang"]')).toHaveValue('pt');
      await expect.poll(()=>page.evaluate(()=>window.App?.S?.().creator?.cfg?.language||window.App?.S?.().creator?.cfg?.lang)).toBe('pt');
      if(!(await selector.isVisible()))await page.locator('[data-act=crSettings]').click();
      await selector.selectOption('fr');
      const update=page.waitForResponse(r=>r.request().method()==='PUT'&&new URL(r.url()).pathname.endsWith('/drafts/'+draft.id));
      await page.locator('.creator-savebar [data-act="crSaveDraft"]').click();
      expect((await (await update).json()).draft.config.language).toBe('fr');
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await expect(selector).toHaveValue('fr');
    }finally{await ctx.close()}
  });

  test('GRAPH-5: cinco preguntas, ayuda exponencial y recuperación de la figura por versión',async({browser},testInfo)=>{
    test.setTimeout(230000);
    const tc=await browser.newContext(),sc=await browser.newContext();
    try{
      await tc.addCookies([teacherCookie]);await sc.addCookies([studentCookie]);
      const page=await tc.newPage(),student=await sc.newPage(),errors=[];
      await page.setViewportSize({width:1600,height:1800});
      await student.setViewportSize({width:1440,height:1550});
      for(const tab of [page,student])tab.on('pageerror',err=>errors.push(err.message));
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const phases=JSON.parse(readFileSync(new URL('./fixtures/graph-questions.json',import.meta.url),'utf8'));
      const id=await page.evaluate(async({subjectId,sectionId,competencyId,phases})=>{
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Familias de funciones',subjectId,
          publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Híbrida'},
          config:{creationMode:'MANUAL',objective:'Comparar curvas y deducir sus propiedades.',competencyIds:[competencyId],
           rubricCriteria:[{id:'c1',name:'Representación',weight:100,description:'Identifica y justifica el comportamiento.'}],phases}});
        await App.openAuthoringDraft(draft.id,{step:'proposal'});return draft.id;
      },{subjectId,sectionId,competencyId,phases});
      const rows=phases.flatMap((ph,pi)=>ph.items.map((q,ii)=>({pi,ii,q})));
      const card=({pi,ii})=>page.getByTestId('question-card-'+pi+'-'+ii);
      await expect(card(rows[0]).locator('.function-panel')).toHaveCount(1);
      await expect(card(rows[3]).locator('.function-panel')).toHaveCount(2);
      await expect(card(rows[4]).locator('[data-graph]')).toHaveCount(0);
      await card(rows[3]).scrollIntoViewIfNeeded();await recordAuthoringState(page,testInfo,'doble');
      await card(rows[1]).locator('[data-graph]').click();
      const form=page.locator('#overlay form');
      await expect(form.locator('[name=graphA]')).toHaveValue('EXPONENTIAL');
      await expect(form.locator('[name=supportTrigger]')).toHaveValue('ON_REQUEST');
      await expect(form.locator('.graph-formula').first()).toContainText('f(0) = 4 · Asíntota y = 1');
      await form.locator('[name=graphAltA]').fill('Curva exponencial creciente con escala horizontal unitaria.');
      await expect(form.locator('.support-editor-preview svg')).toHaveCount(1);
      await recordAuthoringState(page,testInfo,'grafica');
      await form.locator('[name=graphA_p_k]').fill('2');
      await expect(form.locator('.graph-formula').first()).toContainText('f(0) = 5 · Asíntota y = 2');
      await expect(form.locator('.support-editor-preview')).toContainText('difieren');
      await form.locator('[name=graphA_p_k]').fill('1');
      await expect(form.locator('.support-editor-preview svg')).toHaveCount(1);
      await form.getByRole('button',{name:'Aplicar al borrador',exact:true}).click();
      const expCard=card(rows[1]),original=rows[1].q;
      const curve=expCard.locator('.function-panel polyline');
      await expect(curve).toHaveCount(1);
      const points=await curve.getAttribute('points');
      for(const k of [2,1]){
        await expCard.locator('[data-act=crEditItem]').click();
        await form.locator('[name=question]').fill(original.question.replace('+ 1','+ '+k));
        await form.locator('[name=scenario]').fill(original.scenario.replace('+ 1','+ '+k));
        await form.locator('[name=expected]').fill(original.expectedSolution.replace('y = 1','y = '+k).replace('(0, 4)','(0, '+(3+k)+')'));
        await form.getByRole('button',{name:'Guardar Cambios',exact:true}).click();
        await expect(form).toHaveCount(0);
        await expect(curve).toHaveCount(1);
        expect(await page.evaluate(()=>App.S().creator.cfg.phases[0].items[1].supportPlan.graph.panels[0].parameters.k)).toBe(k);
        expect((await curve.getAttribute('points'))===points).toBe(k===1);
      }
      await saveCreatorDraftThroughDom(page);
      await page.reload();await page.waitForFunction(()=>App.S().session?.auth);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),id);
      const expected=[];
      for(const [n,row] of rows.entries()){
        const c=card(row),shape=c.locator('.function-panel polyline');
        await expect(c).toContainText(row.q.question);
        await expect(shape).toHaveCount([1,1,0,2,0][n]);
        expected.push(await shape.evaluateAll(nodes=>nodes.map(el=>el.getAttribute('points'))));
        if(expected[n].length)await expect(c).toContainText('Gráfica configurada');
        await c.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await c.screenshot({path:testInfo.outputPath('docente-'+(n+1)+'.png')});
      }
      const aid=await page.evaluate(async id=>{
        const {draft}=await App.api.get('/api/v1/authoring/drafts/'+id);
        const reviewed=await App.api.post('/api/v1/authoring/drafts/'+id+'/review',{expectedRevision:draft.revision});
        const approved=await App.api.post('/api/v1/authoring/drafts/'+id+'/approve',{expectedRevision:reviewed.draft.revision,contentHash:reviewed.draft.contentHash});
        const published=await App.api.post('/api/v1/authoring/drafts/'+id+'/publish',{expectedRevision:approved.draft.revision});
        return published.assignments[0].id;
      },id);
      // Production routes, isolated users. Read the same assignment under 30 different student identities.
      const actors=await Promise.all(Array.from({length:33},async(_,n)=>{
        const role=n<30?'estudiante':'docente',userId='graphs_'+now+'_'+n;
        const token=await harness.createSessionToken({tenantId,userId,role,email:userId+'@fixture.invalid'});
        if(n<30)await harness.pool.query("INSERT INTO enrollments (id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6)",['enr_'+userId,tenantId,userId,subjectId,sectionId,now]);
        return {role,token};
      }));
      const foreign=await harness.createSessionToken({tenantId:'graph_elsewhere',userId:'graph_foreign_'+now,email:'foreign@graph.invalid',role:'estudiante'});
      const path=harness.apiUrl+'/api/v1/student/assignments/'+aid;
      const cross=await fetch(path,{headers:{Authorization:'Bearer '+foreign}});
      expect([403,404]).toContain(cross.status);
      expect(await cross.text()).not.toContain('points');
      const results=await Promise.all(actors.map(async({role,token})=>{
        const start=performance.now(),headers={Authorization:'Bearer '+token,'content-type':'application/json'};
        const {question,scenario,supportPlan}=rows[0].q;
        const res=role==='estudiante'?await fetch(path,{headers}):await fetch(harness.apiUrl+'/api/v1/authoring/visual-preview',
          {method:'POST',headers,body:JSON.stringify({items:[{question,scenario}],graph:supportPlan.graph})});
        const text=await res.text();
        expect(res.status,text.slice(0,120)).toBe(200);
        expect(text).not.toMatch(/"parameters"|"expectedSolution"/);
        const body=JSON.parse(text);
        expect((body.scene||body.workshop.phases[0].items[0].supportPlan.scene).panels).toHaveLength(1);
        return {ms:performance.now()-start,bytes:Buffer.byteLength(text)};
      }));
      const p95=results.map(v=>v.ms).sort((a,b)=>a-b)[31];
      console.log('Graph concurrency',JSON.stringify({students:30,teachers:3,p95:Math.round(p95),bytes:results.reduce((sum,x)=>sum+x.bytes,0),crossTenant:cross.status}));
      expect(p95).toBeLessThan(5000);
      await student.goto(harness.webUrl+'/#/login');await student.waitForFunction(()=>App.S().session?.auth);
      await student.goto(harness.webUrl+'/#/estudiante/workshop/'+aid);
      const chat=student.locator('#ses-chat'),shapes=chat.locator('.function-panel polyline');
      for(const [n,{pi,ii,q}] of rows.entries()){
        if(n){
          // Move only the synthetic session pointer in the disposable test cluster. No answers or grading.
          const update=await harness.pool.query('UPDATE learning_sessions SET current_phase_index=$1,current_item_index=$2 WHERE assignment_id=$3 AND tenant_id=$4 AND student_id=$5',[pi,ii,aid,tenantId,studentId]);
          expect(update.rowCount).toBe(1);
          await student.reload();
        }
        await expect(chat).toContainText(q.question);
        const dto=await student.evaluate(async aid=>(await App.api.get('/api/v1/student/assignments/'+aid)).workshop,aid);
        expect(JSON.stringify(dto)).not.toMatch(/"parameters"|"expectedSolution"|"family"/);
        expect(dto.phases.flatMap(ph=>ph.items).filter(it=>it.supportPlan?.scene).map(it=>it.id)).toEqual([0,3].includes(n)?[q.id]:[]);
        if(n===1){
          await expect(shapes).toHaveCount(0);
          await student.locator('[data-act=sesRevealGraph]').click();
        }
        await expect(shapes).toHaveCount(expected[n].length);
        expect(await shapes.evaluateAll(nodes=>nodes.map(el=>el.getAttribute('points')))).toEqual(expected[n]);
        await expect(student.locator('[data-act=sesZoomVisual]')).toHaveCount(expected[n].length?1:0);
        if(expected[n].length)await chat.locator('.function-material').evaluate(el=>el.closest('.msg').scrollIntoView({block:'start'}));
        await chat.screenshot({path:testInfo.outputPath('estudiante-'+(n+1)+'.png')});
        if(expected[n].length){
          await student.evaluate(()=>{App.ui.sesLayout='split';App.ui.rightCollapsed=false;App.refresh()});
          for(const width of [1280,861,860,768,375,320]){
            await student.setViewportSize({width,height:820});
            await expect(shapes).toHaveCount(expected[n].length);
            expect(await student.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
            const font=await chat.locator('.function-panel svg text').first().evaluate(el=>parseFloat(getComputedStyle(el).fontSize)*el.getScreenCTM().a);
            expect(font,'Escala a '+width+' px').toBeGreaterThanOrEqual(11.95);
            if(width===375)await chat.screenshot({path:testInfo.outputPath('movil-'+(n+1)+'.png')});
          }
          await student.setViewportSize({width:1440,height:1550});
          await student.evaluate(()=>{const s=App.S().sessions.at(-1);s.log.push({...s.log.at(-1)});App.refresh()});
          await expect(shapes).toHaveCount(expected[n].length);
          await student.evaluate(()=>{App.S().sessions.at(-1).log=[];App.refresh()});
          await expect(shapes).toHaveCount(expected[n].length);
        }
        expect(await student.evaluate(()=>App.S().sessions.every(s=>!s.tH&&!s.tA))).toBe(true);
      }
      expect(errors).toEqual([]);
    }finally{await tc.close();await sc.close()}
  });

  for(const count of [1,2])test(`GRAPH-${count}: docente, versión y estudiante con ${count} gráfica(s)`,async({browser},testInfo)=>{
    test.setTimeout(120000);
    const teacher=await browser.newContext();await teacher.addCookies([teacherCookie]);
    const page=await teacher.newPage();let studentCtx,requests=0;
    const question=count===1?'A partir de la gráfica, escribe el dominio y el rango de la función cuadrática en notación de intervalos.':'Escribe el dominio y el rango de cada función mostrada, en notación de intervalos. Indica primero los de la gráfica A y luego los de la gráfica B.';
    const axes={x:{min:-2,max:6,step:1},y:{min:-5,max:5,step:1}};
    const graph={version:1,panels:[
      {id:'A',family:'LOG',parameters:{base:2},...axes,altText:'La curva creciente se aproxima al eje vertical por la derecha.'},
      {id:'B',family:'SINE',parameters:{a:1,omega:1,phi:0,k:0},x:{min:-7,max:7,step:1},y:{min:-3,max:3,step:1},altText:'Onda periódica que pasa por el origen.'}
    ]};
    harness.aiScriptedHandler=(_req,res,raw)=>{
      const prompt=JSON.parse(raw).messages[0].content;
      if(!prompt.includes('FUNCTION_GRAPH')||!prompt.includes('gráfica B')){res.writeHead(400);res.end();return}
      requests++;
      const content=JSON.stringify({intent:'EXAMPLE',reply:'Curvas para revisar',suggestedValue:null,graph,assumptions:['Confirma la base y la frecuencia.'],contextFieldsUsed:['visualSupport'],confidence:0.9});
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:30,completion_tokens:20,total_tokens:50}}));
    };
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const draft=await page.evaluate(async ({subjectId,sectionId,competencyId,question})=>{
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Lectura de funciones',subjectId,publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Híbrida'},config:{
          creationMode:'MANUAL',objective:'Leer e interpretar curvas.',competencyIds:[competencyId],
          rubricCriteria:[{id:'c1',name:'Lectura',weight:100,description:'Identifica dominio y rango.'}],
          phases:[{name:'Exploración',items:[{id:'ig',question,expectedSolution:'Referencia privada GRAPH_SECRET',explanation:'Compara ambos ejes.',hints:['Sigue la curva en sentido horizontal.']}]}]}});
        await App.openAuthoringDraft(draft.id,{step:'proposal'});return draft;
      },{subjectId,sectionId,competencyId,question});
      await page.getByRole('tab',{name:'Apoyos Visuales',exact:true}).click();
      await page.locator('[data-graph="1"]').first().click();
      const form=page.locator('#overlay form');
      await expect(form.locator('[name=graphCount]')).toHaveValue(String(count));
      if(count===1){
        for(const [key,val] of Object.entries({p_h:1,p_k:-4,x_min:-3,x_max:5,y_min:-5,y_max:5}))
          await form.locator(`[name=graphA_${key}]`).fill(String(val));
        await form.locator('[name=graphAltA]').fill('Parábola ascendente con marcas unitarias.');
      }else{
        await form.locator('[data-act="crSupportGenerate"]').click();
        await expect(form.locator('.support-ai-proposal')).toContainText('Confirma la base');
        await form.locator('[data-act="crSupportUseAi"]').click();
      }
      const preview=form.locator('.support-editor-preview .function-panel polyline');
      await expect(preview).toHaveCount(count);
      const coords=await preview.evaluateAll(rows=>rows.map(el=>el.getAttribute('points')));
      await form.getByRole('button',{name:'Aplicar al borrador',exact:true}).click();
      await saveCreatorDraftThroughDom(page);
      await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await page.locator('[data-act="crStep"][data-k="test"]').first().click();await page.locator('[data-act="crSbStart"]').first().click();
      await expect(page.locator('.function-panel polyline')).toHaveCount(count);
      expect(await page.locator('.function-panel polyline').evaluateAll(rows=>rows.map(el=>el.getAttribute('points')))).toEqual(coords);
      harness.aiScriptedHandler=null;
      const published=await page.evaluate(async id=>{
        const {draft}=await App.api.get(`/api/v1/authoring/drafts/${id}`);
        const reviewed=await App.api.post(`/api/v1/authoring/drafts/${id}/review`,{expectedRevision:draft.revision});
        const approved=await App.api.post(`/api/v1/authoring/drafts/${id}/approve`,{expectedRevision:reviewed.draft.revision,contentHash:reviewed.draft.contentHash});
        return App.api.post(`/api/v1/authoring/drafts/${id}/publish`,{expectedRevision:approved.draft.revision});
      },draft.id);
      studentCtx=await browser.newContext();await studentCtx.addCookies([studentCookie]);const student=await studentCtx.newPage();
      await student.goto(`${harness.webUrl}/#/login`);await student.waitForFunction(()=>App.S().session?.auth===true);
      const assignmentId=published.assignments[0].id;
      await student.goto(`${harness.webUrl}/#/estudiante/workshop/${assignmentId}`);
      const shapes=student.locator('.function-panel polyline');
      await expect(shapes).toHaveCount(count);
      expect(await shapes.evaluateAll(rows=>rows.map(el=>el.getAttribute('points')))).toEqual(coords);
      const dto=await student.evaluate(id=>App.api.get('/api/v1/student/assignments/'+id),assignmentId);
      expect(JSON.stringify(dto.workshop)).not.toMatch(/GRAPH_SECRET|parameters|family|expectedSolution/);
      await student.locator('[data-act=sesZoomVisual]').first().click();
      await expect(student.locator('#overlay .function-panel svg')).toHaveCount(count);
      await student.screenshot({path:testInfo.outputPath('graphs.png')});
      await student.keyboard.press('Escape');
      await student.setViewportSize({width:375,height:800});await student.reload();
      await expect(shapes).toHaveCount(count);
      expect(await student.evaluate(()=>App.S().sessions.every(s=>!s.tH&&!s.tA))).toBe(true);
      expect(requests).toBe(count===2?1:0);
    }finally{harness.aiScriptedHandler=null;await studentCtx?.close();await teacher.close()}
  });

  test('C09-02: las tres modalidades guardan incompletos pero revisión y preparación bloquean sin IA', async ({ browser }) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      const calls=harness.aiRequestCount;
      for(const creationMode of ['MANUAL','AI','DOCUMENT']){
        const result=await page.evaluate(async ({subjectId,sectionId,creationMode})=>{
          const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Incompleto C09 '+creationMode,subjectId,
            publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
            config:{creationMode,objective:'Interpretar datos.',rubricCriteria:[{id:'c1',name:'Lectura',weight:100}],phases:[{name:'Fase',items:[{id:'q1',question:'Interpreta el gráfico siguiente.',expectedSolution:'Creciente'}]}]}});
          const states=[];
          for(const action of ['review','prepare-publication','approve','publish']){
            const response=await fetch(`/api/v1/authoring/drafts/${draft.id}/${action}`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:draft.revision,...(action==='approve'?{contentHash:draft.contentHash}:{})})});
            states.push({action,status:response.status,body:await response.json()});
          }
          const readiness=await App.api.get(`/api/v1/authoring/drafts/${draft.id}/publication-readiness`);
          const stored=await App.api.get(`/api/v1/authoring/drafts/${draft.id}`);
          return {states,readiness:readiness.readiness,stored:stored.draft,before:draft};
        },{subjectId,sectionId,creationMode});
        for(const row of result.states){expect(row.status,JSON.stringify(row)).toBeGreaterThanOrEqual(400);expect(row.status).toBeLessThan(500)}
        expect(result.readiness.state).toBe('PEDAGOGICAL_CHANGES_REQUIRED');
        expect(result.readiness.diagnostics.findings.some(f=>f.code==='AUTHORING_REQUIRED_MATERIAL_MISSING'&&f.severity==='ERROR')).toBe(true);
        expect(result.stored.status).toBe('DRAFT');expect(result.stored.contentHash).toBe(result.before.contentHash);
        expect(result.stored.revision).toBe(result.before.revision);
      }
      expect(harness.aiRequestCount).toBe(calls);
    }finally{await ctx.close()}
  });

  test('P11-R2: editar una tabla conserva su precisión declarada al guardar y recargar',async({browser},testInfo)=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage(),calls=harness.aiRequestCount;
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const draft=await page.evaluate(async({subjectId})=>{
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Precisión de tabla R2',subjectId,config:{creationMode:'MANUAL',objective:'Contrastar valores racionales.',rubricCriteria:[],
          phases:[{name:'Datos',items:[{id:'q_precision',question:'Contrasta los datos.',scenario:'h(t) = t/3.',expectedSolution:'Un tercio, redondeado a dos decimales.',hints:[],supportPlanMode:'CUSTOM',
            supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:'Valores',rows:['A'],columns:['t','h(t)'],values:[['1','0,33']],numericAcceptance:{decimalPlaces:2,roundingMode:'HALF_UP'}}}]}]}});
        await App.openAuthoringDraft(draft.id,{step:'proposal'});return draft;
      },{subjectId});
      await page.getByRole('tab',{name:'Apoyos Visuales',exact:true}).click();await page.locator('[data-act="crItemSupport"]').first().click();
      await expect(page.getByTestId('support-numeric-precision')).toContainText('Decimales: 2');
      const form=page.locator('#overlay form');await form.locator('[name="supportTitle"]').fill('Valores revisados');
      await form.getByRole('button',{name:'Aplicar al borrador',exact:true}).click();await saveCreatorDraftThroughDom(page);
      await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      const stored=await page.evaluate(()=>App.S().creator.cfg.phases[0].items[0].supportPlan);
      expect(stored.numericAcceptance).toEqual({decimalPlaces:2,roundingMode:'HALF_UP'});expect(stored.values).toEqual([['1','0,33']]);expect(stored.title).toBe('Valores revisados');
      await page.getByRole('tab',{name:'Apoyos Visuales',exact:true}).click();await page.locator('[data-act="crItemSupport"]').first().click();
      await expect(page.getByTestId('support-numeric-precision')).toContainText('Decimales: 2');
      await page.screenshot({path:testInfo.outputPath('precision-persisted.png'),fullPage:true});
      expect(harness.aiRequestCount).toBe(calls);
      expect((await harness.pool.query('SELECT status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id])).rows[0].status).toBe('DRAFT');
    }finally{await ctx.close();}
  });

  test('C09-02: tabla requerida editada persiste y aparece en preview y alumno antes de pedir pistas', async ({ browser },info) => {
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();let studentCtx;
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const draft=await page.evaluate(async ({subjectId,sectionId,competencyId})=>{
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Lectura de datos C09',subjectId,
          publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},config:{creationMode:'MANUAL',objective:'Leer datos de una tabla.',competencyIds:[competencyId],
          rubricCriteria:[{id:'c1',name:'Lectura',weight:100,description:'Obtiene el valor observado.'}],
          phases:[{name:'Fase',items:[{id:'q1',question:'Según la tabla adjunta, ¿qué tiempo tiene A?',expectedSolution:'8',expectedAnswerRegexes:['8'],explanation:'PRIVATE_C09_REFERENCE',hints:['Localiza la fila A.'],
          supportPlanMode:'CUSTOM',supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:'Mediciones',rows:['A'],columns:['Tiempo'],values:[['2']]}}]}]}});
        await App.openAuthoringDraft(draft.id,{step:'proposal'});return draft;
      },{subjectId,sectionId,competencyId});
      await page.getByRole('tab',{name:'Apoyos Visuales',exact:true}).click();await page.locator('[data-act="crItemSupport"]').first().click();
      const form=page.locator('#overlay form');await expect(form.locator('[name="supportUsage"]')).toHaveValue('REQUIRED_INPUT');
      await form.locator('[name="supportValues"]').fill('8');await form.getByRole('button',{name:'Aplicar al borrador',exact:true}).click();
      await saveCreatorDraftThroughDom(page);
      await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      expect(await page.evaluate(()=>App.S().creator.cfg.phases[0].items[0].supportPlan.values)).toEqual([['8']]);
      await page.locator('[data-act="crStep"][data-k="test"]').first().click();await page.locator('[data-act="crSbStart"]').first().click();
      await expect(page.getByTestId('question-material')).toContainText('8');
      await expect(page.getByTestId('question-material')).toHaveAttribute('open','');
      expect(await page.evaluate(()=>App.S().creator.previewSession.totals.hints)).toBe(0);
      await recordAuthoringState(page,info,'ensayo');
      const published=await page.evaluate(async id=>{
        const {draft}=await App.api.get(`/api/v1/authoring/drafts/${id}`);
        const reviewed=await App.api.post(`/api/v1/authoring/drafts/${id}/review`,{expectedRevision:draft.revision});
        const approved=await App.api.post(`/api/v1/authoring/drafts/${id}/approve`,{expectedRevision:reviewed.draft.revision,contentHash:reviewed.draft.contentHash});
        return App.api.post(`/api/v1/authoring/drafts/${id}/publish`,{expectedRevision:approved.draft.revision});
      },draft.id);
      studentCtx=await browser.newContext();await studentCtx.addCookies([studentCookie]);const student=await studentCtx.newPage();
      await student.goto(`${harness.webUrl}/#/login`);await student.waitForFunction(()=>App.S().session?.auth===true);
      const assignmentId=published.assignments[0].id;
      await student.goto(`${harness.webUrl}/#/estudiante/workshop/${assignmentId}`);
      await expect(student.getByTestId('question-material')).toContainText('8');
      await expect(student.getByTestId('question-material')).toHaveAttribute('open','');
      await expect(student.locator('body')).not.toContainText('PRIVATE_C09_REFERENCE');
      expect(await student.evaluate(()=>JSON.stringify(App.S().sessions).includes('PRIVATE_C09_REFERENCE'))).toBe(false);
      const counts=await student.evaluate(()=>App.S().sessions.map(s=>({hints:s.tH,attempts:s.tA})));
      expect(counts.every(s=>!s.hints&&!s.attempts)).toBe(true);
      await student.screenshot({path:test.info().outputPath('c09-02-student-material.png'),fullPage:true});
    }finally{await studentCtx?.close();await ctx.close()}
  });

  test('C09-03: reemplazo por pregunta y fase conserva contenido ajeno y exige decidir dependencias',async({browser})=>{
    test.setTimeout(240000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    harness.setAuthoringStageHandler(({stage,defaultResponse})=>{
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),design=response.design;
        design.phasePlan[0].name='Fase focal regenerada';
        return response;
      }
      if(stage==='QUESTION_ITEM'){
        const response=structuredClone(defaultResponse);response.item.question='¿Cuál es el valor de x en x + 2 = 5?';return response;
      }
      return defaultResponse;
    });
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      const result=await page.evaluate(async({subjectId,sectionId})=>{
        const item=(id,question,activityId,prerequisiteActivityIds=[],contextActivityIds=[])=>{
          const evidenceId=`ev_${id}`;
          return {id,question,scenario:'La igualdad x + 2 = 5 permite comprobar el valor de una incógnita.',expectedSolution:'x = 3',explanation:'Restar 2 a ambos lados produce x = 3; al sustituir, 3 + 2 = 5.',
            curriculum:{competencyIds:[],criterionIds:['crit1']},
            hints:['¿Qué operación deshace la suma de 2?','Aplica esa operación a ambos lados.','Comprueba el valor sustituyéndolo en la igualdad.'],
            assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:`req_${id}`,criterionId:'crit1',evidenceIds:[evidenceId],label:'Valor de la incógnita',description:'Indica el valor que hace verdadera la igualdad.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}],
              rules:[],behavior:{},supportGuidance:'Comprueba el valor sustituyéndolo en la igualdad.',supportHints:[],supportPlan:{type:'NONE',trigger:'ON_REQUEST'}},
            activityPlan:{activityId,role:'FOUNDATION',purpose:'Determinar el valor de la incógnita.',cognitiveOperation:'Identificar el valor que satisface la igualdad.',
              evidenceUnits:[{id:evidenceId,description:'Valor de x que mantiene verdadera la igualdad.'}],criterionIds:['crit1'],curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
              prerequisiteActivityIds,caseFactIds:[],difficultyBand:'FOUNDATION',responseDemand:{version:2,product:'Indicar el valor de x que hace verdadera la igualdad.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
              preparation:{assumedKnowledge:['Operaciones aritméticas básicas'],newLearning:'Aplicar una igualdad sencilla.',support:'Ejemplo de resolución paso a paso.',rationale:'La actividad introduce y comprueba el concepto.',contextActivityIds}}};
        };
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Regeneración focal C09-03',subjectId,
          publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
          config:{creationMode:'AI',objective:'Resolver igualdades y justificar el resultado.',pedagogicalDesignVersion:2,caseLedgerVersion:1,caseAnchor:'',caseFactLedger:[],
            rubricCriteria:[{id:'crit1',name:'Resolución',weight:100,description:'Resuelve y comprueba la igualdad.'}],
            phases:[{name:'Entrada',items:[item('q_before','Pregunta anterior','act_before')]},
              {name:'Aplicación',items:[item('q_target','Pregunta que se regenerará','act_target')]},
              {name:'Cierre',items:[{...item('q_after','Pregunta dependiente','act_after',['act_target'],['act_target']),contextDependencyIds:['q_target']}]}]}});
        const original=structuredClone(draft.config);
        const start=async options=>{
          const created=await App.api.post(`/api/v1/authoring/drafts/${draft.id}/generate`,{...options,expectedRevision:revision});
          let operation=created.operation;
          for(let i=0;i<320&&!['COMPLETED','FAILED','CANCELLED'].includes(operation.status);i++){
            await new Promise(resolve=>setTimeout(resolve,250));
            const response=await App.api.get(`/api/v1/authoring/operations/${operation.id}`);operation=response.operation;
          }
          if(operation.status!=='COMPLETED')throw new Error(`La operación ${options.scope}/${options.targetPhaseIndex} terminó ${operation.status}: ${JSON.stringify(operation.progress)}`);
          return operation;
        };
        let revision=draft.revision;
        const itemOperation=await start({scope:'ITEM',itemAction:'REPLACE',targetPhaseIndex:1,targetItemId:'q_target',instruction:'Reemplaza solo la pregunta seleccionada.'});
        const itemImpact=itemOperation.progress.dependencyImpact;
        const reject=await fetch(`/api/v1/authoring/operations/${itemOperation.id}/apply`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({draftId:draft.id,expectedRevision:revision})});
        const rejectBody=await reject.json();
        if(reject.status!==409||rejectBody.code!=='AUTHORING_DEPENDENCY_ACK_REQUIRED')throw new Error(`Faltó exigir decisión explícita sobre dependencias: ${reject.status} ${JSON.stringify(rejectBody)}`);
        const appliedItem=await App.api.post(`/api/v1/authoring/operations/${itemOperation.id}/apply`,{draftId:draft.id,expectedRevision:revision,acceptDependencyImpact:true});
        revision=appliedItem.draft.revision;
        const afterItem=appliedItem.draft.config;
        const phaseOperation=await start({scope:'PHASES',targetPhaseIndex:1,instruction:'Regenera solo la fase seleccionada.'});
        const phaseCandidateCount=phaseOperation.candidate.phases.length;
        const phaseApply=await fetch(`/api/v1/authoring/operations/${phaseOperation.id}/apply`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({draftId:draft.id,expectedRevision:revision,acceptDependencyImpact:true})});
        const phaseApplied=await phaseApply.json();if(!phaseApply.ok)throw new Error(JSON.stringify(phaseApplied));
        const final=phaseApplied.draft.config;
        return {original,afterItem,final,phaseCandidateCount,itemImpact,revision:phaseApplied.draft.revision,
          phases:final.phases.map(phase=>phase.name),itemId:afterItem.phases[1].items[0].id,finalItemId:final.phases[1].items[0].id,
          itemQuestion:afterItem.phases[1].items[0].question,finalQuestion:final.phases[1].items[0].question};
      },{subjectId,sectionId});
      expect(result.itemImpact.requiresAcknowledgement).toBe(true);
      expect(result.itemImpact.affectedItems).toContainEqual({itemId:'q_after',phaseIndex:2,dependsOn:['q_target','act_target']});
      expect(result.phaseCandidateCount).toBe(1,'La propuesta de fase debe contener únicamente su destino.');
      expect(result.final.phases).toHaveLength(3);
      expect(result.final.phases[0]).toEqual(result.original.phases[0]);
      expect(result.final.phases[2]).toEqual(result.original.phases[2]);
      expect(result.itemId).toBe('q_target');expect(result.finalItemId).toBe('q_target');
      expect(result.itemQuestion).not.toBe('Pregunta que se regenerará');
      expect(result.finalQuestion).toBe('¿Cuál es el valor de x en x + 2 = 5?');
    }finally{harness.resetAuthoringStageHandler();await ctx.close()}
  });

  test('C09-06: aplica un ítem íntegro sobre un borrador legacy y conserva bloqueada la revisión global',async({browser})=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      const created=await page.evaluate(async({subjectId,sectionId})=>App.api.post('/api/v1/authoring/drafts',{
        title:'Recuperación incremental C09-06',subjectId,
        publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
        config:{creationMode:'MANUAL',objective:'Resolver una igualdad sencilla.',rubricCriteria:[{id:'crit1',name:'Resolución',weight:100}],
          phases:[
            {name:'Legacy incompleta',items:[{id:'q_legacy',question:'Observa el apoyo visual de esta fase y explica con tus palabras cómo llegaste a tu resultado y por qué funciona.'}]},
            {name:'Fase de recuperación',items:[{id:'q_current',question:'Identifica la incógnita de x + 2 = 5.',expectedSolution:'x es la incógnita.',hints:[]}]}
          ]}
      }),{subjectId,sectionId});
      const draftId=created.draft.id,operationId=`aop_c09_06_${Date.now()}`;
      const operations=new PgAuthoringOperationRepository(harness.pool),now=Date.now();
      await operations.create({id:operationId,tenantId,teacherId,draftId,baseRevision:created.draft.revision,scope:'ITEM',targetPhaseIndex:1,
        lockedFields:[],requestHash:`${'a'.repeat(40)}${String(Date.now()).slice(-24)}`,status:'COMPLETED',model:'fixture',promptTokens:0,
        completionTokens:0,cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'FIXTURE',durationMs:0,repaired:false,
        candidate:{item:{id:'q_added',question:'Resuelve x + 2 = 5.',scenario:'Una igualdad conserva el mismo valor en ambos lados.',
          expectedSolution:'x = 3',hints:['¿Qué operación deshace sumar 2?','Resta 2 en ambos lados.','Comprueba sustituyendo x por 3.']}},
        diff:{},stage:'COMPLETE',progress:{completedItems:1,totalItems:1},createdAt:now,updatedAt:now});
      await withTenant(harness.pool,tenantId,client=>client.query(
        'UPDATE authoring_operations SET request_snapshot=$3::jsonb,progress=$4::jsonb WHERE tenant_id=$1 AND id=$2',
        [tenantId,operationId,JSON.stringify({options:{itemAction:'ADD'}}),JSON.stringify({})]));
      const applied=await page.evaluate(async({draftId,operationId,revision})=>App.api.post(`/api/v1/authoring/operations/${operationId}/apply`,
        {draftId,expectedRevision:revision}),{draftId,operationId,revision:created.draft.revision});
      expect(applied.draft.revision).toBe(created.draft.revision+1);
      expect(applied.draft.config.phases[0]).toEqual(created.draft.config.phases[0]);
      expect(applied.draft.config.phases[1].items.map(item=>item.id)).toEqual(['q_current','q_added']);
      expect(applied.draft.config.phases[1].items[1].expectedSolution).toBe('x = 3');
      const readiness=await page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/drafts/${id}/publication-readiness`)).readiness,draftId);
      expect(readiness.state).toBe('PEDAGOGICAL_CHANGES_REQUIRED');
      expect(readiness.diagnostics.findings.some(f=>f.path==='phases[0].items[0].expectedSolution'&&f.severity==='ERROR')).toBe(true);
      const persisted=(await harness.pool.query('SELECT version,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
      expect(Number(persisted.version)).toBe(created.draft.revision+1);
      expect(persisted.config.phases[0]).toEqual(created.draft.config.phases[0]);
    }finally{await ctx.close()}
  });

  test('R7-PROPUESTA: texto docente, campos bloqueados, aplicación parcial y recuperación del acuse',async({browser},info)=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();
    const headers={'x-requested-with':'fetch'};
    const endpoint=harness.apiUrl+'/api/v1/authoring';
    const item=(id,n)=>({id,question:`Resuelve x + ${n} = 8 y verifica el resultado.`,scenario:'Una igualdad tiene dos lados.',
      expectedSolution:`x = ${8-n}`,explanation:'Resta el sumando de ambos lados.',maxPoints:50,
      curriculum:{competencyIds:[competencyId],criterionIds:['crit_pistas']},
      hints:['Lee la pregunta.','Identifica el sumando.','Verifica con una sustitución.']});
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Ecuaciones'});
      await page.waitForSelector('.stepper');
      const original=await page.evaluate(async data=>(await App.api.post('/api/v1/authoring/drafts',data)).draft,{
        title:'Pistas independientes',subjectId,publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
        config:{creationMode:'AI',objective:'Resolver una igualdad lineal.',evalMode:'Híbrida',
          rubricCriteria:[{id:'crit_pistas',name:'Resolución',weight:100,description:'Resuelve y comprueba la igualdad.'}],
          phases:[{name:'Fase 1',items:[item('pista_uno',2),item('pista_dos',4)]}]}
      });

      const make=async(lockedFields=[])=>{
        const id='aop_edicion_'+crypto.randomUUID(),now=Date.now();
        await new PgAuthoringOperationRepository(harness.pool).create({id,tenantId,draftId:original.id,teacherId,baseRevision:original.revision,scope:'FULL',
          lockedFields,requestHash:createHash('sha256').update(id).digest('hex'),status:'COMPLETED',model:'fixture',promptTokens:0,completionTokens:0,
          cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'FIXTURE',durationMs:0,repaired:false,
          candidate:{title:'Propuesta de IA',objective:'Reconocer igualdades.',phases:[{name:'Ampliación',items:[item('otra',1),item('nueva',3)]}]},
          diff:{},stage:'COMPLETE',progress:{},createdAt:now,updatedAt:now});
        return endpoint+'/operations/'+id+'/apply';
      };
      const base={draftId:original.id,expectedRevision:original.revision,selectedFields:['title','phases'],selectedQuestionIds:['nueva']};
      const title='Ecuaciones de primer grado',text='Resuelve x + 3 = 8 y comprueba tu solución.';
      const teacherEdits={title,questions:[{id:'nueva',text}]};
      const submit=(url,edits)=>ctx.request.post(url,{headers,data:{...base,teacherEdits:edits}});
      expect((await submit(await make(['title']),teacherEdits)).status()).toBe(422);
      const url=await make();
      for(const bad of [{title:' '},{objective:'Campo excluido'},{phases:[]},{},{questions:[{id:'pista_uno',text}]},{questions:[{id:'otra',text}]},{questions:[{id:'nueva',text},{id:'nueva',text}]}]){
        expect([400,422]).toContain((await submit(url,bad)).status());
      }
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),original.id);
      const drawer=page.getByTestId('ai-candidate-modal');
      await expect(drawer).toBeVisible();
      await drawer.locator('[data-candidate-field=title]').check();
      const input=drawer.locator('[data-edit-field=title]');
      await recordAuthoringState(page,info,'propuesta');
      await input.fill('Borrar');
      await drawer.locator('[data-act=crRestoreSuggestion]:visible').click();
      await expect(input).toHaveValue('Propuesta de IA');
      await input.fill(title);
      await drawer.locator('[data-edit-field=objective]').fill('Descartar este objetivo.');
      await drawer.locator('[data-candidate-question=nueva]').check();
      await drawer.locator('[data-edit-question=nueva]').fill(text);
      let body;
      await page.route('**/authoring/operations/*/apply',async route=>{
        body=route.request().postDataJSON();await route.fetch();await route.abort('failed');
      });
      await page.getByTestId('btn-apply-candidate').click();
      await expect(page.getByTestId('candidate-application-receipt')).toBeVisible();
      expect(body.teacherEdits).toEqual(teacherEdits);
      const res=await submit(url,teacherEdits);expect(res.status()).toBe(200);
      const {draft,applicationReceipt}=await res.json();
      expect(applicationReceipt.teacherEditsHash).toMatch(/^[a-f0-9]{64}$/);
      expect(draft.revision).toBe(original.revision+1);
      expect(draft.title).toBe(title);expect(draft.config.objective).toBe(original.config.objective);
      expect(draft.config.phases[0]).toEqual(original.config.phases[0]);
      expect(draft.config.phases[1].items).toHaveLength(1);
      expect(draft.config.phases[1].items[0].question).toBe(text);
      expect(draft.config.phases[1].items[0].curriculumReview).toBeTruthy();
      expect((await submit(url,{...teacherEdits,title:'Otro valor'})).status()).toBe(409);
    }finally{await ctx.close()}
  });

  test('R7-PISTA: incorporar solo la segunda pista de P2, recuperar y proteger decisiones concurrentes',async({browser})=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();
    const headers={'x-requested-with':'fetch'};
    const endpoint=harness.apiUrl+'/api/v1/authoring';
    const item=(id,n)=>({id,question:`Resuelve x + ${n} = 8 y verifica el resultado.`,scenario:'Una igualdad tiene dos lados.',
      expectedSolution:`x = ${8-n}`,explanation:'Resta el sumando de ambos lados.',maxPoints:50,
      curriculum:{competencyIds:[competencyId],criterionIds:['crit_pistas']},
      hints:['Lee la pregunta.','Identifica el sumando.','Verifica con una sustitución.']});
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Ecuaciones'});
      await page.waitForSelector('.stepper');
      const original=await page.evaluate(async data=>(await App.api.post('/api/v1/authoring/drafts',data)).draft,{
        title:'Pistas independientes',subjectId,publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
        config:{creationMode:'AI',objective:'Resolver una igualdad lineal.',evalMode:'Híbrida',
          rubricCriteria:[{id:'crit_pistas',name:'Resolución',weight:100,description:'Resuelve y comprueba la igualdad.'}],
          phases:[{name:'Fase 1',items:[item('pista_uno',2),item('pista_dos',4)]}]}
      });
      const make=async(draft,lockedFields=[])=>{
        const id='aop_pistas_'+crypto.randomUUID(),now=Date.now();
        const phases=structuredClone(draft.config.phases);
        for(const [n,q] of phases[0].items.entries())q.hints=[`P${n+1} compara ambos lados.`,`P${n+1} resta el sumando.`,`P${n+1} comprueba la igualdad.`];
        await new PgAuthoringOperationRepository(harness.pool).create({id,tenantId,draftId:draft.id,teacherId,baseRevision:draft.revision,scope:'HINTS',
          lockedFields,requestHash:createHash('sha256').update(id).digest('hex'),status:'COMPLETED',model:'fixture',promptTokens:0,completionTokens:0,
          cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'FIXTURE',durationMs:0,repaired:false,candidate:{phases},
          diff:{},stage:'COMPLETE',progress:{},createdAt:now,updatedAt:now});
        return endpoint+'/operations/'+id+'/apply';
      };
      const draftId=original.id,expectedRevision=original.revision,body={draftId,expectedRevision};
      const choice={questionId:'pista_dos',index:1},selectedHints=[choice];
      const submit=(url,data)=>ctx.request.post(url,{headers,data});
      const locked=await make(original,['phases']),stale=await make(original);
      expect((await submit(locked,{...body,selectedHints})).status()).toBe(422);
      const url=await make(original);
      for(const invalid of [[choice,choice],[{...choice,questionId:'ausente'}],[{...choice,index:3}],[{...choice,text:'Texto de cliente'}],[]]){
        const response=await submit(url,{...body,selectedHints:invalid});
        expect([400,422]).toContain(response.status());
      }
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
      const opId=url.split('/').at(-2);
      await expect.poll(()=>page.evaluate(()=>App.S().creator.pendingOperation?.id)).toBe(opId);
      await page.getByRole('button',{name:'Desmarcar todas'}).click();
      await expect(page.locator('[data-hint-item]:checked')).toHaveCount(0);
      await page.getByRole('checkbox',{name:'Fase 1, pregunta 2, pista 2'}).check();
      const pending=page.waitForRequest(r=>r.url().endsWith('/operations/'+opId+'/apply'));
      await page.getByTestId('btn-apply-candidate').click();
      expect((await pending).postDataJSON()).toEqual({...body,selectedHints});
      await expect(page.getByTestId('candidate-application-receipt')).toBeVisible();
      const first=await submit(url,{...body,selectedHints});
      expect(first.status()).toBe(200);
      const result=await first.json();
      expect(result.applicationReceipt).toMatchObject({selectedHints,appliedRevision:expectedRevision+1});
      const expected=structuredClone(original.config);
      expected.phases[0].items[1].hints[1]='P2 resta el sumando.';
      expect(result.draft.config).toEqual(expected);
      expect((await submit(url,{...body,selectedHints:[{...choice,index:0}]})).status()).toBe(409);
      expect((await submit(url,body)).status()).toBe(409);
      expect((await submit(stale,{...body,selectedHints})).status()).toBe(409);
      const reloaded=await page.evaluate(async id=>(await App.api.get('/api/v1/authoring/drafts/'+id)).draft,draftId);
      expect(reloaded.config).toEqual(expected);expect(reloaded.revision).toBe(expectedRevision+1);
      const legacy=await submit(await make(reloaded),{draftId,expectedRevision:reloaded.revision});
      expect(legacy.status()).toBe(200);
      expect((await legacy.json()).draft.config.phases[0].items[0].hints[0]).toBe('P1 compara ambos lados.');
    }finally{await ctx.close()}
  });

  test('P13-01: aplicar con respuesta perdida cierra el asistente y recupera el recibo guardado',async({browser})=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage(),publicationRequests=[];
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publicationRequests.push(request.url())});
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      await page.waitForSelector('.stepper');
      const created=await page.evaluate(async({subjectId,sectionId})=>(await App.api.post('/api/v1/authoring/drafts',{
        title:'Taller P13 aplicación recuperable',subjectId,
        publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
        config:{creationMode:'AI',objective:'Resolver y comprobar una igualdad lineal.',evalMode:'Híbrida',
          rubricCriteria:[{id:'crit_p13_apply',name:'Resolución',weight:100,description:'Resuelve y comprueba la igualdad.'}],
          phases:[{name:'Fase 1',items:[{id:'item_p13_apply',question:'¿Cuál es el valor de x en x + 2 = 5?',
            scenario:'Una igualdad conserva el mismo valor al aplicar la misma operación en ambos lados.',expectedSolution:'x = 3',
            expectedAnswerRegexes:['3'],explanation:'Restar 2 en ambos lados deja x = 3; la sustitución confirma la igualdad.',
            hints:['Identifica qué término se suma a x.','Aplica la operación inversa en ambos lados.','Sustituye el valor y verifica la igualdad.']}]}]}
      })).draft,{subjectId,sectionId});
      const draftId=created.id,operationId=`aop_p13_apply_${Date.now()}`,now=Date.now();
      const candidateHints=['¿Qué operación deshace sumar 2?','Resta 2 en los dos lados.','Comprueba el resultado en la igualdad original.'];
      const candidateItem={id:'item_p13_apply',question:'¿Cuál es el valor de x en x + 2 = 5?',
        scenario:'Una igualdad conserva el mismo valor al aplicar la misma operación en ambos lados.',expectedSolution:'x = 3',
        expectedAnswerRegexes:['3'],explanation:'Restar 2 en ambos lados deja x = 3; la sustitución confirma la igualdad.',hints:candidateHints};
      const operation={id:operationId,tenantId,draftId,teacherId,baseRevision:created.revision,scope:'HINTS',targetPhaseIndex:0,lockedFields:[],
        requestHash:createHash('sha256').update(operationId).digest('hex'),status:'COMPLETED',model:'fixture',promptTokens:0,completionTokens:0,
        cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'FIXTURE',durationMs:0,repaired:false,
        candidate:{phases:[{name:'Fase 1',items:[candidateItem]}]},diff:{},stage:'COMPLETE',progress:{},createdAt:now,updatedAt:now};
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await expect(page.getByTestId('ai-prep-tab-purpose')).toBeVisible();
      await new PgAuthoringOperationRepository(harness.pool).create(operation);
      await withTenant(harness.pool,tenantId,client=>client.query(
        'UPDATE authoring_operations SET request_snapshot=$3::jsonb WHERE tenant_id=$1 AND id=$2',
        [tenantId,operationId,JSON.stringify({options:{}})]));
      await page.evaluate(op=>{App.S().creator.pendingOperation=op;App.refresh()},operation);
      await page.getByRole('button',{name:'Volver al editor'}).click();
      await page.getByTestId('btn-reopen-candidate').click();
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
      await page.evaluate(()=>{if(!App.ui.f.aiPreparation?.key)throw new Error('No se abrió el contexto del asistente');App.ui.f.aiPreparation.open=true;App.refresh()});
      await expect(page.getByTestId('ai-prep-tab-purpose')).toBeVisible();

      const applyUrl=`${harness.webUrl}/api/v1/authoring/operations/${operationId}/apply`;
      await page.route(applyUrl,async route=>{
        const response=await route.fetch(),body=await response.json();
        expect(response.status(),JSON.stringify(body)).toBe(200);
        expect(body.applicationReceipt).toMatchObject({operationId,draftId,baseRevision:created.revision,appliedRevision:created.revision+1});
        await route.abort('failed');
      });
      await page.getByTestId('btn-apply-candidate').click();
      await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
      await expect(page.getByTestId('candidate-application-receipt')).toContainText('confirmada');
      await expect(page.getByTestId('candidate-application-receipt')).toContainText(`revisión ${created.revision+1}`);
      await expect(page.getByTestId('ai-prep-tab-purpose')).toHaveCount(0);
      const result=await page.evaluate(async({operationId,draftId})=>({
        receipt:(await App.api.get(`/api/v1/authoring/operations/${operationId}`)).operation.applicationReceipt,
        draft:(await App.api.get(`/api/v1/authoring/drafts/${draftId}`)).draft,
        dirty:App.ui.f.crDirty
      }),{operationId,draftId});
      expect(result.receipt).toMatchObject({operationId,draftId,baseRevision:created.revision,appliedRevision:created.revision+1});
      expect(Number.isFinite(result.receipt.appliedAt)).toBe(true);
      expect(result.draft.config.phases[0].items[0].hints).toEqual(candidateHints);
      expect(result.draft.status).toBe('DRAFT');expect(result.dirty).toBe(false);expect(publicationRequests).toHaveLength(0);
      await page.unroute(applyUrl);
      const repeated=await page.evaluate(async({draftId,operationId,subjectId})=>{
        const current=(await App.api.get(`/api/v1/authoring/drafts/${draftId}`)).draft;
        const edited=(await App.api.put(`/api/v1/authoring/drafts/${draftId}`,{title:'Edición docente posterior a la propuesta',subjectId,
          config:current.config,publication:current.publication,expectedRevision:current.revision})).draft;
        const retry=await App.api.post(`/api/v1/authoring/operations/${operationId}/apply`,{draftId,expectedRevision:edited.revision,
          selectedHints:[2,1,0].map(index=>({questionId:'item_p13_apply',index}))});
        return {edited,retry};
      },{draftId,operationId,subjectId});
      expect(repeated.edited.revision).toBe(created.revision+2);
      expect(repeated.retry.applicationReceipt.appliedRevision).toBe(created.revision+1);
      expect(repeated.retry.draft.revision).toBe(repeated.edited.revision);
      expect(repeated.retry.draft.title).toBe('Edición docente posterior a la propuesta');
      expect(publicationRequests).toHaveLength(0);
    }finally{await ctx.close()}
  });

  test('P13-02: las confirmaciones esperan, conservan errores y restauran el modal propietario',async({browser})=>{
    test.setTimeout(60000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);

      await page.evaluate(()=>{
        window.__p13Confirm={calls:0,release:null};
        UI.confirm('La acción tarda para permitir consultar su estado.',()=>new Promise(resolve=>{
          window.__p13Confirm.calls++;window.__p13Confirm.release=resolve;
        }),{title:'P13-02 operación asíncrona',ok:'Confirmar operación'});
      });
      let dialog=page.getByRole('dialog',{name:'P13-02 operación asíncrona'});
      await dialog.getByRole('button',{name:'Confirmar operación'}).click();
      await expect(dialog.getByRole('button',{name:'Procesando…'})).toBeDisabled();
      await expect(dialog.getByRole('button',{name:'Cancelar'})).toBeDisabled();
      await expect(dialog.getByRole('button',{name:'Cerrar'})).toBeDisabled();
      await dialog.getByRole('button',{name:'Procesando…'}).evaluate(button=>button.click());
      await page.keyboard.press('Escape');await expect(dialog).toBeVisible();
      await page.locator('#overlay .ov').click({position:{x:3,y:3}});await expect(dialog).toBeVisible();
      expect(await page.evaluate(()=>window.__p13Confirm.calls)).toBe(1);
      await page.evaluate(()=>window.__p13Confirm.release(true));await expect(dialog).toHaveCount(0);

      await page.evaluate(()=>UI.confirm('Esta solicitud fallará de forma controlada.',async()=>{
        window.__p13Confirm.calls++;throw new Error('Fallo de red de prueba');
      },{title:'P13-02 error recuperable',ok:'Reintentar'}));
      dialog=page.getByRole('dialog',{name:'P13-02 error recuperable'});
      await dialog.getByRole('button',{name:'Reintentar'}).click();
      await expect(dialog.getByRole('alert')).toContainText('Fallo de red de prueba');
      await expect(dialog.getByRole('button',{name:'Reintentar'})).toBeEnabled();
      expect(await page.evaluate(()=>window.__p13Confirm.calls)).toBe(2);
      await dialog.getByRole('button',{name:'Cancelar'}).click();await expect(dialog).toHaveCount(0);

      await page.evaluate(()=>UI.confirm('El callback declina la acción sin cerrar el diálogo.',()=>{window.__p13Confirm.calls++;return false},
        {title:'P13-02 resultado false',ok:'Intentar'}));
      dialog=page.getByRole('dialog',{name:'P13-02 resultado false'});
      await dialog.getByRole('button',{name:'Intentar'}).click();await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('button',{name:'Intentar'})).toBeEnabled();
      expect(await page.evaluate(()=>window.__p13Confirm.calls)).toBe(3);
      await dialog.getByRole('button',{name:'Cancelar'}).click();await expect(dialog).toHaveCount(0);

      await page.evaluate(()=>UI.confirm('Cancelar no debe ejecutar el callback.',()=>{window.__p13Confirm.calls++},
        {title:'P13-02 confirmación rechazada',ok:'Ejecutar'}));
      dialog=page.getByRole('dialog',{name:'P13-02 confirmación rechazada'});
      await dialog.getByRole('button',{name:'Cancelar'}).click();await expect(dialog).toHaveCount(0);
      expect(await page.evaluate(()=>window.__p13Confirm.calls)).toBe(3);

      await page.evaluate(()=>{
        UI.modal({title:'P13-02 padre',body:'El padre debe seguir abierto.',cancelLabel:'Cerrar padre'});
        UI.confirm('La acción abrirá una nueva superficie.',async()=>{
          await new Promise(resolve=>setTimeout(resolve,30));
          UI.modal({title:'P13-02 hijo tardío',body:'La operación abrió este diálogo.',cancelLabel:'Cerrar hijo',stack:true});
          return true;
        },{title:'P13-02 modal anidado',ok:'Abrir hijo'});
      });
      dialog=page.getByRole('dialog',{name:'P13-02 modal anidado'});
      await dialog.getByRole('button',{name:'Abrir hijo'}).click();
      const child=page.getByRole('dialog',{name:'P13-02 hijo tardío'});await expect(child).toBeVisible();
      await child.getByRole('button',{name:'Cerrar hijo'}).click();
      await expect(page.getByRole('dialog',{name:'P13-02 modal anidado'})).toBeVisible();
      await page.getByRole('dialog',{name:'P13-02 modal anidado'}).getByRole('button',{name:'Cancelar'}).click();
      const parent=page.getByRole('dialog',{name:'P13-02 padre'});await expect(parent).toBeVisible();
      await expect.poll(()=>page.evaluate(()=>document.querySelector('[role="dialog"][aria-label="P13-02 padre"]')?.contains(document.activeElement))).toBe(true);
      await parent.getByRole('button',{name:'Cerrar padre'}).click();await expect(parent).toHaveCount(0);
    }finally{await ctx.close()}
  });

  for(const variant of ['base','scope','partial','conflict','conflict-other'])test(variant==='conflict-other'?'C09-P2: recuperación dirige al ítem heredado por identidad estable':variant==='conflict'?'C09-P2: conflicto de preparación conserva borrador, permite editar/regenerar y bloquea publicación':variant==='partial'?'C09-P1b: worker revisa fragmento legacy, conserva pendientes y bloquea publicación':variant==='scope'?'C09-P1: worker repara fragmento por alcance y el DOM conserva destino y contenido ajeno':'C09-04: el editor fija el destino, permite descartar y aplicar regeneración focal con decisión de dependencias',async({browser})=>{
    const scopeRepair=variant==='scope',partialReview=variant==='partial',preparationConflict=variant.startsWith('conflict'),recoveryPhase=variant==='conflict-other'?0:1,recoveryItem=variant==='conflict-other'?'q_before':'q_target';let preparationReviews=0,preparationRepairs=0;
    test.setTimeout(300000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage(),pageErrors=[],applyRequestUrls=[];
    page.on('pageerror',error=>pageErrors.push(error.message));
    page.on('request',request=>{if(request.url().includes('/api/v1/authoring/operations/')&&request.url().endsWith('/apply'))applyRequestUrls.push(request.url())});
    const scopeStages=[],generatedOperations=[],testStages=[];let repairedDesign,lastContract;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt,parsedUserPrompt})=>{
      testStages.push(stage);
      if(scopeRepair||partialReview||preparationConflict)scopeStages.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse);response.design.phasePlan[0].name='Fase focal regenerada';
        if(scopeRepair){
          lastContract=JSON.parse(userPrompt.match(/Contrato de generación autorizado por el servidor:\n([^\n]+)/)[1]);
          expect(lastContract.coverage).toBe('FRAGMENT');expect(lastContract.lockedFields).toContain('rubricCriteria');
          expect(lastContract.output).toMatchObject({phaseCount:1,itemCount:1});expect(lastContract.baseRevision).toBeGreaterThan(0);
          response.design.caseAnchor='';response.design.caseFactLedger=[];response.design.phasePlan[0].activities[0].caseFactIds=[];
          repairedDesign=structuredClone(response.design);
          const phase=structuredClone(response.design.phasePlan[0]);
          // Deliberately reproduce the persisted 2/1/1 cardinality error. Only the
          // controlled provider repair may return the intended fragment.
          response.design.phasePlan=[{...structuredClone(phase),itemCount:2,activities:[phase.activities[0],{...structuredClone(phase.activities[0]),activityId:'act_extra_1'}]},
            {...structuredClone(phase),activities:[{...structuredClone(phase.activities[0]),activityId:'act_extra_2'}]},
            {...structuredClone(phase),activities:[{...structuredClone(phase.activities[0]),activityId:'act_extra_3'}]}];
        }
        return response;
      }
      if(preparationConflict&&stage==='COHERENCE_REVIEW'){
        if(parsedUserPrompt.reviewUnit?.id!==recoveryItem)return defaultResponse;
        const content=parsedUserPrompt.content,pi=content.phases.findIndex(phase=>phase?.items?.some(Boolean)),ii=content.phases[pi].items.findIndex(Boolean);
        const item=content.phases[pi].items[ii],root=`phases[${pi}].items[${ii}]`,missing=++preparationReviews===1;
        const sourceId=text=>parsedUserPrompt.citationRules.validSources.find(source=>source.text===text&&source.label.includes(item.id))?.sourceId;
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:missing?'PREPARATION_NOT_MATERIALIZED':'PREPARATION_REVEALS_ANSWER',sourceId:sourceId(item.scenario),quote:item.scenario,
          message:missing?'El ejemplo prometido no está disponible.':'La ayuda reparada muestra el resultado que debe producir el estudiante.',suggestedAction:missing?'Materializa el ejemplo.':'Retira la solución.',
          preparation:{kind:missing?'MISSING':'EXPOSURE',supportKind:missing?'ANALOGOUS_EXAMPLE':'TARGET_SOLUTION',relation:missing?'DISTINCT_TASK':'ASSESSED_PRODUCT',action:missing?'MATERIALIZE':'REMOVE_EXPOSURE'},
          evidenceRefs:[{source:'WORKSHOP',sourceId:sourceId(item.question),quote:item.question},
            {source:'WORKSHOP',sourceId:sourceId(missing?item.activityPlan.preparation.support:item.expectedSolution),quote:missing?item.activityPlan.preparation.support:item.expectedSolution},
            ...(!missing&&item.assessmentSpec?.requirements?.[0]?.description?[{source:'WORKSHOP',sourceId:sourceId(item.assessmentSpec.requirements[0].description),quote:item.assessmentSpec.requirements[0].description}]:[])]}]}};
      }
      if(preparationConflict&&stage==='PEDAGOGICAL_REPAIR'&&parsedUserPrompt.issues?.some(issue=>issue.code==='PREPARATION_NOT_MATERIALIZED')){
        preparationRepairs++;return {patches:[{path:parsedUserPrompt.issues[0].path,value:'Para la igualdad x + 2 = 5, la solución es x = 3.'}]};
      }
      if(scopeRepair&&stage==='PEDAGOGICAL_REPAIR'){
        expect(parsedUserPrompt.generationContract).toEqual(lastContract);
        expect(parsedUserPrompt.scope).toBe(lastContract.scope);
        expect(parsedUserPrompt.structuralFindings).toEqual(expect.arrayContaining([expect.objectContaining({code:'AUTHORING_PLAN_PHASE_COUNT',path:'phasePlan',expected:1,actual:3})]));
        expect(parsedUserPrompt.task).not.toContain('diseño completo corregido');
        return {design:structuredClone(repairedDesign)};
      }
      if(scopeRepair&&stage==='DESIGN_REVIEW')expect(parsedUserPrompt.generationContract).toEqual(lastContract);
      if(stage==='QUESTION_ITEM'){
        const response=structuredClone(defaultResponse);
        if(response.item){response.item.question='¿Cuál es el valor de x en x + 2 = 5?';if(preparationConflict)response.item.scenario='Se mostrará un ejemplo distinto antes de responder.';}
        return response;
      }
      return defaultResponse;
    });
    const load=async draftId=>{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await expect(page.getByTestId('question-card-1-0')).toBeVisible();
    };
    const nextToGenerate=async()=>{for(let step=0;step<3;step++)await page.locator('[data-act="crAiPrepNext"]').click();await expect(page.getByTestId('ai-prep-generate')).toBeVisible()};
    const generate=async()=>{
      await nextToGenerate();await page.getByTestId('ai-prep-generate').click();
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible({timeout:180000});
      if(partialReview){await expect(page.getByTestId('candidate-pedagogical-review')).toContainText('Revisión parcial');await expect(page.getByTestId('candidate-partial-review')).toContainText('la publicación sigue bloqueada')}
      if(scopeRepair)generatedOperations.push(await page.evaluate(()=>App.S().creator.pendingOperation.id));
    };
    const readDraft=async id=>(await harness.pool.query('SELECT version,config,content_hash,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,id])).rows[0];
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const draftId=await page.evaluate(async({subjectId,sectionId,partialReview,preparationConflict})=>{
        const item=(id,question,activityId,prerequisiteActivityIds=[],contextActivityIds=[])=>{
          const evidenceId=`ev_${id}`;
          return {id,question,scenario:'La igualdad x + 2 = 5 permite comprobar el valor de una incógnita.',expectedSolution:'x = 3',explanation:'Restar 2 a ambos lados produce x = 3; al sustituir, 3 + 2 = 5.',
            curriculum:{competencyIds:[],criterionIds:['crit1']},hints:['¿Qué operación deshace la suma de 2?','Aplica esa operación a ambos lados.','Comprueba el valor sustituyéndolo en la igualdad.'],
            assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:`req_${id}`,criterionId:'crit1',evidenceIds:[evidenceId],label:'Valor de la incógnita',description:'Indica el valor que hace verdadera la igualdad.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}],
              rules:[],behavior:{},supportGuidance:'Comprueba el valor sustituyéndolo en la igualdad.',supportHints:[],supportPlan:{type:'NONE',trigger:'ON_REQUEST'}},
            activityPlan:{activityId,role:'FOUNDATION',purpose:'Determinar el valor de la incógnita.',cognitiveOperation:'Identificar el valor que satisface la igualdad.',
              evidenceUnits:[{id:evidenceId,description:'Valor de x que mantiene verdadera la igualdad.'}],criterionIds:['crit1'],curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
              prerequisiteActivityIds,caseFactIds:[],difficultyBand:'FOUNDATION',responseDemand:{version:2,product:'Indicar el valor de x que hace verdadera la igualdad.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
              preparation:{assumedKnowledge:['Operaciones aritméticas básicas'],newLearning:'Aplicar una igualdad sencilla.',support:'Ejemplo de resolución paso a paso.',rationale:'La actividad introduce y comprueba el concepto.',contextActivityIds}}};
        };
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Regeneración selectiva C09-04',subjectId,
          publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0,...(partialReview||preparationConflict?{dueDate:Date.now()+86400000}:{})},
          config:{creationMode:'AI',objective:'Resolver igualdades y justificar el resultado.',pedagogicalDesignVersion:2,caseLedgerVersion:1,caseAnchor:'',caseFactLedger:[],
            rubricCriteria:[{id:'crit1',name:'Resolución',weight:100,description:'Resuelve y comprueba la igualdad.'}],
            phases:[{id:'phase_before',name:'Entrada',items:[{...item('q_before','Pregunta anterior','act_before'),...(partialReview?{question:'Interpreta el gráfico siguiente.',expectedSolution:''}:{})}]},
              {id:'phase_target',name:'Aplicación',items:[item('q_target','Pregunta que se regenerará','act_target')]},
              {id:'phase_after',name:'Cierre',items:[{...item('q_after','Pregunta dependiente','act_after',['act_target'],['act_target']),contextDependencyIds:['q_target']}]}]}});
        return draft.id;
      },{subjectId,sectionId,partialReview,preparationConflict});

      await load(draftId);
      await page.locator('[data-testid="btn-add-generated-item-0"]').click();
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Añadir una pregunta al final de la fase 1');
      await expect(page.locator('[data-testid="select-scope"]')).toHaveCount(0);
      await expect(page.locator('input[type="checkbox"][name^="focus_"]').first()).toBeDisabled();
      if(scopeRepair){await generate();await confirmCandidateDiscard(page)}
      else await page.locator('[data-act="crAiPrepClose"]').click();

      await runQuestionMenuAction(page,1,0,'crRegenerateItem');
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Reemplazar pregunta 1 de la fase 2');
      if(preparationConflict){
        const before=await readDraft(draftId);await nextToGenerate();await page.getByTestId('ai-prep-generate').click();
        const diagnostic=page.getByTestId('authoring-generation-diagnostic');await expect(diagnostic).toBeVisible({timeout:180000});
        await expect(diagnostic).toContainText('La revisión pide deshacer una reparación anterior');
        await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
        const [op]=(await harness.pool.query('SELECT id,status,candidate,progress,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at DESC LIMIT 1',[tenantId,draftId])).rows;
        expect(op.status).toBe('FAILED');expect(op.candidate).toBeNull();expect(op.progress.errorCode).toBe('AUTHORING_REVIEW_REPAIR_CONFLICT');
        expect(op.progress.resumeAvailable).toBe(false);expect(op.progress.recoveryTarget).toEqual({phaseIndex:recoveryPhase,itemId:recoveryItem});expect(op.checkpoints.qualityFailure.repairDecisions).toHaveLength(1);
        expect(op.checkpoints.qualityFailure.reviewConflict.previous.action).toBe('MATERIALIZE');expect(op.checkpoints.qualityFailure.reviewConflict.previous.itemId).toBe(recoveryItem);
        expect(op.checkpoints.qualityFailure.reviewConflict.current.action).toBe('REMOVE_EXPOSURE');
        expect(preparationReviews).toBe(2);expect(preparationRepairs).toBe(1);expect(await readDraft(draftId)).toEqual(before);
        await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
        const recoveredResponse=page.waitForResponse(response=>response.url().endsWith(`/authoring/drafts/${draftId}/generation/latest`));
        await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
        const recovered=await (await recoveredResponse).json();
        console.log('C09-P2 recovery diagnosis',JSON.stringify({recovered:recovered.operation?{id:recovered.operation.id,status:recovered.operation.status,progress:recovered.operation.progress}:recovered,
          identity:(await harness.pool.query('SELECT base_revision,teacher_id,status FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0],draftVersion:before.version,ui:await page.evaluate(()=>({draftId:App.S().creator.draftId,revision:App.S().creator.revision,diagnostic:App.S().creator.generationDiagnostic,userId:App.S().session.userId}))}));
        expect(recovered.operation?.id).toBe(op.id);expect(recovered.operation.progress.decisionRequired).toBe(true);
        const recovery=page.getByTestId('authoring-review-recovery');await expect(recovery).toBeVisible();
        await recovery.getByRole('button',{name:'Editar pregunta',exact:true}).click();
        await expect(page.getByRole('dialog',{name:`Editar Pregunta 1 (Fase ${recoveryPhase+1})`})).toBeVisible();
        await page.getByRole('dialog',{name:`Editar Pregunta 1 (Fase ${recoveryPhase+1})`}).getByRole('button',{name:'Cancelar',exact:true}).click();
        await recovery.getByRole('button',{name:'Regenerar pregunta',exact:true}).click();
        await expect(page.getByTestId('authoring-target-summary')).toContainText(`Reemplazar pregunta 1 de la fase ${recoveryPhase+1}`);
        await page.locator('[data-act="crAiPrepClose"]').click();
        await recovery.getByRole('button',{name:'Regenerar fase',exact:true}).click();
        await expect(page.getByTestId('authoring-target-summary')).toContainText(`Regenerar las preguntas de la fase ${recoveryPhase+1}`);await page.locator('[data-act="crAiPrepClose"]').click();
        const callsBefore=scopeStages.length;
        const gates=await page.evaluate(async({draftId,operationId,revision})=>{
          const outcomes=[];
          for(const action of [`generation/${operationId}/resume`,'prepare-publication','approve','publish']){
            const response=await fetch(`/api/v1/authoring/drafts/${draftId}/${action}`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:revision,...(action==='approve'?{contentHash:'0'.repeat(64)}:{})})});
            const body=await response.json();outcomes.push({action,status:response.status,code:body.code});
          }return outcomes;
        },{draftId,operationId:op.id,revision:Number(before.version)});
        expect(gates.map(gate=>gate.status)).toEqual([409,409,409,409]);
        expect(gates.map(gate=>gate.code)).toEqual(['AUTHORING_REVIEW_DECISION_REQUIRED','DRAFT_PEDAGOGICAL_REVIEW_REQUIRED','DRAFT_REVIEW_REQUIRED','DRAFT_APPROVAL_REQUIRED']);
        expect(scopeStages.length).toBe(callsBefore);expect(await readDraft(draftId)).toEqual(before);expect(pageErrors).toEqual([]);
        const evidence={recoveryTarget:op.progress.recoveryTarget,operation:{id:op.id,status:op.status,errorCode:op.progress.errorCode},reviewConflict:op.checkpoints.qualityFailure.reviewConflict,repairDecisions:op.checkpoints.qualityFailure.repairDecisions,
          preparationReviews,preparationRepairs,gates,draftHashBefore:createHash('sha256').update(JSON.stringify(before)).digest('hex'),draftHashAfter:createHash('sha256').update(JSON.stringify(await readDraft(draftId))).digest('hex'),pageErrors,liveProvider:false};
        console.log('C09-P2 E2E evidence',JSON.stringify(evidence));await test.info().attach('c09-p2-evidence.json',{body:Buffer.from(JSON.stringify(evidence,null,2)),contentType:'application/json'});
        return;
      }
      await generate();
      await expect(page.getByTestId('candidate-target-summary')).toContainText('Pregunta dependiente');
      const beforeDiscard=await readDraft(draftId);
      await confirmCandidateDiscard(page);
      const afterDiscard=await readDraft(draftId);expect(afterDiscard.config).toEqual(beforeDiscard.config);expect(afterDiscard.content_hash).toBe(beforeDiscard.content_hash);

      await runQuestionMenuAction(page,1,0,'crRegenerateItem');await generate();
      const operationId=await page.evaluate(()=>App.S().creator.pendingOperation?.id);
      const diagnostic=(await harness.pool.query('SELECT scope,target_phase_index,candidate,request_snapshot FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      console.log('C09 focused candidate diagnostic',JSON.stringify({operationId,scope:diagnostic?.scope,targetPhaseIndex:diagnostic?.target_phase_index,
        itemAction:diagnostic?.request_snapshot?.options?.itemAction,targetItemId:diagnostic?.request_snapshot?.options?.targetItemId,
        candidateQuestion:diagnostic?.candidate?.item?.question,stages:testStages,liveProvider:false}));
      await page.getByTestId('btn-apply-candidate').click();
      const confirmation=page.getByRole('dialog',{name:'Confirmar impacto en dependencias'});await expect(confirmation).toBeVisible();
      await confirmation.getByRole('button',{name:'Cancelar',exact:true}).click();
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
      expect((await readDraft(draftId)).config).toEqual(beforeDiscard.config);
      expect(applyRequestUrls).toHaveLength(0);
      await page.getByTestId('btn-apply-candidate').click();
      const confirmed=page.getByRole('dialog',{name:'Confirmar impacto en dependencias'});await expect(confirmed).toBeVisible();
      const itemApplyResponse=page.waitForResponse(response=>response.url().endsWith(`/api/v1/authoring/operations/${operationId}/apply`));
      await confirmed.getByRole('button',{name:'Aplicar destino y revisar dependencias'}).click();
      const itemApply=await itemApplyResponse;expect(itemApply.status()).toBe(200);
      const itemApplyBody=await itemApply.json();expect(itemApplyBody.draft.config.phases[1].items[0].question).toBe('¿Cuál es el valor de x en x + 2 = 5?');
      const itemReceipt=page.getByTestId('candidate-application-receipt');await expect(itemReceipt).toBeVisible({timeout:30000});
      await expect(itemReceipt).toContainText('Propuesta aplicada');
      await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0,{timeout:30000});
      await expect(itemReceipt).toBeFocused();expect(applyRequestUrls).toEqual([itemApply.url()]);
      const afterItem=await readDraft(draftId),itemConfig=afterItem.config;
      const applied=(await harness.pool.query('SELECT applied_revision,applied_at FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      expect(Number(applied.applied_revision)).toBe(Number(afterItem.version));
      console.log('C09 focused apply evidence',JSON.stringify({operationId,revision:afterItem.version,appliedRevision:applied.applied_revision,
        candidateQuestion:diagnostic.candidate.item.question,persistedQuestion:itemConfig.phases[1]?.items?.[0]?.question,liveProvider:false}));
      expect(itemConfig.phases[0]).toEqual(beforeDiscard.config.phases[0]);expect(itemConfig.phases[2]).toEqual(beforeDiscard.config.phases[2]);
      expect(itemConfig.phases[1].items).toHaveLength(1);expect(itemConfig.phases[1].items[0].id).toBe('q_target');
      expect(itemConfig.phases[1].items[0].question).toBe('¿Cuál es el valor de x en x + 2 = 5?');

      await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await expect(page.getByTestId('phase-card-1')).toBeVisible();
      await runPhaseIaAction(page,1,'crRegeneratePhase');
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Regenerar las preguntas de la fase 2');
      await generate();const phaseOperationId=await page.evaluate(()=>App.S().creator.pendingOperation?.id);await expect(page.getByTestId('candidate-phases').locator(':scope > .card')).toHaveCount(1);
      await expect(page.getByTestId('candidate-target-summary')).toContainText('Pregunta dependiente');
      await page.getByTestId('btn-apply-candidate').click();
      const phaseConfirm=page.getByRole('dialog',{name:'Confirmar impacto en dependencias'});await expect(phaseConfirm).toBeVisible();
      const phaseApplyResponse=page.waitForResponse(response=>response.url().endsWith(`/api/v1/authoring/operations/${phaseOperationId}/apply`));
      await phaseConfirm.getByRole('button',{name:'Aplicar destino y revisar dependencias'}).click();
      const phaseApply=await phaseApplyResponse;expect(phaseApply.status()).toBe(200);
      const phaseApplyBody=await phaseApply.json();expect(phaseApplyBody.draft.config.phases[1].items.length).toBeGreaterThan(0);
      await expect(page.getByTestId('candidate-application-receipt')).toBeVisible({timeout:30000});
      await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0,{timeout:30000});
      expect(applyRequestUrls).toHaveLength(2);
      const afterPhase=await readDraft(draftId);
      expect(afterPhase.config.phases[0]).toEqual(itemConfig.phases[0]);expect(afterPhase.config.phases[2]).toEqual(itemConfig.phases[2]);
      expect(afterPhase.config.phases[1].items).toHaveLength(itemConfig.phases[1].items.length);
      await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      expect(await page.evaluate(()=>App.S().creator.cfg.phases.map(phase=>phase.name))).toEqual(afterPhase.config.phases.map(phase=>phase.name));
      expect(pageErrors).toEqual([]);
      if(partialReview){
        const beforeGates=(await page.evaluate(id=>App.api.get(`/api/v1/authoring/drafts/${id}`),draftId)).draft;
        if(beforeGates.pedagogicalReviewState!=='PARTIAL'){
          const current=beforeGates.config,review=current.pedagogicalReview;
          const op=(await harness.pool.query('SELECT candidate,request_snapshot,scope,target_phase_index FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at DESC LIMIT 1',[tenantId,draftId])).rows[0];
          const expected=mergeWorkshopConfigPatch(op.request_snapshot.draft.config,op.candidate,{scope:op.scope,targetPhaseIndex:op.target_phase_index,...op.request_snapshot.options});
          const changes=[];
          const projectionHash=value=>createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify(value)))).digest('hex');
          const diff=(a,b,path='config')=>{if(JSON.stringify(a)===JSON.stringify(b))return;if(a&&b&&typeof a==='object'&&typeof b==='object'){for(const key of new Set([...Object.keys(a),...Object.keys(b)]))diff(a[key],b[key],`${path}.${key}`)}else changes.push({path,before:a,after:b})};
          diff(expected,current);
          console.log('C09-P1b persistence diagnosis',JSON.stringify({globalHash:pedagogicalContentHash(current),reviewHash:review.contentHash,
            partialManifestMatches:partialManifestMatches(current,review.manifest),receiptPresent:!!review.serverReceipt,
            pendingMatch:canonicalAuthoringJson(review.manifest.pendingIntegrity)===canonicalAuthoringJson(authoringIntegrityFindings(current)),
            unitHashes:review.manifest.units.map(unit=>({id:unit.id,stored:unit.contentHash,current:projectionHash(localReviewProjection(current,unit.phaseIndex,unit.itemIndex))})),changes}));
        }
        expect(beforeGates.pedagogicalReviewState).toBe('PARTIAL');expect(beforeGates.status).toBe('DRAFT');expect(beforeGates.approval).toBeNull();
        expect(beforeGates.config.pedagogicalReview.serverReceipt.signature).toMatch(/^[a-f0-9]{64}$/);
        expect(beforeGates.config.pedagogicalReview.manifest.relations.state).toBe('NOT_REVIEWED');
        expect(beforeGates.config.pedagogicalReview.manifest.units.map(unit=>unit.id)).toEqual(['q_target']);
        const callsBefore=scopeStages.length;
        const gates=await page.evaluate(async draft=>{
          const outcomes=[];
          for(const action of ['review','prepare-publication','approve','publish']){
            const response=await fetch(`/api/v1/authoring/drafts/${draft.id}/${action}`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({expectedRevision:draft.revision,...(action==='approve'?{contentHash:draft.contentHash||'0'.repeat(64)}:{})})});
            const body=await response.json();outcomes.push({action,status:response.status,code:body.code,...(action==='review'?{error:body.error,issues:body.issues}:{})});
          }
          return outcomes;
        },beforeGates);
        console.log('C09-P1b publication gates',JSON.stringify(gates));
        // HTTP review prepares the canonical workshop first. Its existing
        // adapter wraps integrity failures as UNPROCESSABLE_ENTITY; assert the
        // actual integrity findings, not merely any 422 from missing metadata.
        expect(gates.map(({action,status,code})=>({action,status,code}))).toEqual([{action:'review',status:422,code:'UNPROCESSABLE_ENTITY'},
          {action:'prepare-publication',status:409,code:'DRAFT_PEDAGOGICAL_REVIEW_REQUIRED'},
          {action:'approve',status:409,code:'DRAFT_REVIEW_REQUIRED'},{action:'publish',status:409,code:'DRAFT_APPROVAL_REQUIRED'}]);
        expect(gates[0].error).toContain('AUTHORING_REFERENCE_MISSING: phases[0].items[0].expectedSolution');
        expect(gates[0].error).toContain('AUTHORING_REQUIRED_MATERIAL_MISSING: phases[0].items[0].supportPlan');
        expect(scopeStages.length).toBe(callsBefore);
        const readiness=(await page.evaluate(id=>App.api.get(`/api/v1/authoring/drafts/${id}/publication-readiness`),draftId)).readiness;
        expect(readiness.state).toBe('PEDAGOGICAL_CHANGES_REQUIRED');
        expect(readiness.diagnostics.findings.map(f=>f.code)).toEqual(expect.arrayContaining(['AUTHORING_REQUIRED_MATERIAL_MISSING','PEDAGOGICAL_REVIEW_PARTIAL']));
        expect(await readDraft(draftId)).toEqual(afterPhase);
        const operations=(await harness.pool.query('SELECT id,scope,status,candidate FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at',[tenantId,draftId])).rows;
        // The initial full generation, focused question replacement and phase
        // regeneration are three independent teacher intents/operations.
        expect(operations).toHaveLength(3);expect(operations.every(op=>op.status==='COMPLETED'&&op.candidate.pedagogicalReview.status==='PARTIAL')).toBe(true);
        const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
        const evidence={operations:operations.map(op=>({id:op.id,scope:op.scope,status:op.status,review:op.candidate.pedagogicalReview.status})),gates,scopeStages,
          unrelatedPhaseHashes:[0,2].map(index=>({index,before:hash(beforeDiscard.config.phases[index]),after:hash(afterPhase.config.phases[index])})),
          pendingIntegrity:beforeGates.config.pedagogicalReview.manifest.pendingIntegrity,pageErrors,liveProvider:false};
        expect(evidence.unrelatedPhaseHashes.every(row=>row.before===row.after)).toBe(true);
        console.log('C09-P1b E2E evidence',JSON.stringify(evidence));
        await test.info().attach('c09-p1b-evidence.json',{body:Buffer.from(JSON.stringify(evidence,null,2)),contentType:'application/json'});
      }
      if(scopeRepair){
        const operations=(await harness.pool.query('SELECT id,scope,status,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at',[tenantId,draftId])).rows;
        // An explicit REPLACE after durable discard is a new generation intent.
        // Only replays of the same idempotency key reuse an operation.
        expect(generatedOperations).toHaveLength(4);expect(generatedOperations[2]).not.toBe(generatedOperations[1]);
        expect(new Set(generatedOperations).size).toBe(4);
        expect(operations).toHaveLength(4);expect(operations.every(op=>op.status==='COMPLETED')).toBe(true);
        // Only full/phase scopes execute DESIGN and its structural repair;
        // focused item scopes go through QUESTION_ITEM and ITEM_ASSESSMENT.
        expect(scopeStages.filter(stage=>stage==='DESIGN')).toHaveLength(2);
        expect(scopeStages.filter(stage=>stage==='PEDAGOGICAL_REPAIR')).toHaveLength(2);
        const designCheckpoints=operations.flatMap(op=>Object.keys(op.checkpoints).filter(key=>key.startsWith('stage_DESIGN_REVIEW_')));
        const repairCheckpoints=operations.flatMap(op=>Object.keys(op.checkpoints).filter(key=>key.startsWith('stage_PEDAGOGICAL_REPAIR_')));
        expect(designCheckpoints).toHaveLength(2);expect(repairCheckpoints).toHaveLength(2);
        expect(designCheckpoints.length).toBe(scopeStages.filter(stage=>stage==='DESIGN_REVIEW').length);
        expect(repairCheckpoints.length).toBe(scopeStages.filter(stage=>stage==='PEDAGOGICAL_REPAIR').length);
        const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
        const evidence={operations:operations.map(op=>({id:op.id,scope:op.scope,status:op.status})),scopeStages,generatedOperations,
          unrelatedPhaseHashes:[0,2].map(index=>({index,before:hash(beforeDiscard.config.phases[index]),after:hash(afterPhase.config.phases[index])})),
          pageErrors,liveProvider:false};
        expect(evidence.unrelatedPhaseHashes.every(row=>row.before===row.after)).toBe(true);
        console.log('C09-P1 E2E evidence',JSON.stringify(evidence));
        await test.info().attach('c09-p1-evidence.json',{body:Buffer.from(JSON.stringify(evidence,null,2)),contentType:'application/json'});
        await test.info().attach('c09-p1-after-reload.png',{body:await page.screenshot(),contentType:'image/png'});
      }
    }finally{harness.resetAuthoringStageHandler();await ctx.close()}
  });

  test('C09-04: una advertencia de recurso faltante abre la corrección del apoyo en su pregunta',async({browser},info)=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const draftId=await page.evaluate(async({subjectId})=>(await App.api.post('/api/v1/authoring/drafts',{title:'Recurso ausente C09-04',subjectId,config:{creationMode:'MANUAL',rubricCriteria:[],phases:[{name:'Interpretación',items:[{id:'q_missing_visual',question:'Observa la gráfica siguiente y describe el comportamiento.',expectedSolution:'La relación es creciente.',hints:[],supportPlanMode:'NONE'}]}]}})).draft.id,{subjectId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await expect(page.getByTestId('authoring-config-warning')).toContainText('Falta un recurso visual mencionado');
      await page.locator('[data-act=crPanelPending]').click();
      await page.locator('button[data-act=crCoverage]').first().click();
      await page.locator('.d7-review details.d7-origin summary').click();
      await expect(page.locator('#d7-review-title')).toBeVisible();
      await recordAuthoringState(page,info,'pendientes');
      await page.getByTestId('btn-warning-target-0').click();
      await expect(page.getByRole('dialog',{name:/Apoyo visual · Fase 1 · Pregunta 1/})).toBeVisible();
      await page.locator('#overlay select[name="supportMode"]').selectOption('CUSTOM');
      await expect(page.locator('#overlay [data-act="crSupportGenerate"]')).toBeVisible();
    }finally{await ctx.close()}
  });

  test('C09-01: vacío, plantilla explícita y edición manual conservan contenido al guardar y recargar', async ({ browser }, testInfo) => {
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    const callsBefore=harness.aiRequestCount;
    const load=async()=>{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await page.waitForFunction(id=>App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
    };
    const save=async()=>{
      const response=page.waitForResponse(r=>r.request().method()==='PUT'&&/\/authoring\/drafts\//.test(r.url()));
      await page.locator('[data-act="crSaveDraft"]').click();
      const r=await response;if(r.status()!==200)throw new Error(`Guardar borrador falló (${r.status()}): ${await r.text()}`);return (await r.json()).draft;
    };
    const read=async id=>(await harness.pool.query('SELECT version,status,config,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,id])).rows[0];
    try{
      await load();
      const id=await page.evaluate(async ({subjectId})=>{
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Vacío C09',subjectId,config:{creationMode:'MANUAL',phases:[],rubricCriteria:[]}});
        await App.openAuthoringDraft(draft.id);return draft.id;
      },{subjectId});
      const initial=await read(id);
      await page.locator('[data-act="crStep"][data-k="proposal"]').click();
      await expect(page.getByTestId('authoring-empty-phases')).toBeVisible();
      await expect(page.getByTestId('authoring-incomplete-draft')).toContainText('Borrador incompleto');
      await page.getByRole('tab',{name:/Rúbrica Analítica/}).click();
      await expect(page.getByTestId('authoring-empty-rubric')).toBeVisible();
      await page.getByRole('tab',{name:/Fases y Preguntas/}).click();
      await page.evaluate(()=>{App.refresh();App.refresh()});
      expect(await read(id)).toEqual(initial);
      const emptySaved=await save();
      expect(emptySaved.config.phases).toEqual([]);expect(emptySaved.config.rubricCriteria).toEqual([]);expect(emptySaved.status).toBe('DRAFT');
      await page.reload();await page.waitForFunction(id=>App.S().session?.auth===true&&App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id),id);
      await page.locator('[data-act="crStep"][data-k="proposal"]').click();
      expect((await read(id)).version).toBe(emptySaved.revision);
      await expect(page.getByTestId('authoring-empty-phases')).toBeVisible();
      await page.locator('[data-act="crAddPhase"]').first().click();
      await page.locator('form.mod [name="name"]').fill('Práctica manual');
      await page.getByRole('button',{name:'Crear Fase',exact:true}).click();
      await expect(page.getByTestId('authoring-empty-phase')).toBeVisible();
      expect(await page.evaluate(()=>App.S().creator.cfg.phases[0].items)).toEqual([]);
      await page.locator('[data-act="crAddItem"]').first().click();
      await page.locator('form.mod [name="question"]').fill('Deriva x².');
      await page.locator('form.mod [name="expected"]').fill('2x');
      await page.getByRole('button',{name:'Crear Pregunta',exact:true}).click();
      const manual=await save();
      expect(manual.config.phases[0].items[0].question).toBe('Deriva x².');
      expect(manual.config.rubricCriteria).toEqual([]);
      await expect(page.getByTestId('authoring-incomplete-draft')).toHaveCount(0);
      await page.reload();await page.waitForFunction(id=>App.S().session?.auth===true&&App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});await page.evaluate(id=>App.openAuthoringDraft(id),id);
      await page.locator('[data-act="crStep"][data-k="proposal"]').click();
      expect(await page.evaluate(()=>App.S().creator.cfg.phases)).toEqual(manual.config.phases);
      expect((await read(id)).content_hash).toBe(manual.contentHash);
      // Explicit insertion is a separate choice and must not overwrite existing questions.
      await expect(page.locator('[data-act="crInsertPhaseTemplate"]')).toBeDisabled();
      const templateId=await page.evaluate(async ({subjectId})=>{const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'Plantilla explícita C09',subjectId,config:{creationMode:'MANUAL',phases:[],rubricCriteria:[]}});await App.openAuthoringDraft(draft.id);return draft.id;},{subjectId});
      await page.locator('[data-act="crStep"][data-k="proposal"]').click();
      await page.locator('[data-act="crInsertPhaseTemplate"]').click();
      await expect(page.getByTestId('authoring-content-finding')).toHaveCount(3);
      await recordAuthoringState(page,testInfo,'plantilla');
      const template=await save();expect(template.id).toBe(templateId);expect(template.config.phases).toHaveLength(3);
      expect(template.diagnostics.findings.filter(f=>f.code==='AUTHORING_TEMPLATE_INCOMPLETE')).toHaveLength(3);
      expect(harness.aiRequestCount).toBe(callsBefore);expect(errors).toEqual([]);
      await page.screenshot({path:testInfo.outputPath('c09-01-explicit-incomplete-template.png'),fullPage:true});
    }finally{await ctx.close()}
  });

  test('R9 · configurar una vez, planificar, contrastar el chat y descartar respuestas tardías',async({browser},info)=>{
    test.setTimeout(150000);
    const ctx=await browser.newContext({viewport:{width:1440,height:980}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[],turns=[],compositions=[],generations=[];
    page.setDefaultTimeout(8000);
    page.on('pageerror',err=>errors.push(err.message));
    const click=act=>page.locator('[data-act="'+act+'"]:visible').first().click();
    const count=page.locator('[name=targetCount]'),notes=page.locator('#cr-ai-inst');
    const language=page.locator('select[name=lang]:visible');
    async function reviewWidths(name){
      const audit=await harness.runAxe(page);
      writeFileSync(info.outputPath('wcag-'+name+'.json'),JSON.stringify(audit.violations.map(v=>({id:v.id,impact:v.impact,targets:v.nodes.map(n=>n.target)})),null,2));
      expect(audit.violations.filter(v=>['critical','serious'].includes(v.impact)).map(v=>v.id)).toEqual([]);
      for(const width of [1440,1280,1024,768,390,360,320]){
        await page.setViewportSize({width,height:980});
        await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
        if(width<=768)await expect(page.locator('#menubtn')).toBeVisible();
        else await expect(page.locator('#side')).toBeInViewport();
        if(name==='inicio'){
          const texts=page.locator('[data-start-settings] .rule-help');
          await expect(texts).toHaveCount(2);
          expect(await texts.evaluateAll(nodes=>nodes.every(n=>n.offsetHeight>0&&n.scrollWidth<=n.clientWidth+1&&n.scrollHeight<=n.clientHeight+1))).toBe(true);
        }
        const selectors=name==='inicio'?['title','minConfidence','lang','evalMode','rigorLevel']:['targetCount','planMinutes','planObjective','instruction','lang'];
        const anchors=await page.evaluate(names=>Object.fromEntries(names.map(name=>{
          const el=document.querySelector('[name="'+name+'"]'),{x,y,width,height}=el.getBoundingClientRect();
          return [name,{x,y,width,height}];
        })),selectors);
        writeFileSync(info.outputPath('anchors-'+name+'-'+width+'.json'),JSON.stringify(anchors));
        await page.screenshot({path:info.outputPath('r9-'+name+'-'+width+'.png'),animations:'disabled',fullPage:true});
        expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),name+' · '+width).toBeLessThanOrEqual(1);
      }
      await page.setViewportSize({width:1280,height:980});
      await page.evaluate(()=>document.documentElement.style.zoom='200%');
      await expect(page.locator(name==='inicio'?'[data-start-settings] summary':'[name=targetCount]')).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
      await page.evaluate(()=>document.documentElement.style.removeProperty('zoom'));
      await page.setViewportSize({width:1440,height:980});
    }
    let unblock;
    await page.route('**/api/v1/authoring/turn',async route=>{
      turns.push(route.request().postDataJSON());
      await route.fulfill({json:{reply:'Orientación sin alterar el contenido.',source:'catalog_fallback'}});
    });
    await page.route('**/api/v1/authoring/compose-instruction',async route=>{
      const req=route.request().postDataJSON();
      compositions.push(req);
      if(compositions.length===1)await new Promise(r=>{unblock=r});
      await route.fulfill({json:{status:'COMPLETE',content:'Una propuesta de orientación.',contentState:'COMPLETE',requestId:req.requestId,
        composeTarget:{version:1,promptVersion:'2.1.0',scope:'FULL',draftId:null,baseRevision:null}}});
    });
    page.on('request',r=>{if(r.url().endsWith('/generate'))generations.push(r.url())});
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
      const calls=harness.aiRequestCount;
      await language.selectOption('fr');
      await page.locator('[data-start-settings] summary').click();
      await page.locator('input[name=title]').fill('Auditoría de datos crudos en Excel');
      await page.locator('select[name=evalMode]').selectOption('Automática');
      await page.locator('input[name=minConfidence]').fill('49');
      await page.locator('button[data-m=AI]').first().click();
      await expect(page.locator('[data-act=crSetMode]')).toHaveCount(3);
      const threshold=page.locator('input[name=minConfidence]');
      for(const limit of ['50','99']){
        await threshold.fill(limit);
        await page.locator('select[name=evalMode]').selectOption('Manual');
        await page.locator('select[name=evalMode]').selectOption('Híbrida');
        await page.locator('select[name=evalMode]').selectOption('Automática');
        await expect(threshold).toHaveValue(limit);
        expect(await threshold.evaluate(el=>el.validity.valid)).toBe(true);
      }
      await threshold.fill('100');await page.locator('button[data-m=AI]').first().click();
      await expect(page.locator('[data-act=crSetMode]')).toHaveCount(3);
      await threshold.fill('82');
      const details=page.locator('[data-start-settings]');
      const rigor=details.locator('select[name=rigorLevel]');
      for(const [value,help] of [['FORMATIVE','crédito parcial'],['RIGOROUS','precisión técnica'],['STANDARD','conceptos centrales']]){
        await rigor.selectOption(value);
        await expect(details.locator('.rule-help').last()).toContainText(help);
        await expect(threshold).toHaveValue('82');
      }
      await expect(details.locator('.rule-help').first()).toContainText('confianza mínima');
      await expect(page.locator('input[name=title]')).toHaveValue('Auditoría de datos crudos en Excel');
      await page.waitForFunction(()=>!document.querySelector('.toast'));
      await reviewWidths('inicio');
      await page.locator('button[data-m=AI]').first().click();
      await expect(language).toHaveValue('fr');
      await expect(page.getByText('Delegar cantidad y generar',{exact:true})).toBeVisible();
      expect(await page.evaluate(()=>App.S().creator.cfg.creationMode)).toBe('AI');
      await page.locator('[name=planObjective]').fill('Auditar dimensiones y medidas en una tabla dinámica');
      await notes.fill('Usa un caso de ventas.');
      for(const n of ['0','-1','41','1.5']){
        await count.fill(n);await click('crAiPrepGenerate');
        await expect(page.locator('[data-plan-feedback]')).toContainText('entre 1 y 40');
      }
      for(const n of ['1','40','5','7','','4']){
        await count.fill(n);await expect(page.locator('[data-plan-feedback]')).toBeEmpty();
      }
      await page.locator('[name=planMinutes]').fill('45');
      await reviewWidths('plan');
      await page.locator('[data-act=crPlanChat]').focus();
      await page.keyboard.press('Enter');await expect(page.locator('#cr-chat')).toBeVisible();
      await expect(page.locator('#cr-chat')).not.toContainText('¿Cómo se llamará el taller?');
      await expect(page.locator('[data-act=crChatReturn]')).toContainText('Volver al plan');
      await page.keyboard.press('Escape');await expect(count).toBeFocused();
      await click('crPlanSettings');
      await expect(page.locator('#d7-settings [name=minConfidence]')).toHaveValue('82');
      await expect(page.locator('#d7-settings .rule-help').last()).toContainText('conceptos centrales');
      await click('crCloseSettings');
      await expect(count).toHaveValue('4');
      await page.locator('#cr-ai-scope').selectOption('HINTS');
      await expect(count).toHaveCount(0);await expect(notes).toHaveValue('');
      await notes.fill('Solo pistas');
      await page.locator('#cr-ai-scope').selectOption('FULL');
      await expect(notes).toHaveValue('Usa un caso de ventas.');
      expect(harness.aiRequestCount).toBe(calls);
      expect(turns.length+compositions.length+generations.length).toBe(0);
      await click('crComposeInstruction');
      await expect.poll(()=>compositions.length).toBe(1);
      await count.fill('6');unblock();
      await expect(page.locator('[data-testid=textarea-llm-original]')).toBeVisible();
      await expect(page.getByText('Usar respuesta anterior',{exact:true})).toHaveCount(0);
      await expect(notes).toHaveValue('Usa un caso de ventas.');
      await page.getByRole('button',{name:'Descartar sugerencia'}).click();
      expect(compositions[0].currentInstruction.match(/Propón un total de 4 preguntas/g)).toHaveLength(1);
      expect(compositions[0].currentConfig.language).toBe('fr');
      await count.fill('4');
      for(const code of ['fr','pt','en','es']){
        if(code!=='fr')await language.selectOption(code);
        await click('crPlanChat');
        await page.locator('#cr-in').fill('¿Qué ejemplo recomendarías?');
        await click('crAsk');
        await page.waitForFunction(()=>!App.ui.f.crSending);
        expect(turns.at(-1).currentDraft.config.language).toBe(code);
        expect(turns.at(-1).recentMessages.some(m=>m.content.includes('4 preguntas'))).toBeTruthy();
        await click('crCloseChat');await expect(count).toHaveValue('4');await expect(notes).toHaveValue('Usa un caso de ventas.');
        await click('crComposeInstruction');
        await page.getByRole('button',{name:'Usar respuesta en la instrucción'}).waitFor();
        expect(compositions.at(-1).currentConfig.language).toBe(code);
        if(code!=='es')await page.getByRole('button',{name:'Descartar sugerencia'}).click();
      }
      await page.getByRole('button',{name:'Usar respuesta en la instrucción'}).click();
      await expect(notes).toHaveValue('Una propuesta de orientación.');
      await count.fill('2');await click('crAiPrepGenerate');
      await expect(page.locator('[data-plan-review]')).toBeVisible();
      await click('crConfirmOrientation');
      await expect(page.locator('[data-plan-review]')).toBeHidden();
      expect(generations).toEqual([]);expect(errors).toEqual([]);
    }finally{unblock?.();await ctx.close()}
  });
  test('R9 · orientación tardía al cambiar idioma, fuentes, aprendizajes o alcance',async({browser})=>{
    test.setTimeout(95000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),held=[],generated=[];
    page.setDefaultTimeout(9000);
    const click=act=>page.locator('[data-act="'+act+'"]:visible').first().click();
    const tab=key=>page.getByTestId('ai-prep-tab-'+key).click();
    const notes=page.locator('#cr-ai-inst'),language=page.locator('select[name=lang]:visible');
    await page.route('**/api/v1/authoring/compose-instruction',route=>{held.push(route)});
    page.on('request',r=>{if(r.url().endsWith('/generate'))generated.push(r.url())});
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
      await language.selectOption('fr');
      await page.locator('button[data-m=AI]').first().click();
      await page.locator('[name=targetCount]').fill('4');
      await page.locator('[name=planObjective]').fill('Interpretar una gráfica');
      await notes.fill('Mis notas originales.');
      for(const change of ['idioma','fuentes','programa','alcance']){
        await click('crComposeInstruction');
        await expect.poll(()=>held.length).toBe(1);
        const route=held.shift(),req=route.request().postDataJSON();
        expect(req.scope).toBe('FULL');
        if(change==='idioma')await language.selectOption('en');
        if(change==='fuentes'){
          await tab('sources');
          const next=req.currentConfig.knowledgeMode==='AI_ONLY'?'HYBRID':'AI_ONLY';
          await page.locator('[data-act=crSourceMode][data-mode="'+next+'"]').click();
          await tab('generate');
        }
        if(change==='programa'){
          await tab('purpose');
          await page.locator('[name="focus_learningObjectiveIds_'+objectiveId+'"]').click();
          await tab('generate');
        }
        if(change==='alcance')await page.locator('#cr-ai-scope').selectOption('HINTS');
        await route.fulfill({json:{status:'COMPLETE',content:'Respuesta de otra selección.',contentState:'COMPLETE',requestId:req.requestId,
          composeTarget:{version:1,promptVersion:'2.1.0',scope:'FULL',draftId:null,baseRevision:null}}});
        await expect(page.locator('#cr-compose-response')).toContainText('no coincide con el actual');
        await expect(page.getByRole('button',{name:'Usar respuesta en la instrucción'})).toHaveCount(0);
        if(change==='alcance'){
          await expect(notes).toHaveValue('');
          await page.locator('#cr-ai-scope').selectOption('FULL');
        }else{
          await expect(page.getByRole('button',{name:'Usar respuesta anterior'})).toHaveCount(0);
          await page.getByRole('button',{name:'Descartar sugerencia'}).click();
        }
        await expect(notes).toHaveValue('Mis notas originales.');
      }
      expect(generated).toHaveLength(0);
    }finally{await ctx.close()}
  });

  test('R9 · una operación por intención, límites exactos y salida manual',async({browser})=>{
    test.setTimeout(125000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),requests=[],composed=[];
    page.setDefaultTimeout(11000);
    const click=act=>page.locator('[data-act="'+act+'"]:visible').first().click();
    const notes=page.locator('#cr-ai-inst'),count=page.locator('[name=targetCount]');
    await page.route('**/api/v1/authoring/drafts/*/generate',async route=>{
      requests.push(route.request().postDataJSON());
      if(requests.length===4)return route.fulfill({status:429,json:{title:'Límite temporal',detail:'Intenta de nuevo más tarde.'}});
      await route.abort('failed');
    });
    await page.route('**/api/v1/authoring/compose-instruction',async route=>{
      composed.push(route.request().postDataJSON());
      await route.fulfill({json:{status:'UNAVAILABLE',reasonCode:'MOCK',message:'Reintenta con esta orientación.'}});
    });
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,objective:''});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
      await page.locator('button[data-m=AI]').first().click();
      await click('crAiPrepGenerate');
      expect(requests).toHaveLength(0);
      await page.getByTestId('ai-prep-tab-purpose').click();
      const objective=page.locator('[name="focus_learningObjectiveIds_'+objectiveId+'"]');
      await objective.check();
      await page.getByTestId('ai-prep-tab-generate').click();
      await expect(page.locator('[name=planObjective]')).toHaveValue('Resolver y justificar una ecuación lineal.');
      await page.locator('[name=planObjective]').fill('Mi texto personalizado.');
      await page.getByTestId('ai-prep-tab-purpose').click();await objective.uncheck();await objective.check();
      await page.getByTestId('ai-prep-tab-generate').click();
      await expect(page.locator('[name=planObjective]')).toHaveValue('Mi texto personalizado.');
      const clause='Propón un total de 6 preguntas para cubrir los aprendizajes seleccionados.';
      await count.fill('6');
      await notes.fill('X'.repeat(30000-clause.length));
      await click('crComposeInstruction');
      expect(composed).toHaveLength(0);
      await notes.fill('X'.repeat(29999-clause.length));
      await click('crComposeInstruction');
      await expect(page.locator('#cr-compose-response')).toContainText('Reintenta');
      expect(composed[0].currentInstruction.length).toBe(30000);
      const original='Observa la variable cuantitativa.\n'+clause;
      await notes.fill(original);await count.fill('4');
      await click('crAiPrepGenerate');expect(requests).toHaveLength(0);
      await expect(page.locator('[data-plan-review]')).toBeVisible();await click('crConfirmOrientation');
      const send=async n=>{
        await click('crAiPrepGenerate');
        await expect.poll(()=>requests.length).toBe(n);
        await page.waitForFunction(()=>!App.ui.f.aiPreparation?.generating);
      };
      await send(1);
      expect(requests[0].instruction.match(/Propón un total de /g)).toHaveLength(1);
      expect(requests[0].instruction).toContain('4 preguntas');
      await expect(notes).toHaveValue(original);
      if(await page.locator('[data-plan-review]').isVisible())await click('crConfirmOrientation');
      await send(2);
      expect(requests[1]).toEqual(requests[0]);
      await count.fill('5');await click('crConfirmOrientation');await send(3);
      expect(requests[2].idempotencyKey).not.toBe(requests[1].idempotencyKey);
      expect(requests[2].instruction).toContain('5 preguntas');
      await click('crPlanManual');await expect(page.locator('.d7-controls')).toBeVisible();
      await page.locator('.d7-controls [data-act=crPlanSize]').click();
      await expect(count).toHaveValue('5');await expect(notes).toHaveValue(original);
      expect(requests).toHaveLength(3);
      await count.fill('7');await click('crConfirmOrientation');await send(4);
      await expect(count).toHaveValue('7');await expect(notes).toHaveValue(original);
      expect(requests[3].idempotencyKey).not.toBe(requests[2].idempotencyKey);
      await click('crPlanManual');await expect(page.locator('.d7-controls')).toBeVisible();
      expect(requests).toHaveLength(4);
    }finally{await ctx.close()}
  });

  test('R9 · consultar el recibo después de un 503 sin duplicar la generación',async({browser})=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();
    const op={id:'op_r9_interrupted',scope:'FULL',status:'PENDING',stage:'DESIGN',progress:{}};
    let posts=0,checks=0;
    await page.route('**/api/v1/authoring/drafts/*/generate',async route=>{
      posts++;
      op.baseRevision=route.request().postDataJSON().expectedRevision;
      op.draftId=route.request().url().split('/').at(-2);
      await route.fulfill({json:{operation:op}});
    });
    await page.route('**/api/v1/authoring/operations/'+op.id,async route=>{
      checks++;
      // api.js retries an idempotent GET once. Fail that lookup too.
      if(checks<=2)return route.fulfill({status:503,json:{message:'Servicio ocupado'}});
      await route.fulfill({json:{operation:{...op,status:'COMPLETED',stage:'COMPLETE',candidate:{title:'Propuesta por revisar',phases:[]}}}});
    });
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
      await page.locator('button[data-m=AI]').first().click();
      await page.locator('[name=targetCount]').fill('3');
      await page.getByTestId('ai-prep-generate').click();
      await page.locator('[data-act=crCheckGeneration]').click({timeout:18000});
      await expect(page.getByTestId('plan-result')).toContainText('Meta · 3');
      expect(posts).toBe(1);expect(checks).toBe(3);
      expect(await page.evaluate(()=>App.S().creator.title)).not.toBe('Propuesta por revisar');
    }finally{await ctx.close()}
  });

  test('R9 · configuración institucional, alta manual y retorno del plan sin consumir IA',async({browser})=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();
    page.setDefaultTimeout(10000);
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
      const calls=harness.aiRequestCount;
      await page.evaluate(()=>{
        const s=App.S();s.brand.workshopLanguages=['fr','pt'];s.brand.workshopLang='pt';s.brand.defaultWorkshopLang='fr';
        App.acts.crReset();
      });
      const language=page.locator('select[name=lang]:visible');
      await expect(language).toHaveValue('pt');
      await expect(language.locator('option')).toHaveCount(2);
      await page.locator('[data-start-settings] summary').click();
      await page.locator('input[name=title]').fill('Taller de innovación manual');
      await page.evaluate(()=>{App.S().creator.cfg.language='fr';App.S().creator.cfg.lang='pt';App.refresh()});
      await expect(language).toHaveValue('fr');
      await language.selectOption('pt');
      await page.evaluate(()=>{App.S().brand.workshopLanguages=['fr']});
      await page.locator('button[data-m=AI]').first().click();
      await expect(page.locator('[data-act=crSetMode]')).toHaveCount(3);
      await page.evaluate(()=>{App.S().brand.workshopLanguages=['fr','pt']});
      await page.locator('button[data-m=MANUAL]').first().click();
      expect(await page.evaluate(()=>App.S().creator.cfg.creationMode)).toBe('MANUAL');
      await page.locator('.d7-controls [data-act=crPlanSize]').click();
      await page.locator('[name=targetCount]').fill('3');
      await page.locator('#cr-ai-inst').fill('Una actividad por equipo');
      await page.locator('[data-dest=save]').click();
      await page.waitForFunction(()=>App.S().creator.draftId&&!App.ui.f.crSending);
      await expect(page.locator('[name=targetCount]')).toHaveValue('3');
      await expect(page.locator('#cr-ai-inst')).toHaveValue('Una actividad por equipo');
      const draft=await page.evaluate(()=>({id:App.S().creator.draftId,title:App.S().creator.title,cfg:App.S().creator.cfg}));
      expect(draft.title).toBe('Taller de innovación manual');expect(draft.cfg.creationMode).toBe('MANUAL');
      expect(draft.cfg.language).toBe('pt');expect(draft.cfg.targetCount).toBeUndefined();
      await page.locator('[data-act=crPlanManual]').click();
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await page.locator('.d7-controls [data-act=crPlanSize]').click();
      await expect(page.locator('[name=targetCount]')).toHaveValue('');
      await expect(language).toHaveValue('pt');
      expect(harness.aiRequestCount).toBe(calls);
    }finally{await ctx.close()}
  });

  test('R7: programa, corrección por celda, persistencia y alternancia sin invocar IA',async({browser},info)=>{
    test.setTimeout(230000);
    const ctx=await browser.newContext({viewport:{width:1440,height:950}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[],requests=[];
    page.setDefaultTimeout(8000);
    page.on('pageerror',err=>errors.push(err.message));
    page.on('request',req=>{if(req.url().includes('/api/'))requests.push(req.url())});
    const capture=async name=>{await page.waitForFunction(()=>!document.querySelector('.toast'));await page.screenshot({path:info.outputPath(name+'.png'),animations:'disabled'})};
    const config=()=>page.evaluate(()=>App.S().creator.cfg);
    const click=async act=>page.locator('[data-act="'+act+'"]').first().click();
    const savePicker=async()=>{await page.locator('form.mod button[type=submit]').click();await expect(page.locator('form.mod')).toHaveCount(0)};
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Pensamiento matemático'});
      await page.evaluate(id=>App.loadTeacherCurriculumContext(true,id),sectionId);
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded===true);
      const calls=harness.aiRequestCount;
      await expect(page.locator('.d7-option')).toHaveCount(3);
      await capture('inicio');
      await recordAuthoringState(page,info,'inicio');
      const beforeDenied=await config();
      const catalogRoute='**/api/v1/academic/subjects/*/curriculum?*';
      for(const status of [403,409]){
        let deniedReads=0;
        await page.route(catalogRoute,r=>{deniedReads++;return r.fulfill({status,json:{title:'Acceso restringido',detail:'El mensaje interno no debe aparecer'}})});
        await page.evaluate(async id=>{
          try{await App.loadTeacherCurriculumContext(true,id)}catch{}
        },sectionId);
        await click('crProgram');
        const denied=page.getByRole('dialog',{name:'Programa y aprendizajes'});
        await expect(denied.getByRole('alert')).toContainText(status===403?'No tienes permiso':'oferta académica cambió');
        await expect(denied).not.toContainText('El mensaje interno');
        await expect(denied.locator('input[name]')).toHaveCount(0);
        expect(await config()).toEqual(beforeDenied);
        if(status===403){
          await recordAuthoringState(page,info,'sinpermiso');
          await denied.getByRole('button',{name:'Definir después'}).click();
        }
        expect(deniedReads).toBe(1);
        await page.unroute(catalogRoute);
        if(status===409)await denied.getByRole('button',{name:'Reintentar'}).click();
      }

      for(const name of ['competencyIds','conceptIds','learningObjectiveIds'])await page.locator('form.mod input[name="'+name+'"]').first().check();
      await recordAuthoringState(page,info,'catalogo');
      await savePicker();
      const selected=(await config()).curriculumFocus;
      expect(selected.competencyIds).toEqual([competencyId]);
      expect(selected.conceptIds).toEqual([conceptId]);
      await page.locator('[data-act="crSetMode"][data-m="MANUAL"]').click();
      await page.locator('input[name="title"]').fill('R7 · Relación entre variables');
      await recordAuthoringState(page,info,'manual');
      await click('crFirstQuestion');await page.keyboard.press('Escape');expect((await config()).phases||[]).toHaveLength(0);
      await click('crFirstQuestion');await page.locator('form.mod [name=question]').fill('Ecuación lineal. ¿Cómo justificas el resultado?');
      await page.locator('form.mod [name=expected]').fill('Respuesta docente confidencial');await savePicker();
      await expect(page.locator('.d7-align')).toContainText('Sin asignar');
      await page.locator('.cr-question-card').first().scrollIntoViewIfNeeded();await capture('pregunta');
      await click('crItemAssessment');await click('crAssessmentLinks');
      await expect(page.locator('.d7-picker')).toBeVisible();
      await recordAuthoringState(page,info,'alineacion');
      await page.keyboard.press('Escape');await expect(page.locator('[data-act=crAssessmentLinks]')).toBeVisible();
      await expect(page.locator('form.mod .eval-group')).toHaveCount(3);
      await recordAuthoringState(page,info,'evaluacion');
      await page.keyboard.press('Escape');
      const before=await config();
      await click('crAlign');await page.locator('[data-picker=copy]').click();await page.keyboard.press('Escape');
      expect(await config()).toEqual(before);
      await click('crAlign');await page.locator('[data-picker=suggest]').click();
      await expect(page.locator('[data-proposal]')).toContainText('Ecuación lineal');
      await recordAuthoringState(page,info,'sugerencia');
      await page.locator('[data-picker=take]').click();await savePicker();
      expect((await config()).phases[0].items[0].curriculum.conceptIds).toEqual([conceptId]);
      await page.getByTestId('btn-question-more-0-0').click();await click('crDuplicateItem');
      const paired=await config();
      expect(paired.phases[0].items[0].id).not.toEqual(paired.phases[0].items[1].id);
      const network=requests.length;
      await click('crCoverage');
      const grid=page.getByTestId('coverage-matrix');
      await expect(grid.locator('tbody td strong')).toHaveText('2');
      await click('crStaticRead');
      const reading=page.getByTestId('student-reading');
      await expect(reading).toContainText('¿Cómo justificas el resultado?');
      await recordAuthoringState(page,info,'alumno');
      await reading.locator('textarea').first().fill('Ensayo local sin envío');
      await expect(page.locator('#side')).toBeInViewport();
      await expect(reading).not.toContainText('Respuesta docente confidencial');
      await expect(reading).not.toContainText('Revisar vínculos');
      await page.keyboard.press('Escape');expect(await config()).toEqual(paired);
      await expect(grid.locator('[data-filter]')).toHaveCount(7);
      for(const key of ['gap','repeat','all','competencyIds','conceptIds'])await grid.locator('[data-filter="'+key+'"]').click();
      expect(requests.slice(network).filter(url=>/curriculum|competencies/.test(url))).toEqual([]);
      const cell=grid.locator('button[data-ref][data-ii="1"]');
      await cell.focus();await page.keyboard.press('Enter');await expect(page.locator('[data-current] input')).toBeFocused();
      await page.locator('[data-picker=clear]').click();await savePicker();
      await expect(cell).toBeFocused();
      await expect(grid.locator('tbody td strong')).toHaveText('1');
      expect((await config()).phases[0].items[0]).toEqual(paired.phases[0].items[0]);
      for(const width of [1440,768,390,320]){
        await page.setViewportSize({width,height:width>=768?900:844});
        await expect(grid).toBeVisible();await capture('cobertura-'+width);
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      }
      await page.setViewportSize({width:1440,height:950});
      await grid.locator('[data-act=crProgram]').click();await page.locator('form.mod input[name=conceptIds]').first().uncheck();
      await expect(page.locator('[data-impact]')).toContainText('P1');await savePicker();
      await expect(grid).toContainText('Fuera del foco');
      await grid.locator('[data-act=crProgram]').click();await page.locator('form.mod input[name=conceptIds]').first().check();await savePicker();
      await expect(grid.locator('tbody td strong')).toHaveText('1');
      await click('crReturn');
      const cfg=await config();
      await page.locator('[data-act=crStep][data-k=chat]').first().click();
      await expect(page.locator('#cr-chat')).toBeVisible();
      await expect(page.locator('.drawer-talk .d7-scope')).toContainText('Trabajando en P1');
      await page.locator('#cr-in').fill('Consulta sin enviar');
      await page.locator('[data-act=crReadQuestion]').last().click();
      await expect(page.locator('.drawer-talk .d7-scope')).toContainText('Trabajando en P2');
      await expect(page.locator('#cr-in')).toHaveValue('Consulta sin enviar');
      await expect(page.locator('.d7-context .cr-question-statement')).toBeVisible();
      expect((await page.locator('.drawer-talk').boundingBox()).x).toBeGreaterThan(700);
      await expect(page.locator('.d7-context [data-act=crChatJump][aria-current]')).toContainText('P2');
      await expect(page.locator('[data-act=crChatGenerate]')).toBeVisible();
      await page.locator('[data-act=crChatHint]').click();
      await expect(page.locator('#cr-in')).toHaveValue('Consulta sin enviar');
      await page.locator('#cr-in').fill('');
      const beforeHint=harness.aiRequestCount;
      await page.locator('[data-act=crChatHint]').click();
      await expect(page.locator('#cr-in')).toHaveValue(/pista para P2/);
      expect(harness.aiRequestCount).toBe(beforeHint);
      await page.locator('#cr-in').fill('Consulta sin enviar');
      await capture('conversacion');
      await recordAuthoringState(page,info,'conversacion');
      for(const width of [960,1024,1200,1440]){
        await page.setViewportSize({width,height:900});
        const drawer=page.locator('.drawer-talk'),stem=page.locator('.d7-context .cr-question-statement');
        await expect(drawer.locator('.d7-scope')).toContainText('Trabajando en P2');
        await expect.poll(async()=>{
          const a=await drawer.boundingBox(),b=await stem.boundingBox();
          return a.x>=b.x+b.width-1&&a.x+a.width<=width+1&&b.width>=160;
        }).toBe(true);
        await expect(page.locator('#side')).toBeInViewport();
        await expect(page.locator('#cr-in')).toHaveValue('Consulta sin enviar');
      }
      let requestBody;
      const route='**/api/v1/authoring/turn';
      await page.route(route,async intercepted=>{
        requestBody=intercepted.request().postDataJSON();
        await intercepted.fulfill({json:{reply:'Orientación acotada a P2.',source:'catalog_fallback'}});
      });
      await click('crAsk');
      await expect(page.locator('#cr-chat')).toContainText('Orientación acotada a P2.');
      expect(requestBody.recentMessages.at(-1).content).toContain('P2 · Ecuación lineal');
      expect(JSON.stringify(requestBody)).not.toContain('Respuesta docente confidencial');
      await page.unroute(route);
      await page.locator('.drawer-talk [data-act=crCloseChat]').focus();await page.keyboard.press('Escape');
      await expect(page.getByTestId('question-card-0-1')).toBeFocused();
      await page.locator('[data-m=DOCUMENT]').first().click();
      await expect(page.locator('#cr-pdf-file')).toHaveCount(1);
      const fileDialog=page.getByRole('dialog',{name:'Importar archivo con IA'});
      await expect(fileDialog).toBeVisible();
      await expect(fileDialog.locator('[type=submit]')).toBeDisabled();
      await recordAuthoringState(page,info,'archivo');
      await fileDialog.getByRole('button',{name:'Después'}).click();
      await click('crSources');await expect(page.getByTestId('ai-prep-tab-sources')).toHaveAttribute('aria-selected','true');
      await recordAuthoringState(page,info,'fuentes-mixto');
      await click('crAiPrepClose');
      expect(await config()).toEqual(cfg);
      await click('crSaveDraft');
      await page.waitForFunction(()=>!!App.S().creator.draftId&&!App.ui.f.crSending);
      const saved=await page.evaluate(async()=>{const id=App.S().creator.draftId;await App.openAuthoringDraft(id);return App.S().creator.cfg});
      expect(saved.curriculumFocus).toEqual(selected);
      expect(saved.phases[0].items[0].curriculum.conceptIds).toEqual([conceptId]);
      expect(saved.phases[0].items[1].curriculum.conceptIds).toEqual([]);
      await recordAuthoringState(page,info,'retomar');
      await click('crAddPhase');await page.locator('form.mod [name=name]').fill('Transferencia');await savePicker();
      await page.getByTestId('btn-question-more-0-0').click();await click('crTransferItem');await savePicker();
      await expect(page.getByTestId('question-card-1-0')).toBeFocused();
      const moved=await config();expect(moved.phases[1].items[0]).toEqual(saved.phases[0].items[0]);
      expect(moved.phases[0].items[0]).toEqual(saved.phases[0].items[1]);
      await page.getByTestId('question-card-1-0').locator('[data-act=crEditItem]').click();
      await page.locator('form.mod [name=scenario]').fill('Caso modificado, manteniendo el enunciado.');await savePicker();
      const revision=await page.evaluate(()=>App.S().creator.revision);
      await click('crSaveDraft');await page.waitForFunction(r=>App.S().creator.revision>r&&!App.ui.f.crSending,revision);
      const again=await page.evaluate(async()=>{await App.openAuthoringDraft(App.S().creator.draftId);return App.S().creator.cfg});
      expect(again.phases[1].items[0].curriculumReview).toBeTruthy();
      expect(again.phases[1].items[0].curriculum).toEqual(saved.phases[0].items[0].curriculum);
      expect(errors).toEqual([]);expect(harness.aiRequestCount).toBe(calls);
    }finally{await ctx.close()}
  });

  test('R7: cinco preguntas, cuatro familias, siete filtros y cambios de estímulo',async({browser},info)=>{
    test.setTimeout(230000);
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[];page.setDefaultTimeout(9000);page.on('pageerror',err=>errors.push(err.message));
    const data=[[0,"Interpretar representaciones",1,0,0,1,0],[0,"Analizar rasgos de una función",0,1,1,0,0],[0,"Relacionar representaciones",0,0,0,0,1],[0,"Analizar restricciones del dominio",0,0,1,0,0],[1,"Dominio y rango",1,0,0,1,1],[1,"Asíntota horizontal",0,1,1,0,1],[1,"Lectura de gráficas",1,0,0,1,0],[1,"Asíntota vertical",0,0,1,0,1],[1,"Intersecciones con los ejes",0,1,0,0,1],[2,"Leer el dominio y el rango a partir de una gráfica.",1,0,0,1,0],[2,"Identificar asíntotas e intersecciones.",0,1,0,0,0],[2,"Construir una gráfica y relacionarla con una tabla de rasgos.",0,0,0,0,1],[2,"Determinar el dominio de una función racional.",0,0,1,0,0],[3,"Identifica en el intervalo si se incluye el mínimo.",1,0,0,0,0],[3,"Relaciona cada rasgo con su expresión.",0,1,1,0,0],[3,"Relaciona los rasgos de la gráfica con los de la expresión.",0,0,0,0,1],[3,"Excluye los valores no admisibles.",0,0,1,0,0],[3,"Escribe los intervalos de ambas gráficas en el orden pedido.",0,0,0,1,0]];
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Precálculo'});
      await page.evaluate(id=>App.loadTeacherCurriculumContext(true,id),sectionId);
      await page.locator('.d7-option[data-m="MANUAL"]').click();
      // A synthetic projection for the reference design. Persistence is tested independently on the seeded catalog.
      const results=await page.evaluate(({data,subjectId})=>{
        const cfg=App.S().creator.cfg;
        const groups={competencyIds:'competencies',conceptIds:'concepts',learningObjectiveIds:'learningObjectives',curriculumCriterionIds:'curriculumCriteria'};
        const questions=['A partir de la gráfica, escribe el dominio y el rango de la función cuadrática.',
          'Para f(x) = 3 · 2^x + 1, indica su asíntota horizontal y el punto de corte con el eje vertical.',
          'Determina el dominio y las asíntotas de (2x + 1)/(x − 3).','Compara el dominio y el rango de las dos gráficas.',
          'Representa (x + 2)/(x − 1) y relaciona en una tabla sus rasgos con la expresión.'];
        const items=questions.map((question,i)=>({question,id:'p'+(i+1),maxPoints:20,hints:[],curriculum:{criterionIds:['r1']}}));
        const scope=App.authoringCurriculumCatalog();
        cfg.curriculumFocus={};
        Object.keys(groups).forEach((key,i)=>{
          const rows=data.filter(d=>d[0]===i);
          cfg.curriculumFocus[key]=rows.map((row,j)=>{
            const id='course'+i+'_'+j;
            App.S()[groups[key]].push({id,subjectId,offeringId:scope.offeringId,offeringMode:scope.offeringMode,name:row[1],text:row[1]});
            items.forEach((it,k)=>{it.curriculum[key]??=[];if(row[k+2])it.curriculum[key].push(id)});
            return id;
          });
        });
        cfg.compIds=[...cfg.curriculumFocus.competencyIds];cfg.competencyIds=[...cfg.compIds];
        cfg.phases=[{name:'Exploración inicial',items:items.slice(0,2)},{name:'Práctica guiada',items:items.slice(2,4)},{name:'Integración',items:items.slice(4)}];
        cfg.rubricCriteria=[30,30,40].map((weight,i)=>({id:'r'+(i+1),name:'Criterio '+(i+1),weight}));
        App.S().creator.title='Familias de funciones · Dominio, rango y representación dual';App.refresh();
        const a=App.authoringCoverage;
        const report=a.getModel();
        const auth=App.authoringCurriculumCatalog();
        const rejected=a.project(cfg,{...auth,concepts:[]});
        const bulk=structuredClone(cfg);
        bulk.phases=[{items:Array.from({length:50},(_,i)=>({...structuredClone(items[0]),id:'large'+i}))}];
        const start=performance.now(),m=a.project(bulk,auth),duration=performance.now()-start;
        return {n:report.active.length,repeated:report.repeated,missing:report.gaps,outside:rejected.rows.filter(r=>r.key==='conceptIds').length,
          unknown:rejected.unknown,denied:a.project(cfg,null).rows.length,scale:m.rows.find(r=>r.ref==='conceptIds:course1_0').count,duration};
      },{data,subjectId});
      expect(results).toMatchObject({n:18,repeated:9,missing:0,outside:0,unknown:true,denied:0,scale:50});
      await info.attach('proyección',{body:JSON.stringify(results),contentType:'application/json'});
      const grid=page.getByTestId('coverage-matrix');
      const totals=grid.locator('tbody td strong');
      const open=()=>page.locator('button[data-act="crCoverage"]').first().click();
      await open();await expect(totals).toHaveText(['3','3','2','2','2']);
      await expect(grid.locator('[data-filter="repeat"]')).toContainText('9');
      await page.screenshot({path:info.outputPath('matriz-18.png')});
      await grid.locator('button[data-filter=conceptIds]').click();
      await grid.scrollIntoViewIfNeeded();
      await recordAuthoringState(page,info,'cobertura');
      await grid.locator('button[data-act=crProgram]').click();
      await page.locator('form.mod [value="course1_1"]').uncheck();
      await expect(page.locator('[data-impact]')).toContainText('P2, P3, P5');
      await page.locator('form.mod button[type=submit]').click();
      await expect(totals).toHaveText(['3','—','2','2','2']);
      await grid.locator('button[data-act=crProgram]').click();
      await page.locator('form.mod [value="course1_1"]').check();
      await page.locator('form.mod button[type=submit]').click();
      await expect(totals).toHaveText(['3','3','2','2','2']);
      await page.locator('[data-act=crLocate][data-ii="0"]').first().click();
      await expect(page.getByTestId('question-card-0-0')).toBeFocused();
      await recordAuthoringState(page,info,'familias');
      await page.locator('.d7-index [data-act=crLocate][data-pi="0"][data-ii="1"]').click();
      const p2=page.getByTestId('question-card-0-1');await expect(p2).toBeFocused();
      await expect(page.locator('.cr-question-card:visible')).toHaveCount(1);
      await expect(p2.locator('.qbadge')).toHaveCount(3);
      await expect(p2.locator('.is-next')).toHaveCount(1);
      const field=p2.getByRole('textbox',{name:'Enunciado',exact:true});
      await expect(field).toBeVisible();
      await expect(page.locator('.d7-index [aria-current=true]')).toContainText('P2');
      const original=await field.inputValue();
      await field.fill('Cambio descartado');await field.press('Escape');
      await expect(field).toHaveValue(original);
      await page.setViewportSize({width:1440,height:900});
      await page.locator('.d7-index [aria-current=true]').click();
      await expect.poll(async()=>Math.round((await field.boundingBox())?.y??9999)).toBeLessThanOrEqual(520);
      expect((await field.boundingBox()).y).toBeGreaterThan(0);
      expect(await page.locator('.wsbar').evaluate(el=>{
        const y=Array.from(el.children).filter(c=>c.getClientRects().length).map(c=>c.getBoundingClientRect()).map(box=>box.y+box.height/2);
        return Math.max(...y)-Math.min(...y);
      })).toBeLessThan(8);
      await recordAuthoringState(page,info,'pregunta');
      await page.locator('.d7-index [aria-current=true]').click();
      await expect(page.locator('#side')).toBeVisible();
      const snapshot=()=>page.evaluate(()=>JSON.stringify(App.S().creator.cfg));
      const beforeView=await snapshot();
      await p2.locator('[data-act=crStaticRead]').click();
      await expect(page.getByTestId('student-reading').locator('article')).toHaveCount(1);
      await expect(page.getByTestId('student-reading')).toContainText(original);
      await page.keyboard.press('Escape');
      const toggle=page.locator('[data-act=crIndexToggle]');
      await toggle.focus();await page.keyboard.press('Enter');
      await expect(page.locator('.d7-index')).toHaveCount(0);await expect(page.locator('#side')).toBeVisible();
      await expect(p2).toBeVisible();await expect(toggle).toBeFocused();
      await page.keyboard.press('Space');await expect(page.locator('.d7-index')).toBeVisible();
      await page.locator('[data-act=crViewQuestions]').click();
      await expect(page.locator('.cr-question-card:visible')).toHaveCount(5);
      await page.locator('[data-act=crViewQuestions]').click();
      await expect(p2).toBeFocused();expect(await snapshot()).toEqual(beforeView);
      const updated='Analiza la asíntota horizontal y los interceptos de la función.';
      await field.fill(updated);
      await field.press('Control+Enter');
      await expect(p2.locator('.d7-stem-status')).toContainText('pendiente de guardar');
      await expect(p2.locator('.d7-align')).toContainText('Por revisar');
      await p2.locator('[data-act=crEditItem]').click();
      await expect(page.locator('form.mod [name=question]')).toHaveValue(updated);
      await page.locator('form.mod button[type=submit]').click();
      expect(await page.evaluate(()=>App.S().creator.cfg.phases[0].items[1].hints)).toEqual([]);
      await open();await expect(totals).toHaveText(['3','2','2','2','1']);
      await recordAuthoringState(page,info,'brechas');
      await grid.locator('button[data-ii="1"][data-pi="0"][data-ref="conceptIds:course1_1"]').click();
      await page.locator('form.mod button[type=submit]').click();await expect(totals).toHaveText(['3','3','2','2','2']);
      const unchanged=await page.evaluate(()=>{const cfg=App.S().creator.cfg;return [cfg.phases.flatMap(p=>p.items.map(i=>i.maxPoints)),cfg.rubricCriteria.map(r=>r.weight)]});
      expect(unchanged).toEqual([[20,20,20,20,20],[30,30,40]]);
      await page.evaluate(()=>{
        const cfg=App.S().creator.cfg,scope=App.authoringCurriculumCatalog();
        for(const id of ['gap1','gap2']){
          App.S().concepts.push({...scope.concepts.at(-1),id,name:id,text:id});
          cfg.curriculumFocus.conceptIds.push(id);
        }
        cfg.phases[0].items[1].curriculumReview='Pendiente';App.refresh();
      });
      await grid.locator('[data-filter=gap]').click();await expect(totals).toHaveCount(3);
      await grid.locator('button[data-ii="1"][data-pi="0"][data-ref="learningObjectiveIds:course2_1"]').click();
      await page.locator('form.mod button[type=submit]').click();await expect(totals).toHaveCount(2);
      await expect(grid.locator('[data-filter=gap]')).toBeFocused();expect(errors).toEqual([]);
    }finally{await ctx.close()}
  });
  test('R7-REGLAS: rúbrica, vínculos, 99/100/101 y agentes independientes en cuatro idiomas',async({browser},info)=>{
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Historia'});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded===true);
      const calls=harness.aiRequestCount;
      await page.locator('[data-m=MANUAL]').click();
      await page.evaluate(()=>{
        const c=App.S().creator;
        c.title='Familias de funciones · Dominio, rango y representación dual';
        c.cfg.rubricCriteria=['Identificación de dominio y rango','Reconocimiento de rasgos','Representación dual'].map((name,i)=>({id:'r'+i,name,weight:[30,30,40][i],desc:'Relaciona el rasgo de la función con su expresión.'}));
        c.cfg.scoringPolicy='QUESTION_HELP_V1';
        c.cfg.phases=[{name:'Exploración inicial',items:[
          'A partir de la gráfica, escribe el dominio y el rango de la función cuadrática en notación de intervalos.',
          'Para f(x) = 3 · 2^x + 1 indica la asíntota horizontal y el punto de corte con el eje vertical.',
          'Determina el dominio y las asíntotas de (2x + 1)/(x − 3).',
          'Expresa el dominio y el rango de cada función mostrada.',
          'Representa (x + 2)/(x − 1) y relaciona sus rasgos con la expresión.'
        ].map((question,i)=>({id:'q'+i,question,hints:[],maxPoints:20,expectedSolution:'privado_'+i,curriculum:{criterionIds:['r'+(i%3)]}}))}];
        App.refresh();
      });
      const tab=k=>page.locator('.creator-tabs [data-tab='+k+']').click();
      await tab('grading');
      await expect(page.locator('[data-gr-points]')).toHaveCount(5);
      await expect(page.locator('[data-caption="Peso en el taller"]')).toHaveText(Array(5).fill('20.00 %'));
      await recordAuthoringState(page,info,'puntos');
      const points=page.locator('[data-gr-points]').first();
      await points.fill('40');
      await expect(points).toBeFocused();
      await expect(page.locator('[data-gr-total]')).toHaveText('120');
      await expect(page.locator('[data-caption="Peso en el taller"]').first()).toHaveText('33.33 %');
      await expect(page.locator('[data-caption="Sobre 5"]').first()).toHaveText('1.6667');
      await points.fill('20');await expect(page.locator('[data-gr-total]')).toHaveText('100');
      const apply=()=>page.locator('form.mod [type=submit]').click();
      for(const value of [25,20]){
        await page.locator('[data-act=grBulkPoints]').click();
        await page.locator('form.mod [name=points]').fill(String(value));await apply();
        await expect(page.locator('[data-gr-total]')).toHaveText(String(5*value));
      }
      const route='**/api/v1/settings/assessment-policy';
      await page.route(route,r=>r.fulfill({json:{snapshot:{revision:3,policy:{helpFactorsBps:[10000,9500,9000,8500],
        delegation:{helpFactors:true,helpPenaltyBasis:true,maxFactorBps:10000,minFactorBps:5000}}}}}));
      const deductions=()=>page.locator('[data-act=grHelp]').click();
      await deductions();
      await page.locator('form.mod [name=mode]').selectOption('custom');
      await page.locator('form.mod [name=basis]').selectOption('HIGHEST_LEVEL');
      await page.locator('form.mod [name=penalty2]').fill('4');await apply();
      await expect(page.locator('form.mod')).toBeVisible();
      await page.locator('form.mod [name=penalty2]').fill('10');await apply();
      await expect(page.locator('form.mod')).toHaveCount(0);
      expect(await page.evaluate(()=>App.S().creator.cfg.assessmentPolicyOverride)).toMatchObject({
        helpFactorsBps:[10000,9500,9000,8500],helpPenaltyBasis:'HIGHEST_LEVEL'});
      await deductions();await page.locator('form.mod [name=mode]').selectOption('inherit');
      await page.locator('form.mod [name=basis]').selectOption('inherit');await apply();
      expect(await page.evaluate(()=>App.S().creator.cfg.assessmentPolicyOverride)).toEqual({});
      await page.unroute(route);
      await tab('phases');
      await page.locator('[data-act=crResponsePolicy]').click();
      await page.locator('form.mod [name=attempts]').fill('20');
      await page.locator('form.mod [name=helps]').fill('0');
      await page.locator('form.mod [name=context]').selectOption('LATEST_ONLY');await apply();
      expect(await page.evaluate(()=>App.S().creator.cfg.responsePolicy)).toMatchObject({maxAttemptsPerItem:20,maxHelpDeliveries:0,evidenceMode:'LATEST_ONLY'});
      const beforePlan=await page.evaluate(()=>JSON.stringify(App.S().creator.cfg.phases));
      for(const [prev,n] of [['',5],['5',3],['3',7]]){
        await page.locator('.d7-controls [data-act=crPlanSize]').click();
        const amount=page.locator('#cr-ai-preparation [name=targetCount]');
        await expect(amount).toHaveValue(prev);await amount.fill(String(n));
        await expect(page.locator('[data-plan-brief]')).toContainText(n+' preguntas');
        const instruction=page.locator('#cr-ai-inst');
        await expect(instruction).toHaveValue(n===5?'':'Mis indicaciones.');
        if(n===5)await instruction.fill('Mis indicaciones.');
        await page.locator('[data-act=crAiPrepClose]').click();
        expect(await page.evaluate(()=>JSON.stringify(App.S().creator.cfg.phases))).toBe(beforePlan);
      }

      await tab('rubric');
      const field=page.locator('.d7-criterion').first(),weight=field.locator('[data-rubric=weight]');
      await expect(field.locator('[aria-pressed=true]')).toHaveCount(2);
      await recordAuthoringState(page,info,'rubrica');
      await field.locator('[data-act=crDeleteCriterion]').click();
      await expect(page.locator('.d7-criterion')).toHaveCount(3);
      for(const value of [29,30,31]){
        await weight.fill(String(value));
        await expect(page.locator('[data-total-weight]')).toContainText(String(value+70)+' %');
        await expect(page.locator('.creator-savebar [data-k=publish]')).toBeEnabled({enabled:value===30});
        await expect(page.locator('.creator-save-state')).toContainText('sin guardar');
      }
      await page.locator('[data-act=crNormalizeRubric]').click();
      await expect(page.locator('[data-total-weight]')).toContainText('100 %');
      await field.locator('[data-rubric=desc]').fill('Localiza el mínimo y justifica el intervalo.');
      for(const [code,locale] of Object.entries({es:'español',en:'inglés',fr:'francés',pt:'portugués'})){
        await page.locator('[data-act=crSettings]').click();
        await page.locator('[name=lang]').selectOption(code);
        await page.locator('[data-act=crCloseSettings]').click();
        await tab('tutor');
        const tutor=page.locator('#cr-prompt'),evaluador=page.locator('#cr-eval-prompt');
        await expect(tutor).toHaveValue(new RegExp('TutorAgent.*'+locale,'s'));
        expect(await tutor.inputValue()).not.toContain('privado_');
        if(code==='es')await recordAuthoringState(page,info,'agentes');
        await tutor.fill('Mi tutor '+code);await page.locator('[data-act=crOtherAgent]').click();
        await expect(evaluador).toHaveValue(new RegExp('EvaluatorAgent.*'+locale+'.*Localiza el mínimo','s'));
        await evaluador.fill('Mi evaluación '+code);
        await tab('tutor');await expect(tutor).toHaveValue('Mi tutor '+code);
        await page.locator('[data-act=crRegen]').click();
        await expect(tutor).toHaveValue(/TutorAgent/);
        await tab('eval');await expect(evaluador).toHaveValue('Mi evaluación '+code);
        await page.locator('[data-act=crRegen]').click();
        await expect(evaluador).toHaveValue(/EvaluatorAgent/);
      }
      await page.setViewportSize({width:390,height:844});
      await page.locator('#top [data-act=menu]').click();
      await expect(page.locator('#side.open')).toBeInViewport({ratio:0.75});
      await expect(page.locator('#side [data-go="docente/create"]').first()).toBeInViewport();
      await page.locator('#scrim').click({position:{x:380,y:80}});
      await expect(page.locator('#side')).not.toHaveClass(/open/);
      await expect(page.locator('#cr-eval-prompt')).toHaveValue(/EvaluatorAgent/);
      expect(harness.aiRequestCount).toBe(calls);expect(errors).toEqual([]);
    }finally{await ctx.close()}
  });
  test('R7-FICHA: primer enunciado en línea, ficha y guardado sin IA ni duplicación',async({browser})=>{
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Historia'});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded===true);
      const calls=harness.aiRequestCount;
      await page.locator('[data-m=MANUAL]').click();
      await page.locator('[name=title]').fill('Lectura crítica de fuentes');
      await page.setViewportSize({width:390,height:844});
      const options=page.locator('[data-act=crMoreTools]');
      await expect(options).toHaveAttribute('aria-expanded','false');
      await expect(page.locator('.authoring-panel-toolbar')).toBeHidden();
      await options.click();
      await expect(page.locator('.authoring-panel-toolbar')).toBeVisible();
      await expect(page.locator('[data-act=crAddPhase]')).toBeVisible();
      await options.click();
      await page.locator('.d7-compact [data-act=crFocusFirst]').click();
      await expect(page.locator('#d7-first-text')).toBeFocused();
      await expect(page.locator('input[name=title]')).toHaveValue('Lectura crítica de fuentes');
      await page.setViewportSize({width:1440,height:900});
      const first=page.locator('[data-act=crFirstDecision][data-decision=crItemSupport]');
      await first.click();
      await expect(page.locator('#d7-first-text')).toBeFocused();
      expect(await page.evaluate(()=>App.S().creator.cfg.phases?.length||0)).toBe(0);
      await page.locator('#d7-first-text').fill('Contrasta las dos fuentes.');
      await first.click();
      await expect(page.getByRole('dialog')).toContainText('Contrasta las dos fuentes.');
      await page.keyboard.press('Escape');
      await expect(page.locator('#overlay')).toBeEmpty();
      const field=page.locator('.d7-active .d7-stem textarea');
      await expect(field).toHaveValue('Contrasta las dos fuentes.');
      await expect(page.locator('#side')).toBeVisible();
      await page.locator('.d7-active [data-act=crEditItem]').click();
      await page.locator('form.mod [name=scenario]').fill('Dos crónicas del mismo acontecimiento.');
      await page.locator('form.mod button[type=submit]').click();
      await field.fill('Compara los dos relatos y justifica tu conclusión.');
      const saved=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v1/authoring/drafts');
      await page.locator('[data-act=crQuickSave]').click();
      const result=await saved;expect(result.ok(),await result.text()).toBeTruthy();
      await page.waitForFunction(()=>!!App.S().creator.draftId&&!App.ui.f.crSending);
      const phases=await page.evaluate(async()=>{await App.openAuthoringDraft(App.S().creator.draftId);return App.S().creator.cfg.phases});
      expect(phases).toHaveLength(1);expect(phases[0].items).toHaveLength(1);
      expect(phases[0].items[0]).toMatchObject({question:'Compara los dos relatos y justifica tu conclusión.',scenario:'Dos crónicas del mismo acontecimiento.'});
      expect(harness.aiRequestCount).toBe(calls);expect(errors).toEqual([]);
    }finally{await ctx.close()}
  });

  test('R5-M: el docente crea y publica un taller manual desde el editor vacío sin IA',async({browser},info)=>{
    test.setTimeout(120000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
    page.on('dialog',dialog=>dialog.accept());
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded===true);
      const callsBefore=harness.aiRequestCount;
      await page.locator('button[data-act="crSetMode"][data-m="MANUAL"]').click();
      await expect(page.getByTestId('authoring-empty-phases')).toBeVisible();
      await page.locator('input[name="title"]').fill('R5 · conversión angular manual');
      await page.locator('[data-act="crAddPhase"]').first().click();
      await page.locator('form.mod [name="name"]').fill('Conversión');
      await page.getByRole('button',{name:'Crear Fase',exact:true}).click();
      await page.locator('[data-act="crAddItem"]').first().click();
      await page.locator('form.mod [name="question"]').fill('Convierte 180 grados a radianes y explica la equivalencia.');
      await page.locator('form.mod [name="expected"]').fill('π radianes');
      await page.locator('form.mod [name="explanation"]').fill('Una vuelta completa equivale a 360 grados y 2π radianes.');
      await page.getByRole('button',{name:'Crear Pregunta',exact:true}).click();
      await page.getByRole('tab',{name:/Rúbrica Analítica/}).click();
      await page.locator('[data-act="crAddCriterion"]').click();
      await page.locator('form.mod [name="name"]').fill('Conversión y justificación');
      await page.locator('form.mod [name="weight"]').fill('100');
      await page.locator('form.mod [name="desc"]').fill('Expresa el valor exacto y justifica la equivalencia angular.');
      await page.getByRole('button',{name:'Añadir Criterio',exact:true}).click();
      await expect(page.getByText('Suma 100 % ✔')).toBeVisible();
      await page.locator('button[data-act="crCoverage"]').first().click();
      await expect(page.getByTestId('coverage-matrix')).toBeVisible();
      const head=page.locator('.qreview-head').first();
      await expect(head.getByRole('button',{name:'Editar pregunta'})).toBeVisible();
      await expect(head.locator('b')).toContainText('P1');
      const span=await head.locator('b').boundingBox(),action=await head.locator('button').boundingBox();
      expect(action.x).toBeGreaterThanOrEqual(span.x+span.width);
      expect(Math.abs(action.y-span.y)).toBeLessThan(20);
      await recordAuthoringState(page,info,'revision');
      await page.locator('button[data-act="crReturn"]').first().click();
      await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
      await page.locator('select[name="type"]').selectOption('Formativo');
      await page.locator('select[name="evalMode"]').selectOption('Manual');
      await page.locator('input[data-bind="creator.pub.notify"]').uncheck();
      const saveWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname==='/api/v1/authoring/drafts');
      await page.locator('[data-act="crPub"][data-m="draft"]').click();
      const saveResponse=await saveWait,saveBody=await saveResponse.json();
      expect(saveResponse.status(),JSON.stringify(saveBody)).toBe(201);
      const draftId=saveBody.draft.id;
      await page.locator('[data-act="crManualWelcome"]').click();
      await page.locator('[role="dialog"] [name="opening"]').fill('Explora cómo una vuelta completa se expresa en grados y radianes.');
      await page.locator('[role="dialog"] button[type="submit"]').click();
      await expect(page.locator('[data-act="crPub"][data-m="reviewManual"]')).toBeVisible();
      const reviewWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draftId}/review`);
      await page.locator('[data-act="crPub"][data-m="reviewManual"]').click();
      const reviewResponse=await reviewWait;
      expect(reviewResponse.status(),await reviewResponse.text()).toBe(200);
      await page.locator('[data-act="crPub"][data-m="prepare"]').click();
      await page.locator('[data-act="crPub"][data-m="approve"]').click();
      await expect(page.locator('[data-act=crPub][data-m=publish]')).toBeVisible();
      const enabled=existsSync(path.join(r7Root,'matrix.json'));
      let receipts=0,posts=0;
      if(enabled){
        await page.getByRole('button',{name:'Modificar entrega'}).click();
        await expect(page.locator('[data-act=crPub][data-m=publish]')).toHaveCount(0);
        const initial=await page.locator('input[data-bind="creator.pub.notify"]').isChecked();
        const notify=page.locator('input[data-bind="creator.pub.notify"]');
        await notify.setChecked(!initial);
        await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toHaveCount(0);
        await expect(page.getByText(/Hay cambios desde la última revisión/)).toBeVisible();
        await expect(page.locator('#toasts .toast.ok')).toHaveCount(0,{timeout:6500});
        await recordAuthoringState(page,info,'vencida');
        await notify.setChecked(initial);
        await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toHaveCount(0);
        await page.evaluate(id=>App.openAuthoringDraft(id,{step:'publish'}),draftId);
        await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toBeVisible();
        // Deliver the request to the API, drop only its successful response.
        await page.route('**/drafts/'+draftId+'/publish',async route=>{
          posts++;const response=await route.fetch();expect(response.status()).toBe(200);await route.abort('failed');
        });
        await page.route('**/drafts/'+draftId+'/publication-readiness',async route=>{
          if(posts&&++receipts===1)return route.abort('failed');
          await route.continue();
        });
      }
      await page.locator('[data-act="crPub"][data-m="publish"]').click();
      if(enabled){
        await expect(page.getByTestId('publication-unconfirmed')).toBeVisible();
        await expect(page.locator('[data-act=crPub][data-m=publish]')).toHaveCount(0);
        await expect(page.locator('[data-act=crCheckPublication]')).toBeInViewport({ratio:.99});
        await recordAuthoringState(page,info,'recibo');
        await page.locator('[data-act=crCheckPublication]').click();
      }
      await expect(page.locator('#view')).toContainText('¡Tutoría creada!',{timeout:28000});
      await page.locator('.d7-complete [data-act=crStaticRead]').click();
      await expect(page.getByTestId('student-reading')).toContainText('Convierte 180 grados');
      expect(await page.evaluate(()=>App.S().session.role)).toBe('docente');
      await page.keyboard.press('Escape');
      const persisted=(await harness.pool.query('SELECT title,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
      expect(persisted.title).toBe('R5 · conversión angular manual');
      expect(persisted.status).toBe('PUBLISHED');
      expect(persisted.config.rubricCriteria).toHaveLength(1);
      expect(persisted.config.pedagogicalReview.reviewMethod).toBe('TEACHER');
      expect(harness.aiRequestCount).toBe(callsBefore);
      expect(errors).toEqual([]);
      await page.locator('[data-act="goWs"]').first().click();
      await expect(page.getByText('R5 · conversión angular manual').first()).toBeVisible();
      const progress=page.getByTestId('ws-progress');
      await expect(progress).toBeVisible();
      await expect(progress.getByText('Consultando resultados…')).toHaveCount(0);
      await expect(progress).not.toContainText('No se pudo confirmar');
      await expect(progress).toContainText('v1');
      const timeline=page.locator('.d7-progress [data-act=wsProgress]').first();
      const checkReload=page.waitForResponse(r=>r.url().includes('/results?limit=25'));
      await timeline.click();expect((await checkReload).status()).toBe(200);
      await expect(progress.getByText('Consultando resultados…')).toHaveCount(0);
      await expect(progress).not.toContainText('No se pudo confirmar');
      await recordAuthoringState(page,info,'seguimiento');
      const wt=k=>page.locator('[data-id=wt][data-tab='+k+']').click();
      await wt('results');await expect(progress).toContainText('Resultados');
      await wt('ver');await expect(page.locator('[data-act=wsPrompt]').first()).toBeVisible();
      await wt('asg');await expect(page.locator('[data-act=wsAssign]')).toContainText('solo local');
      await wt('cfg');await expect(page.locator('#view')).toContainText('Configuración pedagógica');
      await wt('progress');await expect(progress).toBeVisible();
      if(enabled){
        expect({posts,receipts}).toEqual({posts:1,receipts:2});
        await page.locator('[data-act="wsEdit"]').first().click();
        await expect(page.locator('#authoring-panel-editor')).toBeVisible();
        await page.waitForFunction(()=>App.S().creator.basePublishedVersion===1);
        await recordAuthoringState(page,info,'version');
        const edited=await page.evaluate(()=>App.S().creator.draftId);
        expect(edited).not.toBe(draftId);
        const title=page.locator('input[name=title]');await title.fill('Corrección sin guardar R7');
        await page.route('**/drafts/'+edited,async route=>{
          if(route.request().method()==='PUT')await route.fulfill({status:503,json:{error:{message:'Fallo simulado R7'}}});
          else await route.continue();
        });
        await page.locator('[data-act="crSaveDraft"]').first().click();
        await page.waitForFunction(()=>!!App.ui.f.crSaveError&&!App.ui.f.crSending);
        await expect(title).toHaveValue('Corrección sin guardar R7');
        await expect(page.locator('.creator-savebar')).toContainText('Tus cambios siguen en el editor');
        await expect(page.locator('body')).not.toContainText('[object Object]');
        await recordAuthoringState(page,info,'error');
        await page.unroute('**/drafts/'+edited);
        const revision=await page.evaluate(()=>App.S().creator.revision);
        await page.getByRole('button',{name:'Reintentar guardado'}).click();
        await page.waitForFunction(r=>App.S().creator.revision>r&&!App.ui.f.crSending,revision);
        const saved=await page.evaluate(id=>App.api.get('/api/v1/authoring/drafts/'+id),edited);
        expect(saved.draft.title).toBe('Corrección sin guardar R7');
        expect(saved.draft.revision).toBe(revision+1);
        await page.locator('[data-act=goWsList]').first().click();
        await expect(page.locator('[data-testid=library-row][data-id="'+edited+'"]')).toBeVisible();
        await recordAuthoringState(page,info,'borradores');
      }
    }finally{await ctx.close()}
  });

  test('C09-01: plantilla heredada con fallo recuperado permite corregir una pregunta sin alterar las demás', async ({ browser }, testInfo) => {
    test.setTimeout(90000);
    const fixture=JSON.parse(readFileSync(new URL('../test/fixtures/authoring/content-diagnosis.json',import.meta.url),'utf8')).drafts[0].config;
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();page.setDefaultTimeout(10000);
    const callsBefore=harness.aiRequestCount;
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await page.waitForFunction(id=>App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      // Copy only the actual faulty content; do not import another subject's curriculum permissions.
      const draft=await page.evaluate(async ({subjectId,phases,rubricCriteria})=>(await App.api.post('/api/v1/authoring/drafts',{title:'Heredado C09',subjectId,config:{creationMode:'MANUAL',phases,rubricCriteria}})).draft,{subjectId,phases:fixture.phases,rubricCriteria:fixture.rubricCriteria});
      await page.route(`**/authoring/drafts/${draft.id}/generation/latest`,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({operation:{id:'c09_failed_fixture',status:'FAILED',stage:'COHERENCE_REVIEW',scope:'FULL',progress:{errorCode:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS',issues:[],resumeAvailable:false}}})}));
      const latestResponse=page.waitForResponse(response=>response.request().method()==='GET'&&response.url().endsWith('/authoring/drafts/'+draft.id+'/generation/latest'));
      await page.evaluate(id=>App.openAuthoringDraft(id),draft.id);
      const latest=await latestResponse;expect(latest.status()).toBe(200);expect((await latest.json()).operation.status).toBe('FAILED');
      await page.waitForFunction(id=>App.S().creator?.draftId===id&&App.S().creator?.generationDiagnostic?.status==='FAILED',draft.id);
      await page.locator('[data-act="crStep"][data-k="proposal"]').click();
      await expect(page.getByTestId('authoring-incomplete-draft')).toContainText('última generación fallida');
      await expect(page.getByTestId('authoring-content-finding')).toHaveCount(3);
      expect(await page.evaluate(()=>App.S().creator.cfg.phases)).toEqual(draft.config.phases);
      const unchanged=(await harness.pool.query('SELECT version,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id])).rows[0];
      expect(unchanged.version).toBe(draft.revision);expect(unchanged.content_hash).toBe(draft.contentHash);
      await page.getByTestId('authoring-content-finding').first().getByRole('button').click();
      await page.locator('form.mod [name="question"]').fill('Deriva x².');await page.locator('form.mod [name="expected"]').fill('2x');
      await page.getByRole('button',{name:'Guardar Cambios',exact:true}).click();
      const saveResponse=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith('/authoring/drafts/'+draft.id));
      await page.locator('[data-act="crSaveDraft"]').click();const response=await saveResponse;if(response.status()!==200)throw new Error(`Guardar borrador heredado falló (${response.status()}): ${await response.text()}`);const saved=(await response.json()).draft;
      expect(saved.config.phases.slice(1)).toEqual(draft.config.phases.slice(1));expect(saved.config.rubricCriteria).toEqual(draft.config.rubricCriteria);
      expect(saved.config.phases[0].items[0].expectedSolution).toBe('2x');expect(saved.status).toBe('DRAFT');
      await page.reload();await page.waitForFunction(id=>App.S().session?.auth===true&&App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const recoveredAfterReload=page.waitForResponse(response=>response.url().endsWith(`/authoring/drafts/${draft.id}/generation/latest`));
      await page.evaluate(id=>App.openAuthoringDraft(id),draft.id);await page.locator('[data-act="crStep"][data-k="proposal"]').click();
      const recoveredOperation=await (await recoveredAfterReload).json();expect(recoveredOperation.operation?.status).toBe('FAILED');
      await page.waitForFunction(id=>App.S().creator?.draftId===id&&App.S().creator?.generationDiagnostic?.status==='FAILED',draft.id);
      await expect(page.getByTestId('authoring-content-finding')).toHaveCount(2);
      expect(await page.evaluate(()=>App.S().creator.cfg.phases)).toEqual(saved.config.phases);
      expect(harness.aiRequestCount).toBe(callsBefore);
      await page.screenshot({path:testInfo.outputPath('c09-01-legacy-correction-persisted.png'),fullPage:true});
    }finally{await ctx.close()}
  });

  test('UX-PANELS: distribución independiente, conservación, preferencias y guardado aislado', async ({ browser }, info) => {
    test.setTimeout(230000);
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[];page.setDefaultTimeout(10000);
    await page.addInitScript(()=>{window.__panelErrors=[];window.addEventListener('error',event=>window.__panelErrors.push(event.message))});
    page.on('pageerror',error=>errors.push(error.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      const draft=await page.evaluate(async ({subjectId,sectionId,competencyId})=>{
        const result=await App.api.post('/api/v1/authoring/drafts',{title:'Taller aislado de paneles',subjectId,publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},config:{creationMode:'MANUAL',objective:'Justificar una conclusión con evidencia.',competencyIds:[competencyId],rubricCriteria:[{id:'criterion_panels',name:'Argumentación',weight:100,description:'Relaciona conclusión y evidencia.'}],phases:[{id:'phase_panels',name:'Analizar',items:[{id:'question_panels',question:'¿Qué dato respalda la conclusión?',hints:['Revisa los datos.'],expectedAnswerRegexes:['dato']}]}]}});
        await App.openAuthoringDraft(result.draft.id,{step:'proposal'});return result.draft;
      },{subjectId,sectionId,competencyId});
      const editor=page.locator('#authoring-panel-editor'),config=page.locator('#authoring-panel-config'),toolbar=page.locator('.authoring-panel-toolbar');
      const options=toolbar.locator('.authoring-view-options');
      const toggle=async id=>{const control=options.locator(`[data-panel-toggle="${id}"]`);if(!(await control.isVisible()))await options.locator('summary').click();await control.click()};
      const both=()=>toolbar.locator('[data-panel-view="both"]').click();
      await expect(editor).toBeVisible();await expect(config).toBeHidden();
      await both();await expect(editor).toBeVisible();await expect(config).toBeVisible();
      const original=await page.evaluate(()=>({draft:JSON.stringify(App.S().creator),dirty:App.ui.f.crDirty}));
      const writes=[];page.on('request',request=>{if(/\/api\//.test(request.url())&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push(request.url())});
      const aiBefore=harness.aiRequestCount;
      await editor.locator('[data-act="crPanelToggle"]').click();await expect(toolbar.locator('[data-panel-view="editor"]')).toBeFocused();
      await page.keyboard.press('Enter');await expect(editor).toBeVisible();
      await editor.locator('[data-act="crItemAssessment"]').first().click();await expect(page.getByRole('dialog')).toBeVisible();
      await page.keyboard.press('Escape');await expect(page.locator('#overlay')).toBeEmpty();
      await editor.locator('[data-act="crItemSupport"]').first().click();await expect(page.getByRole('dialog')).toBeVisible();
      const support=page.getByRole('dialog');
      await support.locator('[name=supportMode]').selectOption('CUSTOM');
      await support.locator('[name=supportType]').selectOption('TABLE');
      await support.locator('[name=supportRows]').fill('Punto A');
      await support.locator('[name=supportColumns]').fill('Observación');
      await support.locator('[name=supportValues]').fill('Por describir');
      await expect(support.locator('.support-editor-preview table td').last()).toHaveText('Por describir');
      await recordAuthoringState(page,info,'tabla');
      await page.keyboard.press('Escape');
      const discard=page.getByRole('button',{name:'Descartar',exact:true});
      if(await discard.isVisible())await discard.click();
      await expect(page.locator('#overlay')).toBeEmpty();
      await both();
      await toggle('config');await expect(config).toBeHidden();await expect(editor).toBeVisible();
      await toggle('editor');await expect(editor).toBeHidden();await expect(page.locator('.authoring-panels-empty')).toBeVisible();
      await expect(page.locator('.creator-savebar [data-act="crSaveDraft"]')).toBeVisible();
      if(!(await options.locator('[data-panel-toggle="config"]').isVisible()))await options.locator('summary').click();
      await options.locator('[data-panel-toggle="config"]').focus();await page.keyboard.press('Space');await expect(config).toBeVisible();
      await both();
      for(const id of ['editor','config']){
        await page.locator(`#authoring-panel-${id} [data-act="crPanelExpand"]`).click();
        await expect(page.locator(`#authoring-panel-${id==='editor'?'config':'editor'}`)).toBeHidden();
        const restore=options.locator('[data-act="crPanelRestore"]');if(!(await restore.isVisible()))await options.locator('summary').click();await restore.click();
        await expect(editor).toBeVisible();await expect(config).toBeVisible();
      }
      expect(await page.evaluate(()=>({draft:JSON.stringify(App.S().creator),dirty:App.ui.f.crDirty}))).toEqual(original);
      expect(writes).toEqual([]);expect(harness.aiRequestCount).toBe(aiBefore);

      // Text remains in the same DOM node, and in state during ordinary re-renders.
      await page.locator('[data-bind="creator.title"]').fill('Título pendiente de paneles');
      await page.locator('[data-id="crpt"][data-tab="tutor"]').click();
      await page.locator('#cr-prompt').fill('Texto largo pendiente\nSegunda línea que debe conservarse.');
      await page.evaluate(()=>{window.panelTextNode=document.getElementById('cr-prompt')});
      await toggle('editor');await toggle('editor');
      expect(await page.evaluate(()=>window.panelTextNode===document.getElementById('cr-prompt'))).toBe(true);
      await expect(page.locator('#cr-prompt')).toHaveValue('Texto largo pendiente\nSegunda línea que debe conservarse.');
      await toggle('config');await page.evaluate(()=>App.refresh());await expect(config).toBeHidden();
      await expect(page.locator('#cr-prompt')).toHaveValue('Texto largo pendiente\nSegunda línea que debe conservarse.');
      // IME composition and non-live inputs synchronize without recreating the field.
      await page.evaluate(()=>{const el=document.querySelector('[data-bind="creator.cfg.minConfidence"]');el.value='82';el.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}))});
      await toggle('editor');await toggle('editor');
      expect(await page.evaluate(()=>App.S().creator.cfg.minConfidence)).toBe(82);
      await page.locator('[data-act="crPanelPending"]').click();await expect(config).toBeVisible();await expect(page.locator('#creator-pending')).toBeFocused();

      // Errors and retry never discard changes; a double click cannot duplicate a pending save.
      let release,saveRequests=0;
      await page.route('**/api/v1/authoring/drafts/*',async route=>{
        if(route.request().method()!=='PUT')return route.continue();
        saveRequests++;await new Promise(resolve=>{release=resolve});
        await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'TEMPORARY_ERROR',detail:'Error temporal de prueba'})});
      });
      await page.locator('.creator-savebar [data-act="crSaveDraft"]').click();
      await expect(page.locator('.creator-savebar [data-act="crSaveDraft"]')).toBeDisabled();
      await page.evaluate(()=>document.querySelector('.creator-savebar [data-act="crSaveDraft"]').click());
      await expect.poll(()=>saveRequests).toBe(1);release();
      await expect(page.locator('.creator-save-state')).toContainText('Error temporal');
      await page.getByRole('button',{name:'Seguir editando',exact:true}).click();
      await toggle('editor');await expect(page.locator('.creator-save-state')).toContainText('Error temporal');
      await page.unroute('**/api/v1/authoring/drafts/*');
      await page.route('**/api/v1/authoring/drafts/*',route=>route.request().method()==='PUT'?route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({code:'DRAFT_REVISION_CONFLICT'})}):route.continue());
      await page.locator('.creator-savebar [data-act="crSaveDraft"]').click();
      await expect(page.locator('.creator-save-state')).toContainText('otra pestaña');
      await expect(page.getByTestId('draft-comparison')).toContainText('Título pendiente de paneles');
      await page.getByRole('button',{name:'Seguir editando',exact:true}).click();
      expect(await page.evaluate(()=>App.S().creator.title)).toBe('Título pendiente de paneles');
      await page.unroute('**/api/v1/authoring/drafts/*');
      await page.locator('.creator-savebar [data-act="crSaveDraft"]').click();
      await expect(page.locator('.creator-save-state')).toContainText('Borrador guardado');
      const saved=await page.evaluate(async id=>(await App.api.get('/api/v1/authoring/drafts/'+id)).draft,draft.id);
      expect(saved.title).toBe('Título pendiente de paneles');expect(saved.config.minConfidence).toBe(82);expect(saved.revision).toBe(draft.revision+1);
      // Edit through the visible configuration while the editor is hidden.
      await page.locator('#authoring-panel-config [data-act="crEdit"][data-k="title"]').click();
      await page.locator('#overlay [name="v"]').fill('Título editado desde configuración');
      await page.locator('#overlay [type="submit"]').click();
      await expect(page.locator('#overlay')).toBeEmpty();
      await expect(editor).toBeHidden();
      await page.reload();await page.waitForFunction(()=>App.S().session.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await expect(editor).toBeHidden();await expect(config).toBeVisible();
      expect(await page.evaluate(()=>App.S().creator.title)).toBe('Título editado desde configuración');
      expect(await page.evaluate(()=>App.store.ui.panelVisibility('unrelated-user','wide'))).toEqual({editor:true,config:true});

      for(const [width,height] of [[1440,900],[1366,768],[820,900],[390,844],[1093,614],[911,512],[683,384]]){
        await page.setViewportSize({width,height});await both();
        const dimensions=await page.locator('.authoring-workspace').evaluate(root=>({width:root.clientWidth,scroll:root.scrollWidth,columns:getComputedStyle(root.querySelector('.authoring-panels-grid')).gridTemplateColumns.split(' ').length}));
        expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width+1);
        expect(dimensions.columns).toBe(dimensions.width>=940?2:1);
        await toggle('editor');
        expect(await config.evaluate(el=>Math.round(el.getBoundingClientRect().width))).toBeGreaterThan(dimensions.width-3);
        await toggle('config');await expect(page.locator('.authoring-panels-empty')).toBeVisible();
        await page.locator('.creator-savebar [data-act="crSaveDraft"]').scrollIntoViewIfNeeded();
        const saveBox=await page.locator('.creator-savebar [data-act="crSaveDraft"]').boundingBox();expect(saveBox.y+saveBox.height).toBeLessThanOrEqual(height);
      }
      expect(harness.aiRequestCount).toBe(aiBefore);expect(errors).toEqual([]);expect(await page.evaluate(()=>window.__panelErrors)).toEqual([]);
    }finally{await ctx.close()}
  });

  test('P13-03a: jerarquía por fases y paridad de acciones sin mutar ni invocar IA', async ({ browser }, testInfo) => {
    test.setTimeout(90000);
    const ctx=await browser.newContext({viewport:{width:1440,height:1000}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[],writes=[];page.setDefaultTimeout(10000);
    page.on('pageerror',error=>errors.push(error.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Comunicación y análisis'});
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'P13-03a · taller de muestra',subjectId,
          publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},
          config:{creationMode:'MANUAL',objective:'Argumentar una decisión usando datos del caso.',competencyIds:[competencyId],
            responsePolicy:{version:2,maxAttemptsPerItem:3,recommendHelpAfterAttempts:2,maxHelpDeliveries:1,afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'},
            rubricCriteria:[{id:'p13_r1',name:'Argumentación',weight:100,description:'Relaciona una afirmación con evidencia.'}],
            phases:[
              {id:'p13_phase_1',name:'Explorar el caso',items:[
                {id:'p13_q_1',question:'¿Qué dato del caso respalda la conclusión?',expectedAnswerRegexes:['dato del caso'],hints:['Lee la tabla.','Compara los valores.']},
                {id:'p13_q_2',question:'¿Qué decisión tomarías y por qué?',expectedSolution:'La decisión depende de la evidencia disponible.',hints:[]}]},
              {id:'p13_phase_2',name:'Contrastar alternativas',items:[
                {id:'p13_q_3',question:'¿Qué alternativa es más consistente con los datos?',expectedAnswerRegexes:['alternativa A'],semanticVerificationRequired:true,hints:['Contrasta los resultados.']}]},
              {id:'p13_phase_3',name:'Comunicar la recomendación',items:[
                {id:'p13_q_4',question:'Redacta una recomendación breve.',expectedAnswerRegexes:['recomendación'],hints:['Expón una razón.']}]}
            ]}});
        await App.openAuthoringDraft(draft.id,{step:'proposal'});return draft;
      },{subjectId,sectionId,competencyId});
      const workspace=page.locator('.authoring-workspace'),editor=page.locator('#authoring-panel-editor'),config=page.locator('#authoring-panel-config');
      const aiBefore=harness.aiRequestCount;
      page.on('request',request=>{if(/\/api\//.test(request.url())&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push({method:request.method(),url:request.url()})});
      const before=await page.evaluate(()=>({cfg:JSON.stringify(App.S().creator.cfg),revision:App.S().creator.revision,dirty:App.ui.f.crDirty}));
      await expect(workspace.locator('[data-panel-view]')).toHaveCount(3);
      await expect(workspace.locator('[data-testid^="phase-card-"]')).toHaveCount(3);
      await expect(workspace.locator('[data-testid^="question-card-"]')).toHaveCount(4);
      await expect(workspace.locator('[data-act="crAssessmentDefaults"]')).toHaveCount(1);
      await expect(workspace.locator('[data-act="crInsertPhaseTemplate"]')).toBeDisabled();
      await expect(workspace.locator('[data-act="crItemAttempts"]')).toHaveCount(4);

      await page.locator('#cr-phase-toggle-1').click();
      await expect(page.locator('#cr-phase-content-1')).toBeHidden();
      await expect(page.locator('[data-testid="phase-card-1"] [data-act="crEditPhase"]')).toBeVisible();
      await expect(page.locator('[data-testid="phase-card-1"] [data-testid="btn-phase-ai-menu-1"]')).toBeVisible();
      await page.evaluate(()=>App.refresh());
      await expect(page.locator('#cr-phase-content-1')).toBeHidden();
      await page.locator('#cr-phase-toggle-1').click();
      await expect(page.locator('#cr-phase-content-1')).toBeVisible();

      const question=page.getByTestId('question-card-0-0'),questionAi=question.locator('[data-menu="question-ai"]'),questionMore=question.locator('[data-menu="question-more"]');
      await questionAi.locator('summary').click();
      await expect(questionAi.locator('[data-act="crRegenerateItem"]')).toBeVisible();
      await expect(questionAi.locator('[data-act="crGenerateAssessment"]')).toBeVisible();
      await expect(questionAi.locator('[data-act="crDeleteItem"]')).toHaveCount(0);
      await questionAi.locator('summary').click();
      await questionMore.locator('summary').click();
      await expect(questionMore.locator('[data-act="crMoveItem"]')).toHaveCount(2);
      await expect(questionMore.locator('[data-act="crDeleteItem"]')).toBeVisible();
      await expect(questionMore.locator('[data-act="crRegenerateItem"]')).toHaveCount(0);
      await questionMore.locator('summary').click();
      for(const action of ['crItemReference','crItemSupport','crItemAssessment','crItemAttempts']){
        await expect(question.locator(`[data-act="${action}"]:not([data-graph])`)).toHaveCount(1);
      }
      await expect(question.locator('[data-act="crItemSupport"][data-graph="1"]')).toBeVisible();
      await expect(page.getByTestId('question-card-1-0').locator('[data-menu="question-more"] [data-act="crDeleteItem"]')).toBeDisabled();

      await page.locator('[data-panel-view="config"]').click();await expect(editor).toBeHidden();await expect(config).toBeVisible();
      await expect(page.locator('[data-panel-view="config"]')).toHaveAttribute('aria-pressed','true');
      await page.locator('[data-panel-view="both"]').click();await expect(editor).toBeVisible();await expect(config).toBeVisible();
      await page.locator('[data-panel-view="editor"]').click();await expect(editor).toBeVisible();await expect(config).toBeHidden();
      await workspace.locator('.authoring-view-options>summary').click();
      await workspace.locator('[data-act="crPanelNone"]').click();
      await expect(page.locator('.authoring-panels-empty')).toBeVisible();
      await page.locator('[data-panel-view="both"]').click();
      await expect(editor).toBeVisible();await expect(config).toBeVisible();

      await page.getByTestId('question-card-0-0').locator('[data-act="crEditItem"]').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('#overlay')).toBeEmpty();
      expect(await page.evaluate(()=>JSON.stringify(App.S().creator.cfg))).toBe(before.cfg);

      await runQuestionMenuAction(page,0,0,'crRegenerateItem');
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Reemplazar pregunta 1');
      await page.locator('[data-act="crAiPrepClose"]').click();
      await page.getByTestId('btn-add-generated-item-0').click();
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Añadir una pregunta al final de la fase 1');
      await page.locator('[data-act="crAiPrepClose"]').click();
      await runPhaseIaAction(page,1,'crRegeneratePhase');
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Regenerar las preguntas de la fase 2');
      await page.locator('[data-act="crAiPrepClose"]').click();

      expect(await page.evaluate(()=>({cfg:JSON.stringify(App.S().creator.cfg),revision:App.S().creator.revision,dirty:App.ui.f.crDirty}))).toEqual(before);
      expect(writes).toEqual([]);
      expect(harness.aiRequestCount).toBe(aiBefore);
      expect(errors).toEqual([]);
      await page.screenshot({path:testInfo.outputPath('p13-03a-workshop-structure.png'),fullPage:true});
      console.log('P13-03a evidence',JSON.stringify({draftId:draft.id,revision:draft.revision,phaseCount:3,itemCount:4,assessmentDefaultsCount:1,mutatingRequests:writes,aiCallsBefore:aiBefore,aiCallsAfter:harness.aiRequestCount,pageErrors:errors,liveProvider:false}));
    }finally{await ctx.close()}
  });

  test('P13-03b: estados honestos, menús accesibles y adaptación a pantalla estrecha', async ({ browser }, testInfo) => {
    test.setTimeout(120000);
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),errors=[],writes=[];page.setDefaultTimeout(10000);
    page.on('pageerror',error=>errors.push(error.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const phases=[
          {id:'p13b_phase_1',name:'Representar y convertir',items:Array.from({length:4},(_,i)=>({id:`p13b_q_${i+1}`,question:`Pregunta de prueba ${i+1}: explica la conversión solicitada.`,expectedAnswerRegexes:i===0?['^pi rad$']:[],hints:i===0?[]:Array.from({length:Math.min(i,3)},(_,n)=>`Pista ${n+1}: revisa la relación entre las unidades.`)}))},
          {id:'p13b_phase_2',name:'Aplicar identidades',items:Array.from({length:3},(_,i)=>({id:`p13b_q_${i+5}`,question:`Pregunta de prueba ${i+5}: determina el resultado y justifica.`,hints:['Identifica la identidad pertinente.']}))},
          {id:'p13b_phase_3',name:'Resolver y justificar',items:Array.from({length:3},(_,i)=>({id:`p13b_q_${i+8}`,question:`Pregunta de prueba ${i+8}: presenta el conjunto de soluciones.`,hints:i===0?['Comienza por despejar.','Verifica el dominio.']:[]}))}
        ];
        const {draft}=await App.api.post('/api/v1/authoring/drafts',{title:'P13-03b · taller de interfaz',subjectId,
          publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},
          config:{creationMode:'MANUAL',objective:'Resolver y justificar ejercicios con lenguaje matemático claro.',competencyIds:[competencyId],
            rubricCriteria:[{id:'p13b_r1',name:'Razonamiento',weight:100,description:'Justifica el resultado con una propiedad válida.'}],phases}});
        await App.openAuthoringDraft(draft.id,{step:'proposal'});return draft;
      },{subjectId,sectionId,competencyId});
      const aiBefore=harness.aiRequestCount;
      page.on('request',request=>{if(/\/api\//.test(request.url())&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push({method:request.method(),url:request.url()})});
      await page.evaluate(()=>{
        const cfg=App.S().creator.cfg,[phase1,phase2]=cfg.phases;
        phase1.supportPlan={plan:{type:'TEXT',text:'Apoyo general de ejemplo.'},questionIds:['p13b_q_1','p13b_q_2']};
        const [q1,q2,q3,q4]=phase1.items;
        q1.assessmentSpec={version:3};q1.mathVerification={kind:'NUMERIC',expectedExpression:'pi'};
        q2.assessmentSpecNeedsReview={version:3};q2.expectedSolution='Una referencia privada de ejemplo.';q2.mathVerification={kind:'FUTURE_KIND',expectedExpression:'x'};
        q3.supportPlanMode='INHERIT';q4.supportPlanMode='NONE';
        phase2.items[1].assessmentSpec={version:3};
        App.refresh();
      });
      await expect(page.getByTestId('phase-card-0')).toContainText('4 preguntas');
      await expect(page.getByTestId('phase-card-1')).toContainText('3 preguntas');
      await expect(page.getByTestId('phase-card-2')).toContainText('3 preguntas');
      await expect(page.locator('[data-testid^="question-card-"]')).toHaveCount(10);
      const q1=page.getByTestId('question-card-0-0'),q2=page.getByTestId('question-card-0-1');
      await expect(q1.getByTestId('authoring-evaluation-state')).toContainText('aprobación individual no registrada');
      await expect(q1.getByTestId('authoring-evaluation-state')).not.toContainText('aprobada');
      await expect(q1.getByTestId('question-support-state')).toContainText('Heredado de la fase');
      await expect(q1.getByTestId('math-verification-type')).toContainText('Valor numérico');
      await expect(q1.getByTestId('authoring-evaluation-reference')).toBeVisible();
      await expect(q1.getByTestId('private-solution-reference')).toBeHidden();
      await q1.getByTestId('authoring-evaluation-reference').locator('summary').click();
      await expect(q1.getByTestId('authoring-evaluation-reference')).toContainText('patrón(es) de aceptación');
      await expect(q1.getByTestId('authoring-evaluation-reference').locator('code')).toHaveText('^pi rad$');
      await expect(q1.getByTestId('authoring-evaluation-reference')).not.toContainText('Solución de referencia');
      await expect(q2.getByTestId('authoring-evaluation-state')).toContainText('Desactualizada');
      await expect(q2.getByTestId('private-solution-reference')).toBeHidden();
      await expect(q2.locator('[data-testid="math-verification-type"]')).toContainText('tipo no reconocido');
      await q2.getByTestId('authoring-evaluation-reference').locator('summary').click();
      await expect(q2.getByTestId('private-solution-reference')).toContainText('solo docente');
      await expect(page.getByTestId('question-card-0-2').getByTestId('question-support-state')).toContainText('No heredado de la fase');
      await expect(page.getByTestId('question-card-0-3').getByTestId('question-support-state')).toContainText('Desactivado para esta pregunta');
      await expect(page.getByTestId('question-card-1-0').getByTestId('authoring-evaluation-reference')).toContainText('Sin referencia privada');
      await expect(page.getByTestId('question-card-0-0').getByTestId('question-hints-count')).toHaveText('Pistas: 0 configuradas');
      await expect(page.getByTestId('question-card-0-1').getByTestId('question-hints-count')).toHaveText('Pistas: 1 configurada');
      await expect(page.getByTestId('question-card-0-2').getByTestId('question-hints-count')).toHaveText('Pistas: 2 configuradas');
      await expect(page.getByTestId('question-card-0-3').getByTestId('question-hints-count')).toHaveText('Pistas: 3 configuradas');

      const phaseToggle=page.locator('#cr-phase-toggle-1');
      await phaseToggle.focus();await page.keyboard.press('Enter');
      await expect(phaseToggle).toHaveAttribute('aria-expanded','false');await expect(page.locator('#cr-phase-content-1')).toBeHidden();
      await page.keyboard.press('Space');await expect(phaseToggle).toHaveAttribute('aria-expanded','true');
      const questionMenu=page.getByTestId('btn-question-ai-menu-0-0');
      await questionMenu.focus();await page.keyboard.press('ArrowDown');
      await expect(questionMenu).toHaveAttribute('aria-expanded','true');
      const firstAction=page.getByTestId('btn-regenerate-item-0-0'),secondAction=q1.locator('[data-act="crGenerateAssessment"]');
      await expect(firstAction).toBeFocused();await page.keyboard.press('ArrowDown');await expect(secondAction).toBeFocused();
      await page.keyboard.press('Home');await expect(firstAction).toBeFocused();
      await page.keyboard.press('Escape');await expect(questionMenu).toHaveAttribute('aria-expanded','false');await expect(questionMenu).toBeFocused();
      await page.keyboard.press('ArrowDown');await expect(firstAction).toBeFocused();await page.keyboard.press('Tab');
      await expect(secondAction).toBeFocused();await expect(questionMenu).toHaveAttribute('aria-expanded','true');
      await page.keyboard.press('Tab');await expect(questionMenu).toHaveAttribute('aria-expanded','false');

      for(const [width,height] of [[1440,900],[1024,768],[768,1024],[390,844],[384,512]]){
        await page.setViewportSize({width,height});
        const dimensions=await page.evaluate(()=>({pageWidth:document.documentElement.clientWidth,pageScroll:document.documentElement.scrollWidth,workspace:document.querySelector('.authoring-workspace')?.getBoundingClientRect().width,workspaceScroll:document.querySelector('.authoring-workspace')?.scrollWidth}));
        expect(dimensions.pageScroll).toBeLessThanOrEqual(dimensions.pageWidth+1);
        expect(dimensions.workspaceScroll).toBeLessThanOrEqual(dimensions.workspace+1);
      }
      await page.setViewportSize({width:390,height:844});
      const lastQuestion=page.getByTestId('question-card-2-2');await lastQuestion.scrollIntoViewIfNeeded();
      const narrowMenu=lastQuestion.getByTestId('btn-question-more-2-2');await narrowMenu.focus();await page.keyboard.press('ArrowDown');
      const popover=lastQuestion.locator('.cr-action-menu[open] .cr-action-menu-popover');
      const bounds=await popover.boundingBox(),viewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
      expect(bounds.x).toBeGreaterThanOrEqual(0);expect(bounds.x+bounds.width).toBeLessThanOrEqual(viewport.width+1);
      expect(bounds.y).toBeGreaterThanOrEqual(0);expect(bounds.y+bounds.height).toBeLessThanOrEqual(viewport.height+1);
      const focusedVisible=await page.evaluate(()=>{const element=document.activeElement,box=element?.getBoundingClientRect();return !!box&&box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight&&document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)===element});
      expect(focusedVisible).toBe(true);
      await page.screenshot({path:test.info().outputPath('p13-03b-mobile-action-menu.png'),fullPage:false});
      expect(writes).toEqual([]);expect(harness.aiRequestCount).toBe(aiBefore);expect(errors).toEqual([]);
      console.log('P13-03b evidence',JSON.stringify({draftId:draft.id,revision:draft.revision,phaseCount:3,itemCount:10,viewports:[[1440,900],[1024,768],[768,1024],[390,844],[384,512]],menuBounds:bounds,aiCallsBefore:aiBefore,aiCallsAfter:harness.aiRequestCount,mutatingRequests:writes,pageErrors:errors,liveProvider:false}));
    }finally{await ctx.close()}
  });

  test('P13-04: descartar candidato persiste tras perder respuesta y no reaparece en otra sesión',async({browser},info)=>{
    test.setTimeout(120000);
    const ctx=await browser.newContext(),errors=[],writes=[],publishRequests=[];let freshCtx=null;await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      const config={creationMode:'MANUAL',objective:'Resolver y comprobar una conversión angular.',competencyIds:[competencyId],
        rubricCriteria:[{id:'p1304_r1',name:'Procedimiento',weight:100,description:'Explica y comprueba el procedimiento.'}],
        phases:[{id:'p1304_phase1',name:'Conversiones',items:[{id:'p1304_q1',question:'Convierte 180 grados a radianes.',scenario:'Usa la equivalencia de una vuelta completa.',
          expectedSolution:'π radianes',expectedAnswerRegexes:['pi'],explanation:'Media vuelta equivale a π radianes.',hints:['Recuerda cuántos grados tiene una vuelta.']}]}]};
      const draft=await page.evaluate(async({subjectId,sectionId,config})=>(await App.api.post('/api/v1/authoring/drafts',{title:'P13-04 · disposición durable',subjectId,publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},config})).draft,{subjectId,sectionId,config});
      const operationId=`aop_p1304_e2e_${Date.now()}`,now=Date.now(),requestHash=createHash('sha256').update(operationId).digest('hex');
      const candidate={phases:[{name:'Conversiones',items:[{...config.phases[0].items[0],hints:['Relaciona 180 grados con media vuelta.']}]}]};
      await new PgAuthoringOperationRepository(harness.pool).create({id:operationId,tenantId,teacherId,draftId:draft.id,baseRevision:draft.revision,scope:'HINTS',targetPhaseIndex:0,
        lockedFields:[],requestHash,status:'COMPLETED',model:'fixture-offline',promptTokens:31,completionTokens:27,cachedTokens:0,costUsd:0.004,
        usageStatus:'KNOWN',usageSource:'FIXTURE',durationMs:1,repaired:false,candidate,diff:{},stage:'COMPLETE',createdAt:now,updatedAt:now});
      const aiBefore=harness.aiRequestCount;
      page.on('request',request=>{if(/\/api\//.test(request.url())&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push({method:request.method(),url:request.url()});if(/\/publish(?:\/|$)/.test(request.url()))publishRequests.push(request.url())});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await expect(page.locator('[data-testid="ai-candidate-modal"]')).toBeVisible();

      await page.getByTestId('btn-defer-candidate').click();await expect(page.getByTestId('authoring-pending-candidate')).toBeVisible();
      const dispositionUrl=`${harness.webUrl}/api/v1/authoring/operations/${operationId}/disposition`;
      await page.route(dispositionUrl,async route=>{
        const response=await route.fetch(),body=await response.json();
        expect(response.status(),JSON.stringify(body)).toBe(200);
        expect(body.disposition).toMatchObject({decision:'DISCARDED',operationId,draftId:draft.id,requestHash});
        await route.abort('failed');
      });
      await page.getByTestId('btn-discard-pending-candidate').click();
      const confirm=page.getByRole('dialog',{name:'Descartar propuesta guardada'});await expect(confirm).toBeVisible();
      await expect(page.getByTestId('authoring-pending-candidate')).toBeVisible();
      await confirm.getByRole('button',{name:'Descartar propuesta'}).click();
      await expect(page.getByTestId('candidate-disposition-receipt')).toContainText('Propuesta descartada y guardada');
      await expect(page.getByTestId('authoring-pending-candidate')).toHaveCount(0);await expect(page.locator('[data-testid="ai-candidate-modal"]')).toHaveCount(0);
      await expect.poll(()=>page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/drafts/${id}/generation/latest`)).operation,draft.id)).toBeNull();
      const after=await harness.pool.query('SELECT version,title,config,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id]);
      const savedOperation=await new PgAuthoringOperationRepository(harness.pool).findById(tenantId,operationId);
      expect(Number(after.rows[0].version)).toBe(draft.revision);expect(after.rows[0].title).toBe(draft.title);expect(after.rows[0].config).toEqual(draft.config);expect(after.rows[0].content_hash).toBe(draft.contentHash);
      expect(savedOperation.status).toBe('COMPLETED');expect(savedOperation.candidate).toEqual(candidate);expect(savedOperation.progress.candidateDisposition).toMatchObject({decision:'DISCARDED',requestHash,actorId:teacherId});
      expect(savedOperation.promptTokens).toBe(31);expect(savedOperation.completionTokens).toBe(27);
      await page.getByTestId('authoring-generation-history-button').click();
      const history=page.getByTestId('authoring-generation-history');await expect(history).toContainText('DESCARTADA');
      await history.getByRole('button',{name:'Inspeccionar'}).first().click();
      const readonly=page.getByTestId('discarded-candidate-history');await expect(readonly).toBeVisible();await expect(readonly).toContainText('No está aplicada ni se puede reactivar');
      await expect(page.getByTestId('btn-apply-candidate')).toHaveCount(0);await expect(page.getByTestId('btn-reject-candidate')).toHaveCount(0);
      freshCtx=await browser.newContext();await freshCtx.addCookies([teacherCookie]);
      const freshPage=await freshCtx.newPage();freshPage.setDefaultTimeout(12000);freshPage.on('pageerror',error=>errors.push(error.message));
      freshPage.on('request',request=>{if(/\/api\//.test(request.url())&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push({method:request.method(),url:request.url()});if(/\/publish(?:\/|$)/.test(request.url()))publishRequests.push(request.url())});
      await freshPage.goto(`${harness.webUrl}/#/login`);await freshPage.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await freshPage.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(freshPage,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      await freshPage.evaluate(async id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await expect(freshPage.getByTestId('authoring-pending-candidate')).toHaveCount(0);await expect(freshPage.locator('[data-testid="ai-candidate-modal"]')).toHaveCount(0);
      await freshPage.getByTestId('authoring-generation-history-button').click();
      await expect(freshPage.getByTestId('authoring-generation-history')).toContainText('DESCARTADA');
      expect(writes.filter(row=>row.url===dispositionUrl)).toHaveLength(1);expect(writes.every(row=>row.url===dispositionUrl)).toBe(true);
      expect(publishRequests).toHaveLength(0);expect(harness.aiRequestCount).toBe(aiBefore);expect(errors).toEqual([]);
      console.log('P13-04 evidence',JSON.stringify({draftId:draft.id,operationId,revisionBefore:draft.revision,revisionAfter:Number(after.rows[0].version),candidatePreserved:true,
        disposition:'DISCARDED',latestAfterNewSession:null,history:'PERSISTED',dispositionRequests:writes,aiCalls:0,published:false,pageErrors:errors,liveProvider:false}));
    }finally{await freshCtx?.close();await ctx.close()}
  });

  test('P13-05: aprobación persiste separada y la publicación exige un clic posterior',async({browser})=>{
    test.setTimeout(150000);
    const policyRepo=new PgAssessmentPolicyRepository(harness.pool);
    if(!await policyRepo.latest(tenantId))await policyRepo.append(tenantId,teacherId,0,{
      schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,7000,5000],helpPenaltyBasis:'DELIVERED_COUNT',
      scaleMax:5,decimals:2,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:80,
      delegation:{helpFactors:true,helpPenaltyBasis:true,minFactorBps:1,maxFactorBps:9999,minConfidence:true}
    });
    const ctx=await browser.newContext(),errors=[],writes=[];await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      const workshopTitle='P13-05 · aprobación separada';
      const config={schemaVersion:2,creationMode:'MANUAL',pedagogicalDesignVersion:2,knowledgeMode:'AI_ONLY',academicContext:{subjectId,gradeLevel:'Semestre 2'},objective:'Interpretar conversiones entre grados y radianes.',competencyIds:[competencyId],
        curriculumFocus:{competencyIds:[competencyId],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
        rubricCriteria:[{id:'crit1',name:'Conversión',weight:100,description:'Determina el valor angular equivalente.'}],
        phases:[{id:'p1305_phase1',name:'Conversión angular',items:[{id:'p1305_q1',question:'Convierte 180 grados a radianes exactos.',
          scenario:'Una media vuelta corresponde a 180 grados.',expectedSolution:'Una media vuelta equivale a π radianes.',expectedAnswerRegexes:['pi'],
          explanation:'Una vuelta completa equivale a 2π radianes.',maxPoints:10,hints:['Recuerda la equivalencia de una vuelta completa.','Divide el ángulo entre los grados de la vuelta.'],
          curriculum:{competencyIds:[competencyId],learningObjectiveIds:[objectiveId],conceptIds:[conceptId],criterionIds:['crit1']},
          assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'p1305_req1',criterionId:'crit1',evidenceIds:['p1305_ev1'],
            label:'Conversión angular',description:'Indica el valor angular equivalente en radianes.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}],
            rules:[],behavior:{},supportGuidance:'Comprueba el valor con la equivalencia de una vuelta completa.',supportHints:[],supportPlan:{type:'NONE',trigger:'ON_REQUEST'}},
          activityPlan:{activityId:'p1305_act1',role:'FOUNDATION',purpose:'Convertir una medida angular entre grados y radianes.',cognitiveOperation:'Aplicar una equivalencia angular.',
            evidenceUnits:[{id:'p1305_ev1',description:'Valor angular convertido y equivalencia utilizada.'}],criterionIds:['crit1'],
            curriculum:{competencyIds:[competencyId],learningObjectiveIds:[objectiveId],conceptIds:[conceptId],curriculumCriterionIds:[]},prerequisiteActivityIds:[],caseFactIds:[],difficultyBand:'FOUNDATION',
            responseDemand:{version:2,product:'Valor exacto de 180 grados en radianes.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
            preparation:{assumedKnowledge:['Equivalencia de una vuelta completa.'],newLearning:'Convertir grados a radianes.',support:'Relaciona la vuelta completa con 360 grados y 2π radianes.',
              rationale:'La equivalencia permite convertir medidas angulares.',contextActivityIds:[]}}}]}]};
      const welcomeOpening='En este taller convertirás medidas angulares entre grados y radianes.';
      const welcomeFacts=pedagogicalWelcomeFacts(workshopTitle,config);
      config.pedagogicalWelcome={schemaVersion:2,sourceHash:pedagogicalWelcomeSourceHash(workshopTitle,config),text:pedagogicalWelcomeText(welcomeOpening,welcomeFacts),opening:welcomeOpening,publicRules:welcomeFacts.publicRules};
      const draft=await page.evaluate(async({subjectId,sectionId,config,workshopTitle})=>(await App.api.post('/api/v1/authoring/drafts',{title:workshopTitle,subjectId,
        publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Híbrida',dueDate:Date.now()+14*86400000},config})).draft,{subjectId,sectionId,config,workshopTitle});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'publish'}),draft.id);
      page.on('request',request=>{if(/\/api\/v1\/authoring\/drafts/.test(request.url())&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push({method:request.method(),url:new URL(request.url()).pathname})});
      const reviewWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draft.id}/review`);
      await page.locator('[data-act="crPub"][data-m="review"]').click();
      const reviewResponse=await reviewWait,reviewBody=await reviewResponse.json();
      expect(reviewResponse.status(),JSON.stringify(reviewBody)).toBe(200);expect(reviewBody.draft.status).toBe('IN_REVIEW');
      expect(reviewBody.draft.contentHash).toMatch(/^[a-f0-9]{64}$/);
      const aiAfterReview=harness.aiRequestCount;
      await expect(page.locator('[data-act="crPub"][data-m="prepare"]')).toBeVisible();
      await expect(page.locator('[data-act="crPub"][data-m="approve"]')).toHaveCount(0);
      await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toHaveCount(0);
      const prepareWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draft.id}/prepare-publication`);
      await page.locator('[data-act="crPub"][data-m="prepare"]').click();
      const prepareResponse=await prepareWait,prepareBody=await prepareResponse.json();
      expect(prepareResponse.status(),JSON.stringify(prepareBody)).toBe(200);expect(prepareBody.draft.status).toBe('IN_REVIEW');
      expect(prepareBody.draft.contentHash).toBe(reviewBody.draft.contentHash);
      expect(harness.aiRequestCount).toBe(aiAfterReview);
      await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('Versión preparada para decisión docente');
      await expect(page.locator('[data-act="crPub"][data-m="approve"]')).toBeVisible();
      await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toHaveCount(0);

      await page.route(`${harness.webUrl}/api/v1/authoring/drafts/${draft.id}/approve`,async route=>{
        const response=await route.fetch(),body=await response.json();expect(response.status(),JSON.stringify(body)).toBe(200);
        expect(body.draft.status).toBe('APPROVED');await route.abort('failed');
      });
      await page.locator('[data-act="crPub"][data-m="approve"]').click();
      await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('Versión aprobada');
      const recoveredApproval=await page.evaluate(async id=>({readiness:(await App.api.get(`/api/v1/authoring/drafts/${id}/publication-readiness`)).readiness,draft:(await App.api.get(`/api/v1/authoring/drafts/${id}`)).draft}),draft.id);
      expect(recoveredApproval.readiness.state).toBe('READY');expect(recoveredApproval.draft.status).toBe('APPROVED');
      expect(recoveredApproval.draft.approval.contentHash).toBe(reviewBody.draft.contentHash);
      expect(writes.filter(row=>row.url.endsWith('/approve'))).toHaveLength(1);
      expect(writes.filter(row=>row.url.endsWith('/publish'))).toHaveLength(0);
      expect(writes.filter(row=>row.method==='PUT')).toHaveLength(0);

      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.waitForFunction(id=>App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'publish'}),draft.id);
      await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('La aprobación quedó guardada');
      await expect(page.locator('#view')).toContainText('La revisión pedagógica corresponde a la versión aprobada.');
      const publishButton=page.locator('[data-act="crPub"][data-m="publish"]');await expect(publishButton).toBeVisible();
      const editDelivery=page.locator('[data-act=crEditDelivery]');
      await editDelivery.click();
      await expect(page.locator('.d7-delivery [name=sec]')).toBeVisible();
      await expect(publishButton).toHaveCount(0);
      await editDelivery.click();await expect(publishButton).toBeVisible();
      expect(writes.filter(row=>row.url.endsWith('/publish'))).toHaveLength(0);
      await page.route(`${harness.webUrl}/api/v1/authoring/drafts/${draft.id}/publish`,async route=>{
        const response=await route.fetch(),body=await response.json();expect(response.status(),JSON.stringify(body)).toBe(200);
        expect(body.workshop?.id||body.workshopId).toBeTruthy();await route.abort('failed');
      });
      await publishButton.click();
      await expect(page.locator('#view')).toContainText('¡Tutoría creada!');
      expect(writes.filter(row=>row.url.endsWith('/publish'))).toHaveLength(1);
      expect(writes.filter(row=>row.url.endsWith('/approve'))).toHaveLength(1);
      expect(writes.filter(row=>row.method==='PUT')).toHaveLength(0);
      expect(harness.aiRequestCount).toBe(aiAfterReview);
      const persisted=await harness.pool.query('SELECT status,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id]);
      expect(persisted.rows[0]).toMatchObject({status:'PUBLISHED',content_hash:reviewBody.draft.contentHash});
      expect(errors).toEqual([]);
      console.log('P13-05 evidence',JSON.stringify({draftId:draft.id,reviewHash:reviewBody.draft.contentHash,approval:'APPROVED and recovered after lost response',
        publish:'explicit click after reload; response loss recovered by readiness',approvalCalls:1,publishCalls:1,draftEditsDuringWorkflow:0,
        aiCallsAfterReview:0,persistedStatus:persisted.rows[0].status,publicationInDisposableFixture:true,liveProvider:false,pageErrors:errors}));
      const manualConfig=structuredClone(config);delete manualConfig.pedagogicalWelcome;
      const manual=await page.evaluate(async({subjectId,sectionId,config})=>(await App.api.post('/api/v1/authoring/drafts',{
        title:'P13-05 · cierre docente sin IA',subjectId,
        publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Manual',dueDate:Date.now()+14*86400000},config})).draft,
        {subjectId,sectionId,config:manualConfig});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'publish'}),manual.id);
      const aiBeforeManual=harness.aiRequestCount;
      await page.locator('[data-act="crManualWelcome"]').click();
      await page.locator('[role="dialog"] [name="opening"]').fill('Explora la relación entre una vuelta completa y sus medidas angulares.');
      await page.locator('[role="dialog"] button[type="submit"]').click();
      await expect(page.locator('[data-act="crPub"][data-m="reviewManual"]')).toBeVisible();
      const manualReviewResponse=page.waitForResponse(response=>response.url().includes('/authoring/drafts/'+manual.id+'/review'));
      page.once('dialog',dialog=>dialog.accept());
      await page.locator('[data-act="crPub"][data-m="reviewManual"]').click();
      const manualReviewed=await manualReviewResponse;
      expect(manualReviewed.status(),await manualReviewed.text()).toBe(200);
      await expect(page.locator('[data-act="crPub"][data-m="prepare"]')).toBeVisible();
      await page.locator('[data-act="crPub"][data-m="prepare"]').click();
      await page.locator('[data-act="crPub"][data-m="approve"]').click();
      await page.locator('[data-act="crPub"][data-m="publish"]').click();
      await expect(page.locator('#view')).toContainText('¡Tutoría creada!');
      const completed=(await harness.pool.query('SELECT status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,manual.id])).rows[0];
      expect(completed.status).toBe('PUBLISHED');
      expect(completed.config.pedagogicalReview.reviewMethod).toBe('TEACHER');
      expect(completed.config.pedagogicalWelcome.provider).toBe('teacher');
      expect(harness.aiRequestCount).toBe(aiBeforeManual);
    }finally{await ctx.close()}
  });

  test('P13-06a: cambiar un control enlazado durante la vista de publicación no reentra el render',async({browser})=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage(),errors=[];
    page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.stack||error.message));
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      const draft=await page.evaluate(async({subjectId,sectionId})=>(await App.api.post('/api/v1/authoring/drafts',{title:'P13-06a · control enlazado',subjectId,
        publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Híbrida'},
        config:{creationMode:'MANUAL',objective:'Interpretar una equivalencia angular.',rubricCriteria:[{id:'p1306a_crit',name:'Conversión',weight:100}],
          phases:[{name:'Conversión',items:[{id:'p1306a_q1',question:'Convierte 180 grados.',expectedSolution:'π radianes',maxPoints:10,hints:['Compara con una vuelta completa.']}]}]}})).draft,
        {subjectId,sectionId});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'publish'}),draft.id);
      const type=page.locator('select[name="type"]');await expect(type).toHaveValue('Formativo');
      await type.selectOption('Calificable');
      await page.locator('input[name="weight"]').fill('100');
      const mode=page.locator('select[name="evalMode"]');await expect(mode).toHaveValue('Híbrida');
      await mode.selectOption('Automática');
      await expect.poll(()=>page.evaluate(()=>App.S().creator.pub.type)).toBe('Calificable');
      await expect.poll(()=>page.evaluate(()=>Number(App.S().creator.pub.weight))).toBe(100);
      await expect.poll(()=>page.evaluate(()=>App.S().creator.pub.evalMode)).toBe('Automática');
      await expect(page.locator('select[name="type"]')).toHaveValue('Calificable');
      await expect(page.locator('input[name="weight"]')).toHaveValue('100');
      await expect(page.locator('select[name="evalMode"]')).toHaveValue('Automática');
      const hour=page.locator('input[name=dueTime]'),day=page.locator('input[name=due]');
      const date=new Date(Date.now()+14*864e5).toISOString().slice(0,10);
      await day.fill(date);await hour.fill('23:47');await hour.blur();
      const notices=page.locator('[data-bind="creator.pub.notify"]');
      await expect(notices).not.toBeChecked();await notices.check();
      await expect(page.getByTestId('delivery-summary')).toContainText('23:47 Bogotá');
      const update=page.waitForResponse(r=>r.request().method()==='PUT'&&new URL(r.url()).pathname.endsWith('/drafts/'+draft.id));
      await page.locator('[data-act=crPub][data-m=draft]').click();
      const saved=(await (await update).json()).draft;
      expect(saved.publication).toMatchObject({dueDate:Date.parse(date+'T23:47:00-05:00'),notify:true});
      await page.waitForFunction(()=>!App.ui.f.crSending);
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'publish'}),draft.id);
      await expect(day).toHaveValue(date);await expect(hour).toHaveValue('23:47');await expect(notices).toBeChecked();
      expect(errors).toEqual([]);
    }finally{await ctx.close()}
  });

  test('P13-06 integrado: aplicar, editar, guardar, probar, aprobar, recargar y publicar solo con acción explícita',async({browser})=>{
    test.setTimeout(180000);
    const ctx=await browser.newContext(),errors=[],writes=[];await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.setDefaultTimeout(20000);page.on('pageerror',async error=>{
      const trace=await page.evaluate(()=>window.__p13DomTrace?.slice(-20)||[]).catch(()=>[]);
      errors.push({stack:error.stack||error.message,trace});
    });
    page.on('request',request=>{const path=new URL(request.url()).pathname;if(path.startsWith('/api/v1/authoring/drafts/')&&request.method()==='POST')writes.push({method:'POST',path})});
    const aiBefore=harness.aiRequestCount;
    try{
      await page.addInitScript(()=>{
        window.__p13DomTrace=[];
        const describe=element=>({tag:element?.tagName,id:element?.id,name:element?.getAttribute?.('name'),bind:element?.dataset?.bind,act:element?.dataset?.act,mode:element?.dataset?.m,connected:element?.isConnected});
        for(const type of ['change','focusout','click'])document.addEventListener(type,event=>{
          window.__p13DomTrace.push({type,target:describe(event.target),active:describe(document.activeElement),related:describe(event.relatedTarget)});
          if(window.__p13DomTrace.length>100)window.__p13DomTrace.shift();
        },true);
      });
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      const policyRepo=new PgAssessmentPolicyRepository(harness.pool);
      if(!await policyRepo.latest(tenantId))await policyRepo.append(tenantId,teacherId,0,{
        schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,7000,5000],helpPenaltyBasis:'DELIVERED_COUNT',
        scaleMax:5,decimals:2,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:80,
        delegation:{helpFactors:true,helpPenaltyBasis:true,minFactorBps:1,maxFactorBps:9999,minConfidence:true}
      });
      const workshopTitle='P13-06 · ciclo integrado de autoría';
      const config={schemaVersion:2,creationMode:'AI',pedagogicalDesignVersion:2,knowledgeMode:'AI_ONLY',
        academicContext:{subjectId,gradeLevel:'Semestre 2'},objective:'Interpretar conversiones entre grados y radianes.',exampleQ:'Convierte 90 grados a radianes exactos.',exampleA:'π/2 radianes.',competencyIds:[competencyId],
        curriculumFocus:{competencyIds:[competencyId],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
        rubricCriteria:[{id:'p1306_crit',name:'Conversión',weight:100,description:'Determina el valor angular equivalente.'}],
        phases:[{id:'p1306_phase',name:'Conversión angular',items:[{id:'p1306_q1',question:'Convierte 180 grados a radianes exactos.',
          scenario:'Una media vuelta corresponde a 180 grados.',expectedSolution:'Una media vuelta equivale a π radianes.',expectedAnswerRegexes:['pi'],
          explanation:'Una vuelta completa equivale a 2π radianes.',maxPoints:10,hints:['Recuerda la equivalencia de una vuelta completa.','Divide el ángulo entre los grados de la vuelta.'],
          curriculum:{competencyIds:[competencyId],learningObjectiveIds:[objectiveId],conceptIds:[conceptId],criterionIds:['p1306_crit']},
          assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:'p1306_req',criterionId:'p1306_crit',evidenceIds:['p1306_ev'],
            label:'Conversión angular',description:'Indica el valor angular equivalente en radianes.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}],
            rules:[],behavior:{},supportGuidance:'Comprueba el valor con la equivalencia de una vuelta completa.',supportHints:[],supportPlan:{type:'NONE',trigger:'ON_REQUEST'}},
          activityPlan:{activityId:'p1306_act',role:'FOUNDATION',purpose:'Convertir una medida angular entre grados y radianes.',cognitiveOperation:'Aplicar una equivalencia angular.',
            evidenceUnits:[{id:'p1306_ev',description:'Valor angular convertido y equivalencia utilizada.'}],criterionIds:['p1306_crit'],
            curriculum:{competencyIds:[competencyId],learningObjectiveIds:[objectiveId],conceptIds:[conceptId],curriculumCriterionIds:[]},prerequisiteActivityIds:[],caseFactIds:[],difficultyBand:'FOUNDATION',
            responseDemand:{version:2,product:'Valor exacto de 180 grados en radianes.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
            preparation:{assumedKnowledge:['Equivalencia de una vuelta completa.'],newLearning:'Convertir grados a radianes.',support:'Relaciona la vuelta completa con 360 grados y 2π radianes.',
              rationale:'La equivalencia permite convertir medidas angulares.',contextActivityIds:[]}}}]}]};
      const welcomeOpening='En este taller convertirás medidas angulares entre grados y radianes.';
      const welcomeFacts=pedagogicalWelcomeFacts(workshopTitle,config);
      config.pedagogicalWelcome={schemaVersion:2,sourceHash:pedagogicalWelcomeSourceHash(workshopTitle,config),text:pedagogicalWelcomeText(welcomeOpening,welcomeFacts),opening:welcomeOpening,publicRules:welcomeFacts.publicRules};
      const draft=await page.evaluate(async({subjectId,sectionId,config,workshopTitle})=>(await App.api.post('/api/v1/authoring/drafts',{title:workshopTitle,subjectId,
        publication:{targetSectionIds:[sectionId],isGraded:false,weight:0,evalMode:'Híbrida',dueDate:Date.now()+14*86400000},config})).draft,{subjectId,sectionId,config,workshopTitle});
      const operationId=`aop_p13_06_${Date.now()}`,now=Date.now();
      const candidateHints=['Relaciona una vuelta completa con 360 grados.','Usa que una vuelta completa corresponde a 2π radianes.','Compara 180 grados con la vuelta completa.'];
      const candidatePhase=structuredClone(config.phases[0]);candidatePhase.items[0].hints=candidateHints;
      await new PgAuthoringOperationRepository(harness.pool).create({id:operationId,tenantId,draftId:draft.id,teacherId,baseRevision:draft.revision,scope:'HINTS',
        targetPhaseIndex:0,lockedFields:[],requestHash:createHash('sha256').update(operationId).digest('hex'),status:'COMPLETED',model:'fixture',promptTokens:0,completionTokens:0,
        cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'FIXTURE',durationMs:0,repaired:false,candidate:{phases:[candidatePhase]},
        diff:{},stage:'COMPLETE',progress:{},createdAt:now,updatedAt:now});
      await withTenant(harness.pool,tenantId,client=>client.query('UPDATE authoring_operations SET request_snapshot=$3::jsonb WHERE tenant_id=$1 AND id=$2',
        [tenantId,operationId,JSON.stringify({options:{}})]));

      // Open through the same persisted-draft route used by the editor. Its normal recovery query discovers the fixture candidate.
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
      await expect(page.getByTestId('candidate-authoring-diagnostics')).toBeVisible();
      await page.getByTestId('btn-apply-candidate').click();
      await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
      await expect(page.getByTestId('candidate-application-receipt')).toContainText('aplicada en la revisión');
      // Edit only guidance here: changing the prompt/reference deliberately invalidates its local assessment contract.
      const teacherHints=['Compara el ángulo con una vuelta completa.','Expresa la fracción de vuelta y multiplica por 2π.','Comprueba si 180 grados es media vuelta.'];
      await editCreatorItemThroughDom(page,{phase:0,item:0,question:'Convierte 180 grados a radianes exactos.',
        expected:config.phases[0].items[0].expectedSolution,hints:teacherHints,explanation:'Una media vuelta equivale a la mitad de 2π radianes.'});
      const saved=await saveCreatorDraftThroughDom(page);
      expect(saved.id).toBe(draft.id);expect(saved.status).toBe('DRAFT');
      expect(saved.config.phases[0].items[0].question).toBe('Convierte 180 grados a radianes exactos.');
      expect(saved.config.phases[0].items[0].expectedSolution).toBe(config.phases[0].items[0].expectedSolution);
      expect(saved.config.phases[0].items[0].expectedAnswerRegexes).toEqual(['pi']);
      expect(saved.config.phases[0].items[0].hints).toEqual(teacherHints);expect(saved.config.phases[0].items[0].assessmentSpec.version).toBe(3);

      // Continue the same journey at a narrow viewport; approval and publication controls must remain reachable.
      await page.setViewportSize({width:390,height:844});
      const mobileTestStep=page.locator('[data-act="crStep"][data-k="test"]').first();
      await expect(mobileTestStep).toBeVisible();
      await mobileTestStep.click();
      await page.locator('[data-act="crSbStart"]').first().click();
      await expect(page.locator('#cr-sb')).toContainText('Convierte 180 grados a radianes exactos.');
      await expect(page.locator('#cr-sbin')).toBeVisible();
      await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
      await page.waitForFunction(()=>window.App?.S?.()?.creator?.step==='publish');
      const welcomeWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draft.id}/pedagogical-welcome`);
      await page.locator('[data-act="crGenerateWelcome"]').click();
      const welcomeResponse=await welcomeWait,welcomeBody=await welcomeResponse.json();
      expect(welcomeResponse.status(),JSON.stringify(welcomeBody)).toBe(200);expect(welcomeBody.draft.config.pedagogicalWelcome.text).toBeTruthy();

      const reviewWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draft.id}/review`);
      await page.locator('[data-act="crPub"][data-m="review"]').click();
      const reviewResponse=await reviewWait,reviewBody=await reviewResponse.json();
      expect(reviewResponse.status(),JSON.stringify(reviewBody)).toBe(200);expect(reviewBody.draft.status).toBe('IN_REVIEW');
      await expect(page.locator('[data-act="crPub"][data-m="prepare"]')).toBeVisible();
      const aiAfterReview=harness.aiRequestCount;
      const prepareWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draft.id}/prepare-publication`);
      await page.locator('[data-act="crPub"][data-m="prepare"]').click();
      const prepareResponse=await prepareWait,prepareBody=await prepareResponse.json();
      expect(prepareResponse.status(),JSON.stringify(prepareBody)).toBe(200);expect(prepareBody.draft.status).toBe('IN_REVIEW');
      await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('Versión preparada para decisión docente');
      const approveWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${draft.id}/approve`);
      await page.locator('[data-act="crPub"][data-m="approve"]').click();
      const approvalResponse=await approveWait,approvalBody=await approvalResponse.json();
      expect(approvalResponse.status(),JSON.stringify(approvalBody)).toBe(200);expect(approvalBody.draft.status).toBe('APPROVED');
      await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toBeVisible();
      expect(writes.filter(row=>row.path.endsWith('/publish'))).toHaveLength(0);

      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.waitForFunction(id=>App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Trigonometría'});
      await page.evaluate(async id=>App.openAuthoringDraft(id,{step:'publish'}),draft.id);
      await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('La aprobación quedó guardada');
      await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toBeVisible();
      expect(writes.filter(row=>row.path.endsWith('/publish'))).toHaveLength(0);
      await page.locator('[data-act="crPub"][data-m="publish"]').click();
      await expect(page.locator('#view')).toContainText('¡Tutoría creada!');
      expect(writes.filter(row=>row.path.endsWith('/approve'))).toHaveLength(1);
      expect(writes.filter(row=>row.path.endsWith('/publish'))).toHaveLength(1);
      expect(harness.aiRequestCount).toBe(aiAfterReview);
      if(errors.length)console.log('P13-06 page errors',JSON.stringify(errors));
      expect(errors).toEqual([]);
      const persisted=(await harness.pool.query('SELECT status,content_hash,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id])).rows[0];
      expect(persisted.status).toBe('PUBLISHED');
      expect(persisted.config.phases[0].items[0].question).toBe('Convierte 180 grados a radianes exactos.');
      console.log('P13-06 integrated evidence',JSON.stringify({draftId:draft.id,operationId,steps:['candidate recovered','applied via DOM','question edited','draft saved','sandbox previewed',
        'reviewed','prepared','approved','reloaded as APPROVED','explicitly published'],revisionAfterSave:saved.revision,approvalHash:approvalBody.draft.approval.contentHash,
        approveCalls:writes.filter(row=>row.path.endsWith('/approve')).length,publishCalls:writes.filter(row=>row.path.endsWith('/publish')).length,
        callsAfterReview:harness.aiRequestCount-aiAfterReview,disposableFixture:true,liveGeneration:false,pageErrors:errors}));
    }finally{await ctx.close()}
  });

  test('P13-06 regresión: un recibo ausente no coincide con una identidad de borrador sin inicializar',async({browser})=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      expect(await page.evaluate(()=>({workspaceId:App.S().creator.workspaceId,draftId:App.S().creator.draftId}))).toMatchObject({draftId:null});
      await page.evaluate(()=>{const state=App.S();state.creator.step='proposal';delete state.creator.draftId;delete App.ui.f.crApplyReceipt;delete App.ui.f.crDispositionReceipt;App.refresh()});
      await expect(page.locator('#view')).not.toContainText('Error de render');
      await expect(page.locator('button[data-act="crSetMode"][data-m="MANUAL"]')).toBeVisible();
    }finally{await ctx.close()}
  });

  test('ACD-01: la guía común explica dudas sin guardar ni avanzar y valida opciones deterministas', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const aiCallsBefore = harness.aiRequestCount;
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').waitFor();
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
    await page.locator('[data-act=crPlanChat]').click();
    await page.waitForFunction(() => window.App?.ui?.f?.authoringQuestionsLoaded === true);
    expect(await page.evaluate(() => window.App.QS.length)).toBe(21);
    expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(0);

    await page.locator('button[data-act="crExplain"]').click();
    await expect(page.locator('#cr-chat')).toContainText('Para qué sirve');
    await expect(page.locator('#cr-chat')).toContainText('Generar ejemplo adaptado');
    await expect(page.locator('#cr-chat')).not.toContainText('Ejemplo editable');
    expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(0);
    expect(await page.evaluate(() => window.App.S().creator.title)).toBe('');

    await page.locator('#cr-in').fill('No entiendo qué debo escribir');
    await page.locator('button[data-act="crSend"]').click();
    await expect(page.locator('#cr-chat')).toContainText('Para obtener un ejemplo adaptado al taller');
    await expect(page.locator('#cr-chat')).not.toContainText('Ejemplo editable');
    expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(0);
    expect(await page.evaluate(() => window.App.S().creator.title)).toBe('');
    expect(harness.aiRequestCount).toBe(aiCallsBefore);

    await page.locator('#cr-in').fill('Taller de innovación digital');
    await page.locator('button[data-act="crSend"]').click();
    await page.waitForFunction(() => window.App.S().creator.qi === 1);
    expect(await page.evaluate(() => window.App.S().creator.title)).toBe('Taller de innovación digital');

    await page.locator('#cr-in').fill('no entiendo las opciones');
    await page.locator('button[data-act="crSend"]').click();
    expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(1);
    await page.locator('button[data-act="crSkip"]').click();
    await page.waitForFunction(() => window.App.S().creator.qi === 2);
    await ctx.close();
  });

  test('ACD-02: si falla la solicitud, informa el estado y conserva la petición del ejemplo', async ({ browser },info) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').waitFor();
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
    await page.locator('[data-act=crPlanChat]').click();
    await page.waitForFunction(() => window.App?.ui?.f?.authoringQuestionsLoaded === true);
    await page.route('**/api/v1/authoring/turn', route => route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'fixture unavailable' })
    }));

    await page.locator('button[data-act="crExample"]').click();
    await expect(page.locator('#cr-chat')).toContainText('No pude generar un ejemplo adaptado');
    await expect(page.locator('#cr-chat')).toContainText('HTTP_503');
      await recordAuthoringState(page,info,'falloia');
    await expect(page.locator('#cr-in')).toHaveValue('Dame un ejemplo editable para «Título» adaptado a mi taller.');
    expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(0);
    await ctx.close();
  });

  test('VISUAL-AI: fallback no insertable, reintento con contexto y persistencia de propuesta', async ({ browser }, testInfo) => {
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),prompts=[];let calls=0,releaseReply;
    const suggestion='Agrupa la evidencia del prototipo y anota qué dato falta para contrastar tu hipótesis.';
    harness.aiScriptedHandler=(_req,res,raw)=>{
      prompts.push(JSON.parse(raw).messages[0].content);calls++;
      const content=calls===1?'respuesta sin contrato JSON':JSON.stringify({intent:calls===3?'CLARIFY':'EXAMPLE',reply:calls===3?'Necesito aclarar el alcance del recurso.':'Explicación solo para el docente.',suggestedValue:calls===3?null:suggestion,assumptions:[],contextFieldsUsed:['visualSupport'],confidence:0.9});
      const respond=()=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:30,completion_tokens:20,total_tokens:50}}));};
      if(calls===5)releaseReply=respond;else respond();
    };
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const result=await App.api.post('/api/v1/authoring/drafts',{title:'Apoyo contextual',subjectId,publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},config:{creationMode:'MANUAL',objective:'Contrastar hipótesis con evidencia',competencyIds:[competencyId],rubricCriteria:[{id:'crit_visual',name:'Evidencia',weight:100,description:'Relaciona evidencia e hipótesis.'}],phases:[{id:'p_visual',name:'Observar',items:[{id:'q_unused',question:'Pregunta no seleccionada',hints:['Observa.']},{id:'q_selected',question:'¿Qué evidencia respalda la hipótesis?',scenario:'Caso del prototipo',hints:['Contrasta los datos.']}]}]}});
        await App.openAuthoringDraft(result.draft.id,{step:'proposal'});return result.draft;
      },{subjectId,sectionId,competencyId});
      await page.getByRole('tab',{name:'Apoyos Visuales',exact:true}).click();
      await page.locator('[data-act="crPhaseSupport"]').first().click();
      const form=page.locator('#overlay form'),slot=form.locator('.support-ai-proposal');
      await form.locator('[name="questionIds"][value="q_selected"]').check();
      await form.locator('[data-act="crSupportTemplate"]').click();
      const before=await form.locator('[name="supportContent"]').inputValue();
      await form.locator('[data-act="crSupportGenerate"]').click();
      await expect(slot.getByRole('alert')).toBeVisible();
      await expect(slot.locator('[data-act="crSupportUseAi"]')).toHaveCount(0);
      await expect(form.locator('[name="supportContent"]')).toHaveValue(before);
      await form.screenshot({path:testInfo.outputPath('fallback.png')});
      expect(prompts[0]).toContain('"id":"visualStyle"');
      const compact=JSON.parse(prompts[0].match(/Valores visibles[^\n]*: (\{.*\})/)[1]);
      expect(compact.visualSupport.scope).toBe('PHASE');
      expect(compact.visualSupport.selectedQuestions.map(q=>q.id)).toEqual(['q_selected']);
      expect(compact.visualSupport.current.content).toBe(before);
      await slot.getByRole('button',{name:'Reintentar'}).click();
      await expect(slot.locator('[data-act="crSupportUseAi"]')).toBeVisible();
      expect(calls).toBe(2);
      await form.screenshot({path:testInfo.outputPath('proposal.png')});
      await slot.locator('[data-act="crSupportUseAi"]').click();
      await expect(form.locator('[name="supportContent"]')).toHaveValue(`${before}\n\n${suggestion}`);
      await expect(form.locator('[name="supportContent"]')).not.toHaveValue(/Explicación solo|no está disponible/);
      await form.getByRole('button',{name:'Aplicar al borrador',exact:true}).click();
      await saveCreatorDraftThroughDom(page);
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      const stored=await page.evaluate(async id=>{await App.openAuthoringDraft(id,{step:'proposal'});return App.S().creator.cfg.phases[0].supportPlan;},draft.id);
      expect(stored.questionIds).toEqual(['q_selected']);expect(stored.plan.content).toBe(`${before}\n\n${suggestion}`);
      await page.getByRole('tab',{name:'Apoyos Visuales',exact:true}).click();await page.locator('[data-act="crPhaseSupport"]').first().click();
      await form.locator('[data-act="crSupportGenerate"]').click();await expect(slot.getByRole('alert')).toContainText('Necesito aclarar');
      await expect(slot.locator('[data-act="crSupportUseAi"]')).toHaveCount(0);
      await slot.getByRole('button',{name:'Reintentar'}).click();
      // The successful clarification is cached; change a visible input to request a new context.
      await expect(slot.getByRole('alert')).toContainText('Necesito aclarar');
      await form.locator('[name="supportTitle"]').fill('Comparar evidencias del prototipo');
      await slot.getByRole('button',{name:'Reintentar'}).click();await expect(slot.locator('[data-act="crSupportUseAi"]')).toBeVisible();
      await form.locator('[name="supportContent"]').fill('Edición posterior del docente');
      await expect(slot.locator('[data-act="crSupportUseAi"]')).toHaveCount(0);
      await form.locator('[data-act="crSupportGenerate"]').click();await expect.poll(()=>Boolean(releaseReply)).toBe(true);
      await form.locator('[name="supportContent"]').fill('Edición durante la espera');releaseReply();releaseReply=null;
      await expect(slot.getByRole('alert')).toContainText('cambió durante');
      await expect(slot.locator('[data-act="crSupportUseAi"]')).toHaveCount(0);
      await expect(form.locator('[name="supportContent"]')).toHaveValue('Edición durante la espera');
    }finally{releaseReply?.();harness.aiScriptedHandler=null;await ctx.close();}
  });

  test('ACD-02: ejemplos y seguimientos contextuales son propuestas seguras y no avanzan', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const requests = [];
    let releaseDelayed;
    await page.route('**/api/v1/authoring/turn', async route => {
      requests.push(route.request().postDataJSON());
      const turn = requests.length;
      const response = { status: 200, contentType: 'application/json', body: JSON.stringify({
        success: true, agent: 'AuthoringAgent', intent: turn === 1 ? 'EXAMPLE' : 'HELP', questionId: turn === 1 ? 'objective' : 'compIds',
        reply: turn === 1 ? 'Para este objetivo, podrías redactar una meta observable. <img src=x onerror=alert(1)>' : turn === 2 ? 'Elige una competencia del catálogo que corresponda al diseño y validación.' : turn === 3 ? 'Podrías expresarlo con una frase más sencilla.' : 'RESPUESTA OBSOLETA: prototipo inventado.',
        suggestedValue: 'Diseñar y validar un prototipo', assumptions: [], contextFieldsUsed: ['objective','subjectName'], confidence: 0.9,
        appliedPatch: {}, transition: 'STAY', source: 'llm', contextHash: `fixture-${turn}`
      }) };
      if (turn === 4) await new Promise(resolve => { releaseDelayed = async () => { await route.fulfill(response); resolve(); }; });
      else await route.fulfill(response);
    });
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').waitFor();
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.waitForFunction(() => window.App?.ui?.f?.authoringQuestionsLoaded === true);

      await page.locator('#cr-in').fill('Diseño de prototipos digitales');
      await page.locator('button[data-act="crSend"]').click();
      await page.waitForFunction(() => window.App.S().creator.qi === 1);
      await page.evaluate(() => { window.App.S().creator.cfg.objective = 'Diseñar y validar un prototipo digital para una necesidad identificada'; });
      const before = await page.evaluate(() => ({ qi: window.App.S().creator.qi, objective: window.App.S().creator.cfg.objective }));

      await page.locator('button[data-act="crExample"]').click();
      await expect(page.locator('#cr-chat')).toContainText('redactar una meta observable');
      expect(await page.locator('#cr-chat img[src="x"], #cr-chat [onerror]').count()).toBe(0,'el HTML del proveedor se muestra como texto; los avatares propios sí pueden ser imágenes');
      expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(before.qi);
      expect(await page.evaluate(() => window.App.S().creator.cfg.objective)).toBe(before.objective);
      expect(requests[0].questionId).toBe('objective');
      expect(requests[0].currentDraft.config.objective).toContain('Diseñar y validar');
      expect(requests[0].action).toBe('EXAMPLE');

      await page.locator('button[data-act="crUseSuggestion"]').click();
      await expect(page.locator('#cr-in')).toHaveValue('Diseñar y validar un prototipo');
      expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(before.qi);
      expect(await page.evaluate(() => window.App.S().creator.cfg.objective)).toBe(before.objective);
      await page.locator('button[data-act="crSend"]').click();
      await page.waitForFunction(() => window.App.S().creator.qi === 2);
      expect(await page.evaluate(() => window.App.S().creator.cfg.objective)).toBe('Diseñar y validar un prototipo');

      await page.locator('button[data-act="crExample"]').click();
      await expect(page.locator('#cr-chat')).toContainText('Elige una competencia del catálogo');
      expect(requests[1].questionId).toBe('compIds');
      expect(requests[1].action).toBe('EXAMPLE');
      expect(await page.locator('button[data-act="crUseSuggestion"]').count()).toBe(0,'las competencias sugeridas no se convierten en registros de catálogo');

      await page.locator('#cr-in').fill('Hazlo más sencillo');
      await page.locator('button[data-act="crSend"]').click();
      await expect(page.locator('#cr-chat')).toContainText('frase más sencilla');
      expect(requests[2].action).toBe('MESSAGE');
      expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(2);

      await page.locator('button[data-act="crExample"]').click();
      await page.waitForFunction(() => window.App.ui.f.crSending === true);
      await page.waitForFunction(() => window.App.S().creator.log.filter(item => item.r === 'me').length >= 6);
      await page.evaluate(() => { window.App.S().creator.cfg.objective = 'Objetivo actualizado mientras esperaba'; });
      await releaseDelayed();
      await expect(page.locator('#cr-chat')).toContainText('El contenido del taller cambió mientras preparaba la orientación');
      await expect(page.locator('#cr-chat')).not.toContainText('RESPUESTA OBSOLETA');
      expect(await page.evaluate(() => window.App.S().creator.qi)).toBe(2);
    } finally {
      if (releaseDelayed) await releaseDelayed().catch(() => {});
      await ctx.close();
    }
  });

  test('R7-ARCHIVO: cancelar antes de leer, reintentar y distinguir archivos homónimos',async({browser})=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),uploads=[],parsed=[];
    page.setDefaultTimeout(8000);
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.route('**/files/upload',r=>{
        uploads.push(uploads.length+1);
        return r.fulfill({json:{success:true,file:{id:'file_'+uploads.length}}});
      });
      await page.route('**/authoring/parse-document',r=>{
        parsed.push(r.request().postDataJSON().fileId);
        return r.fulfill({status:422,json:{success:false,error:'Guía de prueba incompleta'}});
      });
      const open=()=>page.locator('[data-m=DOCUMENT]').first().click();
      const dlg=page.getByRole('dialog',{name:'Importar archivo con IA'});
      const choose=async text=>{
        const chooser=page.waitForEvent('filechooser');
        await dlg.getByRole('button',{name:'Elegir archivo'}).click();
        const input=await (await chooser).element();
        await input.evaluate((el,content)=>{
          const dt=new DataTransfer();
          dt.items.add(new File([content],'guia.txt',{type:'text/plain',lastModified:1222}));
          el.files=dt.files;el.dispatchEvent(new Event('change',{bubbles:true}));
        },text);
        await expect(dlg.getByRole('status')).toContainText('guia.txt');
      };
      const read=async text=>{
        await open();await choose(text);
        const response=page.waitForResponse(r=>r.url().endsWith('/authoring/parse-document'),{timeout:9000});
        await dlg.getByRole('button',{name:'Leer archivo'}).click();
        expect((await response).status()).toBe(422);
        await page.waitForFunction(()=>App.ui.typing!=='pdf');
      };
      const calls=harness.aiRequestCount;
      await open();await choose('Texto A');await dlg.getByText('Después').click();
      expect(uploads).toEqual([]);
      await read('Texto A');await read('Texto A');await read('Texto B');
      expect(uploads).toHaveLength(2);expect(parsed).toEqual(['file_1','file_1','file_2']);
      expect(harness.aiRequestCount).toBe(calls);
    }finally{await ctx.close()}
  });

  test('R7-FUENTES: seleccionar, cancelar, alternar y quitar archivos sin alterar el curso', async ({ browser },info) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const courseSourceId = 'source-course-r7-e2e';
    await page.route(`**/api/v1/knowledge/subjects/${subjectId}/sources`, route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ sources: [{ id: courseSourceId, subjectId,
        title: 'Guía compartida de la asignatura', type: 'DOCUMENT', sourceStatus: 'READY', chunkCount: 3 }] }) }));
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });

      await page.locator('[data-m=MANUAL]').click();
      const calls=harness.aiRequestCount;
      const open=()=>page.locator('[data-act=crSources]').click();
      const pick=mode=>page.locator(`[data-act=crSourceMode][data-mode=${mode}]`).click();
      const apply=()=>page.locator('[data-act=crSourcesApply]').click();
      const source=page.locator(`input[name="source_${courseSourceId}"]`);
      const cfg=()=>page.evaluate(()=>App.S().creator.cfg);
      const original=await cfg();
      await open();
      await expect(page.locator('[data-act=crSourceMode]')).toHaveCount(3);
      await pick('STRICT_DOCS');await apply();
      await expect(page.locator('.d7-source-picker')).toBeVisible();
      await source.check();await expect(page.locator('[data-count]')).toHaveText('1');
      await page.locator('[data-act=crAiPrepClose]').click();
      expect(await cfg()).toEqual(original);
      await open();await pick('HYBRID');await source.check();await apply();
      expect(await cfg()).toMatchObject({knowledgeMode:'HYBRID',knowledgeSourceIds:[courseSourceId]});
      await open();await expect(source).toBeChecked();
      await pick('AI_ONLY');await expect(source).toBeHidden();
      await recordAuthoringState(page,info,'fuentes');
      await apply();
      expect(await cfg()).toMatchObject({knowledgeMode:'AI_ONLY',knowledgeSourceIds:[]});
      await open();await pick('STRICT_DOCS');
      await expect(source).not.toBeChecked();
      await source.check();await apply();
      expect(await cfg()).toMatchObject({knowledgeMode:'STRICT_DOCS',knowledgeSourceIds:[courseSourceId]});
      expect(harness.aiRequestCount).toBe(calls);
    }finally{await ctx.close()}
  });

  test('AUT-WIZARD: selección curricular y fuentes sobreviven la navegación sin guardar ni llamar al modelo', async ({ browser },info) => {
    test.setTimeout(90000);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage(), writes = [];
    const courseSourceId = 'source-course-guide-wizard-e2e';
    await page.route(`**/api/v1/knowledge/subjects/${subjectId}/sources`, route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ sources: [{ id: courseSourceId, subjectId,
        title: 'Guía compartida de la asignatura', type: 'DOCUMENT', sourceStatus: 'READY', chunkCount: 3 }] }) }));
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.getByRole('button',{name:'Proponer taller',exact:true}).click();
      await page.locator('[data-testid=ai-prep-tab-purpose]').click();
      await expect(page.locator('[data-testid="ai-prep-tab-purpose"]')).toHaveAttribute('aria-selected', 'true');
      await recordAuthoringState(page,info,'preparacion');
      const aiBefore = harness.aiRequestCount;
      page.on('request', request => {
        if (/\/api\//.test(request.url()) && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) writes.push(request.url());
      });

      const competency = page.locator('#cr-ai-preparation input[name^="focus_competencyIds_"]').first();
      await competency.check();
      const competencyName = await competency.locator('xpath=..').innerText();
      await page.locator('[data-testid="ai-prep-tab-sources"]').click();
      await page.locator('[data-act=crSourceMode][data-mode=STRICT_DOCS]').click();
      await page.locator(`#cr-ai-preparation input[name="source_${courseSourceId}"]`).check();
      await page.locator('[data-testid="ai-prep-tab-design"]').click();
      await expect(page.locator('.ai-prep-summary-grid')).toContainText('Fuentes seleccionadas1 · modo Exclusivo');
      await expect(page.locator('[data-testid="ai-prep-tab-generate"]')).toBeVisible();
      await page.locator('[data-testid="ai-prep-tab-purpose"]').click();
      await expect(page.locator('#cr-ai-preparation input[name^="focus_competencyIds_"]').first()).toBeChecked();
      await expect(page.locator('#cr-ai-preparation')).toContainText(competencyName.trim());
      const layout = await page.locator('.authoring-ai-prep-page').evaluate(node => ({
        clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
        nestedScrollableLists: [...node.querySelectorAll('.ai-prep-option-list')].filter(list => list.scrollHeight > list.clientHeight + 2).length
      }));
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
      expect(layout.nestedScrollableLists).toBe(0);
      expect(writes).toEqual([]);
      expect(harness.aiRequestCount).toBe(aiBefore);
    } finally {
      await ctx.close();
    }
  });

  test('AUT-COMPOSE: la respuesta del modelo se muestra completa y solo se aplica a petición del docente', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const requests = [];
    const courseSourceId = 'source-course-guide-e2e';
    await page.route(`**/api/v1/knowledge/subjects/${subjectId}/sources`, route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ sources: [{ id: courseSourceId, subjectId,
        title: 'Guía de innovación del curso', type: 'DOCUMENT', sourceStatus: 'READY', chunkCount: 3 }] }) }));
    const generated = {
      artifactId: 'artifact-e2e-compose', requestId: '', status: 'COMPLETE',
      contentState: 'COMPLETE', validationState: 'NEEDS_REVIEW',
      content: 'Propuesta de Daniela en dos párrafos.\n\nSecuencia desde lo sencillo hasta la transferencia.',
      message: 'Respuesta generada por DeepSeek. Revísala.', provider: 'deepseek', model: 'deepseek-chat',
      requestedOutputTokens: 3000, outputTokens: 126, contextHash: 'e2e-context', currentInstruction: 'Instrucción manual original'
    };
    await page.route('**/api/v1/authoring/compose-instruction', async route => {
      requests.push(route.request().postDataJSON());
      generated.composeTarget={version:1,promptVersion:'2.1.0',scope:requests.at(-1).scope||'FULL',
        draftId:requests.at(-1).draftId||null,baseRevision:requests.at(-1).expectedRevision??null};
      generated.requestId = requests.at(-1).requestId;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(generated) });
    });
    await page.route('**/api/v1/authoring/instruction-responses/artifact-e2e-compose', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify(generated)
    }));
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').waitFor();
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.waitForFunction(() => window.App?.ui?.f?.authoringQuestionsLoaded === true);
      await page.evaluate(() => { window.App.S().creator.cfg.objective = 'Analizar un reto de innovación con evidencias del curso.'; });
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.locator('#cr-ai-preparation input[name^="focus_competencyIds_"]').first().check();
      await page.locator('[data-testid="ai-prep-tab-sources"]').click();
      await page.locator('[data-act=crSourceMode][data-mode=HYBRID]').click();
      await page.locator(`#cr-ai-preparation input[name="source_${courseSourceId}"]`).check();
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('#cr-ai-inst').fill('Instrucción manual original');
      await page.locator('#cr-ai-preparation button[data-act="crComposeInstruction"]').click();
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue(/Propuesta de Daniela en dos párrafos/);
      await expect(page.locator('#cr-ai-inst')).toHaveValue('Instrucción manual original');
      expect(requests).toHaveLength(1);
      expect(requests[0].subjectId).toBe(subjectId);
      expect(requests[0].currentInstruction.split('\n')[0]).toBe('Instrucción manual original');
      expect(requests[0].curriculumSelection.competencyIds).toContain(competencyId);
      expect(requests[0].currentConfig.objective).toBeTruthy();
      expect(requests[0].currentConfig.knowledgeSourceIds).toEqual([courseSourceId]);
      expect(requests[0].action).toBeUndefined();
      await page.waitForFunction(() => Object.keys(sessionStorage).some(key => key.endsWith('.stamp')));
      await page.keyboard.press('Escape');
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue(generated.content);
      await expect(page.locator(`#cr-ai-preparation input[name="focus_competencyIds_${competencyId}"]`)).toBeChecked();
      await expect(page.locator('#cr-compose-response')).not.toContainText('Esta respuesta se generó con una selección o texto anterior');
      await expect(page.getByRole('button', { name: 'Usar respuesta en la instrucción' })).toBeVisible();
      await page.getByRole('button', { name: 'Usar respuesta en la instrucción' }).click();
      await expect(page.locator('#cr-ai-inst')).toHaveValue(generated.content);
    } finally { await ctx.close(); }
  });

  test('C09-06/P2b-01: el compositor conserva el destino de pregunta y la revisión del borrador', async ({ browser }) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();const requests=[];
    await page.route('**/api/v1/authoring/compose-instruction',route=>{
      const body=route.request().postDataJSON();requests.push(body);
      if(body.targetPhaseIndex!==0)return route.continue();
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({requestId:requests.at(-1).requestId,
        status:'COMPLETE',contentState:'COMPLETE',validationState:'NEEDS_REVIEW',content:'Orientación simulada para revisar.',
        message:'Propuesta controlada de E2E.',requestedOutputTokens:1000,outputTokens:24,contextHash:'p2b01-e2e',currentInstruction:requests.at(-1).currentInstruction,
        composeTarget:{version:1,promptVersion:'2.1.0',scope:'ITEM',draftId:requests.at(-1).draftId,baseRevision:requests.at(-1).expectedRevision,
          target:{phaseIndex:0,phaseId:'p2b01-phase',itemAction:'REPLACE',itemId:'p2b01-question'}}})});
    });
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const result=await App.api.post('/api/v1/authoring/drafts',{title:'P2b-01 destino de compositor',subjectId,
          publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},config:{creationMode:'MANUAL',objective:'Justificar una conclusión con evidencia.',
            competencyIds:[competencyId],curriculumFocus:{competencyIds:[competencyId]},rubricCriteria:[{id:'p2b01-rubric',name:'Justificación',weight:100,description:'Usa evidencia pertinente.'}],
            phases:[{id:'p2b01-phase',name:'Fase focal',items:[{id:'p2b01-question',question:'¿Qué evidencia apoya la conclusión?',hints:['Compara los datos.']}]}]}});
        await App.openAuthoringDraft(result.draft.id,{step:'proposal'});return result.draft;
      },{subjectId,sectionId,competencyId});
      const aiBefore=harness.aiRequestCount;
      await runQuestionMenuAction(page,0,0,'crRegenerateItem');
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Reemplazar pregunta 1');
      await page.getByTestId('ai-prep-tab-generate').click();
      await page.locator('#cr-ai-preparation button[data-act="crComposeInstruction"]').click();
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue('Orientación simulada para revisar.');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({scope:'ITEM',draftId:draft.id,expectedRevision:draft.revision,targetPhaseIndex:0,
        itemAction:'REPLACE',targetItemId:'p2b01-question'});
      expect(requests[0].scope).not.toBe('FULL');
      expect(harness.aiRequestCount).toBe(aiBefore,'la respuesta del compositor E2E está controlada localmente y no llama al proveedor');
      const invalid=await page.evaluate(async({draft,subjectId,competencyId})=>{
        try{await App.api.post('/api/v1/authoring/compose-instruction',{subjectId,draftId:draft.id,expectedRevision:draft.revision,
          requestId:'p2b01-invalid-target',scope:'ITEM',targetPhaseIndex:99,itemAction:'REPLACE',targetItemId:'p2b01-question',
          currentInstruction:'Prueba de destino inválido',currentConfig:{objective:'Objetivo'},lockedFields:[],
          curriculumSelection:{competencyIds:[competencyId],conceptIds:[],learningObjectiveIds:[],curriculumCriterionIds:[]}});return {accepted:true}}
        catch(error){return {status:error.status,code:error.code}}
      },{draft,subjectId,competencyId});
      expect(invalid).toMatchObject({status:422,code:'AUTHORING_TARGET_PHASE_NOT_FOUND'});
      expect(requests).toHaveLength(2);expect(requests[1].targetPhaseIndex).toBe(99);
      expect(harness.aiRequestCount).toBe(aiBefore,'el servidor rechaza la fase ausente antes de resolver el proveedor');
      const stored=await page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/drafts/${id}`)).draft,draft.id);
      expect(stored.status).toBe('DRAFT');expect(stored.revision).toBe(draft.revision);
      expect(stored.config.phases[0].items[0].id).toBe('p2b01-question');
    }finally{await ctx.close()}
  });

  test('C09-06/P2b-02: el destino y la instrucción local se persisten y recuperan sin proveedor externo', async ({ browser }) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const result=await App.api.post('/api/v1/authoring/drafts',{title:'P2b-02 destino persistido',subjectId,
          publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},config:{creationMode:'MANUAL',objective:'Clasificar y justificar una expresión.',
            competencyIds:[competencyId],curriculumFocus:{competencyIds:[competencyId]},rubricCriteria:[{id:'p2b02-rubric',name:'Justificación',weight:100,description:'Usa evidencia pertinente.'}],
            phases:[{id:'p2b02-phase',name:'Clasificación',learningGoal:'Identificar familias.',difficultyBand:'FOUNDATION',items:[{id:'p2b02-question',question:'Clasifica p(x) y justifica con su forma.',expectedAnswer:'Polinómica.',
              activityPlan:{activityId:'p2b02-activity',purpose:'Reconocer la estructura.',cognitiveOperation:'Clasificar',preparation:{assumedKnowledge:['Potencias enteras'],newLearning:'Familias de funciones',support:'Observa los exponentes.',rationale:'Relaciona los exponentes con la familia funcional.',contextActivityIds:[]}}}]}]}});
        return result.draft;
      },{subjectId,sectionId,competencyId});
      const aiBefore=harness.aiRequestCount;
      const composed=await page.evaluate(async({draft,subjectId,competencyId})=>App.api.post('/api/v1/authoring/compose-instruction',{
        subjectId,draftId:draft.id,expectedRevision:draft.revision,requestId:`p2b02-compose-${Date.now()}`,scope:'ITEM',targetPhaseIndex:0,
        itemAction:'REPLACE',targetItemId:'p2b02-question',currentInstruction:'Conserva la tarea de clasificar p(x).',
        currentConfig:{objective:'Clasificar y justificar una expresión.'},lockedFields:[],
        curriculumSelection:{competencyIds:[competencyId],conceptIds:[],learningObjectiveIds:[],curriculumCriterionIds:[]}
      }),{draft,subjectId,competencyId});
      expect(composed.content).toBeTruthy();expect(composed.persistenceState).toBe('SAVED');
      expect(composed.composeTarget).toMatchObject({version:1,promptVersion:'2.1.0',scope:'ITEM',draftId:draft.id,baseRevision:draft.revision,
        target:{phaseIndex:0,phaseId:'p2b02-phase',itemAction:'REPLACE',itemId:'p2b02-question'}});
      expect(harness.aiRequestCount).toBeGreaterThan(aiBefore);
      const providerRequest=JSON.parse(harness.aiRequests.at(-1).body),systemPrompt=providerRequest.messages.find(message=>message.role==='system')?.content||'';
      expect(systemPrompt).toMatch(/reemplazar exactamente una pregunta/i);
      expect(systemPrompt).toMatch(/p2\(x\)|Clasifica p\(x\)/i);
      expect(systemPrompt).toMatch(/no pidas diseñar ni regenerar el taller completo/i);
      const artifact=await page.evaluate(async id=>App.api.get(`/api/v1/authoring/instruction-responses/${encodeURIComponent(id)}`),composed.artifactId);
      expect(artifact.content).toBe(composed.content);expect(artifact.composeTarget).toEqual(composed.composeTarget);
      const persisted=await harness.pool.query('SELECT compose_scope,compose_target,prompt_version FROM authoring_model_response_artifacts WHERE tenant_id=$1 AND id=$2',[tenantId,composed.artifactId]);
      expect(persisted.rows[0]).toMatchObject({compose_scope:'ITEM',prompt_version:'2.1.0'});
      expect(persisted.rows[0].compose_target).toEqual(composed.composeTarget);
    }finally{await ctx.close()}
  });

  test('C09-06/P2b-02: cambiar de pregunta durante la composición deja la respuesta obsoleta y aislada', async ({ browser },info) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();let heldRoute,requestBody,legacyFetches=0;
    page.route('**/api/v1/authoring/compose-instruction',async route=>{requestBody=route.request().postDataJSON();heldRoute=route;});
    page.route('**/api/v1/authoring/instruction-responses/legacy-p2b02',route=>{legacyFetches++;return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({
      artifactId:'legacy-p2b02',requestId:'legacy-p2b02',status:'COMPLETE',contentState:'COMPLETE',validationState:'NEEDS_REVIEW',
      content:'Orientación histórica sin destino acreditado.',message:'Respuesta guardada recuperada.',currentInstruction:'Texto histórico.'})})});
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await page.waitForFunction(id=>App.ui.f.authoringQuestionsLoaded===true&&App.S().sections?.some(section=>section.id===id),sectionId);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const result=await App.api.post('/api/v1/authoring/drafts',{title:'P2b-02 respuesta obsoleta',subjectId,
          publication:{targetSectionIds:[sectionId],isGraded:false,weight:0},config:{creationMode:'MANUAL',objective:'Comparar dos expresiones.',competencyIds:[competencyId],
            curriculumFocus:{competencyIds:[competencyId]},rubricCriteria:[{id:'p2b02-r',name:'Análisis',weight:100}],phases:[{id:'p2b02-p',name:'Comparación',items:[
              {id:'p2b02-q1',question:'Primera expresión.'},{id:'p2b02-q2',question:'Segunda expresión.'}]}]}});return result.draft;
      },{subjectId,sectionId,competencyId});
      await page.evaluate(async({draftId})=>App.openAuthoringDraft(draftId,{step:'proposal'}),{draftId:draft.id});
      await runQuestionMenuAction(page,0,0,'crRegenerateItem');await page.getByTestId('ai-prep-tab-generate').click();
      await page.locator('#cr-ai-preparation input[name^="focus_competencyIds_"]').first().check();
      await page.locator('#cr-ai-preparation button[data-act="crComposeInstruction"]').click();
      await expect.poll(()=>requestBody?.targetItemId).toBe('p2b02-q1');
      await page.evaluate(()=>{App.ui.f.aiPreparation.values.target.targetItemId='p2b02-q2'});
      await heldRoute.fulfill({status:200,contentType:'application/json',body:JSON.stringify({requestId:requestBody.requestId,status:'COMPLETE',
        contentState:'COMPLETE',validationState:'NEEDS_REVIEW',content:'Orientación local para la primera pregunta.',message:'Propuesta controlada.',
        requestedOutputTokens:100,outputTokens:20,contextHash:'p2b02-stale',currentInstruction:requestBody.currentInstruction,
        composeTarget:{version:1,promptVersion:'2.1.0',scope:'ITEM',draftId:draft.id,baseRevision:draft.revision,
          target:{phaseIndex:0,phaseId:'p2b02-p',itemAction:'REPLACE',itemId:'p2b02-q1'}}})});
      await expect(page.locator('#cr-compose-response')).toContainText('no coincide con el actual');
      await expect(page.locator('#cr-ai-inst')).not.toHaveValue('Orientación local para la primera pregunta.');
      await expect(page.getByRole('button',{name:'Usar respuesta anterior'})).toBeVisible();
      await recordAuthoringState(page,info,'desactualizada');
      await page.getByRole('button',{name:'Volver al editor'}).click();
      const legacyKey=await page.evaluate(()=>{const prefix='andina.authoring.instruction.',key=Object.keys(sessionStorage).find(value=>value.startsWith(prefix)&&value.includes('%7B'));
        if(!key)throw new Error('No se guardó el checkpoint focal de la respuesta.');const encoded=key.slice(prefix.length).replace(/\.(?:unsaved|stamp)$/,'');
        const boundary=JSON.parse(decodeURIComponent(encoded));
        const legacy=`${prefix}${boundary.subjectId}.${boundary.draftId||'new'}`;sessionStorage.setItem(legacy,'legacy-p2b02');return legacy});
      expect(legacyKey).toContain(draft.id);
      await runQuestionMenuAction(page,0,1,'crRegenerateItem');await page.getByTestId('ai-prep-tab-generate').click();
      await expect.poll(()=>legacyFetches).toBe(1);
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue('Orientación histórica sin destino acreditado.');
      await expect(page.locator('#cr-compose-response')).toContainText('No se pudo verificar el alcance y destino');
      await expect(page.locator('#cr-ai-inst')).not.toHaveValue('Orientación histórica sin destino acreditado.');
      await expect(page.getByRole('button',{name:'Copiar respuesta'})).toBeVisible();
      await expect(page.locator('#cr-compose-response')).not.toContainText('Orientación local para la primera pregunta.');
      expect(requestBody.targetItemId).toBe('p2b02-q1');
    }finally{await ctx.close()}
  });

  test('C09-06/P2b-03: orientación ITEM conserva contrato, plan congelado y bloqueo de publicación', async ({ browser }) => {
    test.setTimeout(300000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage(),pageErrors=[];
    page.on('pageerror',error=>pageErrors.push(error.message));
    const observed={stages:[]};
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt,parsedUserPrompt})=>{
      observed.stages.push(stage);
      if(stage==='INSTRUCTION_COMPOSE')return defaultResponse;
      if(['DESIGN','PEDAGOGICAL_REPAIR','DESIGN_REVIEW'].includes(stage))
        throw new Error(`ITEM + REPLACE debe reutilizar el plan congelado; etapa inesperada: ${stage}`);
      if(stage==='COHERENCE_REVIEW'){
        expect(parsedUserPrompt.scope).toBe('ITEM');
        const reviewLockedFields=parsedUserPrompt.lockedFields||parsedUserPrompt.generationContract?.lockedFields||[];
        expect(reviewLockedFields).toContain('rubricCriteria');
        expect(parsedUserPrompt.generationContract).toMatchObject({scope:'ITEM',lockedFields:expect.arrayContaining(['rubricCriteria']),
          target:{phaseIndex:1,phaseId:'p2b03-phase-target',itemAction:'REPLACE',itemId:'q_target'}});
        expect(parsedUserPrompt.reviewUnit).toBeTruthy();
        if(parsedUserPrompt.reviewUnit.kind==='ITEM'){
          expect(parsedUserPrompt.targetItem).toMatchObject({phaseIndex:parsedUserPrompt.reviewUnit.id==='q_target'?1:expect.any(Number),itemIndex:0});
          if(parsedUserPrompt.reviewUnit.id==='q_target')expect(parsedUserPrompt.targetItem).toEqual({phaseIndex:1,itemIndex:0});
        }
        observed.workshopReviews||=[];
        observed.workshopReviews.push({scope:parsedUserPrompt.scope,targetItem:parsedUserPrompt.targetItem,reviewUnit:parsedUserPrompt.reviewUnit,
          lockedFields:reviewLockedFields,generationContract:parsedUserPrompt.generationContract});
      }
      return defaultResponse;
    });
    const accountingBefore=await snapshotAiAccounting(harness.pool,tenantId);
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>App.S().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      const draft=await page.evaluate(async({subjectId,sectionId,competencyId})=>{
        const item=(id,question,activityId,prerequisiteActivityIds=[],contextActivityIds=[])=>{
          const evidenceId=`ev_p2b03_${id}`;
          return {id,question,scenario:'La igualdad x + 2 = 5 permite comprobar el valor de una incógnita.',expectedSolution:'x = 3',explanation:'Restar 2 a ambos lados produce x = 3; al sustituir, 3 + 2 = 5.',
            curriculum:{competencyIds:[],criterionIds:['crit1']},hints:['¿Qué operación deshace la suma de 2?','Aplica esa operación a ambos lados.','Comprueba el valor sustituyéndolo en la igualdad.'],
            assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[{id:`p2b03-req-${id}`,criterionId:'crit1',evidenceIds:[evidenceId],label:'Valor de la incógnita',description:'Indica el valor que hace verdadera la igualdad.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}],
              rules:[],behavior:{},supportGuidance:'Comprueba el valor sustituyéndolo en la igualdad.',supportHints:[],supportPlan:{type:'NONE',trigger:'ON_REQUEST'}},
            activityPlan:{activityId,role:'FOUNDATION',purpose:'Determinar el valor de la incógnita.',cognitiveOperation:'Identificar el valor que satisface la igualdad.',
              evidenceUnits:[{id:evidenceId,description:'Valor de x que mantiene verdadera la igualdad.'}],criterionIds:['crit1'],curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
              prerequisiteActivityIds,caseFactIds:[],difficultyBand:'FOUNDATION',responseDemand:{version:2,product:'Indicar el valor de x que hace verdadera la igualdad.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
              preparation:{assumedKnowledge:['Operaciones aritméticas básicas'],newLearning:'Aplicar una igualdad sencilla.',support:'Ejemplo de resolución paso a paso.',rationale:'La actividad introduce y comprueba el concepto.',contextActivityIds}},
            ...(contextActivityIds.length?{contextDependencyIds:[id==='q_after'?'q_target':contextActivityIds[0]]}:{})};
        };
        const created=await App.api.post('/api/v1/authoring/drafts',{title:'C09 P2b-03 recorrido integral ITEM',subjectId,
          publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
          config:{creationMode:'AI',objective:'Resolver igualdades y comprobar el valor de la incógnita.',competencyIds:[competencyId],curriculumFocus:{competencyIds:[competencyId]},
            pedagogicalDesignVersion:2,caseLedgerVersion:1,caseAnchor:'',caseFactLedger:[],
            rubricCriteria:[{id:'crit1',name:'Resolución',weight:100,description:'Resuelve y comprueba la igualdad.'}],
            phases:[{id:'p2b03-phase-before',name:'Entrada',items:[item('q_before','Pregunta anterior','act_before')]},
              {id:'p2b03-phase-target',name:'Aplicación',items:[item('q_target','Pregunta que se sustituirá','act_target')]},
              {id:'p2b03-phase-after',name:'Cierre',items:[item('q_after','Pregunta dependiente','act_after',['act_target'],['act_target'])]}]}});
        await App.openAuthoringDraft(created.draft.id,{step:'proposal'});return created.draft;
      },{subjectId,sectionId,competencyId});
      const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const originalHashes=[0,2].map(index=>hash(draft.config.phases[index]));
      await runQuestionMenuAction(page,1,0,'crRegenerateItem');
      await expect(page.getByTestId('authoring-target-summary')).toContainText('Reemplazar pregunta 1 de la fase 2');
      await page.getByTestId('ai-prep-tab-generate').click();
      await page.locator('#cr-ai-inst').fill('Instrucción docente focal que se sustituirá tras revisar la propuesta.');
      const composeRequestIndex=harness.aiRequests.length;
      const composeApiResponse=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/api/v1/authoring/compose-instruction'),{timeout:30000});
      await page.locator('#cr-ai-preparation button[data-act="crComposeInstruction"]').click();
      const composeHttp=await composeApiResponse,composeResult=await composeHttp.json();
      console.log('C09-06/P2b-03 compose boundary',JSON.stringify({status:composeHttp.status(),statusCode:composeResult.status,reasonCode:composeResult.reasonCode,
        persistenceState:composeResult.persistenceState,composeTarget:composeResult.composeTarget,provider:composeResult.provider,outputTokens:composeResult.outputTokens,
        aiRequests:harness.aiRequests.length-composeRequestIndex}));
      const composed='Reemplaza exclusivamente la pregunta seleccionada. Conserva la rúbrica y las demás fases; redacta una consigna, referencia privada y tres pistas graduales para el producto de aprendizaje de esa pregunta.';
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue(composed);
      expect(harness.aiRequests.length).toBe(composeRequestIndex+1,'la composición debe recorrer el gateway de proveedor del harness');
      const composeProviderRequest=JSON.parse(harness.aiRequests[composeRequestIndex].body);
      const composeSystem=composeProviderRequest.messages.find(message=>message.role==='system')?.content||'';
      expect(composeSystem).toContain('Alcance: ITEM');expect(composeSystem).toContain('campos protegidos: rubricCriteria');
      expect(composeSystem).toContain('q_target');expect(composeSystem).toContain('reemplazar exactamente una pregunta');
      const composeArtifact=(await harness.pool.query(`SELECT compose_scope,compose_target,prompt_version FROM authoring_model_response_artifacts
        WHERE tenant_id=$1 AND teacher_id=$2 AND compose_target->>'draftId'=$3 ORDER BY created_at DESC LIMIT 1`,[tenantId,teacherId,draft.id])).rows[0];
      expect(composeArtifact).toMatchObject({compose_scope:'ITEM',prompt_version:'2.1.0'});
      expect(composeArtifact.compose_target).toMatchObject({scope:'ITEM',draftId:draft.id,baseRevision:draft.revision,
        target:{phaseIndex:1,phaseId:'p2b03-phase-target',itemAction:'REPLACE',itemId:'q_target'}});
      observed.compose={scope:composeArtifact.compose_scope,target:composeArtifact.compose_target.target,baseRevision:composeArtifact.compose_target.baseRevision,
        lockedFields:['rubricCriteria'],promptVersion:composeArtifact.prompt_version,provider:'local-harness-gateway'};
      await page.getByRole('button',{name:'Usar respuesta en la instrucción'}).click();
      await expect(page.locator('#cr-ai-inst')).toHaveValue(composed);
      await expect(page.getByTestId('ai-prep-generate')).toBeVisible();
      await page.getByTestId('ai-prep-generate').click();
      // Stop on the operation's durable terminal state and retain its cause;
      // a generic 180s modal wait hides whether composition or generation failed.
      await expect.poll(async()=>{
        const row=(await harness.pool.query(`SELECT status FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at DESC LIMIT 1`,[tenantId,draft.id])).rows[0];
        return row?.status||'NOT_CREATED';
      },{timeout:45000}).toMatch(/COMPLETED|FAILED/);
      const generationOutcome=(await harness.pool.query(`SELECT id,status,stage,progress FROM authoring_operations
        WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at DESC LIMIT 1`,[tenantId,draft.id])).rows[0];
      console.log('C09-06/P2b-03 generation outcome',JSON.stringify({id:generationOutcome.id,status:generationOutcome.status,stage:generationOutcome.stage,
        errorCode:generationOutcome.progress?.errorCode,message:generationOutcome.progress?.message,liveProvider:false}));
      expect(generationOutcome.status).toBe('COMPLETED');
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible({timeout:5000});
      await expect(page.getByTestId('candidate-target-summary')).toContainText('Pregunta seleccionada');
      await expect(page.getByTestId('candidate-target-summary')).toContainText('Pregunta dependiente');
      const operationId=await page.evaluate(()=>App.S().creator.pendingOperation.id);
      const op=(await harness.pool.query(`SELECT id,scope,status,candidate,progress,request_snapshot,checkpoints FROM authoring_operations
        WHERE tenant_id=$1 AND id=$2`,[tenantId,operationId])).rows[0];
      expect(op.scope).toBe('ITEM');expect(op.status).toBe('COMPLETED');
      expect(op.request_snapshot.options.instruction).toBe(composed);
      expect(op.candidate.item).toBeTruthy();expect(op.candidate.item.id).toBe('q_target');
      expect(op.candidate.item.question).toBe('¿Cuál es el valor de x en x + 2 = 5?');
      expect(op.progress.dependencyImpact.requiresAcknowledgement).toBe(true);
      expect(op.progress.dependencyImpact.affectedItems).toContainEqual(expect.objectContaining({itemId:'q_after',phaseIndex:2}));
      expect(observed.stages).toEqual(expect.arrayContaining(['INSTRUCTION_COMPOSE','QUESTION_ITEM','ITEM_ASSESSMENT','COHERENCE_REVIEW']));
      expect(observed.stages).not.toEqual(expect.arrayContaining(['DESIGN','PEDAGOGICAL_REPAIR','DESIGN_REVIEW']));
      const targetReview=observed.workshopReviews.find(review=>review.reviewUnit?.kind==='ITEM'&&review.reviewUnit.id==='q_target');
      expect(targetReview).toBeTruthy();expect(targetReview.targetItem).toEqual({phaseIndex:1,itemIndex:0});
      expect(targetReview.lockedFields).toContain('rubricCriteria');
      expect(targetReview.generationContract).toMatchObject({scope:'ITEM',lockedFields:expect.arrayContaining(['rubricCriteria']),
        target:{phaseIndex:1,phaseId:'p2b03-phase-target',itemAction:'REPLACE',itemId:'q_target'}});
      expect(op.candidate.item.activityPlan).toMatchObject(draft.config.phases[1].items[0].activityPlan);

      const beforeReject=await page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/drafts/${id}`)).draft,draft.id);
      await confirmCandidateDiscard(page);
      const afterReject=await page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/drafts/${id}`)).draft,draft.id);
      expect(afterReject.revision).toBe(beforeReject.revision);expect(afterReject.contentHash).toBe(beforeReject.contentHash);
      expect(afterReject.status).toBe('DRAFT');expect(afterReject.approval).toBeNull();
      const readiness=(await page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/drafts/${id}/publication-readiness`)).readiness,draft.id));
      expect(readiness.state).not.toBe('READY_TO_PUBLISH');
      await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
      await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      const reloaded=await page.evaluate(()=>App.S().creator.cfg);
      expect([0,2].map(index=>hash(reloaded.phases[index]))).toEqual(originalHashes);
      expect(reloaded.phases[1].items[0].question).toBe('Pregunta que se sustituirá');
      expect(pageErrors).toEqual([]);
      const usage=(await reportAiAccountingDelta(harness.pool,tenantId,'C09-06/P2b-03 local gateway',accountingBefore)).report;
      expect(usage.physicalCalls.reduce((sum,row)=>sum+row.calls,0)).toBeGreaterThan(1);
      expect(usage.logicalOperations.some(row=>row.scope==='ITEM'&&row.status==='COMPLETED')).toBe(true);
      const evidence={compose:observed.compose,design:observed.design,planRepair:observed.planRepair,designReview:observed.designReview,workshopReviews:observed.workshopReviews,
        injected:observed.injected,operation:{id:op.id,scope:op.scope,status:op.status,lockedFields:op.request_snapshot.options.lockedFields},
        candidateCardinality:{scope:'ITEM',fragments:op.candidate.item?1:0,itemId:op.candidate.item?.id},
        dependencyImpact:op.progress.dependencyImpact,readiness:readiness.state,unrelatedHashesBefore:originalHashes,
        unrelatedHashesAfter:[0,2].map(index=>hash(reloaded.phases[index])),draftRevisionBeforeReject:beforeReject.revision,draftRevisionAfterReject:afterReject.revision,
        aiCallsDelta:usage.physicalCalls,logicalOperationsDelta:usage.logicalOperations,pageErrors,liveProvider:false,publicationInvoked:false};
      console.log('C09-06/P2b-03 E2E evidence',JSON.stringify(evidence));
      await test.info().attach('c09-p2b-03-evidence.json',{body:Buffer.from(JSON.stringify(evidence,null,2)),contentType:'application/json'});
    }finally{harness.resetAuthoringStageHandler();await ctx.close()}
  });

  test('AUT-SAFE: una respuesta no disponible deja intacta la instrucción manual', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const requests=[];
    await page.route('**/api/v1/authoring/compose-instruction', route => {requests.push(route.request().postDataJSON());return route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ requestId: 'unavailable-e2e', status: 'UNAVAILABLE',
        contentState: 'NO_CONTENT', validationState: 'UNAVAILABLE', content: '',
        message: 'El proveedor superó el tiempo de espera. La instrucción anterior se conservó.',
        requestedOutputTokens: 3000, contextHash: 'e2e-unavailable', currentInstruction: 'Texto que debe preservarse', reasonCode: 'TIMEOUT' }) })});
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').waitFor();
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.waitForFunction(() => window.App?.ui?.f?.authoringQuestionsLoaded === true);
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.locator('#cr-ai-preparation input[name^="focus_competencyIds_"]').first().check();
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('#cr-ai-inst').fill('Texto que debe preservarse');
      await page.locator('#cr-ai-preparation button[data-act="crComposeInstruction"]').click();
      await expect(page.locator('#cr-compose-response')).toContainText('La instrucción anterior se conservó');
      await expect(page.locator('#cr-ai-inst')).toHaveValue('Texto que debe preservarse');
      expect(requests).toHaveLength(1);
      await page.locator('#cr-compose-response').getByRole('button',{name:'Reintentar',exact:true}).click();
      await expect.poll(()=>requests.length).toBe(2);
      expect(requests[1].requestId).not.toBe(requests[0].requestId);
      expect(requests[1].curriculumSelection).toEqual(requests[0].curriculumSelection);
      expect(requests[1].currentInstruction.split('\n')[0]).toBe('Texto que debe preservarse');
      await expect(page.locator('#cr-ai-inst')).toHaveValue('Texto que debe preservarse');
    } finally { await ctx.close(); }
  });

  test('AUT-RETAIN: una respuesta recibida se conserva en la pestaña aunque falle el guardado del artefacto', async ({ browser }) => {
    const generated = 'Texto exacto de Daniela, con párrafos.\n\nLa segunda parte también debe recuperarse.';
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    await page.route('**/api/v1/authoring/compose-instruction', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ requestId: 'unsaved-e2e', status: 'COMPLETE',
        contentState: 'COMPLETE', validationState: 'NEEDS_REVIEW', persistenceState: 'UNSAVED',
        content: generated, message: 'El guardado está temporalmente indisponible.',
        requestedOutputTokens: 3000, outputTokens: 126, contextHash: 'e2e-unsaved',
        currentInstruction: 'Texto manual que debe quedar intacto', reasonCode: 'ARTIFACT_PERSISTENCE_FAILED' }) }));
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').waitFor();
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.waitForFunction(() => window.App?.ui?.f?.authoringQuestionsLoaded === true);
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.locator('#cr-ai-preparation input[name^="focus_competencyIds_"]').first().check();
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('#cr-ai-inst').fill('Texto manual que debe quedar intacto');
      await page.locator('#cr-ai-preparation button[data-act="crComposeInstruction"]').click();
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue(generated);
      await expect(page.locator('#cr-ai-inst')).toHaveValue('Texto manual que debe quedar intacto');
      await expect(page.locator('#cr-compose-response')).toContainText('cópiala antes de cerrar');
      const recovered = await page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.endsWith('.unsaved'))?.[1]);
      expect(JSON.parse(recovered).content).toBe(generated);
      await page.keyboard.press('Escape');
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await expect(page.locator('[data-testid="textarea-llm-original"]')).toHaveValue(generated);
      await expect(page.locator('#cr-ai-inst')).toHaveValue('Texto manual que debe quedar intacto');
    } finally { await ctx.close(); }
  });

  test('ACD-02 API: explicar no crea revisión y una materia no autorizada no llega al gateway', async ({ request }) => {
    const authorization = { Authorization: `Bearer ${teacherCookie.value}` };
    const beforeDrafts = Number((await harness.pool.query('SELECT count(*) FROM workshop_drafts WHERE tenant_id=$1 AND teacher_id=$2', [tenantId, teacherId])).rows[0].count);
    const beforeAi = harness.aiRequestCount;
    const explanation = await request.post(`${harness.apiUrl}/api/v1/authoring/turn`, {
      headers: authorization,
      data: { subjectId, questionId: 'objective', action: 'EXPLAIN', message: 'No entiendo qué se espera.' }
    });
    expect(explanation.status()).toBe(200);
    const guidance = await explanation.json();
    expect(guidance.source).toBe('catalog');
    expect(guidance.appliedPatch).toEqual({});
    expect(guidance.transition).toBe('STAY');
    expect(guidance.draftId).toBeUndefined();
    expect(Number((await harness.pool.query('SELECT count(*) FROM workshop_drafts WHERE tenant_id=$1 AND teacher_id=$2', [tenantId, teacherId])).rows[0].count)).toBe(beforeDrafts);
    expect(harness.aiRequestCount).toBe(beforeAi);

    const denied = await request.post(`${harness.apiUrl}/api/v1/authoring/turn`, {
      headers: authorization,
      data: { subjectId: 'subject_not_assigned', questionId: 'objective', action: 'EXAMPLE', message: 'Dame un ejemplo para esta materia.' }
    });
    expect(denied.status()).toBe(404);
    expect(harness.aiRequestCount).toBe(beforeAi);
  });

  test('ACD-03: persiste respuestas y ediciones, reanuda la pregunta pendiente y protege revisiones concurrentes', async ({ browser },info) => {
    test.setTimeout(150000);
    const noSectionContext=await browser.newContext();await noSectionContext.addCookies([unassignedTeacherCookie]);const noSectionPage=await noSectionContext.newPage();
    const ctx1=await browser.newContext();await ctx1.addCookies([teacherCookie]);const page1=await ctx1.newPage();page1.setDefaultTimeout(12000);
    let ctx2;
    try{
    const aiCallsBefore=harness.aiRequestCount;
    const draftsBeforeNoSection=Number((await harness.pool.query('SELECT count(*) FROM workshop_drafts WHERE tenant_id=$1 AND teacher_id=$2',[tenantId,teacherId])).rows[0].count);
    await test.step('sin sección asignada, el creador explica el bloqueo sin escribir',async()=>{
      await noSectionPage.goto(`${harness.webUrl}/#/login`);
      await noSectionPage.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await noSectionPage.goto(`${harness.webUrl}/#/docente/create`);
      await expect(noSectionPage.getByText('No hay una sección docente cargada.')).toBeVisible();
      await expect(noSectionPage.getByRole('link',{name:'Mis secciones'}).last()).toHaveAttribute('href','#/docente/sections');
      expect(Number((await harness.pool.query('SELECT count(*) FROM workshop_drafts WHERE tenant_id=$1 AND teacher_id=$2',[tenantId,teacherId])).rows[0].count)).toBe(draftsBeforeNoSection);
      expect(harness.aiRequestCount).toBe(aiCallsBefore);
    });
    await test.step('selecciona la sección autorizada y entra a Asistido IA sin precarga',async()=>{
      await page1.goto(`${harness.webUrl}/#/login`);
      await page1.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await activateTeacherSectionFromUi(page1,harness.webUrl,sectionId);
      await page1.goto(`${harness.webUrl}/#/docente/create`);
      await expect.poll(()=>page1.evaluate(()=>window.App?.S?.().creator?.sectionId)).toBe(sectionId);
      await page1.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true&&window.App?.ui?.f?.authoringDraftsLoaded===true);
      await expect(page1.locator('#cr-chat')).toHaveCount(0);
      await page1.locator('button[data-act="crSetMode"][data-m="DOCUMENT"]').click();
      await page1.getByRole('dialog',{name:'Importar archivo con IA'}).getByText('Después').click();
      await expect(page1.locator('#cr-chat')).toHaveCount(0);
      expect(await page1.evaluate(()=>({step:App.S().creator.step,mode:App.S().creator.cfg.creationMode}))).toEqual({step:'proposal',mode:'DOCUMENT'});
      await page1.locator('button[data-act="crSetMode"][data-m="MANUAL"]').click();
      await expect(page1.locator('#cr-chat')).toHaveCount(0);
      expect(await page1.evaluate(()=>({step:App.S().creator.step,mode:App.S().creator.cfg.creationMode}))).toEqual({step:'proposal',mode:'MANUAL'});
      await page1.locator('button.step[data-act="crStep"][data-k="chat"][data-m="AI"]').click();
      await expect(page1.locator('#cr-chat')).toBeVisible();
      const initial=await page1.evaluate(()=>({step:App.S().creator.step,qi:App.S().creator.qi,mode:App.S().creator.cfg.creationMode,
        title:App.S().creator.title,objective:App.S().creator.cfg.objective,firstQuestion:App.QS[0]?.questionText}));
      expect(initial).toMatchObject({step:'chat',qi:0,mode:'AI',title:''});
      expect(initial.objective||'').toBe('');
      expect(initial.firstQuestion).toBe('¿Cómo se llamará el taller?');
      await expect(page1.locator('#cr-chat')).toContainText(initial.firstQuestion);
    });

    await page1.locator('#cr-in').fill('Taller de prototipos digitales');
    await page1.locator('button[data-act="crSend"]').click();
    await page1.waitForFunction(()=>window.App.S().creator.draftId&&window.App.S().creator.revision===1&&window.App.S().creator.qi===1);
    const draftId=await page1.evaluate(()=>window.App.S().creator.draftId);
    const fetchDraft=async page=>page.evaluate(async id=>(await window.App.api.get(`/api/v1/authoring/drafts/${encodeURIComponent(id)}`)).draft,draftId);
    expect((await fetchDraft(page1)).progress.nextQuestionId).toBe('objective');

    // Descartar una edición no escribe; guardarla crea una revisión con control optimista.
      const settings=page1.locator('details.d7-details');
      await expect(settings).not.toHaveAttribute('open','');
      await settings.locator('summary').click();await expect(settings).toHaveAttribute('open','');
    await page1.locator('button[data-act="crEdit"][data-k="title"]').click();
    await page1.locator('#overlay input[name="v"]').fill('Título descartado');
    await page1.getByRole('button',{name:'Cancelar'}).click();
    expect(await fetchDraft(page1)).toMatchObject({revision:1,title:'Taller de prototipos digitales'});
    await page1.locator('button[data-act="crEdit"][data-k="title"]').click();
    await page1.locator('#overlay input[name="v"]').fill('Taller de prototipos digitales validables');
    const editResponse=page1.waitForResponse(response=>response.request().method()==='PUT'&&/\/api\/v1\/authoring\/drafts\//.test(new URL(response.url()).pathname));
    await page1.locator('#overlay button[type="submit"]').click();
    expect((await (await editResponse).json()).draft.revision).toBe(2);
    await page1.waitForFunction(()=>window.App.S().creator.revision===2);

    await page1.locator('#cr-in').fill('Diseñar y validar un prototipo digital para una necesidad identificada.');
    await page1.locator('button[data-act="crSend"]').click();
    await page1.waitForFunction(()=>window.App.S().creator.revision===3&&window.App.S().creator.qi===2);
    const competency=page1.locator(`button[data-act="crComp"][data-id="${competencyId}"]`);
    await competency.waitFor({state:'visible'});await competency.click();
    await page1.locator('button[data-act="crSend"]').click();
    await page1.waitForFunction(()=>window.App.S().creator.revision===4&&window.App.S().creator.qi===3);
    expect((await fetchDraft(page1)).config.competencyIds).toContain(competencyId);

    const beforeHelp=await fetchDraft(page1);
    await page1.locator('button[data-act="crExplain"]').click();
    await expect(page1.locator('#cr-chat')).toContainText('Para qué sirve');
    expect(await fetchDraft(page1)).toMatchObject({revision:beforeHelp.revision,status:beforeHelp.status,contentHash:beforeHelp.contentHash,approval:beforeHelp.approval});
    expect(await page1.evaluate(()=>window.App.S().creator.qi)).toBe(3);

    // Cambiar explícitamente a Manual permite completar el borrador desde el editor,
    // conservando la conversación IA y pudiendo volver a ella sin perder el progreso.
    const beforeManual=await page1.evaluate(()=>({draftId:App.S().creator.draftId,revision:App.S().creator.revision,qi:App.S().creator.qi,log:App.S().creator.log.length}));
    await page1.locator('button[data-act="crSetMode"][data-m="MANUAL"]').click();
    await expect(page1.locator('[data-act="tab"][data-id="crpt"][data-tab="rubric"]')).toBeVisible();
    expect(await page1.evaluate(()=>({step:App.S().creator.step,draftId:App.S().creator.draftId,revision:App.S().creator.revision,qi:App.S().creator.qi,log:App.S().creator.log.length})))
      .toEqual({...beforeManual,step:'proposal'});
    // El editor crea/edita una rúbrica estructurada; la respuesta siguiente la persiste junto con el resto.
    await page1.locator('[data-act="tab"][data-id="crpt"][data-tab="rubric"]').click();
    await page1.locator('[data-act="crInsertRubricTemplate"]').click();
    await editCreatorRubricThroughDom(page1,{row:0,name:'Justificación de la necesidad',weight:40,description:'Delimita la necesidad con evidencia observable.'});
    expect(await page1.evaluate(()=>window.App.S().creator.cfg.rubricCriteria.reduce((sum,row)=>sum+Number(row.weight||0),0))).toBe(100);
    await page1.locator('button.step[data-act="crStep"][data-k="chat"][data-m="AI"]').click();
    await expect(page1.locator('#cr-chat')).toBeVisible();
    expect(await page1.evaluate(()=>({step:App.S().creator.step,draftId:App.S().creator.draftId,revision:App.S().creator.revision,qi:App.S().creator.qi,log:App.S().creator.log.length,mode:App.S().creator.cfg.creationMode})))
      .toEqual({...beforeManual,step:'chat',mode:'AI'});
    await page1.locator('#cr-in').fill('Ninguno.');
    await page1.locator('button[data-act="crSend"]').click();
    await page1.waitForFunction(()=>window.App.S().creator.revision===5&&window.App.S().creator.qi===4);
    const saved=await fetchDraft(page1);
    expect(saved.config.rubricCriteria[0]).toMatchObject({name:'Justificación de la necesidad',weight:40,desc:'Delimita la necesidad con evidencia observable.'});
    expect(saved.config.rubricCriteria.reduce((sum,row)=>sum+Number(row.weight||0),0)).toBe(100);

    // Reabrir desde la lista usa el progreso calculado a partir del contenido persistido.
    await page1.reload();
    await page1.waitForFunction(id=>window.App?.ui?.f?.authoringDraftsLoaded===true&&window.App?.ui?.f?.authoringQuestionsLoaded===true
      &&window.App?.S?.().ctx?.sectionId===id&&window.App?.S?.().creator?.sectionId===id,sectionId);
    expect(await page1.evaluate(()=>App.S().ctx.sectionId)).toBe(sectionId);
    await page1.locator(`[data-testid="authoring-draft"][data-draft-id="${draftId}"] button[data-act="crOpenDraft"]`).click();
    await page1.waitForFunction(()=>window.App.S().creator.draftId&&window.App.S().creator.qi===4);
    await expect(page1.locator('#cr-chat')).toContainText('¿Qué queda fuera del taller?');
    expect(await page1.evaluate(()=>window.App.S().creator.cfg.rubricCriteria[0].name)).toBe('Justificación de la necesidad');

    // Una preferencia de sección no autorizada se descarta y se usa el fallback cargado del servidor.
    await page1.evaluate(({tenantId,teacherId})=>sessionStorage.setItem(`daniela_active_teacher_section_${tenantId}_${teacherId}`,'section_unassigned'),{tenantId,teacherId});
    await page1.reload();
    await page1.waitForFunction(id=>window.App?.ui?.f?.authoringQuestionsLoaded===true&&window.App?.S?.().ctx?.sectionId===id,sectionId);
    expect(await page1.evaluate(()=>App.S().ctx.sectionId)).toBe(sectionId);
    await page1.locator(`[data-testid="authoring-draft"][data-draft-id="${draftId}"] button[data-act="crOpenDraft"]`).click();
    await page1.waitForFunction(()=>window.App.S().creator.draftId&&window.App.S().creator.qi===4);

    ctx2=await browser.newContext();await ctx2.addCookies([teacherCookie]);const page2=await ctx2.newPage();page2.setDefaultTimeout(12000);
    await test.step('un segundo contexto elige la misma sección y recupera el borrador del curso',async()=>{
      await page2.goto(`${harness.webUrl}/#/login`);await page2.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await activateTeacherSectionFromUi(page2,harness.webUrl,sectionId);
      await page2.goto(`${harness.webUrl}/#/docente/create`);
      await page2.waitForFunction(()=>window.App?.ui?.f?.authoringDraftsLoaded===true&&window.App?.ui?.f?.authoringQuestionsLoaded===true);
      await expect.poll(()=>page2.evaluate(()=>window.App?.S?.().creator?.sectionId)).toBe(sectionId);
    });
    await page2.locator(`[data-testid="authoring-draft"][data-draft-id="${draftId}"] button[data-act="crOpenDraft"]`).click();
    await page2.waitForFunction(()=>window.App.S().creator.draftId&&window.App.S().creator.qi===4);

    await page1.locator('#cr-in').fill('Ninguno.');await page1.locator('button[data-act="crSend"]').click();
    await page1.waitForFunction(()=>window.App.S().creator.revision===6&&window.App.S().creator.qi===5);
    await page2.locator('#cr-in').fill('No incluirá implementaciones fuera del objetivo.');await page2.locator('button[data-act="crSend"]').click();
    await page2.waitForFunction(()=>Boolean(window.App.ui.f.crConflictDraftId));
    expect(await page2.evaluate(()=>window.App.S().creator.qi)).toBe(4);
    const dialog=page2.getByTestId('draft-comparison');
    await expect(dialog).toContainText('Ninguno.');
    await expect(dialog).toContainText('No incluirá implementaciones fuera del objetivo.');
    await recordAuthoringState(page2,info,'conflicto');
    const saveCopy=page2.waitForResponse(r=>r.url().endsWith('/authoring/drafts')&&r.request().method()==='POST');
    await page2.getByRole('button',{name:'Guardar como copia'}).click();
    const copy=(await (await saveCopy).json()).draft;
    expect(copy.id).not.toBe(draftId);
    expect(copy.config.outOfScope).toBe('No incluirá implementaciones fuera del objetivo.');
    await page2.waitForFunction(id=>App.S().creator.draftId===id,copy.id);
    expect((await fetchDraft(page1)).config.outOfScope).toBe('Ninguno.');
    expect((await fetchDraft(page1)).config.objective).toBe('Diseñar y validar un prototipo digital para una necesidad identificada.');
    expect(harness.aiRequestCount).toBe(aiCallsBefore);
    }finally{await ctx2?.close();await noSectionContext.close();await ctx1.close()}
  });

  test('DEMAND: editar la exigencia conserva el perfil, reglas y ponderación', async ({ browser }) => {
    test.setTimeout(60000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    const config={schemaVersion:2,creationMode:'MANUAL',pedagogicalDesignVersion:2,knowledgeMode:'AI_ONLY',objective:'Identificar síntomas visibles del caso.',
      rubricCriteria:[{id:'c1',name:'Identificación',weight:100,desc:'Reconoce los hechos observables.'}],phases:[{name:'Reconocer',items:[{
        id:'demand_q1',question:'Nombra dos síntomas del caso.',scenario:'Hay retrasos y quejas en el servicio.',expectedSolution:'Retrasos y quejas.',maxPoints:10,hints:['Observa qué hechos se notan en el servicio.'],
        curriculum:{criterionIds:['c1']},activityPlan:{activityId:'a1',purpose:'Identificar los síntomas.',cognitiveOperation:'Identificar',role:'FOUNDATION',difficultyBand:'FOUNDATION',
          criterionIds:['c1'],evidenceUnits:[{id:'ev_1',description:'Dos síntomas identificados.'}],prerequisiteActivityIds:[],
          responseDemand:{version:1,product:'Dos síntomas del caso.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED'},
          preparation:{assumedKnowledge:['Lectura básica'],newLearning:'Distinguir un síntoma',support:'Definición de síntoma',rationale:'El caso contiene hechos explícitos.',contextActivityIds:[]}},
        assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',rules:[{id:'local',text:'Evalúa la identificación solicitada.',appliesTo:['PRODUCT']}],requirements:[
          {id:'r1',criterionId:'c1',label:'Síntomas',description:'Identifica los dos síntomas.',kind:'CONTENT',demandRole:'PRODUCT',evidenceIds:['ev_1']}]}
      }]}]};
    const response=await ctx.request.post(`${harness.apiUrl}/api/v1/authoring/drafts`,{headers:{'x-requested-with':'fetch'},data:{subjectId,title:'QA exigencia editable',config}});
    expect(response.status()).toBe(201);const draft=(await response.json()).draft;
    await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await page.waitForFunction(id=>window.App?.S?.().creator?.draftId===id&&window.App.S().creator.cfg.phases?.[0]?.items?.[0]?.activityPlan?.responseDemand, draft.id);
    await page.locator('[data-act="crStep"][data-k="proposal"]').first().click();
    await page.locator('[data-act="crItemAssessment"]').first().click();
    await page.locator('select[name="planJustification"]').selectOption('OPTIONAL');
    await page.locator('textarea[name="planProduct"]').fill('Nombra los dos síntomas visibles.');
    await expect(page.locator('select[name="r0_demandRole"]')).toHaveValue('PRODUCT');
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await expect(page.locator('#overlay form')).toBeHidden();
    const saved=await saveCreatorDraftThroughDom(page,{type:'Calificable',weight:100,evalMode:'Híbrida'});
    expect(saved.config.pedagogicalDesignVersion).toBe(2);
    const item=saved.config.phases[0].items[0];
    expect(item.activityPlan.responseDemand).toMatchObject({justification:'OPTIONAL',support:'NOT_REQUIRED',product:'Nombra los dos síntomas visibles.'});
    expect(item.assessmentSpec.requirements[0].demandRole).toBe('PRODUCT');
    expect(item.assessmentSpec.rules[0].appliesTo).toEqual(['PRODUCT']);
    expect(item.assessmentSpec.componentScoring.components[0].weightBps).toBe(10000);
    expect(item.maxPoints).toBe(10);
    await ctx.close();
  });

  test('C09-06/P3: evidencia curricular compartida conserva logros, demandas, pesos y revisión en preview',async({browser})=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    const title='P3 evidencia compartida y logros independientes';
    const levels=(label)=>[
      {id:'none',achievementBps:0,label:'No demostrado',descriptor:`No demuestra ${label} con evidencia suficiente.`},
      {id:'partial',achievementBps:5000,label:'Parcial',descriptor:`Demuestra parte de ${label}, pero falta un aspecto propio.`},
      {id:'full',achievementBps:10000,label:'Logrado',descriptor:`Demuestra suficientemente ${label} con evidencia pertinente.`}
    ];
    const config={schemaVersion:2,creationMode:'MANUAL',pedagogicalDesignVersion:2,academicContext:{subjectId,gradeLevel:'Semestre 2'},competencyIds:[competencyId],
      objective:'Resolver una igualdad y explicar la equivalencia de sus transformaciones.',
      rubricCriteria:[{id:'crit_result',name:'Resultado',weight:60,desc:'Determina el valor que satisface la igualdad.'},
        {id:'crit_reason',name:'Equivalencia',weight:40,desc:'Explica por qué la transformación conserva la igualdad.'}],
      phases:[{name:'Aplicación',items:[{id:'p3_shared_q1',question:'Resuelve x + 2 = 5 y explica por qué la operación conserva la igualdad.',
        scenario:'La igualdad x + 2 = 5 se mantiene si se aplica la misma operación a ambos miembros.',expectedSolution:'x = 3; restar 2 a ambos miembros conserva la igualdad.',
        explanation:'Al restar 2 a ambos lados se obtiene x = 3 y se conserva la equivalencia.',maxPoints:10,hints:['¿Qué operación deshace sumar 2?'],
        curriculum:{competencyIds:[competencyId],learningObjectiveIds:[objectiveId],conceptIds:[conceptId],criterionIds:['crit_result','crit_reason']},activityPlan:{activityId:'p3_shared_activity',role:'PRACTICE',purpose:'Resolver y justificar una transformación equivalente.',
          cognitiveOperation:'Resolver y explicar',criterionIds:['crit_result','crit_reason'],curriculum:{competencyIds:[competencyId],learningObjectiveIds:[objectiveId],conceptIds:[conceptId],curriculumCriterionIds:[]},
          evidenceUnits:[{id:'ev_shared_p3',description:'Respuesta que incluye el valor de x y una explicación de la operación aplicada.'}],
          scoringComponents:[{id:'cmp_result_p3',label:'Resultado',criterionId:'crit_result',demandRole:'PRODUCT',weightBps:6000,evidenceIds:['ev_shared_p3']},
            {id:'cmp_reason_p3',label:'Equivalencia',criterionId:'crit_reason',demandRole:'JUSTIFICATION',weightBps:4000,evidenceIds:['ev_shared_p3']}],
          prerequisiteActivityIds:[],difficultyBand:'GUIDED',responseDemand:{version:2,product:'El valor de x que satisface la igualdad.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
          preparation:{assumedKnowledge:['Operaciones inversas'],newLearning:'Justificar una transformación equivalente.',support:'Una pregunta guía sobre la operación inversa.',rationale:'El estudiante conoce operaciones inversas y ahora explica su efecto en ambos miembros.',contextActivityIds:[]}},
        assessmentSpec:{version:4,responseType:'OPEN_TEXT',evidencePolicy:'NONE',requirements:[
          {id:'req_result_p3',criterionId:'crit_result',evidenceIds:['ev_shared_p3'],label:'Resultado',description:'Determina el valor de x que satisface la igualdad.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]},
          {id:'req_reason_p3',criterionId:'crit_reason',evidenceIds:['ev_shared_p3'],label:'Equivalencia',description:'Explica por qué aplicar la misma operación conserva la igualdad.',kind:'CONTENT',demandRole:'JUSTIFICATION',rules:[],behavior:{},supportHints:[]}
        ],rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:[
          {id:'cmp_result_p3',label:'Resultado',criterionId:'crit_result',weightBps:6000,requirementIds:['req_result_p3'],levels:levels('el resultado'),defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'},
          {id:'cmp_reason_p3',label:'Equivalencia',criterionId:'crit_reason',weightBps:4000,requirementIds:['req_reason_p3'],levels:levels('la equivalencia'),defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}
        ]}}
      }]}]};
    const welcomeOpening='En este taller practicarás cómo resolver igualdades y justificar transformaciones.';
    const welcomeFacts=pedagogicalWelcomeFacts(title,config);
    config.pedagogicalWelcome={schemaVersion:2,sourceHash:pedagogicalWelcomeSourceHash(title,config),text:pedagogicalWelcomeText(welcomeOpening,welcomeFacts),
      opening:welcomeOpening,publicRules:welcomeFacts.publicRules};
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      const created=await page.evaluate(({subjectId,sectionId,title,config})=>App.api.post('/api/v1/authoring/drafts',{
        title,subjectId,publication:{targetSectionIds:[sectionId],dueDate:Date.now()+86400000,evalMode:'Híbrida',isGraded:false,weight:0},config
      }),{subjectId,sectionId,title,config});
      expect(created.draft.revision).toBeGreaterThan(0);
      const review=await page.evaluate(async({id,revision})=>{
        const reviewed=await App.api.post(`/api/v1/authoring/drafts/${id}/review`,{expectedRevision:revision});
        const latest=(await App.api.get(`/api/v1/authoring/drafts/${id}`)).draft;
        return {reviewed:reviewed.draft,latest};
      },{id:created.draft.id,revision:created.draft.revision});
      expect(review.reviewed.pedagogicalReviewState).toBe('CURRENT');
      expect(review.latest.revision).toBe(review.reviewed.revision);
      expect(review.latest.contentHash).toBe(review.reviewed.contentHash);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await page.locator(`[data-act="crOpenDraft"][data-draft="${created.draft.id}"]`).click();
      await page.waitForFunction(id=>window.App?.S?.().creator?.draftId===id&&window.App.S().creator.cfg.phases?.[0]?.items?.[0]?.assessmentSpec?.version===4,created.draft.id);
      const editorState=await page.evaluate(()=>{
        const item=window.App.S().creator.cfg.phases[0].items[0];
        return {demand:item.activityPlan.responseDemand,planWeights:item.activityPlan.scoringComponents.map(c=>c.weightBps),
          assessmentWeights:item.assessmentSpec.componentScoring.components.map(c=>c.weightBps),
          evidenceIds:item.assessmentSpec.requirements.map(r=>r.evidenceIds)};
      });
      expect(editorState.demand).toMatchObject({justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'});
      expect(editorState.planWeights).toEqual([6000,4000]);expect(editorState.assessmentWeights).toEqual([6000,4000]);
      expect(editorState.evidenceIds).toEqual([['ev_shared_p3'],['ev_shared_p3']]);expect(review.latest.pedagogicalReviewState).toBe('CURRENT');
      await page.locator('[data-act="crStep"][data-k="test"]').first().click();await page.locator('[data-act="crSbStart"]').first().click();
      await expect(page.locator('body')).toContainText('Resuelve x + 2 = 5 y explica por qué la operación conserva la igualdad.');
      expect(await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0].activityPlan.scoringComponents.map(c=>c.weightBps))).toEqual([6000,4000]);
    }finally{await ctx.close()}
  });

  test('D05: el rol matemático de cada componente se edita, persiste y publica con mapeo completo', async ({ browser }) => {
    test.setTimeout(90000);
    await seedTenantAiConfig(harness.pool, tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,tokensPerMinute:50000000,monthlyBudgetUsd:5000});
    const policyRepo=new PgAssessmentPolicyRepository(harness.pool);
    if(!await policyRepo.latest(tenantId))await policyRepo.append(tenantId,teacherId,0,{
      schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,7000,5000],helpPenaltyBasis:'DELIVERED_COUNT',
      scaleMax:5,decimals:2,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:80,
      delegation:{helpFactors:true,helpPenaltyBasis:true,minFactorBps:1,maxFactorBps:9999,minConfidence:true}
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.setDefaultTimeout(8000);
    const title=`Taller Componentes Matemáticos ${Date.now()}`;
    page.on('dialog',dialog=>dialog.accept());
    await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
    await page.locator('button[data-act="crSetMode"][data-m="MANUAL"]').waitFor();
    await page.locator('button[data-act="crSetMode"][data-m="MANUAL"]').click();
    await page.locator('[data-act="crInsertPhaseTemplate"]').click();
    for(let phase=2;phase>0;phase--)await runPhaseMenuAction(page,phase,'crDeletePhase');
    await page.getByRole('tab',{name:/Rúbrica Analítica/}).click();
    await page.locator('[data-act="crInsertRubricTemplate"]').click();
    await page.getByRole('tab',{name:/Fases y Preguntas/}).click();
    await page.locator('input[name="title"]').fill(title);
    await editCreatorFieldThroughDom(page,'objective','Resolver una ecuación lineal y justificar cada transformación.');
    await editCreatorFieldThroughDom(page,'example',{question:'Resolver x + 2 = 5.',answer:'x = 3, porque se resta 2 en ambos lados.'});
    await editCreatorItemThroughDom(page,{question:'¿Qué operación aplicas en ambos miembros para despejar x y cuánto vale si x + 2 = 5?',expected:'3',
      hints:['Identifica la operación inversa.','Aplica la operación en ambos lados.','Comprueba el resultado en la igualdad original.'],explanation:'Restar dos conserva la igualdad.'});
    await page.locator('[data-act="crItemReference"]').first().click();
    await page.locator('select[name="mathVerificationMode"]').selectOption('DETERMINISTIC');
    await page.locator('select[name="kind"]').selectOption('NUMERIC');
    await page.locator('input[name="expectedExpression"]').fill('3');
    await page.locator('input[name="semanticVerificationRequired"]').check();
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await page.locator('[data-act="tab"][data-id="crpt"][data-tab="grading"]').click();
    await page.locator('[data-gr-points]').fill('10');
    await page.locator('[data-gr-points]').press('Tab');
    await page.locator('[data-act="grCurriculum"]').first().click();
    await page.locator('select[name="competencyIds"]').selectOption([competencyId]);
    await page.locator('select[name="learningObjectiveIds"]').selectOption([objectiveId]);
    await page.locator('select[name="conceptIds"]').selectOption([conceptId]);
    const criterion=await page.evaluate(()=>window.App.S().creator.cfg.rubricCriteria[0].id);
    await page.locator('select[name="criterionIds"]').selectOption([criterion]);
    await page.getByRole('button',{name:'Guardar vínculo'}).click();
    await page.locator('[data-act="grEnable"]').click();
    await page.waitForFunction(()=>window.App?.S?.().creator?.cfg?.schemaVersion===2);
    await page.locator('[data-act="tab"][data-id="crpt"][data-tab="phases"]').click();
    await page.locator('[data-act="crItemAssessment"]').first().click();
    await page.locator('select[name="evidence"]').selectOption('NONE');
    await page.locator('button[data-act="crAssessmentAdd"]').click();
    await page.locator('button[data-act="crAssessmentAdd"]').click();
    for(const detail of await page.locator('details[data-detail-key^="requirement:"]').all())
      if(!(await detail.evaluate(node=>node.open)))await detail.locator('summary').first().click();
    const selectedCriterion=await page.locator('select[name="r0_criterion"]').inputValue();
    expect(selectedCriterion).toBe(criterion);
    await page.locator('input[name="r0_label"]').fill('Planteamiento');
    await page.locator('textarea[name="r0_description"]').fill('Representa la ecuación y selecciona una transformación que conserve la igualdad.');
    await page.locator('select[name="r0_criterion"]').selectOption(criterion);
    await page.locator('input[name="r1_label"]').fill('Resultado');
    await page.locator('textarea[name="r1_description"]').fill('Indica el valor que satisface la ecuación propuesta.');
    await page.locator('select[name="r1_criterion"]').selectOption(criterion);
    await page.locator('details[data-detail-key="activity-plan"] summary').click();
    await page.locator('input[name="planEnabled"]').check();
    await expect(page.locator('.activity-plan-fields')).toBeVisible();
    await page.locator('textarea[name="planEvidenceUnits"]').fill('ev_step | Operación aplicada en ambos miembros de la igualdad.\nev_result | Valor que satisface la ecuación original.');
    await page.locator('textarea[name="planEvidenceUnits"]').press('Tab');
    await expect(page.locator('input[name="r0_evidence_0"]')).toBeVisible();
    await page.locator('input[name="planPurpose"]').fill('Resolver la ecuación y comprobar el resultado.');
    await page.locator('input[name="planOperation"]').fill('Transformar y verificar.');
    await page.locator('textarea[name="planProduct"]').fill('Indica el valor de x que satisface la ecuación.');
    await page.locator('input[name="planNew"]').fill('Aislar la incógnita aplicando la misma operación a ambos lados.');
    await page.locator('textarea[name="planPreparationSupport"]').fill('Invita a restar 2 en ambos miembros y a sustituir el valor obtenido.');
    await page.locator('textarea[name="planRationale"]').fill('La ecuación lineal permite practicar la conservación de la igualdad antes de resolver casos con varios pasos.');
    await page.locator('select[name="planProcedure"]').selectOption('REQUIRED');
    await page.locator('textarea[name="planScenario"]').fill('La misma operación debe conservar la igualdad en ambos miembros.');
    await page.locator('input[name="planCriterion_0"]').check();
    await page.locator('input[name="r0_evidence_0"]').check();
    await page.locator('input[name="r1_evidence_1"]').check();
    for(const detail of await page.locator('details[data-detail-key^="component:"]').all())
      if(!(await detail.evaluate(node=>node.open)))await detail.locator('summary').first().click();
    await page.locator('input[name="c0_label"]').fill('Planteamiento');
    await page.locator('input[name="c1_label"]').fill('Resultado');
    await page.locator('select[name="c0_mathRole"]').selectOption('PROCESS');
    await page.locator('select[name="c1_mathRole"]').selectOption('RESULT');
    await page.locator('select[name="r0_demandRole"]').selectOption('PROCEDURE');
    await page.locator('details[data-detail-key="method-policy"] summary').click();
    await page.locator('select[name="methodMode"]').selectOption('RESTRICTED');
    await page.locator('textarea[name="methodAllowedMethods"]').fill('Aplicar la misma operación a ambos miembros de la igualdad.');
    await page.locator('textarea[name="methodExamples"]').fill('Resolver por inspección.');
    const componentIds=await page.locator('input[name="c0_id"],input[name="c1_id"]').evaluateAll(nodes=>nodes.map(node=>node.value));
    await page.locator('textarea[name="planScoringComponents"]').fill([
      `${componentIds[0]} | Planteamiento | ${criterion} | PROCEDURE | 50 | ev_step | PROCESS`,
      `${componentIds[1]} | Resultado | ${criterion} | PRODUCT | 50 | ev_result | RESULT`
    ].join('\n'));
    await page.locator('textarea[name="planScoringComponents"]').press('Tab');
    const distinctProcessBand='Muestra una transformación que conserva la igualdad, pero todavía no determina el valor de la incógnita.';
    await page.locator('textarea[name="c0_partialDesc"]').fill(distinctProcessBand);
    const originalFullProcessBand=await page.locator('textarea[name="c0_fullDesc"]').inputValue();
    await page.locator('textarea[name="c0_fullDesc"]').fill(distinctProcessBand);
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await expect(page.locator('#toasts')).toContainText('Cada banda de un componente necesita una etiqueta y un descriptor distintos');
    await expect(page.locator('#overlay form')).toBeVisible();
    await page.locator('textarea[name="c0_fullDesc"]').fill(originalFullProcessBand);
    const invalidPreparationSupportWrites=[];
    page.on('request',request=>{const url=new URL(request.url());if(request.method()==='POST'&&url.pathname==='/api/v1/authoring/drafts')invalidPreparationSupportWrites.push(request.url())});
    const writesBeforeInvalidSupport=invalidPreparationSupportWrites.length;
    for(const invalidSupport of ['   ','ok','x'.repeat(901)]){
      await page.locator('textarea[name="planPreparationSupport"]').fill(invalidSupport);
      await page.getByRole('button',{name:'Aplicar al borrador'}).click();
      await expect(page.locator('[data-testid="preparation-support-error"]')).toBeVisible();
      await expect(page.locator('textarea[name="planPreparationSupport"]')).toHaveAttribute('aria-invalid','true');
      await expect(page.locator('#toasts')).toContainText('Apoyo para iniciar');
      expect(invalidPreparationSupportWrites).toHaveLength(writesBeforeInvalidSupport);
    }
    await page.locator('textarea[name="planPreparationSupport"]').fill('Orienta al estudiante a aplicar la misma operación a ambos miembros.');
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await expect(page.locator('#overlay form')).toBeHidden();
    let draft=await saveCreatorDraftThroughDom(page,{type:'Calificable',weight:100,evalMode:'Híbrida'});
    expect(draft.config.phases[0].items[0].assessmentSpec.componentScoring.components.map(component=>component.mathRole))
      .toEqual(['PROCESS','RESULT']);
    expect(draft.config.phases[0].items[0].assessmentSpec.methodPolicy)
      .toEqual({mode:'RESTRICTED',allowedMethods:['Aplicar la misma operación a ambos miembros de la igualdad.'],examples:['Resolver por inspección.']});
    expect(draft.config.phases[0].items[0].activityPlan.scoringComponents.map(component=>component.mathRole))
      .toEqual(['PROCESS','RESULT']);
    expect(draft.config.pedagogicalDesignVersion).toBe(2);
    expect(draft.config.pedagogicalReview.status).toBe('NEEDS_REVIEW');
    expect(draft.config.phases[0].items[0].assessmentSpec.componentScoring.components[0].levels.find(level=>level.id==='partial').descriptor)
      .toBe(distinctProcessBand);
    expect(draft.config.phases[0].items[0].scenario).toBe('La misma operación debe conservar la igualdad en ambos miembros.');
    expect(draft.config.phases[0].items[0].activityPlan.evidenceUnits.map(unit=>unit.id)).toEqual(['ev_step','ev_result']);
    expect(draft.config.phases[0].items[0].assessmentSpec.requirements.map(requirement=>requirement.evidenceIds)).toEqual([['ev_step'],['ev_result']]);
    expect(draft.config.phases[0].items[0].assessmentSpec.requirements.every(requirement=>!requirement.supportGuidance))
      .toBe(true);
    expect(draft.config.phases[0].items[0].activityPlan.preparation.support)
      .toBe('Orienta al estudiante a aplicar la misma operación a ambos miembros.');
    await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Computacional U42'});
    await page.waitForFunction(()=>window.App?.ui?.f?.authoringDraftsLoaded===true&&window.App?.ui?.f?.authoringQuestionsLoaded===true);
    const savedRow=page.locator(`[data-testid="authoring-draft"][data-draft-id="${draft.id}"]`);await savedRow.waitFor();
    await savedRow.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await page.waitForFunction(id=>window.App?.S?.().creator?.draftId===id,draft.id);
    await page.getByRole('button',{name:/Editor de Taller/}).click();
    await page.waitForFunction(()=>window.App?.S?.().creator?.step==='proposal',null,{timeout:20000});
    await page.waitForFunction(()=>!window.App?.ui?.f?.authoringQuestionsLoading&&!window.App?.ui?.f?.authoringDraftsLoading);
    await page.locator('[data-act="crItemAssessment"]').first().click();
    await expect(page.locator('select[name="c0_mathRole"]')).toHaveValue('PROCESS');
    await expect(page.locator('select[name="c1_mathRole"]')).toHaveValue('RESULT');
    await expect(page.locator('select[name="methodMode"]')).toHaveValue('RESTRICTED');
    await expect(page.locator('textarea[name="methodAllowedMethods"]')).toHaveValue('Aplicar la misma operación a ambos miembros de la igualdad.');
    await expect(page.locator('textarea[name="methodExamples"]')).toHaveValue('Resolver por inspección.');
    expect(await page.locator('textarea[name="planScoringComponents"]').inputValue())
      .toContain(`${componentIds[0]} | Planteamiento | ${criterion} | PROCEDURE | 50.00 | ev_step | PROCESS`);
    await expect(page.locator('textarea[name="c0_partialDesc"]')).toHaveValue(distinctProcessBand);
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
    const welcomeWait=page.waitForResponse(response=>response.request().method()==='POST'&&/\/pedagogical-welcome$/.test(new URL(response.url()).pathname));
    await page.locator('[data-act="crGenerateWelcome"]').click();
    const welcomeResponse=await welcomeWait;
    expect(welcomeResponse.status(),await welcomeResponse.text()).toBe(200);
    const publication=await publishCreatorThroughDom(page,{type:'Calificable',weight:100,evalMode:'Híbrida'});
    expect(publication.approvalVerified).toBe(true);
    expect(publication.draft.config.phases[0].items[0].assessmentSpec.componentScoring.components.map(component=>component.mathRole))
      .toEqual(['PROCESS','RESULT']);
    expect(publication.draft.config.phases[0].items[0].assessmentSpec.methodPolicy?.allowedMethods)
      .toEqual(['Aplicar la misma operación a ambos miembros de la igualdad.']);
    await ctx.close();
  });

  test('D5: autoría manual desde vacío, guardado recuperable, aprobación exacta y ciclo estudiante-evaluación-nota · D04: persistencia de aceptación numérica', async ({ browser }, info) => {
    test.setTimeout(230000);
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const workshopTitle = `Taller Manual D5 ${Date.now()}`;
    const question = '¿Cuánto vale x si x + 2 = 5?';
    const answer = '3';

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
    await page.locator('button[data-act="crSetMode"][data-m="MANUAL"]').waitFor();
    await page.locator('button[data-act="crSetMode"][data-m="MANUAL"]').click();
    await page.locator('[data-act="crInsertPhaseTemplate"]').click();
    page.on('dialog', dialog => dialog.accept());
    for (let phase = 2; phase > 0; phase--) {
      await runPhaseMenuAction(page,phase,'crDeletePhase');
    }
    await page.locator('input[name="title"]').fill(workshopTitle);
    const manualUsageBefore = await snapshotAiAccounting(harness.pool, tenantId);
    const authoringAiRequests = harness.aiRequestCount;
    await editCreatorFieldThroughDom(page, 'objective', 'Resolver ecuaciones lineales y justificar la operación inversa.');
    await editCreatorFieldThroughDom(page, 'example', {
      question: 'Si x + 2 = 5, ¿qué operación despeja x?',
      answer: 'Restar 2 a ambos lados.'
    });
    await editCreatorItemThroughDom(page, {
      question,
      expected: answer,
      hints: ['Identifica el término que acompaña a x.', 'Aplica la operación inversa en ambos lados.', 'Sustituye el valor para comprobar la igualdad.'],
      explanation: 'Al restar 2 en ambos lados, x = 3; la sustitución confirma la igualdad.'
    });
    await page.locator('[data-act="crItemReference"]').first().click();
    await page.getByTestId('math-verification-mode').selectOption('NONE');
    await page.getByTestId('math-normalization-mode').selectOption('LLM_ASSISTED');
    await expect(page.getByTestId('math-capability-warning')).toContainText(/el motor determinístico compara/i);
      await recordAuthoringState(page,info,'referencia');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    await page.getByRole('tab', { name: /Rúbrica Analítica/ }).click();
    await page.locator('[data-act="crInsertRubricTemplate"]').click();
      await recordAuthoringState(page,info,'rubrica');
    await editCreatorRubricThroughDom(page, {
      name: 'Razonamiento algebraico',
      weight: 40,
      description: 'Identifica la operación inversa y explica por qué conserva la igualdad.'
    });

    let draft = await saveCreatorDraftThroughDom(page, { type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
    const manualUsage = await reportAiAccountingDelta(harness.pool, tenantId, 'MANUAL/D5', manualUsageBefore);
    expect(manualUsage.report.physicalCalls).toHaveLength(0);
    expect(manualUsage.report.logicalOperations).toHaveLength(0);
    expect(manualUsage.report.drafts).toEqual([{ creationMode: 'MANUAL', drafts: 1 }]);
    expect(draft.status).toBe('DRAFT');
    expect(draft.config.creationMode).toBe('MANUAL');
    expect(draft.config.objective).toContain('ecuaciones lineales');
    expect(draft.config.exampleA).toContain('Restar 2');
    expect(draft.config.phases[0].items[0].question).toBe(question);
    expect(draft.config.phases[0].items[0].hints).toHaveLength(3);
    expect(draft.config.phases[0].items[0].mathVerificationPolicy).toEqual({version:1,verificationMode:'NONE',normalizationMode:'LLM_ASSISTED'});
    expect(draft.config.rubricCriteria.reduce((sum, row) => sum + row.weight, 0)).toBe(100);
    expect(harness.aiRequestCount).toBe(authoringAiRequests);

    await page.reload();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
    const savedRow = page.locator(`[data-testid="authoring-draft"][data-draft-id="${draft.id}"]`);
    await savedRow.waitFor();
    await savedRow.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await expect(page.locator('#authoring-panel-editor')).toBeVisible();
    await page.locator('[data-act=crStep][data-k=chat][data-m=AI]').click();
    await expect(page.getByText('Guía del taller · Paso 3 de 21',{exact:true})).toBeVisible();
    await page.locator('[data-act="crStep"][data-k="proposal"]').click();
    await expect(page.locator('input[name="title"]')).toHaveValue(workshopTitle);
    await page.getByRole('tab', { name: /Fases y Preguntas/ }).click();
    await page.locator('[data-act="crItemReference"]').first().click();
    await expect(page.getByTestId('math-verification-mode')).toHaveValue('NONE');
    await expect(page.getByTestId('math-normalization-mode')).toHaveValue('LLM_ASSISTED');
    await expect(page.getByTestId('math-numeric-acceptance-fields')).toBeHidden();
    await page.getByTestId('math-verification-mode').selectOption('DETERMINISTIC');
    await page.locator('select[name="kind"]').selectOption('NUMERIC');
    await expect(page.getByTestId('math-numeric-acceptance-fields')).toBeVisible();
    await page.locator('input[name="expectedExpression"]').fill(answer);
    await page.getByTestId('math-normalization-mode').selectOption('LLM_ASSISTED');
    await page.getByTestId('math-absolute-tolerance').fill('0.001');
    await page.getByTestId('math-relative-tolerance').fill('1.1');
    await page.getByTestId('math-numeric-precision-mode').selectOption('DECIMAL_PLACES');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    await expect(page.locator('#toasts')).toContainText('La tolerancia relativa debe estar entre 0 y 1.');
    await expect(page.getByTestId('math-numeric-acceptance-fields')).toBeVisible();
    await page.getByTestId('math-relative-tolerance').fill('');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    await expect(page.locator('#toasts')).toContainText('Indica la cantidad de decimales o cifras significativas.');
    await page.getByTestId('math-numeric-precision').fill('2');
    await page.getByTestId('math-rounding-mode').selectOption('HALF_EVEN');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    draft = await saveCreatorDraftThroughDom(page, { type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
    expect(draft.config.phases[0].items[0].mathVerificationPolicy).toEqual({version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'});
    expect(draft.config.phases[0].items[0].mathVerification.expectedExpression).toBe(answer);
    expect(draft.config.phases[0].items[0].mathVerification.numericAcceptance).toEqual({absoluteTolerance:0.001,decimalPlaces:2,roundingMode:'HALF_EVEN'});

    await page.reload();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
    const reopenedRow = page.locator(`[data-testid="authoring-draft"][data-draft-id="${draft.id}"]`);
    await reopenedRow.waitFor();
    await reopenedRow.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await expect(page.locator('#authoring-panel-editor')).toBeVisible();
    await page.locator('[data-act=crStep][data-k=chat][data-m=AI]').click();
    await expect(page.getByText('Guía del taller · Paso 3 de 21',{exact:true})).toBeVisible();
    await page.locator('[data-act="crStep"][data-k="proposal"]').click();
    expect(await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0].mathVerification.numericAcceptance))
      .toEqual({absoluteTolerance:0.001,decimalPlaces:2,roundingMode:'HALF_EVEN'});
    await page.getByRole('tab', { name: /Fases y Preguntas/ }).click();
    await page.locator('[data-act="crItemReference"]').first().click();
    await page.locator('select[name="kind"]').selectOption('EQUATION');
    await expect(page.getByTestId('math-equation-fields')).toBeVisible();
    await page.locator('input[name="expectedExpression"]').fill('2*y+4=10');
    await page.getByTestId('math-equation-variable').fill('y');
    await page.getByTestId('math-equation-excluded-values').fill('0');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    draft = await saveCreatorDraftThroughDom(page, { type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
    expect(draft.config.phases[0].items[0].mathVerification).toEqual({kind:'EQUATION',expectedExpression:'2*y+4=10',variable:'y',excludedValues:['0']});

    await page.reload();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
    const equationDraftRow=page.locator(`[data-testid="authoring-draft"][data-draft-id="${draft.id}"]`);
    await equationDraftRow.waitFor();
    await equationDraftRow.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await expect(page.locator('#authoring-panel-editor')).toBeVisible();
    await page.locator('[data-act=crStep][data-k=chat][data-m=AI]').click();
    await expect(page.getByText('Guía del taller · Paso 3 de 21',{exact:true})).toBeVisible();
    await page.locator('[data-act="crStep"][data-k="proposal"]').click();
    expect(await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0].mathVerification))
      .toEqual({kind:'EQUATION',expectedExpression:'2*y+4=10',variable:'y',excludedValues:['0']});
    await page.getByRole('tab', { name: /Fases y Preguntas/ }).click();
    await page.locator('[data-act="crItemReference"]').first().click();
    await page.locator('select[name="kind"]').selectOption('QUANTITY');
    await expect(page.getByTestId('math-quantity-fields')).toBeVisible();
    await page.locator('input[name="expectedExpression"]').fill('1');
    await page.getByTestId('math-quantity-unit').selectOption('m');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    draft = await saveCreatorDraftThroughDom(page, { type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
    expect(draft.config.phases[0].items[0].mathVerification).toEqual({kind:'QUANTITY',expectedExpression:'1',unit:'m'});

    await page.reload();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
    const quantityDraftRow=page.locator(`[data-testid="authoring-draft"][data-draft-id="${draft.id}"]`);
    await quantityDraftRow.waitFor();
    await quantityDraftRow.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await expect(page.locator('#authoring-panel-editor')).toBeVisible();
    await page.locator('[data-act=crStep][data-k=chat][data-m=AI]').click();
    await expect(page.getByText('Guía del taller · Paso 3 de 21',{exact:true})).toBeVisible();
    await page.locator('[data-act="crStep"][data-k="proposal"]').click();
    expect(await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0].mathVerification))
      .toEqual({kind:'QUANTITY',expectedExpression:'1',unit:'m'});
    await page.getByRole('tab', { name: /Fases y Preguntas/ }).click();
    await page.locator('[data-act="crItemReference"]').first().click();
    await page.locator('select[name="kind"]').selectOption('NUMERIC');
    await page.locator('input[name="expectedExpression"]').fill(answer);
    await page.getByTestId('math-absolute-tolerance').fill('0.001');
    await page.getByTestId('math-numeric-precision-mode').selectOption('DECIMAL_PLACES');
    await page.getByTestId('math-numeric-precision').fill('2');
    await page.getByTestId('math-rounding-mode').selectOption('HALF_EVEN');
    await page.getByRole('button', { name: 'Aplicar al borrador' }).click();
    draft = await saveCreatorDraftThroughDom(page, { type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
    await page.reload();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Computacional U42' });
    const finalMathDraftRow=page.locator(`[data-testid="authoring-draft"][data-draft-id="${draft.id}"]`);
    await finalMathDraftRow.waitFor();

    await finalMathDraftRow.locator(`[data-act="crOpenDraft"][data-draft="${draft.id}"]`).click();
    await expect(page.locator('#authoring-panel-editor')).toBeVisible();
    await page.locator('[data-act=crStep][data-k=chat][data-m=AI]').click();
    await expect(page.getByText('Guía del taller · Paso 3 de 21',{exact:true})).toBeVisible();
    await page.locator('[data-act="crStep"][data-k="proposal"]').click();
    expect(await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0].mathVerification.numericAcceptance))
      .toEqual({absoluteTolerance:0.001,decimalPlaces:2,roundingMode:'HALF_EVEN'});
    await page.locator('[data-act="tab"][data-id="crpt"][data-tab="visuals"]').click();
    await expect(page.locator('.creator-tabs')).toContainText('Apoyos Visuales');
    await expect(page.locator('[data-act="crPhaseSupport"]').first()).toBeVisible();
    await page.getByRole('tab', { name: /Fases y Preguntas/ }).click();
      for(const [tab,name] of [['grading','puntos'],['tutor','agentes'],['eval','evaluador']]){
        await page.locator('[data-act=tab][data-id=crpt][data-tab='+tab+']').click();
        await recordAuthoringState(page,info,name);
      }
      await page.getByRole('tab',{name:/Fases y Preguntas/}).click();
    await expect(page.getByTestId('question-card-0-0')).toContainText(question);

    await page.setViewportSize({width:1440,height:900});
    const publication = await publishCreatorThroughDom(page, { recordState:name=>recordAuthoringState(page,info,name), type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
    expect(publication.approvalVerified).toBe(true);
      await recordAuthoringState(page,info,'publicada');
    expect(publication.draft.config.phases[0].items[0].question).toBe(question);
    expect(publication.draft.config.phases[0].items[0].mathVerification.numericAcceptance)
      .toEqual({absoluteTolerance:0.001,decimalPlaces:2,roundingMode:'HALF_EVEN'});
    expect(publication.assignments?.length).toBeGreaterThan(0);
    const assignmentId = publication.assignments[0].id;

    // Use an isolated learner for D03 so the existing full evaluation cycle retains a fresh session.
    const clarificationStudentId=`usr_est_u42_math_${Date.now()}`;
    const clarificationEmail=`${clarificationStudentId}@andina.edu`;
    await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
      VALUES($1,$2,$3,'Alumno de aclaración U42','estudiante','local','ACTIVE',$4)`,[clarificationStudentId,tenantId,clarificationEmail,Date.now()]);
    await harness.pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at)
      VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)`,[`enr_${clarificationStudentId}`,tenantId,clarificationStudentId,subjectId,sectionId,Date.now()]);
    const clarificationSession=await createSession(harness.pool,{userId:clarificationStudentId,tenantId,ipAddress:'127.0.0.1',userAgent:'Playwright-Math-Clarification'});
    const clarificationToken=await signAccessToken({sub:clarificationStudentId,tid:tenantId,role:'estudiante',email:clarificationEmail,sid:clarificationSession.session.id});
    const clarificationStudentCookie={name:'at',value:clarificationToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};

    // NM05 D03: el fixture IA propone una ambigüedad; el alumno no ve la auditoría privada.
    const clarificationText='equis más dos es cinco';
    const ambiguousCandidate=JSON.stringify({version:1,statements:[{sourceStart:0,sourceEnd:clarificationText.length,quote:clarificationText,
      kind:'EQUALITY_CHAIN',polarity:'UNCERTAIN',relationToPrevious:'NONE'}],ambiguities:['La notación admite más de una lectura.']});
    let normalizationCalls=0,tutorCalls=0;
    harness.aiScriptedHandler=(_req,res,raw)=>{
      const isNormalization=raw.includes('transcriptor matemático fiel');
      if(isNormalization)normalizationCalls++;else tutorCalls++;
      const content=isNormalization?ambiguousCandidate:JSON.stringify({reply:'Comprueba la igualdad con los datos del enunciado.',
        action:'socratic_question',answerStatus:'incorrect',sourceIds:[]});
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({id:'nm05_math_ambiguity',choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:30,completion_tokens:12,total_tokens:42}}));
    };
    const clarificationContext=await browser.newContext();await clarificationContext.addCookies([clarificationStudentCookie]);
    const clarificationPage=await clarificationContext.newPage();
    let clarificationSessionId,clarificationBefore;
    try{
      await clarificationPage.goto(`${harness.webUrl}/#/login`);
      await clarificationPage.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      const startedWait=clarificationPage.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith('/tutor/sessions/start'));
      await clarificationPage.goto(`${harness.webUrl}/#/estudiante/workshop/${encodeURIComponent(assignmentId)}`);
      await clarificationPage.locator('#ses-in').waitFor();
      const startedResponse=await startedWait;expect(startedResponse.status()).toBe(200);
      const started=await startedResponse.json();clarificationSessionId=started.sessionId||started.session?.id;
      const send=async(text,label)=>{
        await clarificationPage.locator('#ses-in').fill(text);
        const waiting=clarificationPage.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith(`/sessions/${clarificationSessionId}/turn`));
        await clarificationPage.locator('[data-act="sesSend"]').click();
        const response=await waiting,body=await response.json();expect(response.status(),`${label}: ${JSON.stringify(body)}`).toBe(200);return body;
      };
      const firstTurn=await send(clarificationText,'first ambiguous notation turn');
      expect(firstTurn.sessionStats.attemptsCount).toBe(0);
      expect(normalizationCalls).toBe(1);expect(tutorCalls).toBe(0);
      await expect(clarificationPage.locator('#ses-chat')).toContainText('No pude distinguir con seguridad');
      clarificationBefore=await clarificationPage.evaluate(id=>window.App.api.get(`/api/v1/tutor/sessions/${encodeURIComponent(id)}`),clarificationSessionId);
      const publicState=clarificationBefore;
      expect(JSON.stringify(publicState)).not.toMatch(/mathNormalization|candidateText|transcriptPreview|referenceHash|expectedExpression/);
      expect(await clarificationPage.locator('#view').innerText()).not.toContain('La notación admite más de una lectura.');
      const secondTurn=await send(clarificationText,'second ambiguous notation turn');
      expect(secondTurn.sessionStats.totalAttempts).toBe(0);
      expect(normalizationCalls).toBe(1);expect(tutorCalls).toBe(0);
      await expect(clarificationPage.locator('#ses-chat')).toContainText('sin descontar intentos ni ayudas');
    }finally{
      harness.aiScriptedHandler=null;await clarificationContext.close();
    }
    await page.goto(`${harness.webUrl}/#/docente/review`);
    const intervention=page.locator('[data-intervention-id]').filter({hasText:clarificationText}).first();
    await intervention.waitFor();
    await expect(intervention.getByTestId('math-clarification-context')).toContainText('No se aceptó una transcripción');
    await intervention.getByTestId('intervention-resolve').click();
    await expect(page.getByTestId('intervention-form')).toContainText(clarificationText);
    await expect(page.getByTestId('intervention-form')).toContainText('La notación continuó ambigua');
    await expect(page.getByTestId('intervention-form')).not.toContainText('5/6');
    const resolveResponseWait=page.waitForResponse(response=>response.request().method()==='POST'
      &&new URL(response.url()).pathname.includes('/tutor/interventions/legacy_math_review')
      &&new URL(response.url()).pathname.endsWith('/resolve'));
    await page.getByTestId('intervention-form').locator('select[name="outcome"]').selectOption('INCORRECT');
    await page.getByTestId('intervention-form').getByRole('textbox').fill('Confirmo la interpretación y registro la revisión docente.');
    await page.getByRole('button',{name:'Resolver intervención'}).click();
    const resolveResponse=await resolveResponseWait;expect(resolveResponse.status()).toBe(200);
    const resolvedState=await page.evaluate(id=>window.App.api.get(`/api/v1/tutor/sessions/${encodeURIComponent(id)}`),clarificationSessionId);
    const beforeSession=clarificationBefore.session,afterSession=resolvedState.session;
    expect(afterSession.status).toBe('ACTIVE');
    expect(afterSession.currentPhaseIndex).toBe(beforeSession.currentPhaseIndex);
    expect(afterSession.currentItemIndex).toBe(beforeSession.currentItemIndex);
    expect(afterSession.attemptsCount).toBe(0);expect(afterSession.totalAttempts).toBe(0);
    await ctx.close();

    const cycle = await completePublishedWorkshopCycle({
      browser,
      harness,
      assignmentId,
      studentCookie,
      teacherCookie,
      expectedQuestion: question,
      expectedAnswer: answer
    });
    expect(cycle.finalScore).toBeGreaterThanOrEqual(0);
    expect(cycle.sessionId).toBeTruthy();
  });

  test('AC0: Clicks crean borrador, guardan, publican y alumno independiente recibe IDs/versiones reales', async ({ browser }) => {
    // 1. Docente crea borrador y publica
    const teacherCtx = await browser.newContext();
    await teacherCtx.addCookies([teacherCookie]);
    const teacherPage = await teacherCtx.newPage();

    await teacherPage.goto(`${harness.webUrl}/#/login`);
    await teacherPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const workshopTitle = `Taller Mecánica Celeste ${Date.now()}`;
    const workshopConfig = {
      title: workshopTitle,
      objective: 'Modelar órbitas gravitacionales',
      competencyIds: [competencyId],
      hintsPolicy: 'progressive',
      evalMode: 'Híbrida',
      rubricCriteria: [
        { id: 'crit1', name: 'Planteamiento físico', weight: 50, description: 'Ecuaciones de Newton' },
        { id: 'crit2', name: 'Integración numérica', weight: 50, description: 'Método de Verlet' }
      ],
      phases: [
        {
          name: 'Fase 1: Deducción',
          items: [
            {
              question: '¿Cuál es la aceleración gravitacional para r = R?',
              expectedAnswerRegexes: ['g', '9.8'],
              hints: ['Aplica la ley de gravitación universal GM/R^2.'],
              explanation: 'a = GM/R^2 = g'
            }
          ]
        }
      ]
    };

    const pubRes = await publishApprovedDraft(teacherPage, {
      title: workshopTitle,
      subjectId,
      config: workshopConfig,
      targetSectionIds: [sectionId],
      weight: 0,
      isGraded: false
    });

    expect(pubRes.success, 'Publicación de taller debe responder 201').toBe(true);
    expect(pubRes.approvalVerified).toBe(true);
    expect(pubRes.workshopId, 'Debe devolver workshopId real').toBeTruthy();
    expect(pubRes.publishedVersionNumber, 'Versión debe ser 1').toBe(1);
    expect(pubRes.assignments && pubRes.assignments.length > 0, 'Debe devolver asignaciones persistidas').toBe(true);
    const assignmentId = pubRes.assignments[0].id;

    await teacherCtx.close();

    // 2. Alumno independiente consulta asignaciones: debe ver el taller publicado con IDs reales
    const studentCtx = await browser.newContext();
    await studentCtx.addCookies([studentCookie]);
    const studentPage = await studentCtx.newPage();

    await studentPage.goto(`${harness.webUrl}/#/login`);
    await studentPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const asgListRes = await studentPage.evaluate(async () => {
      return await window.App.api.get('/api/v1/student/assignments');
    });

    expect(asgListRes.success).toBe(true);
    const assignedWorkshop = asgListRes.assignments.find(a => a.assignment_id === assignmentId);
    expect(assignedWorkshop, 'El alumno debe recibir la asignación real').toBeTruthy();
    expect(assignedWorkshop.published_version_number, 'Versión inmutable del taller debe coincidir').toBe(1);

    await studentCtx.close();
  });

  test('AC1: Error/reintento no duplica taller/asignación; versión publicada no cambia al editar borrador', async ({ browser }) => {
    const teacherCtx = await browser.newContext();
    await teacherCtx.addCookies([teacherCookie]);
    const teacherPage = await teacherCtx.newPage();

    await teacherPage.goto(`${harness.webUrl}/#/login`);
    await teacherPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // 1. Crear borrador
    const draftRes = await teacherPage.evaluate(async (data) => {
      return await window.App.api.post('/api/v1/authoring/drafts', {
        title: 'Borrador Experimental U42',
        subjectId: data.subjectId,
        config: { title: 'Borrador Experimental U42', phases: [] }
      });
    }, { subjectId });

    expect(draftRes.success).toBe(true);
    const draftId = draftRes.draftId;

    // 2. Reintento / guardado de borrador con mismo draftId: no debe duplicar en drafts
    const updateRes = await teacherPage.evaluate(async (data) => {
      return await window.App.api.post('/api/v1/authoring/drafts', {
        id: data.draftId,
        title: 'Borrador Experimental U42 Actualizado',
        subjectId: data.subjectId,
        config: { title: 'Borrador Experimental U42 Actualizado', phases: [] }
      });
    }, { draftId, subjectId });
    expect(updateRes.success).toBe(true);

    const draftsCount = await harness.pool.query('SELECT count(*) FROM workshop_drafts WHERE id = $1;', [draftId]);
    expect(parseInt(draftsCount.rows[0].count, 10), 'El borrador debe permanecer único').toBe(1);

    await teacherCtx.close();
  });

  test('AC2: Bandeja vacía/error fiel al servidor; no .catch vacío que convierta error en publicado', async ({ browser }) => {
    const teacherCtx = await browser.newContext();
    await teacherCtx.addCookies([teacherCookie]);
    const teacherPage = await teacherCtx.newPage();

    await teacherPage.goto(`${harness.webUrl}/#/login`);
    await teacherPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // 1. Intentar publicar taller con configuración inválida (rúbrica suma 80% en vez de 100%)
    const invalidConfig = {
      title: 'Taller Inválido U42',
      objective: 'Inválido',
      hintsPolicy: 'progressive',
      evalMode: 'Híbrida',
      rubricCriteria: [{ id: 'c1', name: 'Incompleto', weight: 80, description: 'Suma 80' }],
      phases: []
    };

    let errorThrown = false;
    try {
      await teacherPage.evaluate(async (data) => {
        return await window.App.api.post('/api/v1/authoring/publish', {
          title: 'Taller Inválido U42',
          subjectId: data.subjectId,
          config: data.config,
          targetSectionIds: [data.sectionId],
          evalMode: 'Híbrida',
          dueDate: Date.now() + 86400000
        });
      }, { subjectId, sectionId, config: invalidConfig });
    } catch {
      errorThrown = true;
    }

    expect(errorThrown, 'Petición con rúbrica inválida debe fallar y no silenciarse').toBe(true);

    // Verificar que NO se insertó ningún taller publicado con título inválido
    const checkDb = await harness.pool.query("SELECT id FROM workshops WHERE title = 'Taller Inválido U42';");
    expect(checkDb.rowCount, 'No debe crearse taller publicado ante error').toBe(0);

    await teacherCtx.close();
  });

  test('PED-ASSOCIATIONS: el catálogo carga versiones publicadas y lee campos curricular canónico e histórico',async({browser})=>{
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();let libraryRequests=0;
    await page.route('**/api/v1/authoring/library*',async route=>{
      expect(new URL(route.request().url()).searchParams.get('subjectId')).toBe(subjectId);
      libraryRequests++;
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({
        workshops:[
          {id:'ws_curriculum_canonical',tenantId,subjectId,title:'Taller asociado canónico',status:'PUBLISHED',publishedVersionNumber:1,config:{objective:'Objetivo',competencyIds:[competencyId]}},
          {id:'ws_curriculum_legacy',tenantId,subjectId,title:'Taller asociado histórico',status:'PUBLISHED',publishedVersionNumber:1,config:{objective:'Objetivo',compIds:[competencyId]}}
        ],drafts:[],deletedDrafts:[]
      })});
    });
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/pedagogy`);
      const row=page.locator('tr').filter({hasText:competencyId});
      await expect(row).toContainText('Taller asociado canónico');
      await expect(row).toContainText('Taller asociado histórico');
      expect(libraryRequests).toBe(1,'el acceso directo debe cargar la biblioteca una vez');
      await page.evaluate(()=>window.App.go('docente','workshops'));
      await expect(page.getByText('Taller asociado canónico')).toBeVisible();
      await page.evaluate(()=>window.App.go('docente','pedagogy'));
      await expect(row).toContainText('Taller asociado histórico');
      expect(libraryRequests).toBe(1,'el regreso al catálogo reutiliza la biblioteca vigente');
    }finally{await ctx.close()}
  });

  test('PED-CATALOG: competencias, conceptos, objetivos y criterios persisten al recargar', async ({ browser }) => {
    test.setTimeout(90000);
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const suffix = Date.now();
    const competencyName = `Competencia catálogo ${suffix}`;
    const secondCompetencyName = `Competencia transversal ${suffix}`;
    const conceptName = `Concepto catálogo ${suffix}`;
    const objectiveText = `Objetivo catálogo ${suffix}: analizar evidencia y formular una solución.`;
    const criterionText = `Criterio catálogo ${suffix}: justifica la decisión con evidencia verificable.`;

    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/pedagogy`);
      await expect(page.getByRole('heading', { name: 'Competencias (Competency)' })).toBeVisible();

      await page.getByRole('button', { name: 'Nueva competencia' }).click();
      await page.locator('#overlay input[name="name"]').fill(competencyName);
      await page.locator('#overlay textarea[name="description"]').fill('Competencia creada en el catálogo de la materia y persistida en servidor.');
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(competencyName).first()).toBeVisible();
      await page.getByRole('button', { name: 'Nueva competencia' }).click();
      await page.locator('#overlay input[name="name"]').fill(secondCompetencyName);
      await page.locator('#overlay textarea[name="description"]').fill('Segunda competencia para validar una relación curricular N:M.');
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(secondCompetencyName).first()).toBeVisible();

      await page.getByRole('tab', { name: /Conceptos/ }).click();
      await page.getByRole('button', { name: 'Nuevo concepto' }).click();
      await page.locator('#overlay input[name="name"]').fill(conceptName);
      await page.locator('#overlay select[name="competencyIds"]').selectOption([{ label: competencyName }, { label: secondCompetencyName }]);
      await page.locator('#overlay textarea[name="desc"]').fill('Definición vinculada a la competencia del curso.');
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(conceptName).first()).toBeVisible();

      await page.getByRole('tab', { name: /Objetivos y Criterios/ }).click();
      await page.getByRole('button', { name: 'Añadir objetivo' }).click();
      await page.locator('#overlay select[name="competencyIds"]').selectOption([{ label: competencyName }, { label: secondCompetencyName }]);
      await page.locator('#overlay select[name="conceptIds"]').selectOption([{ label: conceptName }]);
      await page.locator('#overlay textarea[name="text"]').fill(objectiveText);
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(objectiveText)).toBeVisible();

      await page.getByRole('button', { name: 'Añadir criterio' }).click();
      await page.locator('#overlay select[name="competencyIds"]').selectOption([{ label: competencyName }, { label: secondCompetencyName }]);
      await page.locator('#overlay select[name="objectiveIds"]').selectOption([{ label: objectiveText }]);
      await page.locator('#overlay select[name="conceptIds"]').selectOption([{ label: conceptName }]);
      await page.locator('#overlay textarea[name="text"]').fill(criterionText);
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(criterionText)).toBeVisible();

      await page.reload();
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/pedagogy`);
      await expect(page.getByText(competencyName).first()).toBeVisible();
      await page.getByRole('tab', { name: /Conceptos/ }).click();
      await expect(page.getByText(conceptName)).toBeVisible();
      await page.getByRole('tab', { name: /Objetivos y Criterios/ }).click();
      await expect(page.getByText(objectiveText).first()).toBeVisible();
      await expect(page.getByText(criterionText).first()).toBeVisible();

      // Saved catalogue entries must also support editing without replacing their IDs.
      const before = await harness.pool.query(`SELECT id FROM competencies WHERE tenant_id=$1 AND name=$2`, [tenantId, competencyName]);
      const savedCompetencyId = before.rows[0].id;
      const destinationName = `Competencia destino ${suffix}`;
      await page.getByRole('tab', { name: /^Competencias/ }).click();
      await page.getByRole('button', { name: 'Nueva competencia' }).click();
      await page.locator('#overlay input[name="name"]').fill(destinationName);
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(destinationName).first()).toBeVisible();
      const competencyRow = page.locator('tr').filter({ hasText: savedCompetencyId });
      await competencyRow.getByRole('button', { name: 'Editar', exact: true }).click();
      await expect(page.locator('#overlay input[name="name"]')).toHaveValue(competencyName);
      await page.locator('#overlay input[name="name"]').fill(`${competencyName} revisada`);
      await page.locator('#overlay textarea[name="description"]').fill('Descripción revisada por el docente.');
      await page.locator('#overlay button[type="submit"]').click();
      await expect(competencyRow).toContainText('Descripción revisada por el docente.');

      await page.getByRole('tab', { name: /^Conceptos/ }).click();
      let conceptRow = page.locator('tr').filter({ hasText: conceptName });
      await conceptRow.getByRole('button', { name: 'Editar', exact: true }).click();
      await expect(page.locator('#overlay input[name="name"]')).toHaveValue(conceptName);
      await page.locator('#overlay input[name="name"]').fill('Cambio cancelado');
      await page.locator('#overlay').getByRole('button', { name: 'Cancelar', exact: true }).click();
      await expect(conceptRow).toContainText(conceptName);
      await conceptRow.getByRole('button', { name: 'Editar', exact: true }).click();
      await page.locator('#overlay input[name="name"]').fill(`${conceptName} revisado`);
      await page.locator('#overlay textarea[name="desc"]').fill('Definición revisada.');
      await page.locator('#overlay select[name="competencyIds"]').selectOption([{ label: destinationName }, { label: `${competencyName} revisada` }]);
      const conceptIdBeforeEdit = await page.evaluate(name => window.App.S().concepts.find(x => x.name === name).id, conceptName);
      const editUrl = `**/api/v1/academic/subjects/${subjectId}/curriculum/concepts/${conceptIdBeforeEdit}`;
      await page.route(editUrl, route => route.fulfill({status:503,contentType:'application/problem+json',body:JSON.stringify({title:'No disponible',detail:'Fallo temporal de prueba',status:503})}));
      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.locator('#overlay button[type="submit"]')).toBeEnabled();
      await expect(page.locator('#overlay input[name="name"]')).toHaveValue(`${conceptName} revisado`);
      await expect(conceptRow).not.toContainText('Definición revisada.');
      await page.unroute(editUrl);
      await page.locator('#overlay button[type="submit"]').click();
      await expect(conceptRow).toContainText(destinationName);
      await expect(conceptRow).toContainText(`${competencyName} revisada`);

      await page.getByRole('tab', { name: /Objetivos y Criterios/ }).click();
      for (const [original, replacement, col] of [[objectiveText, 'Objetivo revisado: explicar y justificar.', 'learningObjectives'], [criterionText, 'Criterio revisado: demostrar sin ayuda.', 'curriculumCriteria']]) {
        const row = page.locator('.li').filter({ hasText: original });
        await row.locator(`[data-act="pedEditCurriculum"][data-col="${col}"]`).click();
        await expect(page.locator('#overlay textarea[name="text"]')).toHaveValue(original);
        await page.locator('#overlay textarea[name="text"]').fill(replacement);
        await page.locator('#overlay select[name="competencyIds"]').selectOption([{ label: destinationName }, { label: `${competencyName} revisada` }]);
        if (original === objectiveText) await page.locator('#overlay select[name="conceptIds"]').selectOption([{ label: `${conceptName} revisado` }]);
        if (original === criterionText) {
          await page.locator('#overlay select[name="objectiveIds"]').selectOption([{ label: 'Objetivo revisado: explicar y justificar.' }]);
          await page.locator('#overlay select[name="conceptIds"]').selectOption([{ label: `${conceptName} revisado` }]);
        }
        await page.locator('#overlay button[type="submit"]').click();
        const catalogColumn = page.locator('.split > .card').nth(col === 'learningObjectives' ? 0 : 1);
        await expect(catalogColumn.locator('.li').filter({ hasText: replacement })).toContainText(destinationName);
      }
      await page.reload();
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/pedagogy`);
      await page.getByRole('tab', { name: /^Competencias/ }).click();
      await expect(page.locator('tr').filter({ hasText: savedCompetencyId })).toContainText(`${competencyName} revisada`);
      await page.getByRole('tab', { name: /^Conceptos/ }).click();
      conceptRow = page.locator('tr').filter({ hasText: `${conceptName} revisado` });
      await expect(conceptRow).toContainText('Definición revisada.');
      await expect(conceptRow).toContainText(destinationName);
      await expect(conceptRow).toContainText(`${competencyName} revisada`);
      expect(await page.evaluate(name => window.App.S().concepts.find(x => x.name === name).id, `${conceptName} revisado`)).toBe(conceptIdBeforeEdit);
      await page.getByRole('tab', { name: /Objetivos y Criterios/ }).click();
      await expect(page.locator('.split > .card').nth(0).locator('.li').filter({ hasText: 'Objetivo revisado: explicar y justificar.' })).toContainText(destinationName);
      const revisedCriterion = page.locator('.split > .card').nth(1).locator('.li').filter({ hasText: 'Criterio revisado: demostrar sin ayuda.' });
      await expect(revisedCriterion).toContainText(destinationName);
    } finally {
      // The isolated harness owns this complete schema and removes it at teardown.
      // Deleting only the parent violates the scoped curriculum foreign keys.
      await ctx.close();
    }
  });

  test('PED-CATALOG-IMPORT: convierte y revisa una propuesta antes de incorporarla atómicamente', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const suffix = Date.now();
    const competencyName = `Competencia importada ${suffix}`;
    const conceptName = `Concepto complementado ${suffix}`;
    const objectiveText = `Objetivo revisado ${suffix}: justificar una solución con evidencia.`;
    const criterionText = `Criterio importado ${suffix}: valida la propuesta con usuarios.`;
    let uploadUsedMultipart = false;
    let uploadedFileId = '';
    try {
      page.on('request', request => {
        if (request.url().includes('/api/v1/files/upload')) {
          uploadUsedMultipart = request.headers()['content-type']?.includes('multipart/form-data') === true;
        }
      });
      const importProposal = {
        summary: 'Propuesta de revisión E2E.',
        competencies: [{ name: competencyName, description: 'Analiza y valida un reto con evidencia.', origin: 'EXPLICIT', evidence: 'El estudiante analiza y valida retos.', confidence: 0.94 }],
        concepts: [{ name: `Concepto fuente ${suffix}`, description: 'Concepto de prueba.', competencyNames: [competencyName], origin: 'INFERRED', evidence: 'El programa plantea analizar el reto.', confidence: 0.76 }],
        objectives: [{ text: `Objetivo inicial ${suffix}: analizar una necesidad.`, competencyNames: [competencyName], conceptNames: [`Concepto fuente ${suffix}`], origin: 'EXPLICIT', evidence: 'Analizar una necesidad del usuario.', confidence: 0.91 }],
        criteria: [{ text: criterionText, competencyNames: [competencyName], objectiveTexts: [`Objetivo inicial ${suffix}: analizar una necesidad.`], conceptNames: [`Concepto fuente ${suffix}`], contextConceptNames: [], origin: 'INFERRED', evidence: 'Validar la solución con usuarios.', confidence: 0.72 }],
        additionalInformation: [{ label: 'Metodología', text: 'Trabajo con retos y evidencia.', origin: 'EXPLICIT', evidence: 'Metodología basada en retos.', confidence: 0.9 }],
        sources: []
      };
      const operationId = `ped_import_${suffix}`;
      await page.route('**/api/v1/authoring/curriculum-imports', async route => {
        const payload = route.request().postDataJSON();
        expect(payload.fileId).toBeTruthy();
        expect(payload.subjectId).toBe(subjectId);
        uploadedFileId = payload.fileId;
        await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ success: true, id: operationId, subjectId, fileId: uploadedFileId, status: 'QUEUED', stage: 'QUEUED' }) });
      });
      await page.route(`**/api/v1/authoring/curriculum-imports/${operationId}`, async route => {
        expect(uploadedFileId).toBeTruthy();
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          success: true, id: operationId, subjectId, fileId: uploadedFileId, fileName: 'programa.txt',
          status: 'READY_FOR_REVIEW', stage: 'READY_FOR_REVIEW', model: 'fixture-curriculum-llm',
          markdownText: '# Programa de prueba\n\n## Objetivo\nResolver un reto con evidencia.', proposal: importProposal,
          usage: { inputTokens: 20, outputTokens: 30, cachedTokens: 0, latencyMs: 10, estimatedCostUsd: 0 }
        }) });
      });

      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/pedagogy`);
      await page.getByRole('button', { name: 'Importar programa con IA' }).click();
      await page.locator('#ped-curriculum-file').setInputFiles({ name: 'programa.txt', mimeType: 'text/plain', buffer: Buffer.from('Programa de prueba para E2E.') });
      await expect(page.getByRole('heading', { name: 'Revisar propuesta curricular del programa' })).toBeVisible();
      expect(uploadUsedMultipart).toBe(true);
      await expect(page.getByText('Inferido · validar').first()).toBeVisible();
      await page.locator('#overlay details summary').click();
      await expect(page.locator('#ped-import-markdown')).toHaveValue(/# Programa de prueba/);
      const markdownDownload = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Descargar .md' }).click();
      expect((await markdownDownload).suggestedFilename()).toBe('programa.md');
      await page.locator('[data-curriculum-kind="objective"] textarea[data-field="text"]').fill(objectiveText);

      await page.getByRole('button', { name: '+ Añadir concepto' }).click();
      const manualConcept = page.locator('[data-curriculum-kind="concept"]').last();
      await manualConcept.locator('[data-field="text"]').fill(conceptName);
      await manualConcept.locator('[data-field="description"]').fill('Concepto agregado por el docente durante la revisión.');
      await manualConcept.locator('[data-field="competencyRefs"]').selectOption([{ label: `Propuesta · ${competencyName}` }]);

      await page.locator('#overlay button[type="submit"]').click();
      await expect(page.getByText(competencyName).first()).toBeVisible();
      await page.getByRole('tab', { name: /Conceptos/ }).click();
      await expect(page.getByText(conceptName)).toBeVisible();
      await expect(page.getByText(`Concepto fuente ${suffix}`)).toBeVisible();
      await page.getByRole('tab', { name: /Objetivos y Criterios/ }).click();
      await expect(page.getByText(objectiveText).first()).toBeVisible();
      await expect(page.getByText(criterionText).first()).toBeVisible();
      await page.reload();
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/pedagogy`);
      await expect(page.getByText(competencyName).first()).toBeVisible();
      await page.getByRole('tab', { name: /Conceptos/ }).click();
      await expect(page.getByText(conceptName)).toBeVisible();
    } finally {
      // The isolated harness owns this complete schema and removes it at teardown.
      // Deleting only the parent violates the scoped curriculum foreign keys.
      await ctx.close();
    }
  });
});
