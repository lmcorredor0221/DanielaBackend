import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from './fixtures/test.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { editCreatorFieldThroughDom, editCreatorItemThroughDom, prepareCreatorPublicationThroughDom, completePublishedWorkshopCycle, snapshotAiAccounting, reportAiAccountingDelta } from './fixtures/workshop-lifecycle.js';
import { authoringBudgetHash } from '../apps/api/dist/application/authoring/execution-budget.js';
import { sealReviewUnitCheckpoint, AUTHORING_REVIEW_UNIT_PIPELINE_VERSION } from '../apps/api/dist/application/authoring/review-quality.service.js';
import { pedagogicalContentHash } from '@plataforma/domain';
import { seedAuthoringPageContext } from './fixtures/authoring-page-context.js';
import {seedMissingRubricDesign,recoveredDesignProvider} from './fixtures/authoring-design-recovery.js';
const c00ReviewReplay=JSON.parse(readFileSync(new URL('../apps/api/test/fixtures/authoring-stage-review.json',import.meta.url),'utf8')).replay;

// The provider double reads the public citation contract, never the server catalog.
function reviewSources({citationRules:rules,reviewUnit}){
  if(reviewUnit?.kind!=='RELATIONS')return rules?.validSources||[];
  expect(rules.encoding).toBe('citation-rows-v1');
  expect(rules.columns).toEqual(['sourceId','text','visibility','field','repairable']);
  return rules.validSources.map(row=>{
    if(!Array.isArray(row)||row.length!==rules.columns.length)throw new Error('Incomplete relation citation row');
    return Object.fromEntries(rules.columns.map((key,i)=>[key,row[i]]));
  });
}

test.describe('CT12 - Modalidad IA automática con contexto curricular y diff review', () => {
  let harness;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let teacherId;
  let studentId;
  let sectionId;
  let subjectId;
  let competencyId;
  let teacherCookie;
  let studentCookie;
  let traceDirectory;
  let previousMathTraceDir;

  test.beforeAll(async () => {
    previousMathTraceDir = process.env.MATH_TRACE_DIR;
    traceDirectory = await mkdtemp(path.join(os.tmpdir(), 'daniela-ct12-math-traces-'));
    process.env.MATH_TRACE_DIR = traceDirectory;
    harness = new E2EHarness();
    await harness.start();

    teacherId = `usr_doc_ct12_${Date.now()}`;
    studentId = `usr_est_ct12_${Date.now()}`;
    const facultyId = `fac_ct12_${Date.now()}`;
    const periodId = `prd_ct12_${Date.now()}`;
    subjectId = `sbj_ct12_${Date.now()}`;
    sectionId = `sec_ct12_${Date.now()}`;

    // 1. Sembrar usuarios docente y estudiante
    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Profesor CT12', 'docente', 'local', 'ACTIVE', $4),
              ($5, $2, $6, 'Alumno CT12', 'estudiante', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [teacherId, tenantId, `${teacherId}@andina.edu`, now, studentId, `${studentId}@andina.edu`]
    );

    // 2. Sembrar estructura académica
    await harness.pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, 'Facultad Ciencias CT12', $3) ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `FC_CT12_${Date.now()}`]
    );

    await harness.pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `P_CT12_${Date.now()}`, now - 100000, now + 10000000]
    );

    await harness.pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, tutor_config, grade_level)
       VALUES ($1, $2, $3, $4, 'Física Clásica CT12', 4, '{"knowledgeMode":"HYBRID","gradeLevel":"Semestre 2","tutorRules":[{"kind":"Socrática","rule":"Exigir marco de referencia"}]}', 'Semestre 2')
       ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `FIS_CT12_${Date.now()}`]
    );

    competencyId = `comp_ct12_${now}`;
    await harness.pool.query(
      `INSERT INTO competencies (id, tenant_id, subject_id, name, description)
       VALUES ($1, $2, $3, 'Cinemática y Dinámica', 'Modelado')
       ON CONFLICT (id) DO NOTHING;`,
      [competencyId, tenantId, subjectId]
    );

    await harness.pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
       VALUES ($1, $2, $3, 'G1', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
      [sectionId, tenantId, subjectId, periodId, teacherId]
    );

    // The current teacher scope is backed by assignment history, not only
    // class_sections.teacher_id. Keep the authoring fixture aligned with the
    // same authorization contract exercised by AC10/AC11.
    await harness.pool.query(
      `INSERT INTO section_teacher_assignments
        (tenant_id, id, section_id, teacher_id, grant_kind, source, valid_from, created_at)
       VALUES ($1, $2, $3, $4, 'CURRENT_ASSIGNMENT', 'SECTION_WRITE', $5, $5)
       ON CONFLICT DO NOTHING;`,
      [tenantId, `grant_ct12_${now}`, sectionId, teacherId, now]
    );

    await harness.pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT (id) DO NOTHING;`,
      [`enr_${studentId}`, tenantId, studentId, subjectId, sectionId, now]
    );

    // Configurar cuota amplia de IA para inst_andina
    await seedTenantAiConfig(harness.pool, tenantId, {
      // Authoring's acceptance assessment requires a non-simulated provider.
      // The harness routes this OpenAI-compatible fixture locally; no call leaves the test process.
      activeProvider: 'openai',
      openaiApiKey: 'e2e-local-key',
      monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000,
      dailyTokensPerUser: 5000000,
      tokensPerMinute: 5000000,
      purposeQuotaLimits: {}
    });

    // Tokens y cookies
    const teacherToken = await harness.createSessionToken({
      tenantId,
      userId: teacherId,
      email: `${teacherId}@andina.edu`,
      role: 'docente',
      name: 'Profesor CT12'
    });

    const studentToken = await harness.createSessionToken({
      tenantId,
      userId: studentId,
      email: `${studentId}@andina.edu`,
      role: 'estudiante',
      name: 'Alumno CT12'
    });

    teacherCookie = {
      name: 'at',
      value: teacherToken,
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
  test.afterEach(()=>harness?.resetAuthoringStageHandler());

  test('UX04: biblioteca por materia al cambiar sección y recargar', async ({ browser }, testInfo) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    const otherSubjectId='ux04_other_subject',otherSectionId='ux04_other_section',queries=[];
    const aiBefore=harness.aiRequestCount;
    let releaseOther;
    const otherPending=new Promise(resolve=>{releaseOther=resolve});
    const rows=[subjectId,otherSubjectId].map((id,index)=>({id:`ux04_workshop_${index}`,subjectId:id,title:`UX04 taller ${index}`,status:'PUBLISHED',publishedVersionNumber:1,config:{objective:'Biblioteca contextual'}}));
    const drafts=rows.map((row,index)=>({id:`ux04_draft_${index}`,subjectId:row.subjectId,title:`UX04 borrador ${index}`,status:'DRAFT',revision:1}));
    const deletedDrafts=rows.map((row,index)=>({id:`ux04_deleted_${index}`,subjectId:row.subjectId,title:`UX04 retirado ${index}`,status:'DELETED',revision:2}));
    await page.route('**/api/v1/authoring/library*',async route=>{
      const requested=new URL(route.request().url()).searchParams.get('subjectId');queries.push(requested);
      if(requested===otherSubjectId)await otherPending;
      // Deliberately mixed response: the view must also enforce its active subject.
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({workshops:rows,drafts,deletedDrafts})});
    });
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.evaluate(()=>window.App.loadTeacherTutorContext());
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await seedAuthoringPageContext(page,{sectionId:otherSectionId,subjectId:otherSubjectId,competencyId:'ux04_other_comp',subjectName:'Innovación UX04'});
      await page.evaluate(({sectionId})=>{
        const state=window.App.S();state.ctx.sectionId=sectionId;
        const teacher=window.App.me('docente');
        window.App.store.server.set(`teacher_tutor_context_${state.session.tenantId}_${teacher.id}`,{sections:state.sections.filter(row=>row.teacherId===teacher.id),subjects:state.subjects,loadedAt:Date.now()});
      },{sectionId});
      await page.goto(`${harness.webUrl}/#/docente/workshops`);
      const libraryRows=page.getByTestId('library-row');
      await expect(libraryRows).toHaveCount(3);
      await expect(page.getByText('UX04 taller 0',{exact:true})).toBeVisible();
      await expect(page.getByText('UX04 borrador 0',{exact:true})).toBeVisible();
      await expect(page.getByText('UX04 retirado 0',{exact:true})).toBeVisible();
      await expect(libraryRows.filter({hasText:/UX04 (taller|borrador|retirado) 1/})).toHaveCount(0);
      await page.locator('#f-wsf').selectOption('Eliminados');
      await expect(libraryRows).toHaveCount(1);
      await expect(libraryRows).toContainText('UX04 retirado 0');
      await page.locator('#f-wsf').selectOption('');
      await page.locator('.ctxbox').click();
      await page.locator(`button[data-act="secPick"][data-id="${otherSectionId}"]`).click();
      await page.locator('#side [data-go="docente/workshops"]').click();
      await expect(page.getByText('Cargando talleres y borradores de esta asignatura…')).toBeVisible();
      await expect(libraryRows).toHaveCount(0);
      releaseOther();
      await expect(libraryRows).toHaveCount(3);
      await expect(page.getByText('UX04 taller 1',{exact:true})).toBeVisible();
      await expect(page.getByText('UX04 borrador 1',{exact:true})).toBeVisible();
      await expect(page.getByText('UX04 retirado 1',{exact:true})).toBeVisible();
      await expect(libraryRows.filter({hasText:/UX04 (taller|borrador|retirado) 0/})).toHaveCount(0);
      expect(queries).toEqual([subjectId,otherSubjectId]);
      // Reload hydrates the real fixture section; synthetic UI context is not persisted.
      await page.reload();
      await expect(page.locator('.ctxbox')).toContainText('Física Clásica CT12');
      await expect(libraryRows).toHaveCount(3);
      await expect(page.getByText('UX04 taller 0',{exact:true})).toBeVisible();
      await expect(libraryRows.filter({hasText:/UX04 (taller|borrador|retirado) 1/})).toHaveCount(0);
      expect(queries).toEqual([subjectId,otherSubjectId,subjectId]);
      expect(harness.aiRequestCount).toBe(aiBefore);
      await page.screenshot({path:testInfo.outputPath('ux04-library-subject.png'),fullPage:true});
    }finally{releaseOther();await ctx.close()}
  });

  test('El creador muestra solo presets y borradores de la materia seleccionada', async ({ browser }) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage(),draftQueries=[];
    await page.route('**/api/v1/authoring/drafts*',async route=>{
      if(route.request().method()!=='GET'||!new URL(route.request().url()).pathname.endsWith('/drafts'))return route.continue();
      const url=new URL(route.request().url());draftQueries.push(url.searchParams.get('subjectId'));
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,drafts:[
        {id:'draft_selected_subject',subjectId,status:'DRAFT',revision:1,title:'Borrador de la materia activa'},
        {id:'draft_other_subject',subjectId:'subject_other',status:'DRAFT',revision:1,title:'Borrador de otra materia'}
      ]})});
    });
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
    await page.evaluate(({subjectId})=>{
      window.App.promptPresets=[
        {id:'preset_selected_subject',subjectId,title:'Ejemplo de Física'},
        {id:'preset_other_subject',subjectId:'subject_other',title:'Ejemplo de otra materia'}
      ];
      const creator=window.App.S().creator;creator.sectionId=window.App.q.sectionOfTeacher()?.id||creator.sectionId;creator.step='chat';creator.cfg.creationMode='AI';
      window.App.ui.f.authoringDraftsLoaded=false;window.App.refresh();
    },{subjectId});
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await expect(page.getByTestId('authoring-draft')).toHaveCount(1);
    await expect(page.getByTestId('authoring-draft')).toContainText('Borrador de la materia activa');
    await expect(page.locator('[data-testid="authoring-draft"]')).not.toContainText('Borrador de otra materia');
    await expect(page.locator('[data-act="crPreset"][data-id="preset_selected_subject"]')).toBeVisible();
    await expect(page.locator('[data-act="crPreset"][data-id="preset_other_subject"]')).toHaveCount(0);
    expect(draftQueries).toContain(subjectId);
    await ctx.close();
  });

  test('El indicador de trabajo acompaña composición IA e importación documental', async ({ browser }) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
    await page.evaluate(({sectionId})=>{
      const creator=window.App.S().creator;creator.sectionId=sectionId;creator.draftId='dr_authoring_progress_fixture';creator.revision=1;
      creator.title='Borrador controlado';creator.step='chat';creator.cfg.creationMode='AI';creator.cfg.objective='Analizar un reto del curso';
      creator.cfg.knowledgeSourceIds=[];window.App.ui.f.crDirty=false;window.App.refresh();
    },{sectionId});
    await page.route('**/api/v1/knowledge/subjects/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
    await page.route('**/api/v1/authoring/drafts/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
    await expect(page.getByTestId('ai-generate-modal')).toBeVisible();
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();

    let releaseCompose;let composeStartedResolve;
    const composeStarted=new Promise(resolve=>{composeStartedResolve=resolve});
    const composeGate=new Promise(resolve=>{releaseCompose=resolve});
    await page.route('**/api/v1/authoring/compose-instruction',async route=>{
      composeStartedResolve();await composeGate;
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({status:'COMPLETE',content:'Orientación de fixture para esta asignatura.',contentState:'COMPLETE',provider:'fixture',model:'fixture',outputTokens:8,requestedOutputTokens:16})});
    });
    await page.locator('[data-act="crComposeInstruction"]').click();
    await composeStarted;
    await expect(page.getByTestId('creator-operation-progress')).toBeVisible();
    await expect(page.getByTestId('creator-operation-progress')).toHaveAttribute('aria-busy','true');
    await expect(page.getByTestId('creator-operation-progress')).toContainText('Daniela está preparando tu orientación');
    releaseCompose();
    await expect(page.getByTestId('creator-operation-progress')).toHaveCount(0);
    await expect(page.getByTestId('textarea-llm-original')).toHaveValue('Orientación de fixture para esta asignatura.');
    await page.locator('[data-act="crAiPrepClose"]').click();

    let releaseUpload,releaseParse,uploadStartedResolve,parseStartedResolve;
    const uploadStarted=new Promise(resolve=>{uploadStartedResolve=resolve}),parseStarted=new Promise(resolve=>{parseStartedResolve=resolve});
    const uploadGate=new Promise(resolve=>{releaseUpload=resolve}),parseGate=new Promise(resolve=>{releaseParse=resolve});
    await page.route('**/api/v1/files/upload',async route=>{
      uploadStartedResolve();await uploadGate;
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,file:{id:'file_authoring_progress_fixture'}})});
    });
    await page.route('**/api/v1/authoring/parse-document',async route=>{
      parseStartedResolve();await parseGate;
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sourceId:'source_authoring_progress_fixture',markdownText:'# Guía de prueba con contenido suficiente para extracción.',extractionMethod:'LLM',warnings:[],config:{title:'Taller desde documento',objective:'Resolver un problema de física.',phases:[],rubricCriteria:[]}})});
    });
    await page.locator('input#cr-pdf-file').first().setInputFiles({name:'guia-fixture.txt',mimeType:'text/plain',buffer:Buffer.from('Contenido curricular ficticio para probar el estado accesible del análisis documental.')});
    await uploadStarted;
    await expect(page.getByTestId('creator-operation-progress')).toBeVisible();
    await expect(page.getByTestId('creator-operation-progress')).toContainText('Subiendo el archivo y asociándolo al borrador');
    releaseUpload();await parseStarted;
    await expect(page.getByTestId('creator-operation-progress')).toContainText('Extrayendo contenido y preparando campos');
    const draft=()=>page.evaluate(()=>JSON.stringify(App.S().creator.cfg));
    const frozen=await draft();
    const cancelled=[];
    await page.route('**/api/v1/authoring/drafts/*/generation/latest',route=>route.fulfill({json:{operation:{
      id:'aop_doc_progress_fixture',draftId:'dr_authoring_progress_fixture',baseRevision:1,status:'PENDING',
      progress:{kind:'DOCUMENT_IMPORT',fileId:'file_authoring_progress_fixture',completedParts:1,totalParts:3}
    }}}));
    await page.route('**/api/v1/authoring/operations/*/cancel',route=>{
      cancelled.push(route.request().url().split('/').at(-2));return route.fulfill({json:{cancelled:true}});
    });
    await expect(page.getByTestId('creator-operation-progress')).toContainText('1 de 3 secciones procesadas');
    await page.getByRole('button',{name:'Cancelar lectura'}).click();
    await expect(page.getByTestId('creator-operation-progress')).toHaveCount(0);
    expect(cancelled).toEqual(['aop_doc_progress_fixture']);
    const returned=page.waitForResponse('**/api/v1/authoring/parse-document');
    releaseParse();await (await returned).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    expect(await draft()).toBe(frozen);
    await expect(page.getByRole('dialog',{name:'Revisar propuesta del documento'})).toHaveCount(0);
    await expect(page.getByTestId('creator-operation-progress')).toHaveCount(0);
    await expect(page.locator('[data-testid="document-provenance-banner"]')).toHaveCount(0);
    expect(harness.aiRequestCount).toBe(0);
    await ctx.close();
  });

  test('Las observaciones de una propuesta tienen acciones para corregir, posponer o descartar', async ({ browser }) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    const draftId='dr_authoring_warning_actions_fixture',operationId='aop_authoring_warning_actions_fixture';
    const baseConfig={creationMode:'AI',objective:'Resolver una situación de física',evalMode:'Híbrida',rubricCriteria:[{id:'crit_fixture',name:'Razonamiento',weight:100,desc:'Relaciona evidencia y conclusión.'}],phases:[{name:'Fase 1',items:[{id:'item_warning_fixture',question:'Pregunta base',expectedAnswerRegexes:['v=4'],expectedSolution:'v=4',hints:['Lee el gráfico']}]}]};
    const appliedConfig={creationMode:'AI',objective:'Resolver una situación de física',evalMode:'Híbrida',rubricCriteria:[{id:'crit_fixture',name:'Razonamiento',weight:100,desc:'Relaciona evidencia y conclusión.'}],phases:[{name:'Fase 1',items:[{id:'item_warning_fixture',question:'Pregunta propuesta para revisar',prompt:'Pregunta propuesta para revisar',q:'Pregunta propuesta para revisar',expectedAnswerRegexes:['v=5'],expectedSolution:'v=5',hints:['Revisa los datos'],explanation:'Explica la relación usada.'}]}]};
    const warningOperation={id:operationId,status:'COMPLETED',scope:'FULL',baseRevision:1,candidate:{title:'Taller revisado',objective:'Resolver una situación de física',evalMode:'Híbrida',rubricCriteria:[{id:'crit_fixture',name:'Razonamiento',weight:100,desc:'Relaciona evidencia y conclusión.'}],phases:[{name:'Fase 1',items:[{id:'item_warning_fixture',question:'Pregunta propuesta para revisar',expectedAnswerRegexes:['v=5'],expectedSolution:'v=5',hints:['Revisa los datos'],explanation:'Explica la relación usada.'}]}]},progress:{authoringDiagnostics:{findings:[{code:'HIDDEN_REQUIREMENT',severity:'ERROR',path:'phases[0].items[0].assessmentSpec.requirements[0].description',message:'La pregunta omite una condición indispensable para obtener crédito.',action:'Haz explícita la condición mínima en el enunciado.'}]}}};
    const observedRequests=[];page.on('request',request=>observedRequests.push({url:request.url(),method:request.method()}));
    await page.route('**/api/v1/knowledge/subjects/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
    await page.route('**/api/v1/authoring/drafts/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
    await page.route('**/api/v1/authoring/drafts?**',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,drafts:[{id:draftId,subjectId,title:'Taller base',status:'DRAFT',revision:1}]})}));
    await page.route(`**/api/v1/authoring/drafts/${draftId}`,async route=>{
      if(route.request().method()==='GET')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,draft:{id:draftId,tenantId,teacherId,subjectId,revision:1,status:'DRAFT',title:'Taller base',config:baseConfig,publication:{targetSectionIds:[sectionId]}}})});
      if(route.request().method()!=='PUT')return route.continue();
      saveBody=route.request().postDataJSON();
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,draft:{id:draftId,revision:3,status:'DRAFT',title:saveBody.title,config:saveBody.config,publication:saveBody.publication,pedagogicalReviewState:'MISSING'}})});
    });
    await page.route(`**/api/v1/authoring/drafts/${draftId}/generation/latest`,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,operation:warningOperation})}));
    let applyBody=null,saveBody=null,releaseApply,applyStartedResolve;
    const applyStarted=new Promise(resolve=>{applyStartedResolve=resolve}),applyGate=new Promise(resolve=>{releaseApply=resolve});
    await page.route(`**/api/v1/authoring/operations/${operationId}/apply`,async route=>{
      applyBody=route.request().postDataJSON();
      applyStartedResolve();await applyGate;
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,draft:{id:draftId,revision:2,status:'DRAFT',title:'Taller revisado',config:appliedConfig,publication:{},pedagogicalReviewState:'MISSING'}})});
    });
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
    await page.evaluate(({sectionId,draftId,operationId,warningOperation})=>{
      const creator=window.App.S().creator;
      Object.assign(creator,{sectionId,draftId,revision:1,draftStatus:'DRAFT',title:'Taller base',step:'proposal',cfg:{creationMode:'AI',objective:'Resolver una situación de física',evalMode:'Híbrida',rubricCriteria:[{id:'crit_fixture',name:'Razonamiento',weight:100,desc:'Relaciona evidencia y conclusión.'}],phases:[{name:'Fase 1',items:[{id:'item_warning_fixture',question:'Pregunta base',expectedAnswerRegexes:['v=4'],expectedSolution:'v=4',hints:['Lee el gráfico']}]}]}});
      creator.pendingOperation=warningOperation;
      window.App.ui.f.crDirty=false;window.App.store.save();window.App.refresh();
    },{sectionId,draftId,operationId,warningOperation});
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await expect(page.getByTestId('authoring-pending-candidate')).toContainText('No se ha aplicado ni publicado');
    await page.getByTestId('btn-reopen-candidate').click();
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).toBeVisible();
    await expect(page.getByTestId('candidate-issue')).toContainText('Haz explícita la condición mínima');
    await expect(page.getByTestId('btn-candidate-issue-edit-0')).toBeVisible();
    await page.getByTestId('btn-defer-candidate').click();
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).toHaveCount(0);
    await expect(page.getByTestId('authoring-pending-candidate')).toBeVisible();
    await page.reload();
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
    await page.goto(`${harness.webUrl}/#/docente/workshops`);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await expect(page.getByTestId('authoring-draft')).toContainText('Taller base');
    await page.locator(`[data-act="crOpenDraft"][data-draft="${draftId}"]`).click();
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).toBeVisible();
    await expect(page.getByTestId('candidate-issue')).toContainText('Haz explícita la condición mínima');
    await page.locator('[data-candidate-field="title"]').check();
    await page.getByTestId('btn-candidate-issue-edit-0').click();
    await expect(page.getByText('Marca la pregunta de esta observación antes de aplicarla.')).toBeVisible();
    expect(applyBody).toBeNull();
    await page.locator('[data-candidate-field="phases"]').check();
    await page.locator('[data-candidate-question="item_warning_fixture"]').check();
    await page.getByTestId('btn-candidate-issue-edit-0').click();
    await applyStarted;
    await expect(page.getByTestId('creator-operation-progress')).toBeVisible();
    await expect(page.getByTestId('creator-operation-progress')).toContainText('actualizando el taller');
    releaseApply();
    await expect(page.locator('#overlay textarea[name="question"]')).toHaveValue('Pregunta propuesta para revisar');
    await expect(page.getByTestId('creator-operation-progress')).toHaveCount(0);
    expect(applyBody).toEqual({draftId,expectedRevision:1,selectedFields:['title','phases']});
    await page.locator('#overlay textarea[name="question"]').fill('Pregunta corregida por la docente');
    await page.locator('#overlay button[type="submit"]').click();
    await page.locator('[data-act="crSaveDraft"]').click();
    await expect.poll(()=>saveBody?.config?.phases?.[0]?.items?.[0]?.question).toBe('Pregunta corregida por la docente');
    await expect(page.locator('.creator-save-state')).toContainText('Borrador guardado · revisión 3');
    let discardBody=null;const discardId='aop_discard_fixture',discardHash='d'.repeat(64);
    await page.route(`**/api/v1/authoring/operations/${discardId}/disposition`,async route=>{
      discardBody=route.request().postDataJSON();
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,disposition:{version:1,decision:'DISCARDED',operationId:discardId,draftId,requestId:discardBody.requestId,requestHash:discardHash,actorId:teacherId,draftRevision:discardBody.expectedRevision,decidedAt:Date.now()}})});
    });
    await page.evaluate(({discardId,draftId,discardHash})=>{window.App.S().creator.pendingOperation={id:discardId,draftId,status:'COMPLETED',baseRevision:3,requestHash:discardHash,candidate:{title:'Propuesta para descartar'}};window.App.store.save();window.App.refresh()},{discardId,draftId,discardHash});
    await page.getByTestId('btn-discard-pending-candidate').click();
    const discardDialog=page.getByRole('dialog',{name:'Descartar propuesta guardada'});
    await expect(discardDialog).toBeVisible();await expect(page.getByTestId('authoring-pending-candidate')).toBeVisible();
    await discardDialog.getByRole('button',{name:'Descartar propuesta'}).click();
    await expect(page.getByTestId('authoring-pending-candidate')).toHaveCount(0);
    await expect(page.getByTestId('candidate-disposition-receipt')).toContainText('Propuesta descartada y guardada');
    expect(discardBody).toMatchObject({draftId,expectedRevision:3,decision:'DISCARDED',requestHash:discardHash});
    await expect.poll(()=>page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0].question)).toBe('Pregunta corregida por la docente');
    expect(observedRequests.some(row=>/\/publish(?:\/|$)/.test(row.url))).toBe(false);
    expect(harness.aiRequestCount).toBe(0);
    await ctx.close();
  });

  test('R5-A: elegir una pregunta asistida conserva las fases manuales', async ({ browser },info) => {
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    const draftId='dr_r5_question_selection_ui',operationId='aop_r5_question_selection_ui';
    const oldItem={id:'r5_manual',question:'Pregunta escrita por la docente',expectedAnswerRegexes:['evidencia'],hints:[],explanation:'Respuesta de referencia.'};
    const candidateItems=[
      {id:'r5_ui_a',question:'Pregunta asistida A',expectedAnswerRegexes:['caso A'],hints:[],explanation:'Caso A.'},
      {id:'r5_ui_b',question:'Pregunta asistida B',expectedAnswerRegexes:['caso B'],hints:[],explanation:'Caso B.'}
    ];
    const baseConfig={creationMode:'AI',objective:'Comparar evidencias de dos casos.',phases:[{name:'Trabajo manual',items:[oldItem]}]};
    const appliedConfig={...baseConfig,phases:[...baseConfig.phases,{name:'Preguntas propuestas',items:[candidateItems[1]]}]};
    const operation={id:operationId,draftId,status:'COMPLETED',scope:'FULL',baseRevision:1,promptTokens:0,completionTokens:0,
      progress:{authoringDiagnostics:{findings:[{code:'HIDDEN_REQUIREMENT',severity:'WARNING',
        path:'phases[0].items[1].assessmentSpec.requirements[0].description',message:'Explicita el requisito en la segunda pregunta.'}]}},
      candidate:{title:'Título asistido',objective:'Objetivo asistido',phases:[{name:'Preguntas propuestas',items:candidateItems}]}};
    let applyBody=null;
    try{
      await page.route('**/api/v1/knowledge/subjects/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
      await page.route('**/api/v1/authoring/drafts/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
      await page.route('**/api/v1/authoring/drafts?**',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,drafts:[{id:draftId,subjectId,title:'Taller docente',status:'DRAFT',revision:1}]})}));
      await page.route(`**/api/v1/authoring/drafts/${draftId}`,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,draft:{id:draftId,tenantId,teacherId,subjectId,revision:1,status:'DRAFT',title:'Taller docente',config:baseConfig,publication:{targetSectionIds:[sectionId]}}})}));
      await page.route(`**/api/v1/authoring/drafts/${draftId}/generation/latest`,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,operation})}));
      await page.route(`**/api/v1/authoring/operations/${operationId}/apply`,route=>{
        applyBody=route.request().postDataJSON();return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,draft:{id:draftId,revision:2,status:'DRAFT',title:'Taller docente',config:appliedConfig,publication:{},pedagogicalReviewState:'MISSING'}})});
      });
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await page.evaluate(({draftId,sectionId,operation,baseConfig})=>{
        const creator=window.App.S().creator;
        Object.assign(creator,{sectionId,draftId,revision:1,draftStatus:'DRAFT',title:'Taller docente',step:'proposal',cfg:baseConfig,pendingOperation:operation});
        window.App.ui.f.crDirty=false;window.App.store.save();window.App.refresh();
      },{draftId,sectionId,operation,baseConfig});
      await page.getByTestId('btn-reopen-candidate').click();
      await expect(page.locator('[data-candidate-field="phases"]')).not.toBeChecked();
      const drawer=page.getByRole('dialog',{name:'Conversar con Daniela'});
      await expect(drawer.getByTestId('candidate-title')).toContainText('Título asistido');
      await expect(drawer.locator('.d7-diff').first()).toContainText('Taller docente');
      await expect(drawer.locator('[data-candidate-field="title"]')).not.toBeChecked();
      await expect(drawer.locator('[data-candidate-field="objective"]')).not.toBeChecked();
      await drawer.getByTestId('btn-apply-candidate').click();
      await expect(page.getByText('Selecciona al menos un campo de la propuesta.')).toBeVisible();
      expect(applyBody).toBeNull();
      await page.waitForFunction(()=>!document.querySelector('.toast'));
      await drawer.locator('.mb').evaluate(el=>{el.scrollTop=0});
      const metrics=[];
      for(const width of [1440,768,390,320]){
        const height=width>=768?900:844;
        await page.setViewportSize({width,height});
        await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
        const file='propuesta-'+width+'.png';
        const entry=await drawer.evaluate(el=>({
          menu:!!document.querySelector('#side')?.getClientRects().length,
          viewOverflow:document.querySelector('#view').scrollWidth>document.querySelector('#view').clientWidth+1,
          documentWidth:document.documentElement.scrollWidth,headings:document.querySelectorAll('h1').length,
          overflow:document.documentElement.scrollWidth>innerWidth+1||el.querySelector('.mb').scrollWidth>el.querySelector('.mb').clientWidth+1,
          controls:[...document.querySelectorAll('button,input,select,textarea,summary')].filter(n=>n.getClientRects().length).length,
          right:el.getBoundingClientRect().right, width:el.getBoundingClientRect().width
        }));
        expect(entry.overflow).toBe(false);
        expect(Math.abs(entry.right-width)).toBeLessThanOrEqual(1);
        if(width>=960)expect(entry.width).toBeLessThanOrEqual(480);
        await expect(drawer.getByTestId('btn-apply-candidate')).toBeInViewport({ratio:0.99});
        await page.screenshot({path:info.outputPath(file),animations:'disabled'});
        if(width===390){
          const scan=await harness.runAxe(page);
          entry.issues=scan.violations.map(v=>({id:v.id,impact:v.impact,count:v.nodes.length,examples:v.nodes.slice(0,5).map(n=>n.target)}));
        }
        metrics.push({file,height,...entry,drawerWidth:entry.width,width});
      }
      writeFileSync(info.outputPath('propuesta.metrics.json'),JSON.stringify(metrics));
      await expect(drawer.getByTestId('btn-apply-candidate')).toBeVisible();
      await page.locator('[data-candidate-question="r5_ui_b"]').check();
      await page.getByTestId('btn-candidate-issue-edit-0').click();
      await expect.poll(()=>applyBody?.selectedQuestionIds).toEqual(['r5_ui_b']);
      expect(applyBody.selectedFields).toContain('phases');
      expect(applyBody.selectedFields).not.toContain('title');
      await expect.poll(()=>page.evaluate(()=>App.S().creator.cfg.phases.map(phase=>phase.items.map(item=>item.id)))).toEqual([['r5_manual'],['r5_ui_b']]);
      await expect(page.locator('#overlay textarea[name="question"]')).toHaveValue('Pregunta asistida B');
    }finally{await ctx.close()}
  });

  for(const compose of [false,true])test('R9 Excel · cuatro preguntas en francés, revisión antes de aplicar y edición sin recortes · '+(compose?'con orientación':'directa'),async({browser},info)=>{
    const before=await snapshotAiAccounting(harness.pool,tenantId);
    test.setTimeout(155000);
    const ctx=await browser.newContext({viewport:{width:1440,height:980}});await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),requests=[],calls=[];
    page.setDefaultTimeout(10000);
    const tasks=[
      ['Identifier la dimension','Quelle colonne regroupe les ventes par lieu ?','La région','Cherchez une catégorie géographique.'],
      ['Repérer la mesure','Quelle colonne faut-il additionner pour obtenir le chiffre d’affaires ?','Le montant','Examinez les unités monétaires.'],
      ['Calculer un total','Quel est le total des ventes du Nord en euros ?','50 euros','Filtrez les lignes avant la somme.'],
      ['Comparer les groupes','Quelle région a réalisé le plus de ventes en valeur ?','Le Sud','Comparez les totaux par lieu.']
    ];
    const excelId='excel_'+now;
    await harness.pool.query(`INSERT INTO competencies (id,tenant_id,subject_id,name,description)
      VALUES ($1,$2,$3,'Analyse des données','Audit Excel') ON CONFLICT (id) DO NOTHING`,[excelId,tenantId,subjectId]);
    const title='Audit de données dans Excel',objective='Distinguer les dimensions et les mesures dans un tableau croisé dynamique.';
    harness.setAuthoringStageHandler(({stage,defaultResponse})=>{
      calls.push(stage);
      if(stage==='INSTRUCTION_COMPOSE')return {reply:'Usa ventas en Excel.'};
      if(stage==='DESIGN'){
        const activity=structuredClone(defaultResponse.design.phasePlan[0].activities[0]);
        activity.curriculum.competencyIds=[excelId];
        return {design:{title,objective,competencyNames:['Analyse des données'],concepts:'Dimensions et mesures',prerequisites:'Lire une feuille de calcul',
          outOfScope:'Macros',interactionPolicy:'Poser une question à la fois.',explainWhen:'Sur demande.',hintsPolicy:'Trois indices progressifs.',maxHints:3,
          feedbackPolicy:'Valoriser la démarche.',adaptationPolicy:'Adapter les indices.',evidencesToCollect:'La colonne choisie et les totaux.',
          recheckExercise:'Analyser un second tableau.',achievementCriterion:'Choisir la bonne colonne.',evalMode:'Híbrida',
          exampleQ:'Que représente une ligne ?',exampleA:'Une vente.',openQuestions:[],
          rubricPlan:[{id:'crit1',name:'Lecture du tableau',weight:100,purpose:'Vérifier le choix et les résultats.'}],
          phasePlan:[0,1,2].map(i=>({name:['Exploration','Calcul','Comparaison'][i],learningGoal:tasks[i+1][0],difficultyBand:['FOUNDATION','GUIDED','TRANSFER'][i],
            itemCount:i===0?2:1,activities:(i===0?[0,1]:[i+1]).map(j=>({...structuredClone(activity),activityId:'act_fr_'+j,
              role:j===0?'FOUNDATION':j===3?'TRANSFER':'PRACTICE',purpose:tasks[j][0],cognitiveOperation:tasks[j][0],
              difficultyBand:j===0?'FOUNDATION':j===3?'TRANSFER':'GUIDED',
              evidenceUnits:[{id:'ev_fr_'+j,description:tasks[j][0]}],responseDemand:{...activity.responseDemand,product:tasks[j][0]},
              preparation:{assumedKnowledge:['Lire les colonnes'],newLearning:tasks[j][0],support:'Relire les données.',rationale:'Mobiliser une compétence observable.',contextActivityIds:[]}}))}))}};
      }
      if(stage==='RUBRIC')return {rubricCriteria:[{id:'crit1',name:'Lecture du tableau',weight:100,desc:'La réponse correspond aux données du tableau.'}]};
      if(stage==='QUESTION_ITEM'){
        const i=Number(defaultResponse.item.activityId.split('_').at(-1)),[purpose,question,solution,hint]=tasks[i];
        return {item:{activityId:'act_fr_'+i,learningPurpose:purpose,cognitiveOperation:purpose,expectedEvidence:purpose,
          question,scenario:'Ventes par région en euros. Nord 20, Sud 70, Nord 30. Colonnes Région et Montant.',expectedSolution:solution,
          hints:['Lisez les en-têtes.',hint,'Vérifiez votre choix à partir des lignes.'],explanation:'La lecture des données permet de conclure. '+solution+'.'}};
      }
      if(stage==='ITEM_ASSESSMENT'){
        const assessment=structuredClone(defaultResponse);
        assessment.requirements[0].description=assessment.requirements[0].label;
        assessment.supportGuidance='Vérifiez les colonnes.';return assessment;
      }
    });
    try{
      page.on('request',r=>{if(r.url().endsWith('/generate'))requests.push(r.postDataJSON())});
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>App.S().session?.auth);
      await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&!App.ui.f.authoringDraftsLoading);
      await page.locator('[name=lang]:visible').selectOption('fr');
      await page.locator('button[data-m=AI]').first().click();
      await page.locator('[name=targetCount]').fill('4');
      await page.locator('[name=planObjective]').fill(objective);
      await page.locator('#cr-ai-inst').fill('Usa ventas en Excel.');
      await page.getByTestId('ai-prep-tab-purpose').click();
      await page.locator('[name="focus_competencyIds_'+excelId+'"]').check();
      await page.getByTestId('ai-prep-tab-generate').click();
      expect(calls).toHaveLength(0);
      const started=Date.now();
      if(compose){
        const drafting=page.waitForResponse(r=>r.url().endsWith('/compose-instruction'));
        await page.locator('[data-act=crComposeInstruction]').click();
        const orientation=await (await drafting).json();
        expect(orientation.status,orientation.message).toBe('COMPLETE');
        await page.getByRole('button',{name:'Usar respuesta en la instrucción'}).click();
        expect(requests).toHaveLength(0);
      }
      const response=page.waitForResponse(r=>r.url().endsWith('/generate'));
      await page.getByTestId('ai-prep-generate').evaluate(btn=>{btn.click();btn.click()});
      const body=await (await response).json();
      expect(body.operation?.id,body.message).toBeTruthy();
      await page.waitForFunction(()=>document.querySelector('[data-testid="ai-candidate-modal"]')||App.S().creator.generationDiagnostic?.status==='FAILED',null,{timeout:90000});
      const row=(await harness.pool.query('SELECT o.status,o.error_message,o.stage,o.candidate,d.config FROM authoring_operations o JOIN workshop_drafts d ON o.tenant_id=d.tenant_id AND d.id=o.draft_id WHERE o.tenant_id=$1 AND o.id=$2',[tenantId,body.operation.id])).rows[0];
      expect(row.status,row.stage+' · '+row.error_message).toBe('COMPLETED');
      expect(requests).toHaveLength(1);expect(requests[0].scope).toBe('FULL');
      expect(requests[0].instruction.match(/Propón un total de 4 preguntas/g)).toHaveLength(1);
      expect(row.config.language).toBe('fr');expect(row.config.phases||[]).toHaveLength(0);
      await expect(page.getByTestId('plan-result')).toContainText('Meta · 4 · Propuesta · 4 preguntas en 3 fases');
      const questions=row.candidate.phases.flatMap(p=>p.items);
      expect(questions.map(q=>q.question)).toEqual(tasks.map(t=>t[1]));
      expect(questions.every(q=>q.activityPlan.curriculum.competencyIds.includes(excelId))).toBe(true);
      expect(questions.map(q=>q.hints[1])).toEqual(tasks.map(t=>t[3]));
      expect(row.candidate.rubricCriteria[0].name).toBe('Lecture du tableau');
      await page.locator('[data-candidate-field=phases]').check();
      for(const checkbox of await page.locator('[data-candidate-question]').all())await checkbox.check();
      await page.getByTestId('btn-apply-candidate').click();
      await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0,{timeout:20000});
      const snapshot=()=>page.evaluate(()=>JSON.stringify(App.S().creator.cfg.phases));
      const initial=await snapshot();expect(JSON.parse(initial).flatMap(p=>p.items).map(q=>q.question)).toEqual(tasks.map(t=>t[1]));
      const elapsed=Date.now()-started;
      const {report}=await reportAiAccountingDelta(harness.pool,tenantId,'R9 Excel '+(compose?'orientación':'directa'),before);
      expect(calls.filter(stage=>stage==='INSTRUCTION_COMPOSE')).toHaveLength(compose?1:0);
      expect(report.logicalOperations.filter(row=>row.scope==='FULL'&&row.status==='COMPLETED').reduce((sum,row)=>sum+row.operations,0)).toBe(1);
      writeFileSync(info.outputPath('excel-'+(compose?'compose':'direct')+'.json'),JSON.stringify({elapsed,live:false,report,stages:calls}));
      await page.locator('[data-act="crStep"][data-k="test"]').first().click();
      await page.locator('[data-act="crSbStart"]').first().click();
      await expect(page.locator('body')).toContainText(tasks[0][1]);
      expect(await page.evaluate(()=>JSON.stringify(App.S().creator.previewSession?.currentItem))).not.toContain('expectedSolution');
      await page.locator('.d7-steps [data-k=proposal]').click();
      await page.locator('.d7-controls [data-act=crPlanSize]').click();
      await expect(page.locator('.plan-head')).toContainText('4 preguntas redactadas en 3 fases');
      for(const n of ['2','6'])await page.locator('[name=targetCount]').fill(n);
      await page.locator('[name=lang]:visible').selectOption('pt');
      await expect(page.locator('#ai-prep-panel-generate')).toContainText('Los textos anteriores se conservan');
      await page.locator('[data-act=crAiPrepClose]').click();
      expect(await snapshot()).toBe(initial);expect(requests).toHaveLength(1);
    }finally{harness.resetAuthoringStageHandler();await ctx.close()}
  });

  test('Paso 1: Generación asistida por IA completa (FULL), diff review y descarte (candidato rechazado no modifica borrador)', async ({ browser }) => {
    test.setTimeout(180000);
    const generationStages=[];
    const generationStageUnits=[];
    let questionStageCount=0;
    const rubricPlan=[
      {id:'crit1',name:'Comprensión conceptual y planteamiento',weight:40,purpose:'Reconocer la regla y el planteamiento pertinentes.'},
      {id:'crit2',name:'Ejecución procedimental y autonomía',weight:35,purpose:'Ejecutar el procedimiento con autonomía.'},
      {id:'crit3',name:'Justificación y comprobación',weight:25,purpose:'Justificar y comprobar el resultado.'}
    ];
    harness.setAuthoringStageHandler(({stage,unit,defaultResponse,userPrompt})=>{
      generationStages.push(stage);
      let unitContext=unit;
      if(stage==='COHERENCE_REVIEW')try{unitContext=JSON.parse(userPrompt).reviewUnit||unit}catch{}
      generationStageUnits.push({stage,unit:unitContext});
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse);
        response.design.rubricPlan=structuredClone(rubricPlan);
        const basePhase=response.design.phasePlan[0],baseActivity=basePhase.activities[0];
        const operations=['identificar magnitudes y unidades','representar una relación cinemática','calcular el desplazamiento','comparar dos intervalos','explicar el efecto del signo',
          'interpretar una gráfica','predecir un cambio de velocidad','modelar un movimiento','justificar una elección de ecuaciones','transferir el modelo a un caso nuevo'];
        response.design.phasePlan=Array.from({length:2},(_,phaseIndex)=>{
          const phase={...structuredClone(basePhase),name:`Fase ${phaseIndex+1}: ${phaseIndex?'Aplicación':'Fundamentos'}`,itemCount:5};
          phase.activities=Array.from({length:5},(_,localIndex)=>{
            const index=phaseIndex*5+localIndex;
            return {...structuredClone(baseActivity),activityId:`act_ct12_${index+1}`,role:index===0?'FOUNDATION':index===9?'TRANSFER':'PRACTICE',
              purpose:`Demostrar la capacidad de ${operations[index]} en cinemática.`,cognitiveOperation:operations[index],
              difficultyBand:index===0?'FOUNDATION':index===9?'TRANSFER':'GUIDED',criterionIds:rubricPlan.map(row=>row.id),
              evidenceUnits:[{...baseActivity.evidenceUnits[0],id:`ev_ct12_${index+1}`,description:`Evidencia observable ${index+1}: ${operations[index]}.`}],
              prerequisiteActivityIds:localIndex?[`act_ct12_${index}`]:[],preparation:{...baseActivity.preparation,contextActivityIds:[]}};
          });
          return phase;
        });
        return response;
      }
      if(stage==='RUBRIC')return {rubricCriteria:rubricPlan.map(({id,name,weight,purpose})=>({id,name,weight,desc:`Descriptor observable: ${purpose}`}))};
      if(stage==='QUESTION_ITEM'){
        questionStageCount++;
        const response=structuredClone(defaultResponse);
        response.item.question=`Pregunta ${questionStageCount}: ${response.item.question}`;
        response.item.scenario=`Caso ${questionStageCount}: ${response.item.scenario}`;
        return response;
      }
      return undefined;
    });
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    // Navegar al creador
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
    await page.locator('[data-act=crPlanChat]').click();

    // Verificar que el botón de Asistente IA existe
    const aiBtn = page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]');
    await expect(aiBtn).toBeVisible();
    await aiBtn.click();

    // Modal de parámetros de generación
    await page.waitForSelector('[data-testid="ai-generate-modal"]');
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();
    await page.locator('[name=targetCount]').fill('4');
    await page.fill('[data-testid="textarea-instruction"]', 'Generar propuesta estructurada de cinemática con rúbrica: Comprensión conceptual y planteamiento 40 %, Ejecución procedimental y autonomía 35 %, Justificación y comprobación 25 %.');
    const aiUsageBefore = await snapshotAiAccounting(harness.pool, tenantId);

    // Ejecutar generación
    const submitBtn = page.locator('[data-testid="ai-prep-generate"]');
    const generateResponsePromise = page.waitForResponse(response =>
      response.url().includes('/api/v1/authoring/drafts/') && response.url().endsWith('/generate') && response.request().method() === 'POST'
    );
    await submitBtn.click();
    expect((await generateResponsePromise).request().postDataJSON().instruction.match(/Propón un total de 4 preguntas/g)).toHaveLength(1);
    const generateResponse = await generateResponsePromise;
    const generatedBody = await generateResponse.json();
    expect([200, 202], JSON.stringify(generatedBody)).toContain(generateResponse.status());
    const operationId = generatedBody.operation?.id;
    expect(operationId, JSON.stringify(generatedBody)).toBeTruthy();

    // Esperar modal de revisión de candidato (Diff Viewer)
    await page.waitForSelector('[data-testid="ai-candidate-modal"]');
    await expect(page.getByTestId('plan-result')).toContainText('Meta · 4 · Propuesta · 10 preguntas en 2 fases');
    await expect(page.getByTestId('plan-result')).toContainText('La cantidad difiere');
    const operationState = await harness.pool.query(
      `SELECT o.status,o.stage,o.error_message,o.progress,o.candidate,o.checkpoints,d.config AS draft_config
       FROM authoring_operations o JOIN workshop_drafts d ON d.tenant_id=o.tenant_id AND d.id=o.draft_id
       WHERE o.tenant_id=$1 AND o.id=$2`, [tenantId, operationId]
    );
    expect(operationState.rows).toHaveLength(1);
    expect(operationState.rows[0].status).toBe('COMPLETED');
    const operationProgress = typeof operationState.rows[0].progress === 'string'
      ? JSON.parse(operationState.rows[0].progress) : operationState.rows[0].progress;
    const operationCheckpoints = typeof operationState.rows[0].checkpoints === 'string'
      ? JSON.parse(operationState.rows[0].checkpoints) : operationState.rows[0].checkpoints;
    const operationCandidate = typeof operationState.rows[0].candidate === 'string'
      ? JSON.parse(operationState.rows[0].candidate) : operationState.rows[0].candidate;
    const draftConfig = typeof operationState.rows[0].draft_config === 'string'
      ? JSON.parse(operationState.rows[0].draft_config) : operationState.rows[0].draft_config;
    expect(typeof operationCandidate?.title).toBe('string');
    expect(operationCandidate.title.trim().length).toBeGreaterThan(0);
    expect(operationCandidate.rubricCriteria).toEqual(rubricPlan.map(row=>({id:row.id,name:row.name,weight:row.weight,desc:`Descriptor observable: ${row.purpose}`})));
    expect(operationCandidate.rubricCriteria.reduce((sum,row)=>sum+row.weight,0)).toBe(100);
    const reviewUnitCheckpoints=Object.entries(operationCheckpoints||{}).filter(([key])=>key.startsWith('reviewUnit_')).map(([,checkpoint])=>checkpoint);
    expect(reviewUnitCheckpoints).toHaveLength(10,'las diez preguntas conservan sus checkpoints en la operación');
    for(const checkpoint of reviewUnitCheckpoints){
      expect(checkpoint).toMatchObject({pipelineVersion:'p10-04a-1',operationId,itemId:checkpoint.normalizedItem.id,checkpointState:'VERDICT'});
      expect(checkpoint.serverReceipt?.signature).toMatch(/^[a-f0-9]{64}$/);
      expect(checkpoint.inputHash).toMatch(/^[a-f0-9]{64}$/);
      expect(checkpoint.contentHash).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(operationCheckpoints.reviewRepairBudget).toMatchObject({version:1,used:1,requestHash:expect.any(String)});
    expect(operationCandidate.phases.map(phase=>phase.items.length)).toEqual([5,5]);
    console.log('[P10-04b FULL stage/unit sequence]',JSON.stringify(generationStageUnits.filter(row=>['QUESTION_ITEM','ITEM_ASSESSMENT','COHERENCE_REVIEW'].includes(row.stage))));
    expect(generationStages.filter(stage=>['QUESTION_ITEM','ITEM_ASSESSMENT','COHERENCE_REVIEW'].includes(stage))).toEqual([
      ...Array.from({length:10},()=>['QUESTION_ITEM','ITEM_ASSESSMENT','COHERENCE_REVIEW']).flat(),'COHERENCE_REVIEW'
    ]);
    const coherenceUnits=generationStageUnits.filter(row=>row.stage==='COHERENCE_REVIEW').map(row=>row.unit);
    expect(coherenceUnits.filter(unit=>unit?.kind==='ITEM')).toHaveLength(10);
    expect(coherenceUnits.filter(unit=>unit?.kind==='RELATIONS')).toEqual([{kind:'RELATIONS',id:'workshop'}]);
    expect(operationCandidate?.pedagogicalReview?.contentHash)
      .toBe(pedagogicalContentHash({ ...draftConfig, ...operationCandidate }));
    const finalDiagnosticCodes = (operationProgress?.authoringDiagnostics?.findings || []).map(finding => finding.code);
    for (const staleCode of ['ACTIVITY_DEMAND_MISMATCH', 'PEDAGOGICAL_REVIEW_PENDING', 'PEDAGOGICAL_REVIEW_STALE']) {
      expect(finalDiagnosticCodes, `final diagnostic ${staleCode} should be resolved after staged generation`).not.toContain(staleCode);
    }
    const aiUsage = await reportAiAccountingDelta(harness.pool, tenantId, 'AI/FULL', aiUsageBefore);
    expect(aiUsage.report.physicalCalls.reduce((sum, row) => sum + row.calls, 0)).toBeGreaterThan(4);
    const stages = new Set(aiUsage.report.physicalCalls.map(row => row.stage));
    for (const stage of ['DESIGN', 'DESIGN_REVIEW', 'PEDAGOGICAL_REPAIR', 'RUBRIC', 'QUESTION_ITEM', 'COHERENCE_REVIEW', 'ITEM_ASSESSMENT', 'PEDAGOGICAL_WELCOME']) {
      expect(stages.has(stage), `stage ${stage} should be recorded`).toBe(true);
    }
    expect(aiUsage.report.physicalCalls.every(row => row.workflowType === 'AUTHORING_GENERATION' && row.provider === 'openai')).toBe(true);
    expect(aiUsage.report.logicalOperations).toHaveLength(1);
    expect(aiUsage.report.logicalOperations[0]).toMatchObject({ scope: 'FULL', status: 'COMPLETED', operations: 1, usageStatus: 'KNOWN' });
    const scopeBadge = page.locator('[data-testid="candidate-scope"]');
    await expect(scopeBadge).toContainText('FULL');

    const statusBadge = page.locator('[data-testid="candidate-status"]');
    await expect(statusBadge).toContainText('COMPLETED');

    // Descartar propuesta: el candidato rechazado NO debe modificar el borrador
    const rejectBtn = page.locator('[data-testid="btn-reject-candidate"]');
    await expect(rejectBtn).toBeVisible();
    await rejectBtn.click();

    // Modal se cierra
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).not.toBeVisible();

    // El título en el editor no debe haber sido reemplazado por el candidato rechazado
    const titleVal = await page.evaluate(() => window.App.S().creator.title || '');
    expect(titleVal).not.toBe('Taller Generado por Mock');

    await ctx.close();
  });

  test('P10-04c: muestra el progreso verificado y reanuda desde Q2 tras recargar sin duplicar preguntas', async ({ browser }) => {
    test.setTimeout(90000);
    const generationStages=[];
    let questionStageCount=0,assessmentCount=0,coherenceReviewCount=0,invalidReviewInjected=false,invalidReviewItemId='',reviewRetryRequested=false;
    const rubricPlan=[
      {id:'crit1',name:'Comprensión conceptual y planteamiento',weight:40,purpose:'Reconocer la regla y el planteamiento pertinentes.'},
      {id:'crit2',name:'Ejecución procedimental y autonomía',weight:35,purpose:'Ejecutar el procedimiento con autonomía.'},
      {id:'crit3',name:'Justificación y comprobación',weight:25,purpose:'Justificar y comprobar el resultado.'}
    ];
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      generationStages.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse);
        response.design.rubricPlan=structuredClone(rubricPlan);
        const basePhase=response.design.phasePlan[0],baseActivity=basePhase.activities[0];
        basePhase.itemCount=3;
        basePhase.activities=Array.from({length:3},(_,index)=>(
          {...structuredClone(baseActivity),activityId:`act_ct12_fail_${index+1}`,role:index===0?'FOUNDATION':index===2?'TRANSFER':'PRACTICE',
            purpose:`Practicar el paso ${index+1} de cinemática.`,cognitiveOperation:index===0?'identificar':index===2?'transferir':'relacionar',
            difficultyBand:index===0?'FOUNDATION':index===2?'TRANSFER':'GUIDED',criterionIds:rubricPlan.map(row=>row.id),
            evidenceUnits:[{...baseActivity.evidenceUnits[0],id:`ev_ct12_fail_${index+1}`,description:`Evidencia observable ${index+1}.`}],
            prerequisiteActivityIds:index?[`act_ct12_fail_${index}`]:[],preparation:{...baseActivity.preparation,contextActivityIds:[]}}
        ));
        response.design.phasePlan=[basePhase];
        return response;
      }
      if(stage==='RUBRIC')return {rubricCriteria:rubricPlan.map(({id,name,weight,purpose})=>({id,name,weight,desc:`Descriptor observable: ${purpose}`}))};
      if(stage==='QUESTION_ITEM'){
        questionStageCount++;
        const response=structuredClone(defaultResponse);
        response.item.question=`Pregunta ${questionStageCount}: ${response.item.question}`;
        return response;
      }
      if(stage==='ITEM_ASSESSMENT'){assessmentCount++;return undefined}
      if(stage==='COHERENCE_REVIEW'){
        const trace=JSON.parse(userPrompt);
        coherenceReviewCount++;
        if(coherenceReviewCount===2)invalidReviewItemId=String(trace.reviewUnit?.id||'');
        if(!reviewRetryRequested&&invalidReviewItemId&&String(trace.reviewUnit?.id||'')===invalidReviewItemId){
        invalidReviewInjected=true;
        const questionSource=reviewSources(trace).find(source=>source.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_NOT_MATERIALIZED',concern:'FUTURE_PRESENTATION',
          basis:'FUTURE_PRESENTATION_ABSENT',preparation:{kind:'MISSING',supportKind:'GENERAL_RULE',relation:'BACKGROUND',action:'MATERIALIZE'},
          sourceId:questionSource.sourceId,quote:'esta cita inventada no está en el contenido',evidenceRefs:[],
          message:'La ayuda preparada no aparece en la consigna.',suggestedAction:'Revisa la evidencia.'}]}};
        }
      }
      return undefined;
    });
    const ctx=await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      const questionGuide=await page.evaluate(()=>window.App.QS.map(row=>({...row})));
      expect(questionGuide).toHaveLength(21);
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.waitForSelector('[data-testid="ai-generate-modal"]');
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('[data-testid="textarea-instruction"]').fill('Genera tres preguntas de cinemática secuenciales con rúbrica revisable.');
      const responsePromise=page.waitForResponse(response=>response.url().includes('/api/v1/authoring/drafts/')&&response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.locator('[data-testid="ai-prep-generate"]').click();
      const response=await responsePromise,body=await response.json();
      expect([200,202],JSON.stringify(body)).toContain(response.status());
      const operationId=body.operation?.id;
      const draftId=body.operation?.draftId;
      expect(operationId).toBeTruthy();
      expect(draftId).toBeTruthy();
      await expect.poll(async()=>{
        const row=(await harness.pool.query('SELECT status FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
        return row?.status;
      },{timeout:30000}).toMatch(/^(FAILED|COMPLETED)$/);
      expect(invalidReviewInjected,`review count=${coherenceReviewCount}; stages=${generationStages.join(',')}`).toBe(true);
      expect((await harness.pool.query('SELECT status FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0]?.status).toBe('FAILED');
      const result=(await harness.pool.query('SELECT stage,error_message,progress,checkpoints,candidate FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      const progress=typeof result.progress==='string'?JSON.parse(result.progress):result.progress;
      const checkpoints=typeof result.checkpoints==='string'?JSON.parse(result.checkpoints):result.checkpoints;
      const partial=checkpoints.partialCandidate;
      expect(result.stage).toBe('COHERENCE_REVIEW');
      expect(result.candidate).toBeNull();
      expect(questionStageCount).toBe(2,'Q3 no debe solicitarse mientras Q2 no tenga evaluación vigente');
      expect(generationStages.filter(stage=>stage==='QUESTION_ITEM')).toHaveLength(2);
      expect(generationStages.filter(stage=>stage==='ITEM_ASSESSMENT')).toHaveLength(2);
      expect(generationStages).not.toContain('PEDAGOGICAL_WELCOME');
      expect(Object.keys(checkpoints).filter(key=>key.startsWith('reviewUnit_'))).toHaveLength(1);
      expect(Object.keys(checkpoints).filter(key=>key.startsWith('itemAssessment_'))).toHaveLength(2);
      expect(partial?.phases?.[0]?.items).toHaveLength(1,'el candidato parcial conserva solo Q1, que ya superó evaluación y revisión');
      expect(partial.phases[0].items[0].question).toMatch(/^Pregunta 1:/);
      expect(progress).toMatchObject({stage:'COHERENCE_REVIEW',completedItems:1,totalItems:3,phaseIndex:0,itemIndex:1,
        verifiedItems:1,draftedItems:2,errorCode:expect.any(String)});
      await expect(page.getByTestId('authoring-generation-diagnostic')).toBeVisible();
      await expect(page.getByTestId('authoring-review-disposition')).toContainText('Informe del revisor inválido');
      await expect(page.getByTestId('authoring-review-retry')).toContainText('Reintentar revisión de la pregunta');
      await expect(page.getByTestId('authoring-generation-unit-progress')).toContainText('Fase 1 · pregunta 2');
      await expect(page.getByTestId('authoring-generation-unit-progress')).toContainText('1 verificadas · 2 redactadas · 1 sin iniciar');
      await expect(page.getByTestId('authoring-generation-unit-progress')).toContainText('pendiente de evaluación y revisión');

      const actualDraft=await page.evaluate(async id=>(await window.App.api.get(`/api/v1/authoring/drafts/${encodeURIComponent(id)}`)).draft,draftId);
      expect(actualDraft?.id).toBe(draftId);
      await page.route(`**/api/v1/authoring/drafts/${draftId}`,route=>route.request().method()==='GET'
        ?route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,draft:actualDraft})}):route.continue());
      await page.route('**/api/v1/authoring/questions',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,questions:questionGuide})}));
      await page.route('**/api/v1/knowledge/subjects/*/sources',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
      await page.route(`**/api/v1/authoring/drafts/${encodeURIComponent(draftId)}/sources`,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,sources:[]})}));
      await page.reload();
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');
      await page.evaluate(rows=>{
        window.App.QS.splice(0,window.App.QS.length,...rows);
        window.App.ui.f.authoringQuestionsLoading=false;
        window.App.ui.f.authoringQuestionsLoaded=true;
        window.App.store.save();
      },questionGuide);
      await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await expect(page.getByTestId('authoring-generation-unit-progress')).toContainText('1 verificadas · 2 redactadas · 1 sin iniciar',{timeout:15000});
      reviewRetryRequested=true;
      await page.getByTestId('authoring-review-retry').click();
      await expect(page.getByTestId('ai-candidate-modal')).toBeVisible({timeout:45000});
      expect(questionStageCount).toBe(3,'la recuperación reutiliza Q1 y Q2; solo genera Q3');
      expect(generationStages.filter(stage=>stage==='QUESTION_ITEM')).toHaveLength(3);
      const resumed=(await harness.pool.query('SELECT status,candidate FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      expect(resumed.status).toBe('COMPLETED');
      const candidate=typeof resumed.candidate==='string'?JSON.parse(resumed.candidate):resumed.candidate;
      expect(candidate.phases[0].items).toHaveLength(3);
      const draftStatus=(await harness.pool.query('SELECT status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0]?.status;
      expect(draftStatus).toBe('DRAFT','la recuperación produce un candidato para revisar; no aplica ni publica el taller');
      expect(harness.aiRequestCount).toBeGreaterThan(0);
    }finally{
      await ctx.close();
    }
  });

  test('P10-04c: conserva y muestra la pregunta con defecto pedagógico para diagnóstico docente', async ({ browser }) => {
    test.setTimeout(60000);
    const questionText='P10-04c pregunta de recuperación visible para el docente';
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        const activity={...phase.activities[0],caseFactIds:Array.isArray(phase.activities[0].caseFactIds)?phase.activities[0].caseFactIds:[]};
        response.design.phasePlan=[{...phase,itemCount:1,activities:[activity]}];
        return response;
      }
      if(stage==='QUESTION_ITEM'){
        const response=structuredClone(defaultResponse);response.item.question=questionText;response.item.scenario='Caso de prueba para inspección docente.';
        return response;
      }
      if(stage==='COHERENCE_REVIEW'){
        const trace=JSON.parse(userPrompt),source=reviewSources(trace).find(row=>row.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',
          basis:'CURRENT_PLAN_CONTRADICTION',sourceId:source.sourceId,quote:source.text,
          evidenceRefs:[{source:'WORKSHOP',sourceId:source.sourceId,quote:source.text}],
          message:'La consigna no permite demostrar el producto que la actividad dice evaluar.',suggestedAction:'Alinea la consigna con el producto esperado.'}]}};
      }
      if(stage==='PEDAGOGICAL_REPAIR'){
        const request=JSON.parse(userPrompt);
        if(Array.isArray(request.content?.phasePlan)){
          const design=structuredClone(request.content);design.caseAnchor??='';design.caseFactLedger??=[];
          for(const phase of design.phasePlan)for(const activity of phase.activities||[])activity.caseFactIds??=[];
          return {design};
        }
        const currentQuestion=request.content.phases[0].items[0].question;
        return {patches:[{path:'phases[0].items[0].question',value:currentQuestion}]};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.waitForSelector('[data-testid="ai-generate-modal"]');
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('[data-testid="textarea-instruction"]').fill('Genera una pregunta breve para validar la recuperación de defectos pedagógicos.');
      const responsePromise=page.waitForResponse(response=>response.url().includes('/api/v1/authoring/drafts/')&&response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.locator('[data-testid="ai-prep-generate"]').click();
      const response=await responsePromise,body=await response.json();expect([200,202],JSON.stringify(body)).toContain(response.status());
      const operationId=body.operation?.id,draftId=body.operation?.draftId;expect(operationId).toBeTruthy();expect(draftId).toBeTruthy();
      await expect.poll(async()=>{
        const row=(await harness.pool.query('SELECT status FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];return row?.status;
      },{timeout:30000}).toBe('FAILED');
      const result=(await harness.pool.query('SELECT stage,progress,candidate FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      const progress=typeof result.progress==='string'?JSON.parse(result.progress):result.progress;
      expect(result.stage).toBe('PEDAGOGICAL_REPAIR');expect(result.candidate).toBeNull();
      expect(progress).toMatchObject({errorCode:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS',reviewDisposition:'CONTENT_DEFECT',
        decisionRequired:false,resumeAvailable:false,recoveryTarget:{phaseIndex:0,itemIndex:0}});
      expect(progress.recoveryArtifact).toMatchObject({phaseIndex:0,itemIndex:0,question:questionText,
        scenario:'Caso de prueba para inspección docente.'});
      await expect(page.getByTestId('authoring-review-disposition')).toContainText('defectos comprobados');
      const artifact=page.getByTestId('authoring-recovery-artifact');await expect(artifact).toBeVisible();
      await artifact.locator('summary').click();await expect(artifact).toContainText(questionText);
      await expect(artifact).toContainText('Respuesta esperada');
      await expect(artifact).toContainText('no se incorporó al borrador ni se publicó');
      const persisted=(await harness.pool.query('SELECT status,version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
      expect(persisted.status).toBe('DRAFT');expect(Number(persisted.version)).toBe(1);
    }finally{await ctx.close()}
  });

  for(const correctReport of [false,true])test(`P11-01: DESIGN ${correctReport?'corrige el informe y difiere el recurso futuro':'rechaza informes incompatibles sin reparar ni publicar'}`,async({browser})=>{
    test.setTimeout(60000);let reviews=0,repairs=0,questions=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[]}]}];return response;
      }
      if(stage==='QUESTION_ITEM'){
        questions++;
        if(correctReport)return {item:{...structuredClone(defaultResponse.item),supportPlan:{type:'TEXT',usage:'SCAFFOLD',trigger:'INITIAL',content:'En una igualdad, la misma operación en ambos miembros conserva el equilibrio.'}}};
      }
      if(stage==='PEDAGOGICAL_REPAIR')repairs++;
      if(stage==='DESIGN_REVIEW'){
        reviews++;const input=JSON.parse(userPrompt),a=input.content.phasePlan[0].activities[0],root='phasePlan[0].activities[0]';
        const issue={path:root+'.preparation.support',quote:a.preparation.support,
          evidenceRefs:[{source:'PLAN',path:root+'.responseDemand.product',quote:a.responseDemand.product}],
          message:'Los datos del recurso aún deben materializarse al redactar la pregunta.'};
        if(correctReport&&reviews===2){
          expect(input.citationRules.rejectedReview).toBeTruthy();
          issue.planPreparation={kind:'FUTURE_MATERIALIZATION',supportKind:'RESOURCE',relation:'BACKGROUND'};
        }else Object.assign(issue,{severity:'WARN',code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',suggestedAction:'Concreta el recurso.'});
        return {review:{status:'NEEDS_REVIEW',issues:[issue]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Genera una pregunta con un recurso que se materialice durante la redacción.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');
      await page.getByTestId('ai-prep-generate').click();const response=await pending,body=await response.json();
      expect([200,202],JSON.stringify(body)).toContain(response.status());const op=body.operation;
      const load=async()=>(await harness.pool.query('SELECT status,stage,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:35000}).toBe(correctReport?'COMPLETED':'FAILED');
      const row=await load();expect(reviews).toBe(2);expect(repairs).toBe(0);expect(questions).toBe(correctReport?1:0);
      if(correctReport){
        expect(row.candidate).toBeTruthy();await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
        const reports=Object.values(row.checkpoints).filter(c=>c.stage==='DESIGN_REVIEW');expect(reports).toHaveLength(2);
      }else{
        expect(row.candidate).toBeNull();expect(row.stage).toBe('DESIGN_REVIEW');expect(row.progress.errorCode).toBe('AUTHORING_REVIEW_INCONSISTENT');
        expect(row.progress.issues[0].reason).toContain('plan-preparation');
        await expect.poll(()=>page.evaluate(()=>window.App.S().creator.generationDiagnostic?.errorCode)).toBe('AUTHORING_REVIEW_INCONSISTENT');
        await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
      }
      const draft=(await harness.pool.query('SELECT status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draft.status).toBe('DRAFT');expect((draft.config.phases||[]).flatMap(p=>p.items||[])).toHaveLength(0);
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  for(const resourceMode of ['missing','present','optional'])test(`P11-02: inventario durable ${resourceMode}, integridad y publicación bloqueada`,async({browser})=>{
    test.setTimeout(60000);let questions=0,assessments=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[],componentRequirements:{version:1,
          scenario:true,initialGuidance:false,hintsCount:1,resource:{required:resourceMode!=='optional',type:'TABLE',role:'TASK_DATA'}}}]}];return response;
      }
      if(stage==='QUESTION_ITEM'){
        if(userPrompt.includes('Acción de componentes:'))return {components:{supportPlan:null}};
        questions++;const response=structuredClone(defaultResponse);response.item.hints=response.item.hints.slice(0,1);
        if(resourceMode==='present')response.item.supportPlan={type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['Ecuación'],columns:['Sumando','Total'],values:[['2','5']]};
        else response.item.scenario+=' El apoyo previsto se mostrará después.';
        return response;
      }
      if(stage==='ITEM_ASSESSMENT')assessments++;
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Una actividad con las obligaciones declaradas en su diseño.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');
      await page.getByTestId('ai-prep-generate').click();const response=await pending,body=await response.json();
      expect([200,202],JSON.stringify(body)).toContain(response.status());const op=body.operation;
      const load=async()=>(await harness.pool.query('SELECT status,stage,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:35000}).toBe(resourceMode==='missing'?'FAILED':'COMPLETED');
      const row=await load(),planned=row.checkpoints.components_design;
      expect(planned.sourceHash).toMatch(/^[a-f0-9]{64}$/);expect(planned.operationId).toBe(op.id);
      expect(planned.rows.find(r=>r.component==='RESOURCE').state).toBe(resourceMode==='optional'?'NOT_REQUIRED':'PLANNED');
      const materialized=row.checkpoints.components_phase_1_item_1_materialized;
      expect(materialized.rows.find(r=>r.component==='RESOURCE').state).toBe(resourceMode==='missing'?'MISSING':resourceMode==='present'?'GENERATED':'NOT_REQUIRED');
      expect(materialized.rows.find(r=>r.component==='ASSESSMENT').state).toBe('PLANNED');expect(questions).toBe(1);
      if(resourceMode==='missing'){
        expect(assessments).toBe(0);expect(row.candidate).toBeNull();expect(row.progress.errorCode).toBe('AUTHORING_COMPONENT_REPAIR_NO_PROGRESS');
        expect(row.progress.issues.some(r=>r.code==='AUTHORING_COMPONENT_RESOURCE_MISSING'&&r.path==='phases[0].items[0].supportPlan')).toBe(true);
        expect(materialized.rows.find(r=>r.component==='RESOURCE').path).toBe('phases[0].items[0].supportPlan');
        await expect.poll(()=>page.evaluate(()=>window.App.S().creator.generationDiagnostic?.errorCode)).toBe('AUTHORING_COMPONENT_REPAIR_NO_PROGRESS');
        await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
      }else{
        expect(assessments).toBeGreaterThan(0);expect(row.candidate).toBeTruthy();await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
        const reviewed=row.checkpoints.components_phase_1_item_1_reviewed;
        expect(reviewed.humanReviewed).toBe(false);expect(row.checkpoints[reviewed.reviewCheckpointKey].serverReceipt).toBeTruthy();
        expect(reviewed.rows.filter(r=>r.required).every(r=>r.state==='VALIDATED')).toBe(true);
        const generated=row.candidate.phases[0].items[0];expect(generated.hints).toHaveLength(1);
        if(resourceMode==='optional')expect(generated.supportPlan).toBeUndefined();
      }
      const draft=(await harness.pool.query('SELECT status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draft.status).toBe('DRAFT');expect((draft.config.phases||[]).flatMap(p=>p.items||[])).toHaveLength(0);
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  for(const mode of ['warning','retry-design','cancel-design','unconfirmed','exhaust-design'])test('P11-04: '+mode+' conserva evidencia y límites sin publicar',async({browser})=>{
    test.setTimeout(70000);let designs=0,repairs=0,questions=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        designs++;const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[],componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:3,resource:{required:false,type:'ANY',role:'GENERAL_RULE'}}}]}];return response;
      }
      if(stage==='QUESTION_ITEM')questions++;
      if(stage==='DESIGN_REVIEW'&&mode!=='warning'){
        if(mode==='unconfirmed')return {fixtureHttpError:{status:503,message:'Respuesta no confirmada del proveedor local.'}};
        const input=JSON.parse(userPrompt),a=input.content.phasePlan[0].activities[0],root='phasePlan[0].activities[0]';
        if(a.preparation.support==='Regla general correctiva: conservar la equivalencia en ambos miembros.')return {review:{status:'PASS',issues:[]}};
        return {review:{status:'NEEDS_REVIEW',issues:[{planPreparation:{kind:'MISSING_INTENT',supportKind:'RESOURCE',relation:'BACKGROUND'},
          path:root+'.preparation.support',quote:a.preparation.support,message:'Falta concretar la orientación de esta actividad.',
          evidenceRefs:[{source:'PLAN',path:root+'.responseDemand.product',quote:a.responseDemand.product},{source:'PLAN',path:root+'.evidenceUnits[0].description',quote:a.evidenceUnits[0].description}]}]}};
      }
      if(stage==='PEDAGOGICAL_REPAIR'){
        repairs++;const design=structuredClone(JSON.parse(userPrompt).content);
        if(repairs>1&&mode!=='exhaust-design')design.phasePlan[0].activities[0].preparation.support='Regla general correctiva: conservar la equivalencia en ambos miembros.';
        return {design};
      }
      if(stage==='COHERENCE_REVIEW'&&mode==='warning'){
        const input=JSON.parse(userPrompt);if(input.reviewUnit?.kind!=='ITEM')return undefined;
        const source=reviewSources(input).find(row=>row.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'WARN',code:'HIDDEN_REQUIREMENT',concern:'PEDAGOGICAL_UNCERTAINTY',basis:'INSUFFICIENT_EVIDENCE',
          sourceId:source.sourceId,quote:source.text,evidenceRefs:[{source:'WORKSHOP',sourceId:source.sourceId,quote:source.text}],
          message:'Se recomienda aclarar el vocabulario; no se demuestra pérdida de crédito.',suggestedAction:'Considera una formulación más clara.'}]}};
      }
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(harness.webUrl+'/#/docente/create');await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();await page.getByTestId('textarea-instruction').fill('Genera una actividad conservando las advertencias no impeditivas para revisión docente.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const body=await (await pending).json(),op=body.operation;expect(op?.id).toBeTruthy();
      const load=async()=>(await harness.pool.query('SELECT status,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:35000}).not.toBe('PENDING');let row=await load();
      if(mode==='warning'){
        expect(row.status,JSON.stringify(row.progress)).toBe('COMPLETED');expect(questions).toBe(1);expect(repairs).toBe(0);
        expect(row.candidate.pedagogicalReview.status).toBe('NEEDS_REVIEW');expect(row.candidate.pedagogicalReview.issues.some(i=>i.severity==='WARN')).toBe(true);
        await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
      }else{
        expect(row.status,JSON.stringify(row.progress)).toBe('FAILED');expect(row.candidate).toBeNull();expect(questions).toBe(0);
        await expect(page.getByRole('button',{name:'Volver al editor'})).toBeVisible();
        await page.getByRole('button',{name:'Volver al editor'}).click();
        const designEditor=page.getByTestId('authoring-design-editor');
        await expect(designEditor).toContainText('Diseño y rúbrica disponibles para revisar');
        await expect(designEditor.getByRole('button',{name:'Revisar y editar diseño y rúbrica'})).toBeVisible();
        await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
        await page.goto(harness.webUrl+'/#/docente/create');
        await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
        await page.waitForSelector('.stepper');
        await page.evaluate(async id=>window.App.openAuthoringDraft(id),op.draftId);
        const reopenedDesignEditor=page.getByTestId('authoring-design-editor');
        await expect(reopenedDesignEditor).toContainText('Diseño y rúbrica disponibles para revisar');
        await expect(reopenedDesignEditor.getByRole('button',{name:'Revisar y editar diseño y rúbrica'})).toBeVisible();
        await page.getByTestId('authoring-technical-details').locator('summary').first().click();
        const counters=page.getByTestId('authoring-execution-counters');await counters.locator('summary').click();await expect(counters).toContainText('Diseño');
        const url=harness.webUrl+'/api/v1/authoring/drafts/'+op.draftId+'/generation/'+op.id+'/resume';
        const saved=await page.evaluate(()=>window.App.S().creator.generationDiagnostic);
        if(mode==='unconfirmed'){
          await expect(page.getByTestId('authoring-consumption-unconfirmed')).toBeVisible();await expect(page.getByTestId('authoring-design-retry')).toHaveCount(0);
          const response=await ctx.request.post(url,{data:{expectedRevision:op.baseRevision}});expect(response.status()).toBe(409);
          expect((await load()).checkpoints.executionBudget.budget.entries.length).toBe(row.checkpoints.executionBudget.budget.entries.length);
        }else{
          expect(repairs).toBe(1);await expect(counters).toContainText('Correcciones: 1 / 2');
          await expect(page.getByTestId('authoring-design-retry')).toBeVisible();
          const wrongHash=await ctx.request.post(url,{data:{expectedRevision:op.baseRevision,recovery:{action:'RETRY_DESIGN',artifactHash:'0'.repeat(64)}}});expect(wrongHash.status()).toBe(409);
          const wrongRevision=await ctx.request.post(url,{data:{expectedRevision:op.baseRevision+1,recovery:{action:'RETRY_DESIGN',artifactHash:saved.designRecovery.sourceHash}}});expect(wrongRevision.status()).toBe(409);
          if(mode==='exhaust-design'){
            await page.getByTestId('authoring-design-retry').click();
            await expect.poll(async()=>(await load()).checkpoints.designRecoverySequence).toBe(1);
            await expect.poll(async()=>(await load()).status,{timeout:35000}).toBe('FAILED');
            await expect(page.getByTestId('authoring-design-retry')).toHaveCount(0).catch(async error=>{
              const response=await ctx.request.get(harness.webUrl+'/api/v1/authoring/operations/'+op.id);
              console.log('[P11-04 exhaustion UI]',JSON.stringify({api:await response.json(),ui:await page.evaluate(()=>window.App.S().creator.generationDiagnostic),text:await page.locator('body').innerText()}));throw error;
            });
            expect(repairs).toBe(2);expect(designs).toBe(1);expect(questions).toBe(0);
            const denied=await ctx.request.post(url,{data:{expectedRevision:op.baseRevision,recovery:{action:'RETRY_DESIGN',artifactHash:saved.designRecovery.sourceHash}}});expect(denied.status()).toBe(409);
          }else if(mode==='retry-design'){
            await page.getByTestId('authoring-design-retry').click();await expect.poll(async()=>(await load()).status,{timeout:35000}).toBe('COMPLETED');
            row=await load();expect(designs).toBe(1);expect(repairs).toBe(2);expect(questions).toBe(1);expect(row.checkpoints.designRecoverySequence).toBe(1);
            expect(row.checkpoints.executionBudget.budget.entries.filter(e=>e.kind==='REPAIR')).toHaveLength(2);await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
          }
        }
        if(mode!=='retry-design'){
          const cancelAttempt=page.getByRole('button',{name:'Cancelar intento y conservar evidencia'});
          await expect(cancelAttempt).toBeVisible();
          await cancelAttempt.click();
          const cancelConfirmation=page.getByRole('dialog',{name:'Cancelar generación'});
          await expect(cancelConfirmation).toBeVisible();
          await cancelConfirmation.getByRole('button',{name:'Cancelar generación',exact:true}).click();
          await expect.poll(async()=>(await load()).status).toBe('CANCELLED');
          expect((await load()).checkpoints.designRecovery.sourceHash).toBe(row.checkpoints.designRecovery.sourceHash);
          expect((await ctx.request.post(url,{data:{expectedRevision:op.baseRevision}})).status()).toBe(409);
        }
      }
      const draft=(await harness.pool.query('SELECT status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draft.status).toBe('DRAFT');expect(draft.config.phases||[]).toHaveLength(0);
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  for(const mode of ['design','item','relations','new-finding'])test('P11-04b: decisión humana '+mode+' continúa el borrador sin publicar',async({browser},testInfo)=>{
    test.setTimeout(90000);let designs=0,repairs=0,questions=0,reviews=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        designs++;const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0],a=phase.activities[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:2,activities:[1,2].map(n=>({...a,activityId:'act_human_'+n,caseFactIds:[],
          purpose:n===1?'Resolver una igualdad.':'Comprobar el resultado.',cognitiveOperation:n===1?'Resolver':'Comprobar',responseDemand:{...a.responseDemand,product:n===1?'Valor que satisface la igualdad.':'Resultado de la comprobación por sustitución.'},evidenceUnits:[{id:'ev_human_'+n,description:n===1?'Valor que satisface la igualdad.':'Resultado de la comprobación por sustitución.'}],
          componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:3,resource:{required:false,type:'ANY',role:'GENERAL_RULE'}}}))}];return response;
      }
      if(stage==='QUESTION_ITEM')questions++;
      if(stage==='DESIGN_REVIEW'&&['design','new-finding'].includes(mode)){
        reviews++;const input=JSON.parse(userPrompt),a=input.content.phasePlan[0].activities[0],root='phasePlan[0].activities[0]';
        return {review:{status:'NEEDS_REVIEW',issues:[{planPreparation:{kind:'MISSING_INTENT',supportKind:'RESOURCE',relation:'BACKGROUND'},
          path:root+'.preparation.support',quote:a.preparation.support,message:'Falta concretar la orientación de esta actividad.',
          evidenceRefs:[{source:'PLAN',path:root+'.responseDemand.product',quote:a.responseDemand.product},{source:'PLAN',path:root+'.evidenceUnits[0].description',quote:a.evidenceUnits[0].description}]}]}};
      }
      if(stage==='COHERENCE_REVIEW'){
        const input=JSON.parse(userPrompt);
        const isFirst=input.content.phases?.some(p=>p.items?.some(i=>i.activityPlan?.activityId==='act_human_1'));
        if((['item','new-finding'].includes(mode)&&input.reviewUnit?.kind==='ITEM'&&isFirst)||(mode==='relations'&&input.reviewUnit?.kind==='RELATIONS')){
          reviews++;const source=reviewSources(input).find(row=>row.field==='question');
          return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',
            sourceId:source.sourceId,quote:source.text,evidenceRefs:[{source:'WORKSHOP',sourceId:source.sourceId,quote:source.text}],
            message:'La consigna no permite demostrar el producto que la actividad dice evaluar.',suggestedAction:'Alinea la consigna con el producto esperado.'}]}};
        }
      }
      if(stage==='PEDAGOGICAL_REPAIR'){
        repairs++;const content=JSON.parse(userPrompt).content;
        if(content.phasePlan)return {design:structuredClone(content)};
        return {patches:[{path:'phases[0].items[0].question',value:content.phases[0].items[0].question}]};
      }
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(harness.webUrl+'/#/docente/create');await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();await page.getByTestId('textarea-instruction').fill('Genera dos actividades con sus orientaciones para revisión docente.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const op=(await (await pending).json()).operation;expect(op?.id).toBeTruthy();
      const load=async()=>(await harness.pool.query('SELECT status,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load()).status,{timeout:35000}).toBe('FAILED');let row=await load();
      expect(row.checkpoints.humanDecisions).toBeUndefined();expect(row.checkpoints.humanEscalation,JSON.stringify(row.progress)).toBeTruthy();
      await expect(page.getByTestId('authoring-human-escalation')).toBeVisible();
      // Exercise the last configured repair as well as no-progress stops.
      if(mode==='design'){
        await page.getByTestId('authoring-design-retry').click();await expect.poll(async()=>(await load()).checkpoints.designRecoverySequence).toBe(1);
        await expect.poll(async()=>(await load()).status).toBe('FAILED');await expect(page.getByTestId('authoring-design-retry')).toHaveCount(0);expect(repairs).toBe(2);
      }
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');await page.evaluate(async id=>window.App.openAuthoringDraft(id),op.draftId);
      const panel=page.getByTestId('authoring-human-escalation');await expect(panel).toBeVisible();await panel.locator('summary').click();await expect(panel).toContainText('observaciones');
      const saved=(await page.evaluate(()=>window.App.S().creator.generationDiagnostic)).humanEscalation;expect(saved.canAccept).toBe(true);
      if(mode==='design')await panel.screenshot({path:testInfo.outputPath('human-decision.png')});
      const url=harness.webUrl+'/api/v1/authoring/drafts/'+op.draftId+'/generation/'+op.id+'/resume';
      const recovery={action:'ACCEPT_OBSERVATIONS',requestId:saved.requestId,artifactHash:saved.artifactHash,findingsHash:saved.findingsHash,reason:'Decisión sintética E2E; no acredita revisión docente real.'};
      if(mode==='design'){
        const studentContext=await browser.newContext();await studentContext.addCookies([studentCookie]);
        try{expect((await studentContext.request.post(url,{data:{expectedRevision:op.baseRevision,recovery}})).status()).toBe(403)}finally{await studentContext.close()}
      }
      for(const data of [{expectedRevision:op.baseRevision+1,recovery},{expectedRevision:op.baseRevision,recovery:{...recovery,artifactHash:'0'.repeat(64)}},{expectedRevision:op.baseRevision,recovery:{...recovery,findingsHash:'0'.repeat(64)}}])expect((await ctx.request.post(url,{data})).status()).toBe(409);
      await page.getByTestId('authoring-human-accept').click();expect((await load()).status).toBe('FAILED');expect((await load()).checkpoints.humanDecisions).toBeUndefined();
      const beforeRepairs=repairs,beforeReviews=reviews;
      if(mode==='design'){
        await panel.locator('summary').click();
        await page.getByTestId('authoring-human-accept').scrollIntoViewIfNeeded();
        await panel.screenshot({path:testInfo.outputPath('human-decision-actions.png')});
      }
      await page.getByTestId('authoring-human-reason').fill(recovery.reason);await page.getByTestId('authoring-human-consent').check();await page.getByTestId('authoring-human-accept').click();
      await expect.poll(async()=>(await load()).checkpoints.humanDecisions?.length).toBe(1);
      await expect.poll(async()=>(await load()).status,{timeout:35000}).not.toBe('PENDING');row=await load();
      expect(row.checkpoints.humanDecisions[0]).toMatchObject({actorId:teacherId,artifactHash:saved.artifactHash,findingsHash:saved.findingsHash,reason:recovery.reason});
      expect(designs).toBe(1);
      if(mode==='new-finding'){
        expect(row.status,JSON.stringify(row.progress)).toBe('FAILED');expect(row.candidate).toBeNull();expect(row.checkpoints.humanEscalation.unit).toMatch(/^ITEM:/);
        await expect(panel).toBeVisible();const latest=(await page.evaluate(()=>window.App.S().creator.generationDiagnostic)).humanEscalation;
        expect(latest.requestId).not.toBe(saved.requestId);expect((await ctx.request.post(url,{data:{expectedRevision:op.baseRevision,recovery}})).status()).toBe(409);
      }else{
        if(row.status!=='COMPLETED')writeFileSync(testInfo.outputPath('recovery-'+mode+'.json'),JSON.stringify({progress:row.progress,escalation:row.checkpoints.humanEscalation,decisions:row.checkpoints.humanDecisions,units:Object.fromEntries(Object.entries(row.checkpoints).filter(([k])=>k.startsWith('reviewUnit_')))},null,2));
        expect(row.status,JSON.stringify(row.progress)).toBe('COMPLETED');expect(questions).toBe(2);expect(repairs).toBe(beforeRepairs);expect(reviews).toBe(beforeReviews);
        expect(row.candidate.pedagogicalReview.status).toBe('NEEDS_REVIEW');expect(row.candidate.pedagogicalReview.issues.some(i=>i.severity==='BLOCKER'&&i.humanAcceptance)).toBe(true);
        expect(row.candidate.phases[0].items).toHaveLength(2);await expect(page.getByTestId('candidate-human-decisions')).toBeVisible();
        // Repeated acceptance is idempotent and does not enqueue another run.
        expect((await ctx.request.post(url,{data:{expectedRevision:op.baseRevision,recovery}})).status()).toBe(200);expect((await load()).checkpoints.humanDecisions).toHaveLength(1);
        expect((await ctx.request.post(url,{data:{expectedRevision:op.baseRevision,recovery:{...recovery,requestId:'0'.repeat(64)}}})).status()).toBe(409);
        const applied=await ctx.request.post(harness.webUrl+'/api/v1/authoring/operations/'+op.id+'/apply',{data:{draftId:op.draftId,expectedRevision:op.baseRevision}});
        expect(applied.status(),await applied.text()).toBe(200);const draft=(await applied.json()).draft;expect(draft.status).toBe('DRAFT');
        expect(draft.config.pedagogicalReview.humanDecisions).toHaveLength(1);
        const readiness=(await (await ctx.request.get(harness.webUrl+'/api/v1/authoring/drafts/'+op.draftId+'/publication-readiness')).json()).readiness;expect(readiness.state).toBe('PEDAGOGICAL_CHANGES_REQUIRED');
        const published=await ctx.request.post(harness.webUrl+'/api/v1/authoring/drafts/'+op.draftId+'/publish',{data:{expectedRevision:draft.revision}});expect(published.status()).toBe(409);
        await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
        const persisted=(await harness.pool.query('SELECT config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0].config;
        expect(persisted.phases[0].items).toHaveLength(2);expect(persisted.pedagogicalReview.humanDecisions[0].actorId).toBe(teacherId);
      }
      const draft=(await harness.pool.query('SELECT status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];expect(draft.status).toBe('DRAFT');
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  for(const dependent of [false,true])test(`P12-05c: tras decidir Q2 continúa Q3 ${dependent?'dependiente':'independiente'} sin repetir trabajo ni habilitar publicación`,async({browser})=>{
    test.setTimeout(90000);const questionCalls=[],questionPrompts=[],reviewCalls=[];let designCalls=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        designCalls++;const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0],a=phase.activities[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:3,activities:[1,2,3].map(n=>({...structuredClone(a),activityId:`act_p12_05c_${n}`,caseFactIds:[],
          prerequisiteActivityIds:dependent&&n===3?['act_p12_05c_2']:[],
          preparation:{...a.preparation,contextActivityIds:dependent&&n===3?['act_p12_05c_2']:[]},
          purpose:['Identificar la propiedad inicial.','Comprobar una propiedad con un caso propio.','Aplicar una regla en un caso nuevo.'][n-1],
          cognitiveOperation:['Identificar','Comprobar','Aplicar'][n-1],
          responseDemand:{...a.responseDemand,product:['Identificación del concepto.','Comprobación de una igualdad.','Aplicación de una regla.'][n-1]},
          evidenceUnits:[{id:`ev_p12_05c_${n}`,description:['Concepto identificado.','Igualdad comprobada.','Regla aplicada.'][n-1]}],
          componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:3,resource:{required:false,type:'ANY',role:'GENERAL_RULE'}}}))}];return response;
      }
      if(stage==='QUESTION_ITEM'){questionCalls.push(defaultResponse.item.activityId);questionPrompts.push({activityId:defaultResponse.item.activityId,userPrompt});return defaultResponse;}
      if(stage==='COHERENCE_REVIEW'){
        const input=JSON.parse(userPrompt),item=input.content?.phases?.flatMap(row=>row.items||[]).find(row=>row.id===input.reviewUnit?.id);
        reviewCalls.push(input.reviewUnit?.id);
        if(input.reviewUnit?.kind==='ITEM'&&item?.activityPlan?.activityId==='act_p12_05c_2'){
          const source=reviewSources(input).find(row=>row.field==='question');
          return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'DEMAND_CONFLICT',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',
            sourceId:source.sourceId,quote:source.text,evidenceRefs:[{source:'WORKSHOP',sourceId:source.sourceId,quote:source.text}],
            message:'La consigna requiere una decisión docente antes de avanzar.',suggestedAction:'Revisar, editar o aceptar explícitamente esta observación.'}]}};
        }
      }
      if(stage==='PEDAGOGICAL_REPAIR'){
        const content=JSON.parse(userPrompt).content;
        if(content.phasePlan)return {design:structuredClone(content)};
        const itemIndex=content.phases[0].items.findIndex(Boolean),item=content.phases[0].items[itemIndex];
        return {patches:[{path:`phases[0].items[${itemIndex}].question`,value:item.question}]};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(harness.webUrl+'/#/docente/create');await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();await page.getByTestId('textarea-instruction').fill('Genera tres actividades; la tercera no depende de la segunda.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const op=(await (await pending).json()).operation;expect(op?.id).toBeTruthy();
      const load=async()=>(await harness.pool.query('SELECT status,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load()).status,{timeout:45000}).toBe('FAILED');let row=await load();
      expect(row.progress.errorCode,JSON.stringify({stage:row.stage,progress:row.progress,questionCalls,reviewCalls,checkpoints:Object.keys(row.checkpoints||{})})).toBe('AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS');
      expect(questionCalls).toEqual(['act_p12_05c_1','act_p12_05c_2']);expect(designCalls).toBe(1);
      expect(row.checkpoints.humanEscalation.unit).toMatch(/^ITEM:/);expect(row.candidate).toBeNull();
      const firstReceipt=Object.values(row.checkpoints).find(receipt=>receipt?.normalizedItem?.activityPlan?.activityId==='act_p12_05c_1');
      expect(firstReceipt).toBeTruthy();const firstHash=authoringBudgetHash(firstReceipt.normalizedItem);
      expect(row.checkpoints[Object.keys(row.checkpoints).find(key=>key.startsWith('reviewUnit_')&&row.checkpoints[key]?.normalizedItem?.activityPlan?.activityId==='act_p12_05c_1')]).toBeTruthy();

      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');
      await page.evaluate(async id=>window.App.openAuthoringDraft(id),op.draftId);
      const panel=page.getByTestId('authoring-human-escalation');await expect(panel).toBeVisible();
      const saved=(await page.evaluate(()=>window.App.S().creator.generationDiagnostic)).humanEscalation;expect(saved.canAccept).toBe(true);
      const reason='Decisión sintética P12-05c: conservar Q2 con observación y continuar con la actividad independiente; no equivale a revisión humana real.';
      await page.getByTestId('authoring-human-reason').fill(reason);await page.getByTestId('authoring-human-consent').check();
      const resume=page.waitForResponse(r=>r.url().endsWith('/resume')&&r.request().method()==='POST');await page.getByTestId('authoring-human-accept').click();
      expect((await resume).status()).toBe(202);
      await expect.poll(async()=>(await load()).status,{timeout:45000}).toBe('COMPLETED');row=await load();
      expect(designCalls).toBe(1);expect(questionCalls).toEqual(['act_p12_05c_1','act_p12_05c_2','act_p12_05c_3']);
      expect(row.candidate.phases[0].items).toHaveLength(3);
      expect(row.candidate.phases[0].items[2].activityPlan.prerequisiteActivityIds).toEqual(dependent?['act_p12_05c_2']:[]);
      expect(row.candidate.phases[0].items[2].activityPlan.preparation.contextActivityIds).toEqual(dependent?['act_p12_05c_2']:[]);
      if(dependent)expect(questionPrompts.find(row=>row.activityId==='act_p12_05c_3')?.userPrompt).toContain('x + 2 = 5');
      expect(authoringBudgetHash(row.candidate.phases[0].items[0])).toBe(firstHash,'Q1 reutiliza exactamente el contenido validado antes de pausar');
      const accepted=row.candidate.pedagogicalReview.issues.find(issue=>issue.code==='DEMAND_CONFLICT'&&issue.humanAcceptance);
      expect(accepted?.humanAcceptance).toMatchObject({actorId:teacherId,reason});
      expect(row.candidate.pedagogicalReview.status).toBe('NEEDS_REVIEW');
      const applied=await ctx.request.post(harness.webUrl+'/api/v1/authoring/operations/'+op.id+'/apply',{data:{draftId:op.draftId,expectedRevision:op.baseRevision}});
      expect(applied.status(),await applied.text()).toBe(200);const draft=(await applied.json()).draft;expect(draft.status).toBe('DRAFT');
      const readiness=(await (await ctx.request.get(harness.webUrl+'/api/v1/authoring/drafts/'+op.draftId+'/publication-readiness')).json()).readiness;
      expect(readiness.state).toBe('PEDAGOGICAL_CHANGES_REQUIRED');
      const published=await ctx.request.post(harness.webUrl+'/api/v1/authoring/drafts/'+op.draftId+'/publish',{data:{expectedRevision:draft.revision}});
      expect(published.status()).toBe(409);
      const persisted=(await harness.pool.query('SELECT config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0].config;
      expect(persisted.phases[0].items).toHaveLength(3);expect(authoringBudgetHash(persisted.phases[0].items[0])).toBe(firstHash);
      expect(reviewCalls.length).toBeGreaterThanOrEqual(3);
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  for(const failSecond of [false,true])test(`P11-03: ${failSecond?'conserva Q1 al fallar Q2 sin pedir Q3':'completa el recurso requerido antes de evaluar y redactar la siguiente pregunta'}`,async({browser})=>{
    test.setTimeout(60000);const events=[];let assessmentCount=0;
    const aiUsageBefore=await snapshotAiAccounting(harness.pool,tenantId);
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0],a=phase.activities[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:failSecond?3:2,activities:(failSecond?[1,2,3]:[1,2]).map(n=>({...a,activityId:`act_complete_${n}`,caseFactIds:[],
          purpose:['Identificar el valor que satisface una igualdad.','Comprobar la igualdad mediante sustitución.','Transferir el procedimiento a una situación contextual.'][n-1],
          cognitiveOperation:['Identificar','Comprobar','Transferir'][n-1],
          evidenceUnits:[{id:`ev_complete_${n}`,description:['Valor que satisface la igualdad.','Comprobación por sustitución.','Aplicación contextual.'][n-1]}],
          componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:3,resource:{required:true,type:'TABLE',role:'TASK_DATA'}}}))}];return response;
      }
      if(stage==='QUESTION_ITEM'){
        if(userPrompt.includes('Acción de componentes:')){
          events.push('complete');if(failSecond&&userPrompt.includes('act_complete_2'))return {components:{supportPlan:null}};
          return {components:{supportPlan:{type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['Igualdad'],columns:['Sumando','Total'],values:[['2','5']]}}};
        }
        events.push(defaultResponse.item.activityId);return defaultResponse;
      }
      if(stage==='ITEM_ASSESSMENT'){
        events.push('assessment');assessmentCount++;
        if(assessmentCount===1)return {...structuredClone(defaultResponse),requirements:[]};
      }
      if(stage==='COHERENCE_REVIEW')events.push('review');
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();await page.getByTestId('textarea-instruction').fill('Genera dos actividades con sus datos de entrada completos.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const response=await pending,body=await response.json();expect([200,202]).toContain(response.status());const op=body.operation;
      const load=async()=>(await harness.pool.query('SELECT status,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:35000}).not.toBe('PENDING');
      const row=await load();expect(row.status,JSON.stringify({progress:row.progress,events})).toBe(failSecond?'FAILED':'COMPLETED');expect(events.slice(0,3)).toEqual(['act_complete_1','complete','assessment']);
      expect(events.indexOf('act_complete_2')).toBeGreaterThan(events.indexOf('assessment'));
      expect(events.indexOf('act_complete_2')).toBeGreaterThan(events.indexOf('review'));
      if(failSecond){
        expect(row.candidate).toBeNull();expect(row.progress.errorCode).toBe('AUTHORING_COMPONENT_REPAIR_NO_PROGRESS');
        expect(row.checkpoints.partialCandidate.phases[0].items).toHaveLength(1);expect(events).not.toContain('act_complete_3');
        expect(events.filter(e=>e==='complete')).toHaveLength(2);expect(row.checkpoints.components_phase_1_item_2_completed.actions[0].accepted).toBe(false);
        await page.reload();await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
      }else {expect(row.candidate.phases[0].items).toHaveLength(2);await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();}
      const budget=row.checkpoints.executionBudget.budget;expect(budget.entries.filter(e=>e.kind==='REPAIR')).toHaveLength(2);
      expect(budget.entries.filter(e=>e.kind==='ASSESSMENT')).toHaveLength(1);
      expect(budget.entries.every(e=>e.state==='SETTLED')).toBe(true);
      const accounting=await reportAiAccountingDelta(harness.pool,tenantId,`P11-03/FIXTURE/${failSecond?'failure-Q2':'complete'}`,aiUsageBefore);
      const calls=accounting.report.physicalCalls.filter(c=>c.workflowType==='AUTHORING_GENERATION');
      expect(calls.reduce((sum,c)=>sum+c.calls,0)).toBe(budget.entries.length);
      expect(calls.reduce((sum,c)=>sum+c.inputTokens+c.outputTokens,0)).toBe(budget.entries.reduce((sum,e)=>sum+e.usage.inputTokens+e.usage.outputTokens,0));
      expect(row.checkpoints.components_phase_1_item_1_completed.actions[0].action).toBe('GENERATE_MISSING');
      expect(row.checkpoints.components_phase_1_item_1_completed.actions[0].fields).toEqual(['supportPlan']);
      const draft=(await harness.pool.query('SELECT status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draft.status).toBe('DRAFT');expect(draft.config.phases||[]).toHaveLength(0);
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('R8: reanuda cuatro preguntas firmadas sin repetir etapas aprobadas',async({browser})=>{
    test.setTimeout(100000);
    const generationStages=[];let questionStageCount=0;
    const rubricPlan=[
      {id:'crit1',name:'Comprensión conceptual y planteamiento',weight:40,purpose:'Reconocer la regla y el planteamiento pertinentes.'},
      {id:'crit2',name:'Ejecución procedimental y autonomía',weight:35,purpose:'Ejecutar el procedimiento con autonomía.'},
      {id:'crit3',name:'Justificación y comprobación',weight:25,purpose:'Justificar y comprobar el resultado.'}
    ];
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      generationStages.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse);
        response.design.rubricPlan=structuredClone(rubricPlan);
        const basePhase=response.design.phasePlan[0],baseActivity=basePhase.activities[0];
        basePhase.itemCount=4;
        basePhase.activities=Array.from({length:4},(_,index)=>(
          {...structuredClone(baseActivity),activityId:`act_ct12_fail_${index+1}`,role:index===0?'FOUNDATION':index===3?'TRANSFER':'PRACTICE',
            purpose:['Identificar la ecuación del movimiento.','Relacionar variables con unidades.','Calcular la distancia recorrida.','Transferir el modelo a otra trayectoria.'][index],
            cognitiveOperation:['identificar','relacionar','calcular','transferir'][index],
            difficultyBand:index===0?'FOUNDATION':index===3?'TRANSFER':'GUIDED',criterionIds:rubricPlan.map(row=>row.id),
            evidenceUnits:[{...baseActivity.evidenceUnits[0],id:`ev_ct12_fail_${index+1}`,description:`Evidencia observable ${index+1}.`}],
            prerequisiteActivityIds:index?[`act_ct12_fail_${index}`]:[],preparation:{...baseActivity.preparation,contextActivityIds:[]}}
        ));
        response.design.phasePlan=[basePhase];
        return response;
      }
      if(stage==='RUBRIC')return {rubricCriteria:rubricPlan.map(({id,name,weight,purpose})=>({id,name,weight,desc:`Descriptor observable: ${purpose}`}))};
      if(stage==='QUESTION_ITEM'){
        questionStageCount++;
        const response=structuredClone(defaultResponse);
        response.item.question=`Pregunta ${questionStageCount}: ${response.item.question}`;
        return response;
      }
      if(stage==='COHERENCE_REVIEW'&&JSON.parse(userPrompt).reviewUnit?.kind==='RELATIONS'){
        expect(JSON.parse(userPrompt).citationRules.encoding).toBe('citation-rows-v1');
        return {review:{status:'PASS',issues:[]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();
    try{
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');
      await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true,undefined,{timeout:15000});
      const questionGuide=await page.evaluate(()=>window.App.QS.map(row=>({...row})));
      expect(questionGuide).toHaveLength(21);
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.waitForSelector('[data-testid="ai-generate-modal"]');
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('[data-testid="textarea-instruction"]').fill('Genera cuatro preguntas de cinemática secuenciales con rúbrica revisable.');
      const responsePromise=page.waitForResponse(response=>response.url().includes('/api/v1/authoring/drafts/')&&response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.locator('[data-testid="ai-prep-generate"]').click();
      const response=await responsePromise,body=await response.json();
      expect([200,202],JSON.stringify(body)).toContain(response.status());
      const operationId=body.operation?.id;
      const draftId=body.operation?.draftId;
      expect(operationId).toBeTruthy();
      expect(draftId).toBeTruthy();
      await expect.poll(async()=>{
        const row=(await harness.pool.query('SELECT status FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
        return row?.status;
      },{timeout:30000}).toMatch(/^(FAILED|COMPLETED)$/);
      const readRow=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      const row=await readRow();expect(row.status,JSON.stringify([row.stage,row.progress.errorCode,row.error_message,generationStages])).toBe('COMPLETED');
      const cp=row.checkpoints,trace=cp.authoringPromptDiagnostics,ledger=cp.executionBudget;
      const i=trace.entries.findIndex(entry=>entry.unitGroup==='RELATIONS');
      expect(i).toBeGreaterThan(0);
      const metric=trace.entries[i],prefix='stage_COHERENCE_REVIEW_'+metric.unit;
      expect(cp[prefix]).toBeTruthy();expect(questionStageCount).toBe(4);
      trace.entries=trace.entries.slice(0,i+1);
      Object.assign(metric,{estimatedInputTokens:108729,inputTokenLimit:100000,exceedsInputLimit:true,inputLimitMultiplier:10,inputLimitBasis:'LOCAL_OUTPUT_MULTIPLIER'});
      cp.authoringPromptDiagnostics=sealReviewUnitCheckpoint(trace);
      const tail=ledger.budget.entries.findIndex(e=>e.group==='RELATIONS');
      expect(tail).toBeGreaterThan(0);
      ledger.budget.entries=ledger.budget.entries.slice(0,tail);
      cp.executionBudget=sealReviewUnitCheckpoint(ledger);
      delete cp[prefix];delete cp.stage_PEDAGOGICAL_WELCOME_workshop;
      // Restore the isolated fixture to the point *before* the rejected call.
      // Keep its test accounting but move the two simulated reservations away
      // from the keys which, in the historical incident, were never reserved.
      const retained=new Set(ledger.budget.entries.map(e=>e.key));
      for(const key of Object.keys(cp)){
        if(!key.startsWith('responseReceipt_')||retained.has(cp[key].dispatchKey))continue;
        const requestId=cp[key].providerRequestId;
        await harness.pool.query("UPDATE ai_quota_reservations SET reservation_id=$3 WHERE tenant_id=$1 AND reservation_id=$2",
          [tenantId,requestId,'fixture_'+createHash('sha256').update(requestId).digest('hex')]);
        delete cp[key];
      }
      const progress={errorCode:'AUTHORING_PROMPT_CONTEXT_EXCEEDED',totalItems:4,phaseIndex:0,itemIndex:0};
      await harness.pool.query("UPDATE authoring_operations SET status='FAILED',stage='COHERENCE_REVIEW',candidate=NULL,progress=$3,checkpoints=$4 WHERE tenant_id=$1 AND id=$2",[tenantId,operationId,progress,cp]);
      generationStages.length=0;
      const base=harness.webUrl+'/api/v1/authoring';
      const get=async()=>(await (await ctx.request.get(base+'/operations/'+operationId)).json()).operation;
      const previous=await get();
      expect(previous.progress.relationRecovery?.available,JSON.stringify([previous.progress.relationRecovery?.verified,previous.progress.promptDiagnostics?.latest?.unit,previous.progress.executionSummary?.calls,cp.designRecovery?.state,cp.partialCandidate?.phases?.length])).toBe(true);
      expect(previous.progress.relationRecovery.questions).toHaveLength(4);
      expect(previous.progress.relationRecovery.questions[0]).not.toHaveProperty('expectedSolution');
      const resumeUrl=base+'/drafts/'+draftId+'/generation/'+operationId+'/resume';
      const send=expectedRevision=>ctx.request.post(resumeUrl,{data:{expectedRevision}});
      expect((await send(previous.baseRevision+1)).status()).toBe(409);
      await page.reload();
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      const panel=page.getByTestId('authoring-generation-diagnostic');
      await expect(panel.getByText('4 de 4 revisadas individualmente')).toBeVisible();
      await panel.getByRole('button',{name:'Posponer'}).click();
      await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),draftId);
      await expect(panel.getByRole('button',{name:/Pendientes/})).toBeVisible();
      await panel.getByRole('button',{name:/Pendientes/}).click();
      const wait=page.waitForResponse(r=>r.url()===resumeUrl&&r.request().method()==='POST');
      await panel.getByRole('button',{name:'Revisar con Daniela'}).click();
      const r=await wait;expect(r.status(),(await r.json()).error?.message).toBe(202);
      await expect.poll(async()=>(await readRow()).status,{timeout:45000}).not.toBe('PENDING');
      const after=await readRow();expect(after.status,JSON.stringify([after.progress.errorCode,after.error_message,after.stage,generationStages])).toBe('COMPLETED');
      expect(generationStages.filter(s=>s!=='PEDAGOGICAL_WELCOME')).toEqual(['COHERENCE_REVIEW']);
      expect(after.candidate.phases[0].items).toHaveLength(4);
      expect(after.checkpoints.relationRecovery.strategy).toBe('citation-rows-v1');
      expect(after.applied_revision).toBeNull();
    }finally{await ctx.close()}
  });

  test('R8: un acuse tardío conserva el texto nuevo, la revisión base y el borrador remoto',async({browser})=>{
    const {draft}=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    let release;const gate=new Promise(resolve=>{release=resolve});
    try{
      await page.goto(harness.webUrl+'/#/docente/create');
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),draft.id);
      await expect(page.getByTestId('authoring-design-editor')).toBeVisible();
      const url=harness.webUrl+'/api/v1/authoring/drafts/'+draft.id;
      await page.route(url,async route=>{
        if(route.request().method()!=='PUT')return route.continue();
        const response=await route.fetch();await gate;await route.fulfill({response});
      });
      await page.evaluate(()=>App.mutate(s=>{s.creator.title='Primera revisión'}));
      const wait=page.waitForRequest(r=>r.url()===url&&r.method()==='PUT');
      await page.locator('[data-act=crQuickSave]').click();await wait;
      await page.evaluate(()=>App.mutate(s=>{s.creator.title='Mi edición posterior'},true));release();
      await page.waitForFunction(()=>!App.ui.f.crSending);
      expect(await page.evaluate(()=>[App.S().creator.title,App.S().creator.revision,App.ui.f.crDirty])).toEqual(['Mi edición posterior',Number(draft.revision)+1,true]);
      const saved=(await (await ctx.request.get(url)).json()).draft;
      expect(saved.title).toBe('Primera revisión');
      const remote=await ctx.request.put(url,{data:{title:'Otra pestaña',config:saved.config,subjectId,publication:saved.publication,expectedRevision:saved.revision}});
      expect(remote.ok()).toBe(true);
      await page.locator('[data-act=crQuickSave]').click();
      const comparison=page.getByTestId('draft-comparison');
      for(const text of ['Primera revisión','Mi edición posterior','Otra pestaña'])await expect(comparison).toContainText(text);
      expect((await (await ctx.request.get(url)).json()).draft.title).toBe('Otra pestaña');
    }finally{release();await ctx.close()}
  });

  test('R9 salida de revisión, agotamiento del diseño y orientación en inglés sin bucles',async({browser},testInfo)=>{
    const {draft}=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
    const ctx=await browser.newContext({viewport:{width:1280,height:850}});await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage(),posts=[];
    try{
      await page.goto(harness.webUrl+'/#/docente/create');
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId});
      await page.evaluate(async id=>App.openAuthoringDraft(id),draft.id);
      await expect(page.getByTestId('authoring-design-editor')).toBeVisible();
      const source=await page.evaluate(()=>App.S().creator.generationDiagnostic);
      const display=async d=>page.evaluate(d=>{App.mutate(({creator})=>{creator.generationDiagnostic=d},true);App.refresh()},d);
      page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/authoring/'))posts.push(r.url())});
      const panel=page.getByTestId('authoring-generation-diagnostic');
      const stopped={...source,stage:'DESIGN_REVIEW',status:'FAILED',errorCode:'AUTHORING_ACTION_BUDGET_EXHAUSTED',designRecovery:{...source.designRecovery,canRetry:false},
        humanEscalation:null,manualReviewArtifact:null,designEditing:{...source.designEditing,saved:true,canContinue:false,issues:[]},
        executionSummary:{units:[{group:'DESIGN',reports:{used:3,limit:3}}]}};
      await display(stopped);
      await expect(panel.getByTestId('recovery-next-step')).toContainText('3 de 3');
      await expect(page.getByTestId('continue-saved-design')).toHaveCount(0);
      await expect(panel.getByRole('button',{name:'Seguir en el editor'})).toBeVisible();
      await panel.screenshot({path:testInfo.outputPath('limite-diseno.png')});
      await panel.getByRole('button',{name:'Seguir en el editor'}).click();
      await expect(page.locator('[data-act=crRestoreDiagnostic]')).toBeVisible();
      await page.locator('[data-act=crRestoreDiagnostic]').click();
      const decision={...source,stage:'DESIGN_REVIEW',errorCode:'AUTHORING_REVIEW_INCONSISTENT',reviewValidity:'INVALID_REPORT',humanEscalation:null,
        manualReviewArtifact:{kind:'DESIGN',unit:'DESIGN',artifact:source.designEditing.value.design,artifactHash:'a'.repeat(64)},
        actionAvailability:{recordManualReview:true},manualReview:null};
      await display(decision);
      await expect(panel.getByTestId('manual-review-decision')).toBeVisible();
      await expect(panel.getByTestId('recovery-next-step')).toContainText('Registrar');
      await display({...decision,manualReview:{decision:'CONTINUE_DRAFT',reason:'Conservar el diseño'},actionAvailability:{recordManualReview:false}});
      await expect(panel.getByTestId('manual-review-recorded')).toBeVisible();
      await expect(panel.getByTestId('record-manual-review')).toHaveCount(0);
      await expect(panel.locator('#cr-next-action')).toHaveText('Decisión guardada');
      const q={canCorrect:true,artifactHash:'b'.repeat(64),target:{phaseIndex:2,itemIndex:0},item:{scenario:'Orientation: Check the threshold.',activityId:'a3'},
        issues:[{component:'GUIDANCE',code:'AUTHORING_COMPONENT_GUIDANCE_MISSING'}],guidanceLabel:'Orientation',guidancePresent:true};
      const partial={operationId:source.operationId,baseRevision:draft.revision,status:'FAILED',scope:'FULL',stage:'QUESTION_ITEM',issues:[],
        progressSnapshot:{phaseIndex:2,itemIndex:0,totalItems:5,draftedItems:3,verifiedItems:2,notStartedItems:2},
        errorCode:'AUTHORING_QUESTION_CORRECTION_REQUIRED',reviewDisposition:'CONTENT_DEFECT',questionRecovery:q};
      await page.setViewportSize({width:390,height:844});
      await display(partial);
      await expect(panel.getByTestId('recovery-next-step')).toContainText('Orientation');
      await expect(panel.getByTestId('authoring-generation-unit-progress')).toContainText('2 verificadas');
      await expect(panel.getByTestId('recheck-guidance')).toBeVisible();
      await expect(panel.getByTestId('authoring-review-disposition')).toHaveCount(0);
      await expect(panel.getByTestId('authoring-generation-unit-progress')).toHaveCSS('display','block');
      expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      await panel.screenshot({path:testInfo.outputPath('orientacion-movil.png')});
      await panel.getByTestId('recheck-guidance').click();
      await expect(page.getByRole('dialog')).toContainText('Orientation: Check the threshold.');
      expect(posts).toEqual([]);
      let submitted;
      await page.route('**/generation/*/resume',async route=>{
        submitted=route.request().postDataJSON();
        await route.fulfill({json:{operation:{id:source.operationId,draftId:draft.id,baseRevision:draft.revision,status:'FAILED',stage:'QUESTION_ITEM',scope:'FULL',
          progress:{errorCode:'AUTHORING_ACTION_BUDGET_EXHAUSTED',questionRecovery:{...q,guidancePresent:false,resourceType:'TABLE',issues:[{component:'RESOURCE',code:'AUTHORING_COMPONENT_RESOURCE_MISSING'}]}}}}});
      });
      await page.getByRole('dialog').getByRole('button',{name:'Validar y continuar',exact:true}).click();
      await expect(panel.getByTestId('recovery-next-step')).toContainText('tabla');
      expect(submitted.recovery.action).toBe('CORRECT_QUESTION');
      expect(submitted.recovery.fields).toEqual({scenario:q.item.scenario});
      await panel.getByTestId('authoring-correct-question').click();
      await expect(page.locator('#overlay [name="supportType"]')).toHaveValue('TABLE');
      expect(posts).toHaveLength(1);
    }finally{await ctx.close()}
  });

  test('R8: revisión conjunta, avances aislados y aplazamiento sin llamadas',async({browser},testInfo)=>{
    const {draft}=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    try{
      await page.goto(harness.webUrl+'/#/docente/create');
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.evaluate(async id=>window.App.openAuthoringDraft(id),draft.id);
      await expect(page.getByTestId('authoring-design-editor')).toBeVisible();
      const calls=[];page.on('request',r=>{if(r.method()==='POST')calls.push(r.url())});
      const original=await page.evaluate(()=>{
        const a=window.App,c=a.S().creator;
        a.mutate(({creator})=>{creator.generationDiagnostic={
          operationId:'op-r8',status:'FAILED',baseRevision:c.revision,stage:'COHERENCE_REVIEW',errorCode:'AUTHORING_PROMPT_CONTEXT_EXCEEDED',
          resumeAvailable:true,issues:[],relationRecovery:{total:4,verified:4,available:true,questions:Array.from({length:4},(_,i)=>({phaseIndex:0,itemIndex:i,question:'Consigna '+(i+1)+' <b>texto</b>'}))},
          progressSnapshot:{phaseIndex:0,itemIndex:0},promptDiagnostics:{latest:{stage:'COHERENCE_REVIEW',unitGroup:'RELATIONS',estimatedInputTokens:108729,inputTokenLimit:100000}}
        }});
        a.refresh();return JSON.stringify(c.cfg);
      });
      const panel=page.getByTestId('authoring-generation-diagnostic');
      await expect(panel.getByText('4 de 4 revisadas individualmente')).toBeVisible();
      await expect(panel.locator('.btn-pri')).toHaveCount(1);
      expect(await panel.innerText()).not.toMatch(/pregunta 1|tokens|prompt|COHERENCE|cuota/i);
      for(const width of [1440,320]){
        await page.setViewportSize({width,height:900});
        await expect(panel).toBeVisible();expect(await panel.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);
        await page.screenshot({path:testInfo.outputPath('continuidad-'+width+'.png')});
      }
      await panel.getByText('Ver preguntas revisadas (4)').click();
      await expect(panel.getByText('Consigna 4 <b>texto</b>')).toBeVisible();
      await panel.getByText('Usar enunciado en una pregunta nueva').last().click();
      await expect(page.locator('form.mod [name="question"]')).toHaveValue('Consigna 4 <b>texto</b>');
      await page.keyboard.press('Escape');
      await panel.getByRole('button',{name:'Posponer'}).click();
      await expect(panel.getByRole('button',{name:/Pendientes/})).toBeFocused();
      await page.keyboard.press('Enter');await expect(panel.locator('h3')).toBeFocused();
      await panel.getByText('Ver diagnóstico y etapas guardadas').click();
      await expect(page.getByTestId('authoring-prompt-size-diagnostic')).toBeVisible();
      await page.evaluate(()=>{const a=window.App;a.mutate(({creator})=>{creator.generationDiagnostic.baseRevision--});a.refresh()});
      await expect(panel.getByText('Revisar con Daniela')).toHaveCount(0);
      await panel.getByRole('button',{name:'Preguntar a Daniela'}).click();
      await expect(page.locator('#cr-in')).toHaveValue(/conectan las preguntas/);
      await panel.getByRole('button',{name:/Pendientes/}).click();
      await panel.getByRole('button',{name:'Seguir editando'}).click();
      expect(await page.evaluate(()=>JSON.stringify(window.App.S().creator.cfg))).toBe(original);
      expect(calls.filter(url=>/generation|authoring/.test(url))).toEqual([]);
    }finally{await ctx.close()}
  });

  for(const mode of ['recover','cancel','input-limit','input-limit-exceeded','preflight'])test(`P12-01: diseño sin rúbrica ${mode}`,async({browser},testInfo)=>{
    test.setTimeout(120000);const calls=[],dispatchedPromptSizes=[];
    // The input-limit case verifies the independent input ceiling while preserving the operation-wide budget.
    await seedTenantAiConfig(harness.pool, tenantId,{maxOutputTokens:mode==='recover'?16000:10000});
    harness.setAuthoringStageHandler(input=>{calls.push(input.stage);dispatchedPromptSizes.push({stage:input.stage,estimatedInputTokens:Math.ceil((String(input.systemPrompt||'').length+String(input.userPrompt||'').length)/2)});return recoveredDesignProvider(input)});
    const {op,draft,design,budget}=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
    const oversizedMarker='P12-06A-01-SYNTHETIC-CONTEXT-DO-NOT-DISPATCH';
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    const base=harness.webUrl+'/api/v1/authoring',url=base+'/drafts/'+draft.id+'/generation/'+op.id+'/resume';
    const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
    const reopen=async(expectDesignEditor=true)=>{await page.goto(harness.webUrl+'/#/docente/create');await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');await page.evaluate(async id=>window.App.openAuthoringDraft(id),draft.id);if(expectDesignEditor)await expect(page.getByTestId('authoring-design-editor')).toBeVisible();};
    let originalTutorConfig=null;
    try{
      if(mode==='input-limit-exceeded'||mode==='input-limit'){
        const snapshotRow=await harness.pool.query('SELECT request_snapshot FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id]);
        const snapshot=structuredClone(snapshotRow.rows[0].request_snapshot);
        const subjectRow=await harness.pool.query('SELECT tutor_config FROM subjects WHERE tenant_id=$1 AND id=$2',[tenantId,subjectId]);
        const tutorConfig=typeof subjectRow.rows[0].tutor_config==='string'?JSON.parse(subjectRow.rows[0].tutor_config):structuredClone(subjectRow.rows[0].tutor_config||{});
        originalTutorConfig=structuredClone(tutorConfig);
        const testRules=[{kind:'TEST_ONLY',rule:(mode==='input-limit'?'SYNTHETIC-ADMITTED':oversizedMarker)+' '+('x'.repeat(mode==='input-limit'?24000:220000))}];
        tutorConfig.tutorRules=testRules;snapshot.context={...(snapshot.context||{}),tutorRules:testRules};
        await harness.pool.query('UPDATE subjects SET tutor_config=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,subjectId,JSON.stringify(tutorConfig)]);
        await harness.pool.query('UPDATE authoring_operations SET request_snapshot=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,op.id,JSON.stringify(snapshot)]);
      }
      for(const request of [{scope:'PHASES'},{scope:'FULL',lockedFields:['rubricCriteria']}]){
        const response=await ctx.request.post(base+'/drafts/'+draft.id+'/generate',{data:{...request,instruction:'Solicitud de preflight sin rúbrica',expectedRevision:draft.revision}});
        expect(response.status(),await response.text()).toBe(422);expect((await response.json()).error?.code||(await response.json()).code).toBe('AUTHORING_RUBRIC_DEPENDENCY_REQUIRED');
      }
      expect(calls).toHaveLength(0);
      await page.goto(harness.webUrl+'/#/login');await reopen();
      const diagnostic=(await page.evaluate(()=>window.App.S().creator.generationDiagnostic)).designEditing;
      expect(diagnostic.value.rubricCriteria).toHaveLength(5);expect(diagnostic.value.design.phasePlan).toEqual(design.phasePlan);
      if(mode==='preflight'){
        const generationRequests=[];page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/generate'))generationRequests.push(r.url())});
        await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').first().click();
        await page.getByTestId('ai-prep-tab-generate').click();await page.getByTestId('select-scope').selectOption('PHASES');
        await page.getByTestId('ai-prep-generate').click();await expect(page.getByTestId('authoring-rubric-required')).toBeVisible();
        await page.getByTestId('authoring-rubric-required').screenshot({path:testInfo.outputPath('prerequisite-actions.png')});
        await page.getByRole('button',{name:'Proponer solo la rúbrica con IA',exact:true}).click();await expect(page.getByTestId('select-scope')).toHaveValue('RUBRIC');
        await page.getByTestId('select-scope').selectOption('PHASES');await page.getByTestId('ai-prep-generate').click();
        await page.getByRole('button',{name:'Crear o editar rúbrica manualmente',exact:true}).click();
        await expect(page.getByRole('tab',{name:/Rúbrica Analítica/})).toHaveAttribute('aria-selected','true');
        expect(generationRequests).toHaveLength(0);expect(calls).toHaveLength(0);expect((await load()).checkpoints.designEdit).toBeUndefined();return;
      }
      await page.getByTestId('edit-saved-design').click();await expect(page.locator('[name="designWeight0"]')).toHaveValue('20');
      if(mode==='cancel'){
        await page.getByRole('dialog',{name:'Revisar diseño y rúbrica conservados',exact:true}).screenshot({path:testInfo.outputPath('design-editor.png')});
        await page.getByRole('button',{name:'Cancelar',exact:true}).click();expect((await load()).checkpoints.designEdit).toBeUndefined();expect(calls).toHaveLength(0);return;
      }
      await page.locator('[name="designWeight0"]').fill('0');await page.locator('[name="designReason"]').fill('Fixture E2E: edición incompleta; no revisión humana real.');
      await page.getByRole('button',{name:'Guardar diseño sin IA',exact:true}).click();
      await expect(page.getByTestId('continue-saved-design')).toBeDisabled();
      let row=await load();expect(row.checkpoints.designEditHistory).toHaveLength(1);expect(row.checkpoints.designEdit.issues.length).toBeGreaterThan(0);expect(calls).toHaveLength(0);
      await page.reload();await reopen();await page.getByTestId('edit-saved-design').click();await expect(page.locator('[name="designWeight0"]')).toHaveValue('0');
      await page.locator('[name="designWeight0"]').fill('20');await page.locator('[name="designName0"]').fill('Interpretación de la pendiente — edición docente');
      await page.locator('[name="designReason"]').fill('Fixture E2E: conservar fases y completar dependencia; no aprobación pedagógica.');
      const savedResponse=page.waitForResponse(r=>r.url()===url&&r.request().method()==='POST');await page.getByRole('button',{name:'Guardar diseño sin IA',exact:true}).click();
      const savedReq=(await savedResponse).request().postDataJSON();
      await expect(page.getByTestId('continue-saved-design')).toBeEnabled();
      expect((await ctx.request.post(url,{data:savedReq})).status()).toBe(200);
      row=await load();expect(row.checkpoints.designEditHistory).toHaveLength(2);expect(row.checkpoints.executionBudget.budget).toEqual(budget);expect(calls).toHaveLength(0);
      const saved=(await page.evaluate(()=>window.App.S().creator.generationDiagnostic)).designEditing;
      const recovery={action:'CONTINUE_DESIGN',artifactHash:saved.artifactHash,confirmDependencyCompletion:true};
      for(const data of [{...savedReq,expectedRevision:draft.revision+1},{...savedReq,recovery:{...savedReq.recovery,artifactHash:'0'.repeat(64)}},{expectedRevision:draft.revision,recovery:{...recovery,confirmDependencyCompletion:false}}])
        expect((await ctx.request.post(url,{data})).status()).toBe(409);
      const student=await browser.newContext();await student.addCookies([studentCookie]);try{expect((await student.request.post(url,{data:savedReq})).status()).toBe(403)}finally{await student.close()}
      await page.getByTestId('authoring-design-editor').screenshot({path:testInfo.outputPath('saved-design.png')});
      const aiUsageBefore=await snapshotAiAccounting(harness.pool,tenantId);
      const budgetBeforeContinuation=structuredClone((await load()).checkpoints.executionBudget.budget);
      await page.getByTestId('confirm-design-dependency').check();await page.getByTestId('continue-saved-design').click();
      await expect.poll(async()=>(await load()).checkpoints.designEdit?.continued,{timeout:60000}).toBe(true);
      await expect.poll(async()=>(await load()).status,{timeout:60000}).not.toBe('PENDING');row=await load();
      writeFileSync(testInfo.outputPath('result.json'),JSON.stringify({status:row.status,progress:row.progress,calls,budget:row.checkpoints.executionBudget,edit:row.checkpoints.designEdit,
        ...(mode==='input-limit'?{inputLimit:{basis:'LOCAL_CONFIGURED_LIMIT',perCallEstimatedInputLimit:100000,dispatchedPromptSizes,
          operationTokenLimitBefore:budget.limits.tokens,operationTokenLimitAfter:row.checkpoints.executionBudget.budget.limits.tokens}}:{}),
        ...(mode==='input-limit-exceeded'?{promptDiagnostics:row.checkpoints.authoringPromptDiagnostics}: {})},null,2));
      if(mode==='input-limit'){
        expect(row.status,JSON.stringify({progress:row.progress,calls,dispatchedPromptSizes})).toBe('COMPLETED');
        expect(dispatchedPromptSizes.some(entry=>entry.estimatedInputTokens>40000&&entry.estimatedInputTokens<=100000),JSON.stringify(dispatchedPromptSizes)).toBe(true);
        expect(row.progress.errorCode).not.toBe('AUTHORING_OPERATION_BUDGET_EXHAUSTED');expect(calls.filter(s=>s==='QUESTION_ITEM')).toHaveLength(3);
        const diagnostics=row.checkpoints.authoringPromptDiagnostics.entries;expect(diagnostics).toHaveLength(calls.length);
        expect(diagnostics.some(entry=>entry.estimatedInputTokens>40000&&entry.estimatedInputTokens<=100000)).toBe(true);
        expect(diagnostics.every(entry=>entry.method==='UTF16_CODE_UNITS_DIV_2_V1'&&entry.promptHash&&!('userPrompt'in entry))).toBe(true);
        expect(calls).not.toContain('DESIGN');expect(calls).not.toContain('RUBRIC');expect(row.checkpoints.executionBudget.budget.limits.tokens).toBe(budget.limits.tokens);
        const accounting=await reportAiAccountingDelta(harness.pool,tenantId,'P12-06a-01/under-ceiling',aiUsageBefore);
        expect(accounting.report.physicalCalls.reduce((sum,entry)=>sum+entry.calls,0)).toBe(calls.length);return;
      }
      if(mode==='input-limit-exceeded'){
        expect(row.status).toBe('FAILED');expect(row.progress.errorCode).toBe('AUTHORING_PROMPT_CONTEXT_EXCEEDED');expect(row.progress.resumeAvailable).toBe(false);
        expect(calls).toHaveLength(0);expect(row.checkpoints.executionBudget.budget).toEqual(budgetBeforeContinuation);
        const latest=row.checkpoints.authoringPromptDiagnostics.entries.at(-1);
        // The synthetic oversized context is already present in the first review prompt.
        expect(latest.stage).toBe('DESIGN_REVIEW');expect(latest.estimatedInputTokens).toBeGreaterThan(100000);expect(latest.inputTokenLimit).toBe(100000);
        expect(JSON.stringify(row.checkpoints.authoringPromptDiagnostics)).not.toContain(oversizedMarker);
        const accounting=await reportAiAccountingDelta(harness.pool,tenantId,'P12-06a-01/over-ceiling',aiUsageBefore);
        expect(accounting.report.physicalCalls).toHaveLength(0);
        const operationResponse=await ctx.request.get(base+'/operations/'+op.id);expect(operationResponse.status()).toBe(200);
        const publicOperation=(await operationResponse.json()).operation;
        expect(publicOperation.progress.promptDiagnostics.latest.estimatedInputTokens).toBeGreaterThan(100000);
        expect(JSON.stringify(publicOperation.progress.promptDiagnostics)).not.toContain(oversizedMarker);
        await reopen(false);await expect(page.getByTestId('authoring-prompt-size-diagnostic')).toBeHidden();
        await page.getByTestId('authoring-technical-details').locator('summary').first().click();
        await expect(page.getByTestId('authoring-prompt-size-diagnostic')).toBeVisible();
        await expect(page.getByTestId('authoring-prompt-size-diagnostic')).toContainText('no llegó al proveedor ni reservó tokens/cuota');
        return;
      }
      expect(row.status,JSON.stringify(row.progress)).toBe('COMPLETED');expect(calls).not.toContain('DESIGN');expect(calls).not.toContain('RUBRIC');expect(calls).not.toContain('PEDAGOGICAL_REPAIR');
      expect(calls.filter(s=>s==='QUESTION_ITEM')).toHaveLength(3);expect(row.candidate.phases).toHaveLength(3);expect(row.candidate.rubricCriteria).toEqual(row.checkpoints.designEdit.value.rubricCriteria);
      expect(row.checkpoints.executionBudget.budget.entries.slice(0,budget.entries.length)).toEqual(budget.entries);
      expect(row.checkpoints.designEdit.value.design.phasePlan).toEqual(design.phasePlan);expect(row.checkpoints.humanDecisions||[]).toHaveLength(0);
      expect((await ctx.request.post(url,{data:{expectedRevision:draft.revision,recovery}})).status()).toBe(200);
      const applied=await ctx.request.post(base+'/operations/'+op.id+'/apply',{data:{draftId:draft.id,expectedRevision:draft.revision}});
      expect(applied.status(),await applied.text()).toBe(200);expect((await applied.json()).draft.status).toBe('DRAFT');
      const persisted=(await harness.pool.query('SELECT config,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id])).rows[0];
      expect(persisted.config.rubricCriteria).toEqual(row.candidate.rubricCriteria);expect(persisted.status).toBe('DRAFT');
    }finally{
      if(originalTutorConfig!==null){
        await harness.pool.query('UPDATE subjects SET tutor_config=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,subjectId,JSON.stringify(originalTutorConfig)]);
        const restored=await harness.pool.query('SELECT tutor_config FROM subjects WHERE tenant_id=$1 AND id=$2',[tenantId,subjectId]);
        expect(restored.rows[0].tutor_config).toEqual(originalTutorConfig);
      }
      harness.setAuthoringStageHandler(null);await ctx.close();
    }
  });

  test('P12-06a-02: compacta citas de textos largos sin perder evidencia en el flujo del docente',async({browser},testInfo)=>{
    test.setTimeout(120000);
    const longScenario='Fixture sintético de escenario con evidencia extensa y caracteres Unicode: Δθ, π, derivada, unidades y condiciones observables. '.repeat(38);
    const calls=[],promptEvidence=[],publicationRequests=[];let questionCount=0;
    harness.setAuthoringStageHandler(input=>{
      calls.push(input.stage);
      if(input.stage==='QUESTION_ITEM'){
        const generated=recoveredDesignProvider(input);
        if(++questionCount===1)generated.item.scenario=longScenario;
        return generated;
      }
      if(input.stage==='COHERENCE_REVIEW'){
        const payload=JSON.parse(input.userPrompt),sources=reviewSources(payload);
        const source=sources.find(row=>row.field==='scenario'&&row.text===longScenario);
        if(source){
          const serialized=JSON.stringify(payload),marker=`[source: ${source.sourceId}]`;
          expect(serialized.split(longScenario).length-1).toBe(1,'el contenido del escenario aparece una sola vez en el prompt del revisor');
          expect(serialized).toContain(marker);
          expect(JSON.stringify(payload.content)).not.toContain(longScenario);
          const expanded=structuredClone(payload);
          const restoreSourceMarker=value=>{
            if(Array.isArray(value))return value.map(restoreSourceMarker);
            if(value&&typeof value==='object')for(const key of Object.keys(value))value[key]=restoreSourceMarker(value[key]);
            return value===marker?source.text:value;
          };
          expanded.content=restoreSourceMarker(expanded.content);
          const compactedChars=serialized.length;
          const expandedChars=JSON.stringify(expanded).length;
          promptEvidence.push({stage:input.stage,sourceId:source.sourceId,sourceHash:source.contentHash,
            promptHash:createHash('sha256').update(serialized).digest('hex'),compactedPromptChars:compactedChars,
            reconstructedUncompactedPromptChars:expandedChars,savedChars:expandedChars-compactedChars,
            sourceOccurrences:serialized.split(longScenario).length-1,contentMarkerPresent:JSON.stringify(payload.content).includes(marker)});
        }
        return {review:{status:'PASS',issues:[]}};
      }
      return recoveredDesignProvider(input);
    });
    const {op,draft}=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publicationRequests.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring',resumeUrl=`${base}/drafts/${draft.id}/generation/${op.id}/resume`;
    const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.evaluate(async id=>window.App.openAuthoringDraft(id),draft.id);
      await expect(page.getByTestId('authoring-design-editor')).toBeVisible();
      await page.getByTestId('edit-saved-design').click();
      await page.locator('[name="designName0"]').fill('Diseño conservado para compactación de citas');
      await page.locator('[name="designReason"]').fill('Fixture E2E P12-06a-02: continuar el diseño sin regenerar diseño ni rúbrica.');
      const savedResponse=page.waitForResponse(response=>response.url()===resumeUrl&&response.request().method()==='POST');
      await page.getByRole('button',{name:'Guardar diseño sin IA',exact:true}).click();
      expect((await savedResponse).status()).toBe(200);
      await expect(page.getByTestId('continue-saved-design')).toBeEnabled();
      await page.getByTestId('confirm-design-dependency').check();
      await page.getByTestId('continue-saved-design').click();
      await expect.poll(async()=>(await load()).checkpoints.designEdit?.continued,{timeout:60000}).toBe(true);
      await expect.poll(async()=>(await load()).status,{timeout:60000}).not.toBe('PENDING');
      const row=await load();
      expect(row.status,JSON.stringify(row.progress)).toBe('COMPLETED');
      expect(row.candidate?.phases?.length).toBeGreaterThan(0);
      expect(calls).toContain('COHERENCE_REVIEW');expect(promptEvidence.length).toBeGreaterThan(0);
      expect(promptEvidence.every(evidence=>evidence.savedChars>0&&evidence.sourceOccurrences===1&&evidence.contentMarkerPresent)).toBe(true);
      expect(row.checkpoints.authoringPromptDiagnostics?.entries||[]).not.toContainEqual(expect.objectContaining({userPrompt:expect.any(String)}));
      expect((await harness.pool.query('SELECT status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id])).rows[0].status).toBe('DRAFT');
      expect(publicationRequests).toHaveLength(0);
      writeFileSync(testInfo.outputPath('result.json'),JSON.stringify({lot:'P12-06a-02',operationStatus:row.status,draftStatus:'DRAFT',calls,
        reviewerPromptEvidence:promptEvidence,liveProviderCalls:0,publicationRequests:publicationRequests.length},null,2));
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('P12-06a-03: acota el feedback de retry y expone el diagnóstico por pregunta al docente',async({browser},testInfo)=>{
    test.setTimeout(120000);
    const quoteMarker='P12-06a-03-QUOTE-PRIVATE-NO-RESEND '.repeat(160),messageMarker='P12-06a-03-MESSAGE-PRIVATE-NO-RESEND '.repeat(160);
    const actionMarker='P12-06a-03-ACTION-PRIVATE-NO-RESEND '.repeat(160),calls=[],retryEvidence=[],publicationRequests=[];
    let reviewCalls=0,questionCount=0;
    harness.setAuthoringStageHandler(input=>{
      calls.push(input.stage);
      if(input.stage==='QUESTION_ITEM'){questionCount++;return recoveredDesignProvider(input);}
      if(input.stage==='COHERENCE_REVIEW'){
        reviewCalls++;
        const payload=JSON.parse(input.userPrompt);
        if(reviewCalls===2){
          const rejected=payload.citationRules.rejectedReview;
          retryEvidence.push({serializedChars:JSON.stringify(rejected).length,reasonCodes:rejected.issues[0].reasonCodes,
            quoteCharacters:rejected.issues[0].quoteCharacters,messageCharacters:rejected.issues[0].messageCharacters,
            actionCharacters:rejected.issues[0].suggestedActionCharacters,evidenceRefCount:rejected.issues[0].evidenceRefCount,
            omittedEvidenceRefCount:rejected.issues[0].omittedEvidenceRefCount,retryErrorChars:payload.previousReviewError.length,
            promptHasPrivateMarkers:/P12-06a-03-(?:QUOTE|MESSAGE|ACTION)-PRIVATE-NO-RESEND/.test(input.userPrompt)});
        }
        const source=reviewSources(payload).find(row=>row.field==='scenario')||reviewSources(payload).find(row=>row.field==='question');
        const refs=Array.from({length:48},()=>({source:'WORKSHOP',sourceId:source.sourceId,quote:quoteMarker}));
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',sourceId:source.sourceId,
          quote:quoteMarker,message:messageMarker,suggestedAction:actionMarker,evidenceRefs:refs}]}};
      }
      return recoveredDesignProvider(input);
    });
    const {op,draft}=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publicationRequests.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring',resumeUrl=`${base}/drafts/${draft.id}/generation/${op.id}/resume`;
    const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.evaluate(async id=>window.App.openAuthoringDraft(id),draft.id);
      await expect(page.getByTestId('authoring-design-editor')).toBeVisible();await page.getByTestId('edit-saved-design').click();
      await page.locator('[name="designName0"]').fill('Diseño conservado para retry compacto');
      await page.locator('[name="designReason"]').fill('Fixture E2E P12-06a-03: validar diagnóstico sintético sin proveedor real.');
      const savedResponse=page.waitForResponse(response=>response.url()===resumeUrl&&response.request().method()==='POST');
      await page.getByRole('button',{name:'Guardar diseño sin IA',exact:true}).click();expect((await savedResponse).status()).toBe(200);
      await expect(page.getByTestId('continue-saved-design')).toBeEnabled();await page.getByTestId('confirm-design-dependency').check();
      await page.getByTestId('continue-saved-design').click();
      await expect.poll(async()=>(await load()).checkpoints.designEdit?.continued,{timeout:60000}).toBe(true);
      await expect.poll(async()=>(await load()).status,{timeout:60000}).not.toBe('PENDING');
      const row=await load();
      expect(row.status,JSON.stringify(row.progress)).toBe('FAILED');expect(row.progress.errorCode).toBe('AUTHORING_REVIEW_INCONSISTENT');
      expect(reviewCalls).toBe(2);expect(questionCount).toBe(1);expect(calls.filter(stage=>stage==='QUESTION_ITEM')).toHaveLength(1);
      expect(retryEvidence).toHaveLength(1);expect(retryEvidence[0].serializedChars).toBeLessThan(1800);
      expect(retryEvidence[0].reasonCodes).toContain('quote-not-in-source');expect(retryEvidence[0].quoteCharacters).toBe(quoteMarker.length);
      expect(retryEvidence[0].messageCharacters).toBe(messageMarker.length);expect(retryEvidence[0].actionCharacters).toBe(actionMarker.length);
      expect(retryEvidence[0].evidenceRefCount).toBe(48);expect(retryEvidence[0].omittedEvidenceRefCount).toBeGreaterThan(0);
      expect(retryEvidence[0].retryErrorChars).toBeLessThan(800);expect(retryEvidence[0].promptHasPrivateMarkers).toBe(false);
      const metrics=row.checkpoints.authoringPromptDiagnostics.entries.filter(entry=>entry.stage==='COHERENCE_REVIEW');
      expect(metrics).toHaveLength(2);expect(metrics.every(entry=>entry.unitGroup==='ITEM:P1:Q1'&&entry.inputLimitBasis==='LOCAL_CONFIGURED_LIMIT'
        &&entry.inputTokenLimit===100000&&entry.inputLimitMultiplier===undefined&&entry.providerContextLimitKnown===false)).toBe(true);
      expect(metrics[0].unit).not.toBe(metrics[1].unit);
      expect(metrics[0].userPromptSections.some(field=>field.name==='citationRules.rejectedReview')).toBe(false);
      expect(metrics[1].userPromptSections.some(field=>field.name==='citationRules.rejectedReview')).toBe(true);
      expect(JSON.stringify(row.checkpoints.authoringPromptDiagnostics)).not.toMatch(/P12-06a-03-(?:QUOTE|MESSAGE|ACTION)-PRIVATE-NO-RESEND/);
      expect(row.candidate).toBeFalsy();expect((await harness.pool.query('SELECT status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draft.id])).rows[0].status).toBe('DRAFT');
      expect(publicationRequests).toHaveLength(0);
      const publicResponse=await ctx.request.get(base+'/operations/'+op.id);expect(publicResponse.status()).toBe(200);
      const publicDiagnostics=(await publicResponse.json()).operation.progress.promptDiagnostics;
      const publicReviews=publicDiagnostics.recent.filter(entry=>entry.stage==='COHERENCE_REVIEW');
      expect(publicReviews).toHaveLength(2);
      expect(publicReviews.every(entry=>entry.unitGroup==='ITEM:P1:Q1')).toBe(true);
      expect(publicReviews[0].userPromptSections.some(field=>field.name==='citationRules.rejectedReview')).toBe(false);
      expect(publicReviews[1].userPromptSections.some(field=>field.name==='citationRules.rejectedReview')).toBe(true);
      await expect(page.getByTestId('authoring-generation-diagnostic')).toBeVisible({timeout:15000});
      await expect(page.getByTestId('authoring-prompt-diagnostics')).toContainText('citationRules.rejectedReview');
      await expect(page.getByTestId('authoring-prompt-diagnostics')).toContainText('grupo ITEM:P1:Q1');
      await expect(page.getByTestId('authoring-prompt-diagnostics')).toContainText('estimaciones locales');
      await page.getByTestId('authoring-technical-details').locator('summary').first().click();
      await page.getByTestId('authoring-prompt-diagnostics').locator('summary').click();
      expect(await page.locator('[data-testid="authoring-prompt-diagnostics"]').innerText()).not.toMatch(/P12-06a-03-(?:QUOTE|MESSAGE|ACTION)-PRIVATE-NO-RESEND/);
      writeFileSync(testInfo.outputPath('result.json'),JSON.stringify({lot:'P12-06a-03',operationStatus:row.status,errorCode:row.progress.errorCode,
        questionCount,reviewCalls,retryEvidence,reviewMetrics:metrics.map(entry=>({unit:entry.unit,unitGroup:entry.unitGroup,estimatedInputTokens:entry.estimatedInputTokens,
          inputTokenLimit:entry.inputTokenLimit,inputLimitBasis:entry.inputLimitBasis,inputLimitMultiplier:entry.inputLimitMultiplier,
          sections:entry.userPromptSections})),publicationRequests:publicationRequests.length,liveProviderCalls:0},null,2));
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('P12-05b-04: adopta diseño validado desde historial como estructura editable sin IA ni publicación',async({browser},testInfo)=>{
    test.setTimeout(120000);const callsBefore=harness.aiRequestCount,publications=[];
    const prepareValidatedDesign=async()=>{
      const fixture=await seedMissingRubricDesign(harness.pool,{tenantId,teacherId,subjectId,competencyId});
      const row=(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,fixture.op.id])).rows[0];
      const checkpoints=structuredClone(row.checkpoints),designCheckpoint=checkpoints.designRecovery;
      checkpoints.designRecovery=sealReviewUnitCheckpoint({...designCheckpoint,state:'VALIDATED'});
      const budget=structuredClone(checkpoints.executionBudget.budget);
      const usedTokens=budget.entries.reduce((sum,entry)=>sum+(entry.state==='SETTLED'?Number(entry.usage?.inputTokens||0)+Number(entry.usage?.outputTokens||0):Number(entry.tokens||0)),0);
      const usedCost=budget.entries.reduce((sum,entry)=>sum+(entry.state==='SETTLED'?Number(entry.usage?.estimatedCostUsd||0):Number(entry.costUsd||0)),0);
      expect(budget.entries.every(entry=>entry.state==='SETTLED')).toBe(true);
      budget.limits={...budget.limits,calls:budget.entries.length,tokens:usedTokens,costUsd:usedCost};
      checkpoints.executionBudget=sealReviewUnitCheckpoint({...checkpoints.executionBudget,budget});
      const progress={...row.progress,errorCode:'AUTHORING_OPERATION_BUDGET_EXHAUSTED',reconciliationRequired:false,
        actionAvailability:{publish:false}};
      await harness.pool.query('UPDATE authoring_operations SET scope=$3,stage=$4,progress=$5::jsonb,checkpoints=$6::jsonb WHERE tenant_id=$1 AND id=$2',
        [tenantId,fixture.op.id,'FULL','QUESTION_ITEM',JSON.stringify(progress),JSON.stringify(checkpoints)]);
      return {...fixture,checkpoints,budget};
    };
    const first=await prepareValidatedDesign(),second=await prepareValidatedDesign(),third=await prepareValidatedDesign();
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publications.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    const draftUrl=id=>base+'/drafts/'+id;
    const editDraft=async(fixture,configPatch)=>{
      const get=await ctx.request.get(draftUrl(fixture.draft.id));expect(get.status()).toBe(200);const current=(await get.json()).draft;
      const update=await ctx.request.put(draftUrl(fixture.draft.id),{data:{expectedRevision:current.revision,title:current.title,subjectId:current.subjectId,
        config:{...current.config,...configPatch},publication:current.publication}});
      expect(update.status(),await update.text()).toBe(200);return (await update.json()).draft;
    };
    try{
      const current=await editDraft(first,{teacherRecoveryNote:'Se conserva una edición posterior al checkpoint.'});
      expect(current.revision).toBe(Number(first.draft.revision)+1);
      const operationUrl=base+'/drafts/'+first.draft.id+'/generation/'+first.op.id+'/incorporate-recovered-design';
      const sourceHash=first.checkpoints.designRecovery.sourceHash;
      const stale=await ctx.request.post(operationUrl,{data:{expectedRevision:Number(first.draft.revision),artifactHash:sourceHash,
        requestId:randomUUID(),reason:'Revisión obsoleta: no debe modificar el borrador.'}});
      expect(stale.status()).toBe(409);expect((await (await ctx.request.get(draftUrl(first.draft.id))).json()).draft.revision).toBe(current.revision);

      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.evaluate(async id=>window.App.openAuthoringDraft(id),first.draft.id);
      await page.getByTestId('authoring-generation-history-button').click();await expect(page.getByTestId('authoring-generation-history')).toBeVisible();
      await page.locator(`[data-act="crInspectGenerationHistoryOperation"][data-operation-id="${first.op.id}"]`).click();
      await page.getByTestId('authoring-recoverable-inventory').locator('summary').first().click();
      const designRow=page.getByTestId('authoring-recoverable-artifact').filter({hasText:'RECOVERY_CHECKPOINT'}).filter({hasText:'VALIDATED'}).first();
      await designRow.locator('summary').click();
      await expect(page.getByTestId('incorporate-recovered-design')).toBeVisible();
      const stagesBefore=harness.aiRequestCount;
      await page.getByTestId('incorporate-recovered-design').click();await expect(page.getByTestId('design-adoption-warning')).toBeVisible();
      await expect(page.getByTestId('design-adoption-revisions')).toContainText(`revisión ${Number(first.op.baseRevision)}`);
      await expect(page.getByTestId('design-adoption-revisions')).toContainText(`revisión actual ${current.revision}`);
      await page.locator('[name="recoveredDesignReason"]').fill('Incorporo la estructura validada para completar y revisar manualmente las preguntas; no la doy por aprobada.');
      const adoptedResponse=page.waitForResponse(request=>request.url()===operationUrl&&request.request().method()==='POST');
      await page.getByRole('dialog',{name:'Incorporar diseño recuperado'}).getByRole('button',{name:'Incorporar estructura editable',exact:true}).click();
      const adopted=await adoptedResponse,body=await adopted.json();expect(adopted.status(),JSON.stringify(body)).toBe(200);
      expect(body.adoption.validity).toBe('NOT_VALIDATED');expect(body.adoption.publication).toBe('NOT_AUTHORIZED');
      expect(body.draft.revision).toBe(current.revision+1);expect(body.draft.status).toBe('DRAFT');
      expect(body.draft.config.teacherRecoveryNote).toBe('Se conserva una edición posterior al checkpoint.');
      expect(body.draft.config.rubricCriteria).toHaveLength(first.checkpoints.designRecovery.value.rubricPlan.length);
      expect(body.draft.config.phases).toHaveLength(first.checkpoints.designRecovery.value.phasePlan.length);
      for(const phase of body.draft.config.phases)for(const item of phase.items){
        expect(item.activityPlan).toBeTruthy();expect(item.question||'').toBe('');expect(item.expectedSolution||'').toBe('');expect(item.assessmentSpec).toBeUndefined();
      }
      expect(body.draft.pedagogicalReviewState).not.toBe('CURRENT');
      const repeated=await ctx.request.post(operationUrl,{data:adopted.request().postDataJSON()});expect(repeated.status()).toBe(200);
      expect((await repeated.json()).alreadyIncorporated).toBe(true);
      const reloadedResponse=await ctx.request.get(draftUrl(first.draft.id)),reloaded=(await reloadedResponse.json()).draft;
      expect(reloaded.revision).toBe(body.draft.revision);expect(reloaded.config.phases[0].items[0].question).toBeUndefined();
      const opRow=(await harness.pool.query('SELECT progress,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,first.op.id])).rows[0];
      expect(opRow.checkpoints.designArtifactAdoptionHistory).toHaveLength(1);expect(opRow.progress.actionAvailability.publish).toBe(false);
      expect(harness.aiRequestCount).toBe(stagesBefore);expect(harness.aiRequestCount).toBe(callsBefore);expect(publications).toHaveLength(0);

      const conflicted=await editDraft(second,{objective:'Objetivo agregado por el docente después de iniciar la generación.'});
      const conflictUrl=base+'/drafts/'+second.draft.id+'/generation/'+second.op.id+'/incorporate-recovered-design';
      const collision=await ctx.request.post(conflictUrl,{data:{expectedRevision:conflicted.revision,artifactHash:second.checkpoints.designRecovery.sourceHash,
        requestId:randomUUID(),reason:'Prueba de conflicto de campo en el mismo destino.'}});
      expect(collision.status()).toBe(409);const collisionBody=await collision.json();expect(collisionBody.code).toBe('AUTHORING_RECOVERY_FIELD_CONFLICT');
      const unchangedResponse=await ctx.request.get(draftUrl(second.draft.id)),unchanged=(await unchangedResponse.json()).draft;
      expect(unchanged.revision).toBe(conflicted.revision);expect(unchanged.config.objective).toBe('Objetivo agregado por el docente después de iniciar la generación.');
      const secondRow=(await harness.pool.query('SELECT progress,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,second.op.id])).rows[0];
      expect(secondRow.checkpoints.designArtifactAdoption).toBeUndefined();expect(secondRow.progress.actionAvailability.publish).toBe(false);
      const thirdRow=(await harness.pool.query('SELECT checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,third.op.id])).rows[0];
      const unresolved=structuredClone(thirdRow.checkpoints),unresolvedBudget=structuredClone(unresolved.executionBudget.budget);
      if(unresolvedBudget.entries.length)unresolvedBudget.entries[0]={...unresolvedBudget.entries[0],state:'RESERVED'};
      else unresolvedBudget.entries.push({key:'fixture-unsettled',group:'DESIGN',kind:'INITIAL',state:'RESERVED',tokens:1,costUsd:0});
      unresolved.executionBudget=sealReviewUnitCheckpoint({...unresolved.executionBudget,budget:unresolvedBudget});
      await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',
        [tenantId,third.op.id,JSON.stringify(unresolved)]);
      const unresolvedUrl=base+'/drafts/'+third.draft.id+'/generation/'+third.op.id+'/incorporate-recovered-design';
      const unresolvedResponse=await ctx.request.post(unresolvedUrl,{data:{expectedRevision:third.draft.revision,
        artifactHash:unresolved.designRecovery.sourceHash,requestId:randomUUID(),reason:'No adoptar hasta conciliar el consumo.'}});
      expect(unresolvedResponse.status()).toBe(409);expect((await unresolvedResponse.json()).code).toBe('AUTHORING_RECOVERY_RECONCILIATION_REQUIRED');
      writeFileSync(testInfo.outputPath('design-adoption-result.json'),JSON.stringify({operation:first.op.id,sourceRevision:first.op.baseRevision,
        appliedRevision:body.draft.revision,staleRevisionRejected:stale.status()===409,unrelatedEditPreserved:body.draft.config.teacherRecoveryNote,
        designState:first.checkpoints.designRecovery.state,validity:body.adoption.validity,publication:body.adoption.publication,
        callsBefore:callsBefore,callsAfter:harness.aiRequestCount,zeroBudget:{calls:first.budget.entries.length,limit:first.budget.limits.calls,
          tokens:first.budget.entries.reduce((sum,entry)=>sum+Number(entry.usage?.inputTokens||0)+Number(entry.usage?.outputTokens||0),0),tokenLimit:first.budget.limits.tokens},
        sameDestinationConflict:collisionBody.code,unsettledConsumptionRejected:unresolvedResponse.status()===409,publications},null,2));
    }finally{await ctx.close();}
  });

  test('P12-05b-05: recupera selección de preguntas con recibos individuales y excluye placeholders',async({browser},testInfo)=>{
    test.setTimeout(150000);const calls=[],publications=[],repairPrompts=[],aiCallsBefore=harness.aiRequestCount;let activeActivityId='',draftId=null,operationId=null;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      calls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0],base=phase.activities[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        const progression=[
          {purpose:'Identificar la operación inversa necesaria para despejar una incógnita.',cognitiveOperation:'Identificar una operación inversa.',
            product:'Indica qué operación permite despejar x en x + 2 = 5.',learning:'Relacionar suma y resta como operaciones inversas.'},
          {purpose:'Resolver una ecuación lineal de dos pasos mostrando el despeje.',cognitiveOperation:'Resolver una ecuación lineal de dos pasos.',
            product:'Resuelve 2x + 3 = 11 y muestra los pasos.',learning:'Aplicar operaciones inversas en secuencia.'},
          {purpose:'Comprobar una solución sustituyéndola en la igualdad original.',cognitiveOperation:'Verificar una solución por sustitución.',
            product:'Comprueba si x = 4 satisface 2x + 3 = 11.',learning:'Validar una solución mediante sustitución.'}
        ];
        response.design.phasePlan=[{...phase,itemCount:3,activities:progression.map((step,index)=>({...structuredClone(base),activityId:`act_recovery_${index+1}`,
          purpose:step.purpose,cognitiveOperation:step.cognitiveOperation,caseFactIds:[],responseDemand:{...base.responseDemand,product:step.product},
          evidenceUnits:[{id:`ev_recovery_${index+1}`,description:step.product}],prerequisiteActivityIds:[],
          preparation:{assumedKnowledge:['Operaciones algebraicas'],newLearning:step.learning,
            support:'Regla general y ejemplo análogo distinto.',rationale:'Prepara el aprendizaje sin revelar el producto solicitado.',contextActivityIds:[]},
          componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:2,resource:{required:false,type:'ANY',role:'GENERAL_RULE'}}}))}];
        return response;
      }
      if(stage==='DESIGN_REVIEW')return {review:{status:'PASS',issues:[]}};
      if(stage==='PEDAGOGICAL_REPAIR'){repairPrompts.push(JSON.parse(userPrompt));return undefined;}
      if(stage==='QUESTION_ITEM'){
        activeActivityId=String(defaultResponse.item?.activityId||'');
        const number=Number(activeActivityId.match(/_(\d+)$/)?.[1]||0),response=structuredClone(defaultResponse);
        response.item={...response.item,question:`Pregunta recuperable ${number}: resuelve el ejercicio y comprueba el resultado.`,
          scenario:`Ejercicio ${number}: usa las operaciones algebraicas indicadas.`,expectedSolution:`Procedimiento y resultado verificados para ${number}.`,
          hints:[`¿Qué operación aplicarías primero en el ejercicio ${number}?`,`¿Cómo puedes comprobar el resultado del ejercicio ${number}?`]};
        return response;
      }
      if(stage==='COHERENCE_REVIEW'&&activeActivityId==='act_recovery_2'){
        const input=JSON.parse(userPrompt),source=reviewSources(input).find(row=>row.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
          preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},sourceId:source.sourceId,
          quote:'Cita inexistente para activar el informe inválido de la pregunta 2.',
          evidenceRefs:[{source:'WORKSHOP',sourceId:source.sourceId,quote:input.content.phases[0].items[0].question}],
          message:'El informe cita texto ajeno al contenido vigente.',suggestedAction:'Revisa la pregunta y su preparación.'}]}};
      }
      if(stage==='COHERENCE_REVIEW')return {review:{status:'PASS',issues:[]}};
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publications.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Crea tres preguntas independientes para validar la recuperación parcial de una fase.');
      const pending=page.waitForResponse(response=>response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.getByTestId('ai-prep-generate').click();const generated=await pending,body=await generated.json();expect([200,202]).toContain(generated.status());
      const op=body.operation;operationId=op.id;draftId=op.draftId;
      const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:60000}).toBe('FAILED');let row=await load();
      expect(row.progress.errorCode,JSON.stringify({progress:row.progress,calls,repairPrompts,checkpointKeys:Object.keys(row.checkpoints||{})})).toBe('AUTHORING_REVIEW_INCONSISTENT');
      expect(calls.filter(stage=>stage==='QUESTION_ITEM')).toHaveLength(2);
      const phaseCheckpoint=row.checkpoints.manualPhaseArtifact,phase=phaseCheckpoint.artifact,targets=phase.itemTargets;
      expect(targets).toHaveLength(3);expect(phase.reportArtifactHash).toBe(row.checkpoints.manualReviewArtifact.artifactHash);
      expect(Object.keys(row.checkpoints).some(key=>key.startsWith('reviewUnit_'))).toBe(true);
      const allSettled=row.checkpoints.executionBudget.budget.entries.every(entry=>entry.state==='SETTLED');expect(allSettled).toBe(true);
      const usedTokens=row.checkpoints.executionBudget.budget.entries.reduce((sum,entry)=>sum+Number(entry.usage?.inputTokens||0)+Number(entry.usage?.outputTokens||0),0);
      const usedCost=row.checkpoints.executionBudget.budget.entries.reduce((sum,entry)=>sum+Number(entry.usage?.estimatedCostUsd||0),0);
      const zeroBudget=structuredClone(row.checkpoints.executionBudget.budget);
      zeroBudget.limits={...zeroBudget.limits,calls:zeroBudget.entries.length,tokens:usedTokens,costUsd:usedCost};
      row.checkpoints.executionBudget=sealReviewUnitCheckpoint({...row.checkpoints.executionBudget,budget:zeroBudget});
      await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,operationId,JSON.stringify(row.checkpoints)]);
      const operationUrl=base+'/drafts/'+draftId+'/generation/'+operationId+'/incorporate-recovered-phase-questions';
      const draftUrl=base+'/drafts/'+draftId,sourceRevision=Number(row.base_revision),artifactHash=phaseCheckpoint.artifactHash;
      const currentDraftResponse=await ctx.request.get(draftUrl);expect(currentDraftResponse.status()).toBe(200);
      const currentDraft=(await currentDraftResponse.json()).draft;
      const editedResponse=await ctx.request.put(draftUrl,{data:{expectedRevision:currentDraft.revision,title:currentDraft.title,subjectId:currentDraft.subjectId,
        config:{...currentDraft.config,teacherRecoveryNote:'Nota docente añadida después del checkpoint; debe conservarse.'},publication:currentDraft.publication}});
      expect(editedResponse.status(),await editedResponse.text()).toBe(200);let currentRevision=Number((await editedResponse.json()).draft.revision);
      const targetBindings=targets.map((target,index)=>{const phaseItem=phase.phase.items[index],planActivity=phase.phasePlan.activities[index];return {target,
        phaseItemId:phaseItem?.id,phaseItemActivityId:phaseItem?.activityId||phaseItem?.activityPlan?.activityId,planActivityId:planActivity?.activityId,
        valid:(target.phaseIndex===undefined||Number(target.phaseIndex)===Number(phaseCheckpoint.artifact.phaseIndex))&&Number(target.itemIndex)===index&&String(target.itemId)===String(phaseItem?.id)&&
          String(target.activityId)===String(phaseItem?.activityId||phaseItem?.activityPlan?.activityId)&&String(target.activityId)===String(planActivity?.activityId)}});
      expect(targetBindings.every(binding=>binding.valid),JSON.stringify(targetBindings)).toBe(true);
      const postAdoption=(itemIds,overrides={})=>ctx.request.post(operationUrl,{data:{expectedRevision:currentRevision,artifactHash,requestId:randomUUID(),reason:'Reviso la evidencia individual y recupero estas preguntas para continuar la edición.',itemIds,...overrides}});
      const unavailable=await postAdoption([targets[0].itemId,targets[2].itemId]);expect(unavailable.status()).toBe(409);
      expect((await unavailable.json()).code).toBe('AUTHORING_RECOVERY_PHASE_ITEM_UNAVAILABLE');
      const unchangedAfterMixedSelection=(await (await ctx.request.get(draftUrl)).json()).draft;
      expect(unchangedAfterMixedSelection.revision).toBe(currentRevision);
      const tampered=structuredClone(row.checkpoints),unitKey=Object.keys(tampered).find(key=>key.startsWith('reviewUnit_')&&tampered[key]?.itemId===targets[0].itemId);
      expect(unitKey).toBeTruthy();tampered[unitKey]={...tampered[unitKey],contentHash:'0'.repeat(64)};
      await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,operationId,JSON.stringify(tampered)]);
      const alteredReceipt=await postAdoption([targets[0].itemId]);expect(alteredReceipt.status()).toBe(409);
      expect((await alteredReceipt.json()).code).toBe('AUTHORING_RECOVERY_PHASE_ITEM_UNAVAILABLE');
      await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,operationId,JSON.stringify(row.checkpoints)]);
      const stale=await postAdoption([targets[0].itemId],{expectedRevision:currentRevision+1});expect(stale.status()).toBe(409);
      expect((await stale.json()).code).toBe('DRAFT_REVISION_CONFLICT');
      const unresolved=structuredClone(row.checkpoints),unsettledBudget=structuredClone(zeroBudget);
      if(unsettledBudget.entries.length)unsettledBudget.entries[0]={...unsettledBudget.entries[0],state:'RESERVED'};
      else unsettledBudget.entries.push({key:'fixture-unsettled',group:'QUESTION',kind:'INITIAL',state:'RESERVED',tokens:1,costUsd:0});
      unresolved.executionBudget=sealReviewUnitCheckpoint({...unresolved.executionBudget,budget:unsettledBudget});
      await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,operationId,JSON.stringify(unresolved)]);
      const reconciliation=await postAdoption([targets[0].itemId]);expect(reconciliation.status()).toBe(409);
      expect((await reconciliation.json()).code).toBe('AUTHORING_RECOVERY_RECONCILIATION_REQUIRED');
      await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',[tenantId,operationId,JSON.stringify(row.checkpoints)]);

      const unauthorized=await browser.newContext();await unauthorized.addCookies([studentCookie]);
      try{expect((await unauthorized.request.post(operationUrl,{data:{expectedRevision:currentRevision,artifactHash,requestId:randomUUID(),
        reason:'La adopción corresponde solo al docente.',itemIds:[targets[0].itemId]}})).status()).toBe(403)}finally{await unauthorized.close()}
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');
      await page.evaluate(async id=>window.App.openAuthoringDraft(id),draftId);
      await page.getByTestId('authoring-generation-history-button').click();await expect(page.getByTestId('authoring-generation-history')).toBeVisible();
      await page.locator(`[data-act="crInspectGenerationHistoryOperation"][data-operation-id="${operationId}"]`).click();
      await expect(page.getByTestId('authoring-history-read-only')).toBeVisible();await expect(page.getByTestId('authoring-manual-review')).toBeVisible();
      const diagnostic=await page.evaluate(()=>window.App.S().creator.generationDiagnostic);
      expect(diagnostic.historyReadOnly).toBe(true);expect(diagnostic.sourceRevision).toBe(sourceRevision);expect(diagnostic.currentRevision).toBe(currentRevision);
      expect(diagnostic.actionAvailability.incorporateRecoveredPhaseQuestions).toBe(true);
      const recoverable=diagnostic.manualPhaseArtifact.recoverableQuestions;
      expect(recoverable).toHaveLength(2);expect(recoverable.map(question=>question.itemId)).toEqual(targets.slice(0,2).map(target=>target.itemId));
      expect(recoverable.map(question=>question.sourceKind)).toContain('SIGNED_REVIEW_UNIT');
      expect(recoverable.map(question=>question.itemId)).not.toContain(targets[2].itemId);
      const stageCountBeforeAdoption=[...calls],aiCountBeforeAdoption=harness.aiRequestCount;
      await page.getByTestId('incorporate-recovered-phase-questions').click();
      const dialog=page.getByRole('dialog',{name:'Elegir preguntas recuperadas'});await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('phase-adoption-revisions')).toContainText(`revisión ${sourceRevision}`);
      await expect(dialog.getByTestId('phase-adoption-revisions')).toContainText(`revisión actual ${currentRevision}`);
      const checkboxes=dialog.getByTestId('recoverable-phase-item');await expect(checkboxes).toHaveCount(2);
      await checkboxes.first().check();await checkboxes.nth(1).check();
      await dialog.locator('[name="recoveredPhaseAdoptionReason"]').fill('Incorporo solo las dos preguntas con evidencia firmada para revisarlas y continuar editando.');
      const adoptedResponse=page.waitForResponse(request=>request.url()===operationUrl&&request.request().method()==='POST');
      await dialog.getByRole('button',{name:'Incorporar preguntas seleccionadas',exact:true}).click();
      const adopted=await adoptedResponse,adoptionRequest=adopted.request().postDataJSON(),adoptedBody=await adopted.json();
      expect(adopted.status(),JSON.stringify(adoptedBody)).toBe(200);expect(adoptedBody.adoption.validity).toBe('NOT_VALIDATED');
      expect(adoptedBody.adoption.publication).toBe('NOT_AUTHORIZED');expect(adoptedBody.draft.status).toBe('DRAFT');
      expect(adoptedBody.draft.revision).toBe(currentRevision+1);
      expect(adoptedBody.draft.config.teacherRecoveryNote).toBe('Nota docente añadida después del checkpoint; debe conservarse.');
      const adoptedItems=adoptedBody.draft.config.phases[phase.phaseIndex].items;
      expect(adoptedItems).toHaveLength(3);expect(adoptedItems[0].question).toBe('Pregunta recuperable 1: resuelve el ejercicio y comprueba el resultado.');
      expect(adoptedItems[1].question).toBe('Pregunta recuperable 2: resuelve el ejercicio y comprueba el resultado.');
      expect(adoptedItems[2].question||'').toBe('');expect(adoptedItems[2].expectedSolution||'').toBe('');
      expect(adoptedBody.draft.pedagogicalReviewState).not.toBe('CURRENT');
      const replay=await ctx.request.post(operationUrl,{data:adoptionRequest});expect(replay.status()).toBe(200);
      expect((await replay.json()).alreadyIncorporated).toBe(true);
      const reloaded=await ctx.request.get(draftUrl);expect(reloaded.status()).toBe(200);
      const persisted=(await reloaded.json()).draft;expect(persisted.revision).toBe(adoptedBody.draft.revision);
      expect(persisted.config.phases[phase.phaseIndex].items.map(item=>item.question||'')).toEqual([
        'Pregunta recuperable 1: resuelve el ejercicio y comprueba el resultado.',
        'Pregunta recuperable 2: resuelve el ejercicio y comprueba el resultado.','']);
      row=await load();expect(row.status).toBe('FAILED');expect(row.candidate).toBeNull();expect(row.checkpoints.manualPhaseAdoptionHistory).toHaveLength(1);
      expect(row.progress.actionAvailability.publish).toBe(false);expect(calls).toEqual(stageCountBeforeAdoption);
      expect(harness.aiRequestCount).toBe(aiCountBeforeAdoption);expect(aiCountBeforeAdoption).toBe(aiCallsBefore+calls.length);
      expect(publications).toHaveLength(0);
      writeFileSync(testInfo.outputPath('selective-phase-question-adoption-result.json'),JSON.stringify({operationId,draftId,status:row.status,
        errorCode:row.progress.errorCode,phaseArtifactHash:artifactHash,reportArtifactHash:phase.reportArtifactHash,
        targets:targets.map(target=>({itemId:target.itemId,activityId:target.activityId})),recoverable:recoverable.map(({itemId,sourceKind,reviewState,assessmentDisposition})=>({itemId,sourceKind,reviewState,assessmentDisposition})),
        adopted:row.checkpoints.manualPhaseAdoption.target.items,validity:row.checkpoints.manualPhaseAdoption.validity,publication:row.checkpoints.manualPhaseAdoption.publication,
        revisions:{source:sourceRevision,atAdoption:currentRevision,applied:adoptedBody.draft.revision},
        unrelatedEditPreserved:adoptedBody.draft.config.teacherRecoveryNote,
        budget:{calls:zeroBudget.entries.length,callLimit:zeroBudget.limits.calls,tokens:usedTokens,tokenLimit:zeroBudget.limits.tokens},
        rejected:{mixedValidAndUnstartedSelection:unavailable.status(),tamperedReviewReceipt:alteredReceipt.status(),staleRevision:stale.status(),
          unsettledBudget:reconciliation.status(),unauthorizedRole:403},
        providerMode:'SIMULATED_E2E_HARNESS',harnessCallsDuringGeneration:aiCountBeforeAdoption-aiCallsBefore,
        harnessCallsAtAdoption:aiCountBeforeAdoption,harnessCallsAfterAdoption:harness.aiRequestCount-aiCountBeforeAdoption,liveProviderCalls:0,
        stages:calls,publicationRequests:publications,persistedAfterReload:true},null,2));
    }finally{
      harness.setAuthoringStageHandler(null);
      if(operationId&&harness.pool){
        await harness.pool.query(`DELETE FROM outbox_events WHERE tenant_id=$1 AND payload->>'operationId'=$2`,[tenantId,operationId]).catch(()=>{});
        await harness.pool.query('DELETE FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId]).catch(()=>{});
        await harness.pool.query('DELETE FROM workshop_generation_operations WHERE tenant_id=$1 AND draft_id=$2',[tenantId,draftId]).catch(()=>{});
        await harness.pool.query('DELETE FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId]).catch(()=>{});
      }
      await ctx.close();
    }
  });

  test('P12-02: informe inválido expone la pregunta exacta y registra decisión sin inventar veredicto',async({browser},testInfo)=>{
    test.setTimeout(90000);let reviews=0,questions=0;const calls=[],publications=[];
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      calls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[]}]}];return response;
      }
      if(stage==='QUESTION_ITEM'){questions++;return defaultResponse;}
      if(stage==='DESIGN_REVIEW'){
        reviews++;return {review:{status:'PASS',issues:[]}};
      }
      if(stage==='COHERENCE_REVIEW'){
        reviews++;const input=JSON.parse(userPrompt),questionSource=reviewSources(input).find(source=>source.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
          preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},sourceId:questionSource.sourceId,
          quote:'Cita antigua: esta orientación no existe en el contenido actual.',
          evidenceRefs:[{source:'WORKSHOP',sourceId:questionSource.sourceId,quote:input.content.phases[0].items[0].question}],
          message:'El reporte atribuye a la pregunta una exposición que debe comprobarse.',suggestedAction:'Inspecciona el contenido vigente.'}]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',r=>{if(/\/publish(?:\/|$)/.test(r.url()))publications.push(r.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Diseña una actividad de ciencias básicas para revisar la preparación del taller.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const response=await pending,body=await response.json();expect([200,202],JSON.stringify(body)).toContain(response.status());const op=body.operation;
      const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:50000}).toBe('FAILED');
      let row=await load();expect(row.progress.errorCode).toBe('AUTHORING_REVIEW_INCONSISTENT');expect(reviews).toBeGreaterThan(0);expect(questions).toBe(1);
      await expect(page.getByTestId('authoring-manual-review')).toBeVisible();
      const projected=(await page.evaluate(()=>window.App.S().creator.generationDiagnostic));
      expect(projected.authoringState).toBe('REQUIRES_TEACHER_DECISION');expect(projected.contentValidity).toBe('NOT_ASSESSED');
      expect(projected.reviewValidity).toBe('INVALID_REPORT');expect(projected.actionAvailability.publish).toBe(false);
      const artifact=projected.manualReviewArtifact;expect(artifact.kind).toBe('QUESTION');expect(artifact.artifact.question).toBeTruthy();
      await expect(page.getByTestId('authoring-manual-review')).toContainText(artifact.artifact.question);
      const request={expectedRevision:Number(row.base_revision),recovery:{action:'RECORD_MANUAL_REVIEW',artifactHash:artifact.artifactHash,decision:'CONTINUE_DRAFT',reason:'Revisé la pregunta guardada y decido conservarla para continuar la edición del borrador.'}};
      const url=base+'/drafts/'+row.draft_id+'/generation/'+row.id+'/resume';
      expect((await ctx.request.post(url,{data:{...request,recovery:{...request.recovery,artifactHash:'0'.repeat(64)}}})).status()).toBe(409);
      const student=await browser.newContext();await student.addCookies([studentCookie]);try{expect((await student.request.post(url,{data:request})).status()).toBe(403)}finally{await student.close()}
      await page.getByTestId('manual-review-decision').selectOption('CONTINUE_DRAFT');
      await page.getByTestId('manual-review-reason').fill(request.recovery.reason);
      await page.getByTestId('record-manual-review').click();await expect(page.getByTestId('manual-review-recorded')).toBeVisible();
      row=await load();expect(row.status).toBe('FAILED');expect(row.candidate).toBeNull();expect(row.checkpoints.manualReviewHistory).toHaveLength(1);
      expect(row.progress.reviewValidity).toBe('INVALID_REPORT');expect(row.progress.contentValidity).toBe('NOT_ASSESSED');
      expect(row.progress.teacherDecision).toBe('CONTINUE_DRAFT');expect(row.progress.authoringState).toBe('TEACHER_DECISION_RECORDED');
      expect(row.checkpoints.humanDecisions||[]).toHaveLength(0);expect(row.checkpoints.manualReview.validity).toBe('INSPECTED_NO_AUTOMATED_VERDICT');
      expect(calls.filter(s=>s==='QUESTION_ITEM')).toHaveLength(1);
      // Invalid reviewer evidence gets one bounded report retry before teacher inspection.
      expect(calls.filter(s=>s==='COHERENCE_REVIEW')).toHaveLength(2);expect(publications).toHaveLength(0);
      expect((await ctx.request.post(url,{data:request})).status()).toBe(200);expect((await load()).checkpoints.manualReviewHistory).toHaveLength(1);
      writeFileSync(testInfo.outputPath('manual-review-result.json'),JSON.stringify({status:row.status,progress:row.progress,review:row.checkpoints.manualReview,stages:calls},null,2));
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('P12-03: edición manual incompleta se guarda, recarga, completa y puede retirarse/restaurarse sin IA',async({browser},testInfo)=>{
    test.setTimeout(150000);let questions=0;const calls=[],publications=[];
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      calls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[]}]}];return response;
      }
      if(stage==='QUESTION_ITEM'){questions++;return defaultResponse;}
      if(stage==='DESIGN_REVIEW')return {review:{status:'PASS',issues:[]}};
      if(stage==='COHERENCE_REVIEW'){
        const input=JSON.parse(userPrompt),questionSource=reviewSources(input).find(source=>source.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
          preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},sourceId:questionSource.sourceId,
          quote:'Cita antigua: esta orientación no existe en el contenido actual.',
          evidenceRefs:[{source:'WORKSHOP',sourceId:questionSource.sourceId,quote:input.content.phases[0].items[0].question}],
          message:'El reporte atribuye a la pregunta una exposición que debe comprobarse.',suggestedAction:'Inspecciona el contenido vigente.'}]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',r=>{if(/\/publish(?:\/|$)/.test(r.url()))publications.push(r.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Diseña una actividad para probar la edición manual del contenido recuperado.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const response=await pending,body=await response.json(),op=body.operation;expect([200,202]).toContain(response.status());
      const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:50000}).toBe('FAILED');
      let row=await load();expect(row.progress.errorCode).toBe('AUTHORING_REVIEW_INCONSISTENT');
      expect(row.progress.reviewValidity).toBe('INVALID_REPORT');expect(row.progress.contentValidity).toBe('NOT_ASSESSED');
      const originalHash=row.checkpoints.manualReviewArtifact.artifactHash;
      const draftBefore=(await harness.pool.query('SELECT version,status,config,title,subject_id,publication FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      const url=base+'/drafts/'+row.draft_id+'/generation/'+row.id+'/resume';
      let lastManualSaveRequest=null;page.on('request',request=>{if(request.url()===url&&request.method()==='POST')lastManualSaveRequest=request.postDataJSON()});
      expect((await ctx.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'SAVE_MANUAL_ARTIFACT',artifactHash:'0'.repeat(64),reason:'Fixture stale',fields:{question:'x'}}}})).status()).toBe(409);
      const student=await browser.newContext();await student.addCookies([studentCookie]);
      try{expect((await student.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'REMOVE_MANUAL_ARTIFACT',artifactHash:originalHash,reason:'No autorizado'}}})).status()).toBe(403)}finally{await student.close()}
      const saveFromEditor=async({question,hints,reason})=>{
        await page.getByTestId('edit-manual-artifact').click();await expect(page.getByTestId('manual-artifact-editor')).toBeVisible();
        await page.locator('[name="manualArtifactQuestion"]').fill(question);
        await page.locator('[name="manualArtifactHints"]').fill(hints);
        await page.locator('[name="manualArtifactReason"]').fill(reason);
        const saved=page.waitForResponse(r=>r.url()===url&&r.request().method()==='POST');
        await page.getByRole('button',{name:'Guardar edición sin IA',exact:true}).click();
        const result=await saved;expect(result.status(),await result.text()).toBe(200);
        await expect(page.getByTestId('authoring-manual-review')).toBeVisible();
        return result.json();
      };
      let saved=await saveFromEditor({question:'',hints:'',reason:'Dejo la consigna y las pistas pendientes para editarlas sin IA.'});
      row=await load();expect(row.status).toBe('FAILED');expect(row.candidate).toBeNull();
      expect(row.progress.reviewValidity).toBe('NOT_VALIDATED');expect(row.progress.contentValidity).toBe('NOT_ASSESSED');
      expect(row.progress.teacherDecision).toBe('PENDING');expect(row.progress.retryReviewAvailable).toBe(false);
      expect(row.checkpoints.manualReviewArtifact.artifact.question).toBe('');expect(row.checkpoints.manualReviewArtifact.artifact.hints).toEqual([]);
      expect(row.checkpoints.manualReviewArtifact.artifact.item.assessmentSpec.supportHints).toEqual([]);
      const recoveredItem=row.checkpoints.manualReviewArtifact.artifact.item;
      expect(recoveredItem.supportPlan).toMatchObject({type:'NONE',reviewed:false});
      expect(recoveredItem.assessmentSpec.supportPlan).toBeUndefined();
      expect(recoveredItem.assessmentSpec.supportPlanMode).toBeUndefined();
      expect(row.checkpoints.manualReviewArtifact.reportArtifactHash).toBe(originalHash);
      expect(row.checkpoints.manualReviewArtifact.artifactHash).not.toBe(originalHash);
      expect(row.checkpoints.manualReviewEditHistory).toHaveLength(1);expect(row.checkpoints.manualReviewEditHistory[0].actorId).toBe(teacherId);
      expect(row.checkpoints.manualReview?.artifactHash).toBeUndefined();expect(row.checkpoints.humanDecisions||[]).toHaveLength(0);
      const duplicateSave=await ctx.request.post(url,{data:structuredClone(lastManualSaveRequest)});expect(duplicateSave.status()).toBe(200);
      expect((await load()).checkpoints.manualReviewEditHistory).toHaveLength(1);

      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(harness.webUrl+'/#/docente/create');
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');
      await page.evaluate(async id=>window.App.openAuthoringDraft(id),op.draftId);
      await expect(page.getByTestId('authoring-manual-review')).toContainText('Pendiente · sin contenido guardado');
      await expect(page.getByTestId('manual-artifact-edit-receipt')).toBeVisible();

      saved=await saveFromEditor({question:'Resuelve la igualdad y explica brevemente cómo compruebas el valor obtenido.',
        hints:'¿Qué operación deshace la suma que aparece?\nComprueba el resultado sustituyéndolo en la igualdad.',
        reason:'Completo la pregunta y recupero dos pistas editables.'});
      row=await load();expect(row.status).toBe('FAILED');expect(row.candidate).toBeNull();
      expect(row.checkpoints.manualReviewArtifact.artifact.question).toContain('explica brevemente');
      expect(row.checkpoints.manualReviewArtifact.artifact.hints).toHaveLength(2);expect(row.checkpoints.manualReviewEditHistory).toHaveLength(2);
      expect(row.checkpoints.manualReviewArtifact.artifact.item.assessmentSpec.supportHints.map(h=>h.text)).toEqual([
        '¿Qué operación deshace la suma que aparece?','Comprueba el resultado sustituyéndolo en la igualdad.']);
      expect(row.checkpoints.manualReviewArtifact.artifact.item.assessmentSpec.supportHints.every(h=>h.status==='DRAFT')).toBe(true);
      expect(row.checkpoints.manualReviewEditHistory[1].beforeHash).toBe(row.checkpoints.manualReviewEditHistory[0].afterHash);
      expect(row.progress.reviewValidity).toBe('NOT_VALIDATED');expect(row.progress.actionAvailability.publish).toBe(false);

      await page.getByTestId('remove-manual-artifact').click();await page.locator('[name="manualArtifactRemoveReason"]').fill('Retiro la pregunta de esta propuesta y la dejo para regenerar después.');
      const removedResponse=page.waitForResponse(r=>r.url()===url&&r.request().method()==='POST');
      await page.getByRole('button',{name:'Retirar y dejar pendiente',exact:true}).click();expect((await removedResponse).status()).toBe(200);
      row=await load();expect(row.checkpoints.manualReviewArtifact.artifact.removedFromActiveDraft).toBe(true);
      expect(row.checkpoints.manualReviewEditHistory).toHaveLength(3);expect(row.progress.authoringState).toBe('QUESTION_REMOVED_PENDING_REGENERATION');
      await expect(page.getByTestId('manual-artifact-removed')).toBeVisible();

      saved=await saveFromEditor({question:'Pregunta restaurada y lista para volver a editar.',hints:'',reason:'Restauro la pregunta guardada como punto de partida.'});
      row=await load();expect(row.checkpoints.manualReviewArtifact.artifact.removedFromActiveDraft).toBe(false);
      expect(row.checkpoints.manualReviewArtifact.artifact.question).toBe('Pregunta restaurada y lista para volver a editar.');
      expect(row.checkpoints.manualReviewEditHistory).toHaveLength(4);expect(row.status).toBe('FAILED');expect(row.candidate).toBeNull();
      expect(row.progress.reviewValidity).toBe('NOT_VALIDATED');expect(row.progress.contentValidity).toBe('NOT_ASSESSED');
      const draftAfter=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draftAfter.version).toBe(row.base_revision);expect(draftAfter.status).toBe(draftBefore.status);expect(draftAfter.config).toEqual(draftBefore.config);
      expect(questions).toBe(1);expect(calls.filter(s=>s==='COHERENCE_REVIEW')).toHaveLength(2);
      expect(calls.filter(s=>s==='QUESTION_ITEM')).toHaveLength(1);expect(publications).toHaveLength(0);
      const currentDiagnostic=await page.evaluate(()=>window.App.S().creator.generationDiagnostic);
      expect(currentDiagnostic.actionAvailability.incorporateRecoveredQuestion).toBe(true);
      const stagesBeforeAdoption=[...calls];
      await expect(page.getByTestId('incorporate-manual-artifact')).toBeVisible();
      const adoptionUrl=base+'/drafts/'+row.draft_id+'/generation/'+row.id+'/incorporate-recovered-question';
      const adoptionStudent=await browser.newContext();await adoptionStudent.addCookies([studentCookie]);
      try{expect((await adoptionStudent.request.post(adoptionUrl,{data:{expectedRevision:Number(row.base_revision),artifactHash:currentDiagnostic.manualReviewArtifact.artifactHash,
        requestId:randomUUID(),reason:'Intento de estudiante.'}})).status()).toBe(403)}finally{await adoptionStudent.close()}
      await page.getByTestId('incorporate-manual-artifact').click();
      await page.getByTestId('manual-artifact-adoption-warning').waitFor();
      await page.locator('[name="manualArtifactAdoptionReason"]').fill('Reviso el informe inválido y decido incorporar esta pregunta para seguir editando el borrador; no la doy por validada.');
      const adoptionResponse=page.waitForResponse(r=>r.url()===adoptionUrl&&r.request().method()==='POST');
      await page.getByRole('button',{name:'Incorporar solo esta pregunta',exact:true}).click();
      const adoptionResult=await adoptionResponse,adoptionRequest=adoptionResult.request().postDataJSON(),adoptedBody=await adoptionResult.json();
      expect(adoptionResult.status(),JSON.stringify(adoptedBody)).toBe(200);expect(adoptedBody.alreadyIncorporated).toBe(false);
      expect(adoptedBody.adoption.validity).toBe('NOT_VALIDATED');expect(adoptedBody.adoption.publication).toBe('NOT_AUTHORIZED');
      expect(adoptedBody.draft.revision).toBe(Number(row.base_revision)+1);expect(adoptedBody.draft.status).toBe('DRAFT');
      expect(adoptedBody.draft.config.phases[0].items[0].question).toBe('Pregunta restaurada y lista para volver a editar.');
      expect(adoptedBody.draft.config.phases[0].items[0].hints).toEqual([]);
      expect(adoptedBody.draft.pedagogicalReviewState).not.toBe('CURRENT');
      const repeatedAdoption=await ctx.request.post(adoptionUrl,{data:adoptionRequest});expect(repeatedAdoption.status()).toBe(200);
      expect((await repeatedAdoption.json()).alreadyIncorporated).toBe(true);
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      const reloadedDraft=await ctx.request.get(base+'/drafts/'+row.draft_id);expect(reloadedDraft.status()).toBe(200);
      expect((await reloadedDraft.json()).draft.config.phases[0].items[0].question).toBe('Pregunta restaurada y lista para volver a editar.');
      expect(calls).toEqual(stagesBeforeAdoption,'incorporar artefacto guardado no debe llamar al proveedor ni consumir cuota');
      row=await load();expect(row.status).toBe('FAILED');expect(row.candidate).toBeNull();
      expect(row.checkpoints.manualArtifactAdoptionHistory).toHaveLength(1);expect(row.progress.reviewValidity).toBe('INVALID_REPORT');
      expect(row.progress.contentValidity).toBe('NOT_ASSESSED');expect(row.progress.actionAvailability.publish).toBe(false);
      expect(publications).toHaveLength(0);

      writeFileSync(testInfo.outputPath('manual-artifact-edit-result.json'),JSON.stringify({status:row.status,progress:row.progress,
        edits:row.checkpoints.manualReviewEditHistory,adoption:row.checkpoints.manualArtifactAdoption,artifact:row.checkpoints.manualReviewArtifact,
        appliedRevision:adoptedBody.draft.revision,stages:calls,publications},null,2));
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('P12-04a: regenerar una pregunta recuperada reutiliza las demás etapas y deja candidato sin aplicar',async({browser},testInfo)=>{
    test.setTimeout(150000);const calls=[],questionPrompts=[],publications=[];let initialCoherenceCalls=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      calls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[]}]}];return response;
      }
      if(stage==='QUESTION_ITEM'){
        questionPrompts.push(userPrompt);
        if(userPrompt.includes('REGENERACIÓN FOCAL')){
          const response=structuredClone(defaultResponse);
          response.item.question='Pregunta regenerada: explica qué operación despeja x y comprueba la igualdad.';
          response.item.scenario='Una igualdad mantiene el mismo valor en ambos lados.';
          response.item.expectedSolution='x = 3; se comprueba al sustituir en x + 2 = 5.';
          response.item.hints=['¿Qué operación permite aislar la incógnita que aparece sumando?','¿Cómo aplicarías esa operación a ambos lados para conservar la igualdad?',
            '¿Qué resultado obtienes al sustituir tu valor en la igualdad original?'];
          return response;
        }
        return defaultResponse;
      }
      if(stage==='DESIGN_REVIEW')return {review:{status:'PASS',issues:[]}};
      if(stage==='COHERENCE_REVIEW'){
        const input=JSON.parse(userPrompt),item=input.content?.phases?.[0]?.items?.[0];
        if(String(item?.question||'').startsWith('Pregunta regenerada:'))return {review:{status:'PASS',issues:[]}};
        const questionSource=reviewSources(input).find(source=>source.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
          preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},sourceId:questionSource.sourceId,
          quote:'Cita antigua: esta orientación no existe en el contenido actual.',
          evidenceRefs:[{source:'WORKSHOP',sourceId:questionSource.sourceId,quote:item.question}],
          message:'El reporte inicial usa una cita no verificable.',suggestedAction:'Inspecciona y regenera únicamente esta pregunta.'}]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publications.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Crea un taller de prueba para validar la recuperación focal de una pregunta.');
      const pending=page.waitForResponse(response=>response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.getByTestId('ai-prep-generate').click();const response=await pending,body=await response.json(),op=body.operation;expect([200,202]).toContain(response.status());
      const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:50000}).toBe('FAILED');
      let row=await load();expect(row.progress.errorCode).toBe('AUTHORING_REVIEW_INCONSISTENT');
      initialCoherenceCalls=calls.filter(stage=>stage==='COHERENCE_REVIEW').length;
      const originalQuestion=row.checkpoints.manualReviewArtifact.artifact.question;
      const draftBefore=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      const url=base+'/drafts/'+row.draft_id+'/generation/'+row.id+'/resume';
      const stale=await ctx.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'REGENERATE_MANUAL_QUESTION',artifactHash:'0'.repeat(64),reason:'Completa esta pregunta.'}}});
      expect(stale.status()).toBe(409);expect((await load()).status).toBe('FAILED');
      const save=await ctx.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'SAVE_MANUAL_ARTIFACT',artifactHash:row.checkpoints.manualReviewArtifact.artifactHash,
        reason:'Dejo una referencia más clara para regenerar.',fields:{question:'Pregunta editada por el docente: contextualiza la igualdad antes de resolverla.'}}}});
      expect(save.status(),await save.text()).toBe(200);row=await load();
      const editedQuestion=row.checkpoints.manualReviewArtifact.artifact.question;
      expect(editedQuestion).toContain('Pregunta editada por el docente');
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');
      await page.evaluate(async id=>window.App.openAuthoringDraft(id),op.draftId);
      await expect(page.getByTestId('regenerate-manual-question')).toBeVisible();
      const student=await browser.newContext();await student.addCookies([studentCookie]);
      try{
        const forbidden=await student.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'REGENERATE_MANUAL_QUESTION',
          artifactHash:row.checkpoints.manualReviewArtifact.artifactHash,reason:'No autorizado'}}});expect(forbidden.status()).toBe(403);
      }finally{await student.close()}
      await page.getByTestId('regenerate-manual-question').click();
      const reason='Completa la pregunta y conserva el objetivo global del diseño.';
      await page.locator('[name="manualArtifactRegenerationReason"]').fill(reason);
      const queued=page.waitForResponse(request=>request.url()===url&&request.request().method()==='POST');
      await page.getByRole('button',{name:'Regenerar solo esta pregunta',exact:true}).click();
      const queuedResponse=await queued,queuedBody=await queuedResponse.json();expect([200,202],JSON.stringify(queuedBody)).toContain(queuedResponse.status());
      await expect.poll(async()=>(await load())?.status,{timeout:80000}).not.toBe('PENDING');
      row=await load();expect(row.status,JSON.stringify({progress:row.progress,error:row.error_message,stages:calls})).toBe('COMPLETED');
      await expect(page.locator('[data-testid="ai-candidate-modal"]')).toBeVisible({timeout:30000});
      const candidateQuestion=row.candidate?.phases?.[0]?.items?.[0]?.question;
      expect(candidateQuestion).toContain('Pregunta regenerada:');
      expect(questionPrompts).toHaveLength(2);expect(questionPrompts[1]).toContain('REGENERACIÓN FOCAL');
      expect(questionPrompts[1]).toContain(reason);expect(questionPrompts[1]).toContain(editedQuestion);
      expect(calls.filter(stage=>stage==='DESIGN')).toHaveLength(1);expect(calls.filter(stage=>stage==='RUBRIC')).toHaveLength(1);
      expect(calls.filter(stage=>stage==='DESIGN_REVIEW')).toHaveLength(1);expect(calls.filter(stage=>stage==='QUESTION_ITEM')).toHaveLength(2);
      expect(calls.filter(stage=>stage==='ITEM_ASSESSMENT')).toHaveLength(2);
      const focalReviewCalls=calls.filter(stage=>stage==='COHERENCE_REVIEW').length-initialCoherenceCalls;
      expect(focalReviewCalls).toBeGreaterThanOrEqual(1);expect(focalReviewCalls).toBeLessThanOrEqual(2);
      expect(row.checkpoints.manualQuestionRegeneration.target).toMatchObject({phaseIndex:0,itemIndex:0,itemId:row.candidate.phases[0].items[0].id});
      expect(row.checkpoints.manualQuestionRegeneration.sourceArtifactHash).toBe(row.checkpoints.manualReviewArtifact.artifactHash);
      const draftAfter=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draftAfter.version).toBe(draftBefore.version);expect(draftAfter.status).toBe(draftBefore.status);expect(draftAfter.config).toEqual(draftBefore.config);
      await expect(page.getByTestId('btn-apply-candidate')).toBeVisible();expect(publications).toHaveLength(0);
      writeFileSync(testInfo.outputPath('manual-question-regeneration-result.json'),JSON.stringify({status:row.status,operationId:row.id,
        originalQuestion,editedQuestion,candidateQuestion,regeneration:row.checkpoints.manualQuestionRegeneration,stages:calls,publicationRequests:publications,
        draftUnchanged:true,candidateApplied:false,sourceReportValidity:'INVALID_REPORT'},null,2));
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('P12-04b: regenerar solo un componente recuperado conserva el resto de la pregunta',async({browser},testInfo)=>{
    test.setTimeout(150000);const calls=[],componentPrompts=[],componentActions=[],publications=[];let initialReviewCalls=0;
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      calls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0];response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:1,activities:[{...phase.activities[0],caseFactIds:[]}]}];return response;
      }
      if(stage==='QUESTION_ITEM'){
        const match=userPrompt.match(/Acción de componentes: (\{[^\r\n]*\})/);
        if(match){const action=JSON.parse(match[1]);componentActions.push(action);componentPrompts.push(userPrompt);
          expect(action.component).toBe('SCENARIO');expect(action.fields).toEqual(['scenario']);
          return {components:{scenario:'Contexto regenerado con los mismos datos y un acceso más claro.'}};}
        return defaultResponse;
      }
      if(stage==='DESIGN_REVIEW')return {review:{status:'PASS',issues:[]}};
      if(stage==='COHERENCE_REVIEW'){
        const input=JSON.parse(userPrompt),item=input.content?.phases?.[0]?.items?.[0];
        if(item?.scenario==='Contexto regenerado con los mismos datos y un acceso más claro.')return {review:{status:'PASS',issues:[]}};
        const questionSource=reviewSources(input).find(source=>source.field==='question');
        return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
          preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},sourceId:questionSource.sourceId,
          quote:'Cita antigua: esta orientación no existe en el contenido actual.',evidenceRefs:[{source:'WORKSHOP',sourceId:questionSource.sourceId,quote:item.question}],
          message:'El reporte inicial usa una cita no verificable.',suggestedAction:'Regenera solo el contexto de esta pregunta.'}]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publications.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Crea un taller de prueba para comprobar la regeneración de un solo componente.');
      const pending=page.waitForResponse(response=>response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.getByTestId('ai-prep-generate').click();const response=await pending,body=await response.json(),op=body.operation;expect([200,202]).toContain(response.status());
      const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:50000}).toBe('FAILED');
      let row=await load();expect(row.progress.errorCode).toBe('AUTHORING_REVIEW_INCONSISTENT');
      initialReviewCalls=calls.filter(stage=>stage==='COHERENCE_REVIEW').length;
      const sourceItem=structuredClone(row.checkpoints.manualReviewArtifact.artifact.item);
      const draftBefore=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      const url=base+'/drafts/'+row.draft_id+'/generation/'+row.id+'/resume';
      const stale=await ctx.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'REGENERATE_MANUAL_COMPONENT',artifactHash:'0'.repeat(64),component:'SCENARIO',reason:'Mejora el contexto.'}}});
      expect(stale.status()).toBe(409);expect((await load()).status).toBe('FAILED');
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});await page.waitForSelector('.stepper');
      await page.evaluate(async id=>window.App.openAuthoringDraft(id),op.draftId);
      await expect(page.getByTestId('regenerate-manual-component')).toBeVisible();
      const student=await browser.newContext();await student.addCookies([studentCookie]);
      try{const forbidden=await student.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'REGENERATE_MANUAL_COMPONENT',
        artifactHash:row.checkpoints.manualReviewArtifact.artifactHash,component:'SCENARIO',reason:'No autorizado'}}});expect(forbidden.status()).toBe(403);}
      finally{await student.close()}
      await page.getByTestId('regenerate-manual-component').click();await page.locator('[name="manualArtifactComponent"]').selectOption('SCENARIO');
      const reason='Conserva el contenido y aclara el contexto de esta pregunta.';
      await page.locator('[name="manualArtifactComponentReason"]').fill(reason);
      const queued=page.waitForResponse(request=>request.url()===url&&request.request().method()==='POST');
      await page.getByRole('button',{name:'Regenerar solo el componente',exact:true}).click();
      const queuedResponse=await queued,queuedBody=await queuedResponse.json();expect([200,202],JSON.stringify(queuedBody)).toContain(queuedResponse.status());
      await expect.poll(async()=>(await load())?.status,{timeout:80000}).not.toBe('PENDING');
      row=await load();expect(row.status,JSON.stringify({progress:row.progress,error:row.error_message,stages:calls})).toBe('COMPLETED');
      await expect(page.locator('[data-testid="ai-candidate-modal"]')).toBeVisible({timeout:30000});
      const candidate=row.candidate?.phases?.[0]?.items?.[0];
      expect(candidate.scenario).toBe('Contexto regenerado con los mismos datos y un acceso más claro.');
      for(const field of ['question','expectedSolution','explanation','hints'])expect(candidate[field]).toEqual(sourceItem[field]);
      // Normalize the fixture's legacy NONE support before comparing every other field.
      const normalizedSource=structuredClone(sourceItem);
      expect(normalizedSource.assessmentSpec.supportPlan).toMatchObject({type:'NONE'});
      expect(normalizedSource.supportPlanMode).toBeUndefined();
      delete normalizedSource.assessmentSpec.supportPlan;
      normalizedSource.supportPlanMode='NONE';
      expect(candidate).toEqual({...normalizedSource,scenario:candidate.scenario,contextDependencyIds:[]});
      // The server compiler materializes explicit empty dependencies for this modern activity plan.
      // That derived alias is semantically unchanged because both activity-plan dependency lists are empty.
      expect(sourceItem.contextDependencyIds).toBeUndefined();expect(candidate.contextDependencyIds).toEqual([]);
      expect(candidate.activityPlan?.preparation?.contextActivityIds||[]).toEqual(sourceItem.activityPlan?.preparation?.contextActivityIds||[]);
      expect(candidate.activityPlan?.prerequisiteActivityIds||[]).toEqual(sourceItem.activityPlan?.prerequisiteActivityIds||[]);
      expect(componentActions).toHaveLength(1);expect(componentActions[0].action).toBe('REGENERATE_COMPONENT');
      expect(componentActions[0].reason).toBe(reason);expect(componentPrompts[0]).toContain('Motivo docente');
      expect(calls.filter(stage=>stage==='DESIGN')).toHaveLength(1);expect(calls.filter(stage=>stage==='RUBRIC')).toHaveLength(1);
      expect(calls.filter(stage=>stage==='DESIGN_REVIEW')).toHaveLength(1);expect(componentPrompts).toHaveLength(1);
      expect(calls.filter(stage=>stage==='QUESTION_ITEM')).toHaveLength(2);expect(calls.filter(stage=>stage==='ITEM_ASSESSMENT')).toHaveLength(2);
      const focalReviewCalls=calls.filter(stage=>stage==='COHERENCE_REVIEW').length-initialReviewCalls;
      expect(focalReviewCalls).toBeGreaterThanOrEqual(1);expect(focalReviewCalls).toBeLessThanOrEqual(2);
      expect(row.checkpoints.manualComponentRegeneration).toMatchObject({component:'SCENARIO',target:{phaseIndex:0,itemIndex:0,itemId:candidate.id}});
      const draftAfter=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draftAfter.version).toBe(draftBefore.version);expect(draftAfter.status).toBe(draftBefore.status);expect(draftAfter.config).toEqual(draftBefore.config);
      await expect(page.getByTestId('btn-apply-candidate')).toBeVisible();expect(publications).toHaveLength(0);
      writeFileSync(testInfo.outputPath('manual-component-regeneration-result.json'),JSON.stringify({status:row.status,operationId:row.id,
        component:'SCENARIO',reason,sourceItem,candidate,regeneration:row.checkpoints.manualComponentRegeneration,stages:calls,
        publicationRequests:publications,draftUnchanged:true,candidateApplied:false,sourceReportValidity:'INVALID_REPORT'},null,2));
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('P12-04c: recupera y regenera una fase de Cálculo Diferencial sin repetir el resto del taller',async({browser},testInfo)=>{
    test.setTimeout(180000);const calls=[],phaseQuestionPrompts=[],phaseReviewPrompts=[],publications=[],resumeBodies=[];
    const calcSubjectId=`sbj_p1204c_${Date.now()}`,calcSectionId=`sec_p1204c_${Date.now()}`,calcCompetencyId=`comp_p1204c_${Date.now()}`;
    let draftId=null,operationId=null,activeActivityId='';
    const existing=(await harness.pool.query('SELECT faculty_id FROM subjects WHERE tenant_id=$1 AND id=$2',[tenantId,subjectId])).rows[0];
    const period=(await harness.pool.query('SELECT period_id FROM class_sections WHERE tenant_id=$1 AND id=$2',[tenantId,sectionId])).rows[0];
    await harness.pool.query(`INSERT INTO subjects (id,tenant_id,faculty_id,code,name,credits,tutor_config,grade_level)
      VALUES ($1,$2,$3,$4,'Cálculo Diferencial',4,'{"knowledgeMode":"HYBRID","gradeLevel":"Pregrado"}','Pregrado')`,
      [calcSubjectId,tenantId,existing.faculty_id,`CALC_P1204C_${Date.now()}`]);
    await harness.pool.query(`INSERT INTO class_sections (id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
      VALUES ($1,$2,$3,'G1',$4,'[]',$5)`,[calcSectionId,tenantId,calcSubjectId,period.period_id,teacherId]);
    await harness.pool.query(`INSERT INTO competencies (id,tenant_id,subject_id,name,description)
      VALUES ($1,$2,$3,'Derivación y aplicaciones','Aplica reglas de derivación y justifica el procedimiento.')`,[calcCompetencyId,tenantId,calcSubjectId]);
    const baseActivity=(id,purpose,product,prerequisites=[],contexts=[])=>{
      const base={};
      return {...base,activityId:id,role:'FOUNDATION',purpose,cognitiveOperation:'Aplicar reglas de derivación',caseFactIds:[],
        evidenceUnits:[{id:`ev_${id}`,description:product}],criterionIds:['crit1'],
        curriculum:{competencyIds:[calcCompetencyId],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},
        prerequisiteActivityIds:prerequisites,difficultyBand:'FOUNDATION',
        responseDemand:{version:2,product,justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'REQUIRED'},
        preparation:{assumedKnowledge:['Potencias y álgebra elemental'],newLearning:purpose,
          support:'Regla general de potencia: si f(x)=x^n, entonces f′(x)=n x^(n−1).',rationale:'Activa una regla conocida y la aplica de forma gradual.',contextActivityIds:contexts},
        componentRequirements:{version:1,scenario:true,initialGuidance:false,hintsCount:2,resource:{required:false,type:'ANY',role:'GENERAL_RULE'}}};
    };
    const makePhase=(source,name,learningGoal,activities)=>({...source,name,learningGoal,difficultyBand:'FOUNDATION',itemCount:activities.length,activities});
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt,parsedUserPrompt})=>{
      calls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),base=response.design.phasePlan[0],baseActivity=base.activities[0];
        response.design.title='Cálculo diferencial · reglas y aplicaciones';
        response.design.objective='Aplicar reglas de derivación, desarrollar procedimientos y comprobar resultados en funciones elementales.';
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        // Keep the contract fields from the server fixture while authoring two phases for this subject.
        response.design.phasePlan=[
          makePhase(base,'Fundamentos de derivación','Aplicar regla de potencia en un caso elemental.',[
            {...baseActivity,...baseActivity,activityId:'act_cd_fund',purpose:'Derivar una potencia con la regla de potencia.',cognitiveOperation:'Aplicar la regla de potencia.',
              caseFactIds:[],evidenceUnits:[{id:'ev_act_cd_fund',description:'Derivada correcta de x².'}],criterionIds:['crit1'],
              curriculum:{competencyIds:[calcCompetencyId],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},prerequisiteActivityIds:[],
              responseDemand:{version:2,product:'Deriva f(x)=x² y expresa el resultado.',justification:'NOT_REQUIRED',support:'NOT_REQUIRED',procedure:'NOT_REQUIRED'},
              preparation:{assumedKnowledge:['Potencias'],newLearning:'Aplicar la regla de potencia.',support:'Regla general de potencia.',rationale:'Ejercicio inicial.',contextActivityIds:[]}}
          ]),
          makePhase(base,'Reglas de derivación','Aplicar linealidad y producto con procedimiento explícito.',[
            {...baseActivity,activityId:'act_cd_linealidad',purpose:'Aplicar linealidad y regla de potencia.',cognitiveOperation:'Aplicar linealidad.',caseFactIds:[],
              evidenceUnits:[{id:'ev_act_cd_linealidad',description:'Derivada de un polinomio mediante linealidad.'}],criterionIds:['crit1'],
              curriculum:{competencyIds:[calcCompetencyId],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},prerequisiteActivityIds:['act_cd_fund'],
              responseDemand:{version:2,product:'Deriva g(x)=3x³−2x y explica cada término.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'REQUIRED'},
              preparation:{assumedKnowledge:['Regla de potencia'],newLearning:'Derivar una suma término a término.',support:'La derivada es lineal: deriva cada término por separado.',rationale:'Transfiere la regla de potencia al polinomio.',contextActivityIds:['act_cd_fund']}},
            {...baseActivity,activityId:'act_cd_producto',purpose:'Aplicar la regla del producto.',cognitiveOperation:'Aplicar la regla del producto.',caseFactIds:[],
              evidenceUnits:[{id:'ev_act_cd_producto',description:'Procedimiento correcto con la regla del producto.'}],criterionIds:['crit1'],
              curriculum:{competencyIds:[calcCompetencyId],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]},prerequisiteActivityIds:['act_cd_linealidad'],
              responseDemand:{version:2,product:'Deriva h(x)=x²(x+1) y justifica la regla elegida.',justification:'REQUIRED',support:'NOT_REQUIRED',procedure:'REQUIRED'},
              preparation:{assumedKnowledge:['Regla de potencia'],newLearning:'Derivar el producto de dos funciones.',support:'Para u·v se usa u′v+uv′.',rationale:'Compara una regla nueva con las reglas previas.',contextActivityIds:['act_cd_linealidad']}}
          ])
        ];
        return response;
      }
      if(stage==='DESIGN_REVIEW')return {review:{status:'PASS',issues:[]}};
      if(stage==='ITEM_ASSESSMENT'){
        const response=structuredClone(defaultResponse),plan=parsedUserPrompt?.item?.activityPlan,template=response.requirements?.[0];
        activeActivityId=String(plan?.activityId||'');
        const criterionId=plan?.criterionIds?.[0]||'crit1',evidenceIds=plan?.evidenceUnits?.map(unit=>unit.id)||['ev_mock_1'];
        response.requirements=[{...template,id:'req_product',criterionId,evidenceIds,demandRole:'PRODUCT'}];
        for(const [field,role,label] of [['justification','JUSTIFICATION','Justificación'],['support','SUPPORT','Respaldo'],['procedure','PROCEDURE','Procedimiento']])
          if(plan?.responseDemand?.[field]==='REQUIRED')response.requirements.push({...template,id:`req_${role.toLowerCase()}`,criterionId,evidenceIds,demandRole:role,
            label,description:`Evidencia explícita de ${label.toLowerCase()} para el producto solicitado.`});
        return response;
      }
      if(stage==='QUESTION_ITEM'&&userPrompt.includes('REGENERACIÓN FOCAL DE FASE')){
        const match=userPrompt.match(/Fase 2, pregunta (\d+) de la fase/),number=Number(match?.[1]||1);phaseQuestionPrompts.push(userPrompt);
        const response=structuredClone(defaultResponse);response.item.question=`Cálculo diferencial: pregunta ${number} regenerada para aplicar la regla indicada y justificar los pasos.`;
        response.item.scenario=`Contexto de cálculo diferencial, ejercicio ${number}.`;return response;
      }
      if(stage==='COHERENCE_REVIEW'){
        if(userPrompt.includes('REGENERACIÓN FOCAL DE FASE')){phaseReviewPrompts.push(userPrompt);return {review:{status:'PASS',issues:[]}};}
        if(activeActivityId==='act_cd_linealidad'){
          const input=JSON.parse(userPrompt),source=reviewSources(input).find(row=>row.field==='question');
          return {review:{status:'NEEDS_REVIEW',issues:[{severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
            preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},sourceId:source.sourceId,
            quote:'Cita deliberadamente inexistente para provocar recuperación.',evidenceRefs:[{source:'WORKSHOP',sourceId:source.sourceId,quote:input.content.phases[1].items[0].question}],
            message:'El informe cita texto ajeno al contenido.',suggestedAction:'Verifica y regenera la fase afectada.'}]}};
        }
        return {review:{status:'PASS',issues:[]}};
      }
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(request.url().endsWith('/resume')&&request.method()==='POST')resumeBodies.push(request.postDataJSON())});
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publications.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId:calcSectionId,subjectId:calcSubjectId,competencyId:calcCompetencyId,
        subjectName:'Cálculo Diferencial',objective:'Aplicar reglas de derivación con procedimiento verificable.'});
      await page.waitForSelector('.stepper');await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();await page.getByTestId('ai-prep-tab-generate').click();
      await page.getByTestId('textarea-instruction').fill('Crea un taller de Cálculo Diferencial sobre regla de potencia, linealidad, producto y recta tangente.');
      const pending=page.waitForResponse(response=>response.url().endsWith('/generate')&&response.request().method()==='POST');
      await page.getByTestId('ai-prep-generate').click();const response=await pending,body=await response.json(),op=body.operation;expect([200,202]).toContain(response.status());
      operationId=op.id;draftId=op.draftId;
      const load=async()=>(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:60000}).toBe('FAILED');
      let row=await load();
      expect(row.progress.errorCode,JSON.stringify({progress:row.progress,calls,checkpointKeys:Object.keys(row.checkpoints||{})})).toBe('AUTHORING_REVIEW_INCONSISTENT');
      expect(row.checkpoints.manualPhaseArtifact?.artifact?.phaseName).toBe('Reglas de derivación');
      expect(row.checkpoints.manualPhaseArtifact.artifact.itemTargets).toHaveLength(2);
      expect(row.checkpoints.designRecovery.state).toBe('VALIDATED');
      const phaseSource=structuredClone(row.checkpoints.manualPhaseArtifact.artifact),initialDesignCalls=calls.filter(stage=>stage==='DESIGN').length,
        initialRubricCalls=calls.filter(stage=>stage==='RUBRIC').length,sourceReport=phaseSource.reportArtifactHash;
      expect(sourceReport).toBe(row.checkpoints.manualReviewArtifact.artifactHash);
      const draftBefore=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
      const url=base+'/drafts/'+row.draft_id+'/generation/'+row.id+'/resume';
      const stale=await ctx.request.post(url,{data:{expectedRevision:Number(row.base_revision),recovery:{action:'REGENERATE_MANUAL_PHASE',artifactHash:'0'.repeat(64),reason:'Regenera fase'}}});
      expect(stale.status()).toBe(409);expect((await load()).status).toBe('FAILED');
      await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page,{sectionId:calcSectionId,subjectId:calcSubjectId,competencyId:calcCompetencyId,subjectName:'Cálculo Diferencial'});
      await page.waitForSelector('.stepper');await page.evaluate(async id=>window.App.openAuthoringDraft(id),draftId);
      await expect(page.getByTestId('regenerate-manual-phase')).toBeVisible();
      const reason='Regenera ambas preguntas de Cálculo Diferencial, conserva el diseño y comprueba la dependencia con la fase anterior.';
      await page.getByTestId('regenerate-manual-phase').click();await page.locator('[name="manualPhaseRegenerationReason"]').fill(reason);
      const queued=page.waitForResponse(request=>request.url()===url&&request.request().method()==='POST');
      await page.getByRole('button',{name:'Regenerar solo esta fase',exact:true}).click();
      const queuedResponse=await queued,queuedBody=await queuedResponse.json();expect([200,202],JSON.stringify({queuedBody,resumeBodies})).toContain(queuedResponse.status());
      expect(resumeBodies).toHaveLength(1);expect(resumeBodies[0].recovery).toMatchObject({action:'REGENERATE_MANUAL_PHASE',reason});
      await expect.poll(async()=>(await load())?.status,{timeout:100000}).not.toBe('PENDING');
      row=await load();expect(row.status,JSON.stringify({progress:row.progress,error:row.error_message,stages:calls})).toBe('COMPLETED');
      await expect(page.locator('[data-testid="ai-candidate-modal"]')).toBeVisible({timeout:30000});
      const candidate=row.candidate;expect(candidate.phases).toHaveLength(2);expect(candidate.objective).toContain('deriv');
      expect(candidate.phases[0]).toEqual(phaseSource.prefixConfig.phases[0]);
      expect(candidate.phases[1].items).toHaveLength(2);
      expect(candidate.phases[1].items.map(item=>item.id)).toEqual(phaseSource.itemTargets.map(target=>target.itemId));
      expect(candidate.phases[1].items.map(item=>item.question)).toEqual([
        'Cálculo diferencial: pregunta 1 regenerada para aplicar la regla indicada y justificar los pasos.',
        'Cálculo diferencial: pregunta 2 regenerada para aplicar la regla indicada y justificar los pasos.'
      ]);
      expect(candidate.phases[1].items[1].activityPlan.prerequisiteActivityIds).toContain('act_cd_linealidad');
      expect(phaseQuestionPrompts).toHaveLength(2);expect(phaseReviewPrompts).toHaveLength(2);
      expect(calls.filter(stage=>stage==='DESIGN')).toHaveLength(initialDesignCalls);
      expect(calls.filter(stage=>stage==='RUBRIC')).toHaveLength(initialRubricCalls);
      expect(row.checkpoints.manualPhaseRegeneration).toMatchObject({target:{phaseIndex:1},reason,sourceArtifactHash:row.checkpoints.manualPhaseArtifact.artifactHash});
      const draftAfter=(await harness.pool.query('SELECT version,status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
      expect(draftAfter.version).toBe(draftBefore.version);expect(draftAfter.status).toBe(draftBefore.status);expect(draftAfter.config).toEqual(draftBefore.config);
      await expect(page.getByTestId('btn-apply-candidate')).toBeVisible();expect(publications).toHaveLength(0);
      writeFileSync(testInfo.outputPath('p12-04c-calculo-diferencial-result.json'),JSON.stringify({status:row.status,operationId,draftId,
        subject:'Cálculo Diferencial',targetPhaseIndex:1,phaseName:phaseSource.phaseName,itemCount:phaseQuestionPrompts.length,reason,
        sourcePhaseArtifact:phaseSource,candidatePhases:candidate.phases,stages:calls,regeneratedQuestionPrompts:phaseQuestionPrompts,
        regeneratedReviewPrompts:phaseReviewPrompts,draftUnchanged:true,candidateApplied:false,publicationRequests:publications,
        sourceReportValidity:'INVALID_REPORT',stageSummary:{design:calls.filter(x=>x==='DESIGN').length,rubric:calls.filter(x=>x==='RUBRIC').length}},null,2));
    }finally{
      harness.setAuthoringStageHandler(null);
      if(operationId&&harness.pool){
        await harness.pool.query(`DELETE FROM outbox_events WHERE tenant_id=$1 AND payload->>'operationId'=$2`,[tenantId,operationId]).catch(()=>{});
        await harness.pool.query('DELETE FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,operationId]).catch(()=>{});
        await harness.pool.query('DELETE FROM workshop_generation_operations WHERE tenant_id=$1 AND draft_id=$2',[tenantId,draftId]).catch(()=>{});
        await harness.pool.query('DELETE FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId]).catch(()=>{});
      }
      await harness.pool.query('DELETE FROM class_sections WHERE tenant_id=$1 AND id=$2',[tenantId,calcSectionId]).catch(()=>{});
      await harness.pool.query('DELETE FROM competencies WHERE tenant_id=$1 AND id=$2',[tenantId,calcCompetencyId]).catch(()=>{});
      await harness.pool.query('DELETE FROM subjects WHERE tenant_id=$1 AND id=$2',[tenantId,calcSubjectId]).catch(()=>{});
      await ctx.close();
    }
  });

  // Same numbers and analytical controls in each language. The initial table
  // intentionally contains two bad values so recovery must verify them again.
  const localQuestions={
    es:{
      questions:['¿Cuál es el valor de x en x + 2 = 5?', 'Calcula la derivada en x = 1 y comprueba la pendiente usando la tabla.', '¿Qué valor de x satisface 2x = 6?'],
      hints:['Lee los datos.', 'Identifica la operación.', 'Comprueba tu resultado.'],
      titles:['Identificar la incógnita','Comprobar una derivada','Resolver otra igualdad'], table:'Valores de la función'
    },
    en:{
      questions:['What is the value of x in x + 2 = 5?', 'Find the derivative at x = 1 and check the slope using the table.', 'Which value of x satisfies 2x = 6?'],
      hints:['Read the data.', 'Identify the operation.', 'Check your result.'],
      titles:['Find the unknown','Check a derivative','Solve a second equation'],table:'Function values'
    },
    fr:{
      questions:['Quelle est la valeur de x dans x + 2 = 5 ?', 'Calculez la dérivée en x = 1 et vérifiez la pente avec le tableau.', 'Quelle valeur de x vérifie 2x = 6 ?'],
      hints:['Lisez les données.', 'Identifiez l’opération.', 'Vérifiez votre résultat.'],
      titles:['Trouver l’inconnue','Vérifier une dérivée','Résoudre une autre équation'],table:'Valeurs de la fonction'
    },
    pt:{
      questions:['Qual é o valor de x em x + 2 = 5?', 'Calcule a derivada em x = 1 e confira a inclinação com a tabela.', 'Qual valor de x satisfaz 2x = 6?'],
      hints:['Leia os dados.', 'Identifique a operação.', 'Confira o resultado.'],
      titles:['Encontrar a incógnita','Verificar uma derivada','Resolver outra equação'],table:'Valores da função'
    }
  };
  const guidanceCases={
    'recover-spanish':{lang:'es',label:'Orientación previa',guide:'**Orientación inicial:** Compara los valores vecinos.'},
    'recover-english':{lang:'en',label:'Orientation',guide:'Initial guidance — Compare the neighboring values.'},
    'recover-french':{lang:'fr',label:'Orientation préalable',guide:'**Consigne préalable** : Comparez les valeurs voisines.'},
    'recover-portuguese':{lang:'pt',label:'Orientação prévia',guide:'Orientação inicial – Compare os valores vizinhos.'}
  };
  for(const resourceMode of ['frozen','format-only','numeric-fixed','unsupported','recover-format','recover-numeric','recover-adopt','recover-adopt-historical','recover-cancel','recover-legacy',...Object.keys(guidanceCases),'recover-limit'])test(`${resourceMode.startsWith('recover-')?'P11-R3':'P11-R2'}: recurso Q2 ${resourceMode}`,async({browser},testInfo)=>{
    test.setTimeout(90000);
    const locale=guidanceCases[resourceMode],promptLabels=[];
    const recovering=resourceMode.startsWith('recover-'),correctFormat=!['frozen','recover-format','recover-legacy','recover-limit'].includes(resourceMode),completes=resourceMode==='numeric-fixed';
    const expectedError=!correctFormat?'AUTHORING_COMPONENT_FORMAT_INVALID':resourceMode==='unsupported'?'AUTHORING_RESOURCE_NUMERIC_REVIEW_REQUIRED':'AUTHORING_RESOURCE_NUMERIC_INCONSISTENT';
    const frozen=JSON.parse(readFileSync(new URL('../test/fixtures/authoring/question-recovery.json',import.meta.url),'utf8'));
    const raw=JSON.parse(frozen.checkpoints.stage_QUESTION_ITEM_phase_2_item_1.output.reply).item;
    const repeated=JSON.parse(frozen.checkpoints.stage_QUESTION_ITEM_phase_2_item_1_component_1.output.reply).components.supportPlan;
    // Original provider output stays immutable; mathematical success uses a separate declared fixture.
    const q2Fixture=structuredClone(raw);
    const content=locale&&localQuestions[locale.lang];
    if(content){
      Object.assign(q2Fixture,{question:content.questions[1],scenario:'g(x) = 4x³ − 2x.',
        hints:content.hints,expectedSolution:"g'(x) = 12x² − 2. g'(1) = 10.",explanation:"g'(1) = 12 − 2 = 10."});
      Object.assign(q2Fixture.supportPlan,{title:content.table,description:content.table+' g(x).'});
    }
    if(completes){
      q2Fixture.supportPlan.rows[1][1]='1,901196';q2Fixture.supportPlan.rows[3][1]='2,101204';
      q2Fixture.scenario=q2Fixture.scenario.replace('1,940','1,901196').replace('2,060','2,101204');
      q2Fixture.expectedSolution="g'(x) = 12x² − 2. g'(1) = 10. La pendiente cercana es (2,101204 − 1,901196)/(1,01 − 0,99) = 10,0004.";
    }
    if(resourceMode==='unsupported')Object.assign(q2Fixture,{question:'Contrasta los valores de f(x) = sin(x).',scenario:'Se declara f(x) = sin(x).',expectedSolution:'f(0) = 0.',
      supportPlan:{kind:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:'Valores de f(x) = sin(x)',description:'Datos declarados.',columns:['x','f(x)'],rows:[['0','0']]}});
    const corrected={type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',title:q2Fixture.supportPlan.title,content:q2Fixture.supportPlan.description,
      columns:q2Fixture.supportPlan.columns,rows:q2Fixture.supportPlan.rows.map((_,i)=>content?'#'+(i+1):`Medición ${i+1}`),values:structuredClone(q2Fixture.supportPlan.rows),reviewed:false};
    const events=[],actions=[],publications=[];let firstQuestion;
    const aiUsageBefore=await snapshotAiAccounting(harness.pool,tenantId);
    harness.setAuthoringStageHandler(({stage,defaultResponse,userPrompt})=>{
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse),phase=response.design.phasePlan[0],a=phase.activities[0];
        response.design.caseAnchor='';response.design.caseFactLedger=[];
        response.design.phasePlan=[{...phase,itemCount:completes?2:3,activities:(completes?[1,2]:[1,2,3]).map(n=>({...a,activityId:`act_resource_${n}`,caseFactIds:[],
          purpose:['Identificar el valor que satisface una igualdad.','Comprobar una derivada mediante datos.','Transferir el procedimiento a una situación contextual.'][n-1],
          cognitiveOperation:['Identificar','Comprobar','Transferir'][n-1],
          evidenceUnits:[{id:`ev_resource_${n}`,description:['Valor que satisface la igualdad.','Verificación de la derivada.','Aplicación contextual.'][n-1]}],
          componentRequirements:{version:1,scenario:true,initialGuidance:Boolean(locale&&n===3),hintsCount:3,resource:{required:n===2,type:n===2?'TABLE':'ANY',role:n===2?'TASK_DATA':'GENERAL_RULE'}}}))}];
        if(content){
          const plan=response.design.phasePlan[0];
          plan.name=content.table;
          plan.activities.forEach((activity,i)=>{
            activity.purpose=activity.cognitiveOperation=activity.responseDemand.product=content.titles[i];
            activity.evidenceUnits[0].description=content.titles[i];
          });
        }
        return response;
      }
      if(stage==='QUESTION_ITEM'){
        const match=userPrompt.match(/Acción de componentes: (\{[^\r\n]*\})/);
        if(match){const action=JSON.parse(match[1]);actions.push(action);events.push('format');return {components:{supportPlan:correctFormat?corrected:repeated}};}
        events.push(defaultResponse.item.activityId);
        if(locale){
          promptLabels.push(userPrompt.includes('«'+locale.label+':»'));
          const n=Number(defaultResponse.item.activityId.at(-1));
          if(n!==2){
            const item={...defaultResponse.item,question:content.questions[n-1],hints:content.hints,
              scenario:n===1?'x + 2 = 5.':locale.guide+'\n2x = 6.',explanation:n===1?'x = 5 − 2 = 3.':'x = 6 / 2 = 3.'};
            if(n===1)firstQuestion=structuredClone(item);
            return {item};
          }
        }
        if(defaultResponse.item.activityId==='act_resource_1')firstQuestion=structuredClone(defaultResponse.item);
        if(defaultResponse.item.activityId==='act_resource_2')return {item:{...structuredClone(q2Fixture),activityId:'act_resource_2'}};
      }
      if(stage==='ITEM_ASSESSMENT')events.push('assessment');
      if(stage==='COHERENCE_REVIEW')events.push('review');
      return undefined;
    });
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publications.push(request.url())});
    const base=harness.webUrl+'/api/v1/authoring';
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await page.goto(`${harness.webUrl}/#/docente/create`);await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
      await page.waitForSelector('.stepper');await page.waitForFunction(()=>window.App?.ui?.f?.authoringQuestionsLoaded===true);
      if(locale)await page.locator('[name=lang]:visible').selectOption(locale.lang);
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.getByTestId('ai-prep-tab-generate').click();await page.getByTestId('textarea-instruction').fill('Genera las actividades con datos de entrada completos.');
      const pending=page.waitForResponse(r=>r.url().endsWith('/generate')&&r.request().method()==='POST');await page.getByTestId('ai-prep-generate').click();
      const response=await pending;expect([200,202]).toContain(response.status());const {operation:op}=await response.json();
      const load=async()=>(await harness.pool.query('SELECT status,progress,candidate,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
      await expect.poll(async()=>(await load())?.status,{timeout:35000}).not.toBe('PENDING');let row=await load();
      expect(row.status,JSON.stringify({progress:row.progress,events})).toBe(completes?'COMPLETED':'FAILED');
      expect(actions).toHaveLength(1);expect(actions[0].budgetKind).toBe('FORMAT');expect(actions[0].fields).toEqual(['supportPlan']);
      for(const suffix of ['.kind','.description','.type','.rows[0]','.values'])expect(actions[0].issues[0].validationErrors.some(e=>e.path.endsWith(suffix))).toBe(true);
      const retained=(completes?row.candidate:row.checkpoints.partialCandidate).phases[0].items[0];
      for(const field of ['question','scenario','expectedSolution','hints'])expect(retained[field]).toEqual(firstQuestion[field]);
      expect(events.indexOf('act_resource_2')).toBeGreaterThan(events.indexOf('review'));
      let budget=row.checkpoints.executionBudget.budget;
      expect(budget.entries.filter(e=>e.kind==='FORMAT')).toHaveLength(1);expect(budget.entries.filter(e=>e.kind==='REPAIR')).toHaveLength(0);
      expect(budget.entries.every(e=>e.state==='SETTLED')).toBe(true);
      expect(row.checkpoints.humanDecisions||[]).toHaveLength(0);
      let numericAudit=row.checkpoints.resourceMath_phase_1_item_2?.audit;
      if(correctFormat){expect(numericAudit.normalization.llmCalls).toBe(0);expect(numericAudit.humanReviewed).toBe(false);}
      if(completes){
        expect(numericAudit.status).toBe('VERIFIED');
        const q2=row.candidate.phases[0].items[1];expect(q2.supportPlan.values).toEqual(q2Fixture.supportPlan.rows);expect(q2.supportPlan.reviewed).toBe(false);
        expect(q2.question).toBe(q2Fixture.question);expect(q2.expectedSolution).toBe(q2Fixture.expectedSolution);
        await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
        // Exercise the production renderer in this browser without applying/publishing the candidate.
        const cells=await page.evaluate(plan=>{const dom=new DOMParser().parseFromString(window.UI.questionSupport({plan}),'text/html');return [...dom.querySelectorAll('tbody td')].map(c=>c.textContent)},q2.supportPlan);
        expect(cells).toEqual(q2Fixture.supportPlan.rows.flat());
      }else{
        expect(row.candidate).toBeNull();expect(row.progress.errorCode).toBe(expectedError);
        expect(events).not.toContain('act_resource_3');expect(events.filter(e=>e==='assessment')).toHaveLength(1);
        if(!correctFormat)expect(row.progress.issues[0].validationErrors.some(e=>e.path.endsWith('.kind'))).toBe(true);
        else if(resourceMode==='format-only'||recovering){
          expect(numericAudit.status).toBe('INCONSISTENT');
          expect(numericAudit.checks.filter(c=>c.kind==='TABLE_CELL'&&c.path.includes('supportPlan')&&c.result.status==='INCONSISTENT')).toHaveLength(2);
          const slope=numericAudit.checks.find(c=>c.kind==='REFERENCE_SECANT');expect(slope.observedValue).toBe(6);expect(slope.derivativeValue).toBe(10);
        }else expect(numericAudit.status).toBe('REVIEW_REQUIRED');
        if(locale||resourceMode==='recover-limit'){
          // Simulate an interrupted save in the disposable DB. The real resume API, worker and reviewer still run.
          const saved=row.checkpoints.questionRecovery,unit=saved.value;
          // An older ES checkpoint used the same ES prompt but didn't record its version.
          if(locale){
            if(locale.lang==='es')delete row.checkpoints.stage_QUESTION_ITEM_phase_1_item_1.localizedGuidance;
            expect(row.checkpoints.stage_QUESTION_ITEM_phase_1_item_2.localizedGuidance).toBe(true);
            expect(promptLabels).toEqual([true,true]);
            unit.contract.components.initialGuidance=unit.activity.componentRequirements.initialGuidance=true;
            unit.item.scenario=locale.guide+'\n'+q2Fixture.scenario.replace('1,940','1,901196').replace('2,060','2,101204');
            unit.item.expectedSolution="g'(x) = 12x² − 2. g'(1) = 10. Δy/Δx = 10,0004.";
            unit.item.supportPlan.values[1][1]='1,901196';unit.item.supportPlan.values[3][1]='2,101204';
          }
          const errorCode=locale?'AUTHORING_QUESTION_CORRECTION_REQUIRED':'AUTHORING_ACTION_BUDGET_EXHAUSTED';
          const issues=locale?[{component:'GUIDANCE',code:'AUTHORING_COMPONENT_GUIDANCE_MISSING'}]:[{component:'RESOURCE',code:'AUTHORING_COMPONENT_FORMAT_INVALID'}];
          row.checkpoints.questionRecovery=sealReviewUnitCheckpoint({...saved,artifactHash:authoringBudgetHash(unit),errorCode,issues});
          await harness.pool.query("UPDATE authoring_operations SET stage='QUESTION_ITEM',checkpoints=$3::jsonb, progress=$4::jsonb WHERE tenant_id=$1 AND id=$2",
            [tenantId,op.id,JSON.stringify(row.checkpoints),JSON.stringify({...row.progress,errorCode,issues})]);
          row=await load();
        }
        if(resourceMode==='recover-legacy'){
          // Disposable fixture simulates an earlier operation; the original saved outputs remain unchanged.
          await harness.pool.query("UPDATE authoring_operations SET checkpoints=checkpoints-'questionRecovery' WHERE tenant_id=$1 AND id=$2",[tenantId,op.id]);
          row=await load();expect(row.checkpoints.questionRecovery).toBeUndefined();writeFileSync(testInfo.outputPath('legacy-input.json'),JSON.stringify({row,op},null,2));
        }
        await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
        await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
        await page.locator(`[data-act="crOpenDraft"][data-draft="${op.draftId}"]`).click();
        await expect(page.getByTestId('ai-candidate-modal')).toHaveCount(0);
        await page.getByText('Ver diagnóstico y etapas guardadas',{exact:true}).click();
        const diagnosticCode=page.getByTestId('authoring-generation-diagnostic').locator('details[open] p').filter({hasText:row.progress.errorCode});
        await expect(diagnosticCode).toBeVisible();
      }
      if(recovering){
        const originalStages=Object.fromEntries(Object.entries(row.checkpoints).filter(([key])=>key.startsWith('stage_')));
        const originalBudget=structuredClone(budget.entries),originalQ1=structuredClone(row.checkpoints.partialCandidate.phases[0].items[0]);
        await expect(page.getByTestId('authoring-question-recovery')).toBeVisible();
        await expect(page.getByTestId('authoring-generation-unit-progress')).toContainText('2 redactadas · 1 sin iniciar');
        const projected=await page.evaluate(async id=>(await App.api.get('/api/v1/authoring/operations/'+id)).operation,op.id);
        const guarded=async body=>page.evaluate(async({draftId,operationId,body})=>{try{await App.api.post('/api/v1/authoring/drafts/'+draftId+'/generation/'+operationId+'/resume',body);return 'ACCEPTED'}catch(e){return e.code||e.message}},{draftId:op.draftId,operationId:op.id,body});
        const validBody={expectedRevision:op.baseRevision,recovery:{action:'CORRECT_QUESTION',artifactHash:projected.progress.questionRecovery.artifactHash,reason:'Fixture de corrección',fields:{scenario:q2Fixture.scenario}}};
        expect(await guarded({...validBody,recovery:{...validBody.recovery,artifactHash:'0'.repeat(64)}})).not.toBe('ACCEPTED');
        expect(await guarded({...validBody,expectedRevision:op.baseRevision+1})).not.toBe('ACCEPTED');
        expect(await guarded({...validBody,recovery:{...validBody.recovery,fields:{id:'otra-pregunta'}}})).not.toBe('ACCEPTED');
        const beforeCalls=harness.aiRequestCount;
        if(['recover-adopt','recover-adopt-historical'].includes(resourceMode)){
          const opRow=(await harness.pool.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,op.id])).rows[0];
          const budgetCheckpoint=opRow.checkpoints.executionBudget,budgetZero=structuredClone(budgetCheckpoint.budget);
          const usedTokens=budgetZero.entries.reduce((sum,entry)=>sum+(entry.state==='SETTLED'?Number(entry.usage?.inputTokens||0)+Number(entry.usage?.outputTokens||0):Number(entry.tokens||0)),0);
          const usedCost=budgetZero.entries.reduce((sum,entry)=>sum+(entry.state==='SETTLED'?Number(entry.usage?.estimatedCostUsd||0):Number(entry.costUsd||0)),0);
          expect(budgetZero.entries.every(entry=>entry.state==='SETTLED')).toBe(true);
          budgetZero.limits={...budgetZero.limits,calls:budgetZero.entries.length,tokens:usedTokens,costUsd:usedCost};
          const exhaustedCheckpoint=sealReviewUnitCheckpoint({...budgetCheckpoint,budget:budgetZero});
          const changedCheckpoints={...opRow.checkpoints,executionBudget:exhaustedCheckpoint};
          await harness.pool.query('UPDATE authoring_operations SET checkpoints=$3::jsonb WHERE tenant_id=$1 AND id=$2',
            [tenantId,op.id,JSON.stringify(changedCheckpoints)]);
          const latest=await ctx.request.get(base+'/drafts/'+op.draftId+'/generation/latest');expect(latest.status()).toBe(200);
          const projectedPartial=(await latest.json()).operation.progress;
          expect(projectedPartial.questionRecovery.canCorrect).toBe(false);
          expect(projectedPartial.actionAvailability.incorporateRecoveredQuestion).toBe(true);
          expect(projectedPartial.recoverableInventory.entries.some(entry=>entry.key==='questionRecovery'&&entry.state==='PARTIAL_NOT_ASSESSED')).toBe(true);
          const adoptionUrl=base+'/drafts/'+op.draftId+'/generation/'+op.id+'/incorporate-recovered-question';
          const sourceHash=projectedPartial.questionRecovery.artifactHash;
          const draftUrl=base+'/drafts/'+op.draftId,isHistorical=resourceMode==='recover-adopt-historical';let mergeCurrentRevision=Number(op.baseRevision);
          if(isHistorical){
            let concurrentDraft=(await (await ctx.request.get(draftUrl)).json()).draft;
            expect(concurrentDraft.revision).toBe(Number(op.baseRevision));
            for(const [revision,title,note] of [[2,'Borrador concurrente · revisión 2','Nota guardada en revisión 2'],[3,'Borrador concurrente · revisión 3','Nota guardada en revisión 3']]){
              const response=await ctx.request.put(draftUrl,{data:{expectedRevision:concurrentDraft.revision,title,subjectId:concurrentDraft.subjectId,
                config:{...concurrentDraft.config,teacherRecoveryNote:note},publication:concurrentDraft.publication}});
              expect(response.status(),await response.text()).toBe(200);concurrentDraft=(await response.json()).draft;
              expect(concurrentDraft.revision).toBe(Number(op.baseRevision)+revision-1);
              expect(concurrentDraft.config.teacherRecoveryNote).toBe(note);
            }
            mergeCurrentRevision=Number(concurrentDraft.revision);expect(mergeCurrentRevision).toBe(Number(op.baseRevision)+2);
            const noLatest=await ctx.request.get(base+'/drafts/'+op.draftId+'/generation/latest');expect(noLatest.status()).toBe(200);expect((await noLatest.json()).operation).toBeNull();
            const history=await ctx.request.get(base+'/drafts/'+op.draftId+'/generation/history?limit=20');expect(history.status()).toBe(200);
            expect((await history.json()).items.some(item=>item.id===op.id&&item.sourceRevision===Number(op.baseRevision))).toBe(true);
            const staleAdoption=await ctx.request.post(adoptionUrl,{data:{expectedRevision:mergeCurrentRevision-1,artifactHash:sourceHash,
              requestId:crypto.randomUUID(),reason:'El cliente abrió una versión obsoleta; debe recargar antes de decidir.'}});
            expect(staleAdoption.status()).toBe(409);
            expect((await (await ctx.request.get(draftUrl)).json()).draft.revision).toBe(mergeCurrentRevision);
          }
          const beforeCalls=harness.aiRequestCount,budgetEntryCount=budgetZero.entries.length,stagesBeforeAdoption=[...events];
          await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
          await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
          await page.locator(`[data-act="crOpenDraft"][data-draft="${op.draftId}"]`).click();
          if(isHistorical){
            await page.getByTestId('authoring-generation-history-button').click();
            await expect(page.getByTestId('authoring-generation-history')).toBeVisible();
            await page.locator(`[data-act="crInspectGenerationHistoryOperation"][data-operation-id="${op.id}"]`).click();
          }
          await expect(page.getByTestId('incorporate-question-recovery')).toBeVisible();
          if(isHistorical)await expect(page.getByTestId('authoring-correct-question')).toHaveCount(0);
          else await expect(page.getByTestId('authoring-correct-question')).toBeDisabled();
          if(isHistorical){
            await expect(page.getByTestId('authoring-history-read-only')).toContainText(`revisión fuente ${Number(op.baseRevision)}`);
            await expect(page.getByTestId('authoring-history-read-only')).toContainText(`borrador actual ${mergeCurrentRevision}`);
            await page.getByTestId('incorporate-question-recovery').click();
            await expect(page.getByTestId('manual-artifact-adoption-revisions')).toContainText(`revisión ${Number(op.baseRevision)}`);
            await expect(page.getByTestId('manual-artifact-adoption-revisions')).toContainText(`revisión actual ${mergeCurrentRevision}`);
            await page.getByRole('button',{name:'Cancelar',exact:true}).click();
          }
          await page.getByTestId('incorporate-question-recovery').click();
          await page.getByTestId('manual-artifact-adoption-warning').waitFor();
          await page.locator('[name="manualArtifactAdoptionReason"]').fill('Incorporo el checkpoint guardado para continuar editándolo como borrador; no lo considero validado.');
          const adoptionResponse=page.waitForResponse(request=>request.url()===adoptionUrl&&request.request().method()==='POST');
          await page.getByRole('button',{name:'Incorporar solo esta pregunta',exact:true}).click();
          const adopted=await adoptionResponse,adoptedBody=await adopted.json();expect(adopted.status(),JSON.stringify(adoptedBody)).toBe(200);
          expect(adoptedBody.adoption.sourceKind).toBe('QUESTION_RECOVERY_CHECKPOINT');
          expect(adoptedBody.adoption.validity).toBe('NOT_VALIDATED');expect(adoptedBody.adoption.publication).toBe('NOT_AUTHORIZED');
          expect(adoptedBody.draft.status).toBe('DRAFT');expect(adoptedBody.draft.pedagogicalReviewState).not.toBe('CURRENT');
          if(isHistorical){
            expect(adoptedBody.draft.revision).toBe(mergeCurrentRevision+1);
            expect(adoptedBody.draft.title).toBe('Borrador concurrente · revisión 3');
            expect(adoptedBody.draft.config.teacherRecoveryNote).toBe('Nota guardada en revisión 3');
          }
          const target=projectedPartial.questionRecovery.target,item=projectedPartial.questionRecovery.item;
          expect(adoptedBody.draft.config.phases[target.phaseIndex].items[target.itemIndex].id).toBe(item.id);
          expect(adoptedBody.draft.config.phases[target.phaseIndex].items[target.itemIndex].question).toBe(item.question);
          const repeated=await ctx.request.post(adoptionUrl,{data:adopted.request().postDataJSON()});
          expect(repeated.status()).toBe(200);expect((await repeated.json()).alreadyIncorporated).toBe(true);
          row=await load();expect(row.checkpoints.manualArtifactAdoption.sourceKind).toBe('QUESTION_RECOVERY_CHECKPOINT');
          expect(row.checkpoints.manualArtifactAdoption.validity).toBe('NOT_VALIDATED');
          expect(row.checkpoints.executionBudget.budget.entries).toHaveLength(budgetEntryCount);
          expect(events).toEqual(stagesBeforeAdoption);expect(harness.aiRequestCount).toBe(beforeCalls);
          expect(row.progress.reviewValidity).toBe('NOT_VALIDATED');expect(row.progress.actionAvailability.publish).toBe(false);
          expect(publications).toHaveLength(0);
          if(isHistorical){
            const changedConfig=structuredClone(adoptedBody.draft.config),changedItem=changedConfig.phases[target.phaseIndex].items[target.itemIndex];
            changedItem.question='Edición docente concurrente en el mismo destino recuperado.';
            const changed=await ctx.request.put(draftUrl,{data:{expectedRevision:adoptedBody.draft.revision,title:adoptedBody.draft.title,
              subjectId:adoptedBody.draft.subjectId,config:changedConfig,publication:adoptedBody.draft.publication}});
            expect(changed.status(),await changed.text()).toBe(200);const changedDraft=(await changed.json()).draft;
            const collision=await ctx.request.post(adoptionUrl,{data:{expectedRevision:changedDraft.revision,artifactHash:sourceHash,
              requestId:crypto.randomUUID(),reason:'La edición docente del mismo destino debe prevalecer.'}});
            expect(collision.status()).toBe(409);expect((await collision.json()).code).toBe('AUTHORING_RECOVERY_ITEM_CONFLICT');
            const unchangedAfterConflict=(await (await ctx.request.get(draftUrl)).json()).draft;
            expect(unchangedAfterConflict.revision).toBe(changedDraft.revision);
            expect(unchangedAfterConflict.config.phases[target.phaseIndex].items[target.itemIndex].question).toBe(changedItem.question);
          }
        }else if(locale){
          const originalScenario=row.checkpoints.questionRecovery.value.item.scenario;
          await expect(page.getByTestId('recovery-next-step')).toContainText(locale.label);
          await page.getByTestId('recheck-guidance').click();
          expect(harness.aiRequestCount).toBe(beforeCalls);
          const resumed=page.waitForResponse(r=>r.url().endsWith('/resume')&&r.request().method()==='POST');
          await page.getByRole('dialog').getByRole('button',{name:'Validar y continuar',exact:true}).click();
          const result=await resumed;
          expect(result.status(),await result.text()).toBe(202);
          expect(result.request().postDataJSON().recovery.fields).toEqual({scenario:originalScenario});
          await expect.poll(async()=>(await load()).status,{timeout:35000}).not.toBe('PENDING');row=await load();
          expect(row.status,JSON.stringify(row.progress)).toBe('COMPLETED');
          expect(row.candidate.phases[0].items[1].scenario).toBe(originalScenario);
          expect(row.checkpoints.stage_QUESTION_ITEM_phase_1_item_3.localizedGuidance).toBe(true);
          expect(promptLabels).toEqual([true,true,true]);
          expect(row.candidate.phases[0].items[2].scenario).toContain(locale.guide);
          expect(row.candidate.phases[0].items.map(item=>item.question)).toEqual(content.questions);
          for(const item of row.candidate.phases[0].items)expect(item.hints).toEqual(content.hints);
          expect(row.candidate.phases[0].items[0]).toEqual(originalQ1);
          expect(events.filter(e=>e.startsWith('act_resource_'))).toEqual(['act_resource_1','act_resource_2','act_resource_3']);
          for(const [key,value] of Object.entries(originalStages))expect(row.checkpoints[key]).toEqual(value);
          await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
        }else if(resourceMode==='recover-cancel'){
          await page.getByTestId('authoring-question-recovery').getByRole('button',{name:'Cancelar y conservar evidencia'}).click();
          const cancelConfirmation=page.getByRole('dialog',{name:'Cancelar generación'});
          await expect(cancelConfirmation).toBeVisible();
          await cancelConfirmation.getByRole('button',{name:'Cancelar generación',exact:true}).click();
          await expect.poll(async()=>(await load()).status).toBe('CANCELLED');
          expect(harness.aiRequestCount).toBe(beforeCalls);row=await load();
        }else{
          await page.getByTestId('authoring-correct-question').click();
          let form=page.locator('#overlay form');
          if(resourceMode==='recover-numeric'){
            await form.locator('[name="recoveryReason"]').fill('La discrepancia se conserva para revisarla; no se declara correcta.');
            const pendingSave=page.waitForResponse(r=>r.url().endsWith('/resume')&&r.request().method()==='POST');
            await form.getByRole('button',{name:'Guardar corrección y validar',exact:true}).click();const savedResponse=await pendingSave;expect(savedResponse.status()).toBe(200);
            const saved=(await savedResponse.json()).operation;expect(saved.status).toBe('FAILED');expect(saved.progress.questionRecovery.issues.length).toBeGreaterThan(0);
            expect(harness.aiRequestCount).toBe(beforeCalls);
            const pendingBody=savedResponse.request().postDataJSON();expect(await guarded(pendingBody)).toBe('ACCEPTED');
            await page.reload();await page.waitForFunction(()=>App.S().session?.auth===true);
            await seedAuthoringPageContext(page,{sectionId,subjectId,competencyId,subjectName:'Física Clásica CT12'});
            await page.locator('[data-act="crOpenDraft"][data-draft="'+op.draftId+'"]').click();
            await page.getByTestId('authoring-correct-question').click();form=page.locator('#overlay form');
          }
          await form.locator('[name="supportValues"]').fill(q2Fixture.supportPlan.rows.map((r,i)=>r[0]+' | '+(i===1?'1,901196':i===3?'2,101204':r[1])).join('\n'));
          await form.locator('[name="recoveryScenario"]').fill(q2Fixture.scenario.replace('1,940','1,901196').replace('2,060','2,101204'));
          await form.locator('[name="recoveryExpected"]').fill("g'(x) = 12x² − 2. g'(1) = 10. La pendiente cercana es 10,0004.");
          await form.locator('[name="recoveryReason"]').fill('Corregir tabla, copia del caso y referencia; conservar las demás preguntas.');
          await page.screenshot({path:testInfo.outputPath('correction-form.png'),fullPage:true});
          const resumed=page.waitForResponse(r=>r.url().endsWith('/resume')&&r.request().method()==='POST');
          await form.getByRole('button',{name:'Guardar corrección y validar',exact:true}).click();
          const resumeResponse=await resumed;expect(resumeResponse.status()).toBe(202);const resumedOp=(await resumeResponse.json()).operation;
          expect(resumedOp.status,JSON.stringify(resumedOp.progress)).toBe('PENDING');
          expect(await guarded(resumeResponse.request().postDataJSON())).toBe('ACCEPTED');
          await expect.poll(async()=>(await load()).status,{timeout:35000}).not.toBe('PENDING');row=await load();
          expect(row.status,JSON.stringify(row.progress)).toBe('COMPLETED');
          expect(row.candidate.phases[0].items).toHaveLength(3);expect(row.candidate.phases[0].items[0]).toEqual(originalQ1);
          expect(events.filter(e=>e==='act_resource_1')).toHaveLength(1);expect(events.filter(e=>e==='act_resource_2')).toHaveLength(1);expect(events.filter(e=>e==='act_resource_3')).toHaveLength(1);
          await expect(page.getByTestId('ai-candidate-modal')).toBeVisible();
          expect(row.checkpoints.questionDecisions.at(-1).continued).toBe(true);
          expect(await guarded({...resumeResponse.request().postDataJSON(),recovery:{...resumeResponse.request().postDataJSON().recovery,reason:'Otra decisión posterior'}})).not.toBe('ACCEPTED');
          for(const [key,value] of Object.entries(originalStages))expect(row.checkpoints[key]).toEqual(value);
          numericAudit=row.checkpoints.resourceMath_phase_1_item_2.audit;expect(numericAudit.status).toBe('VERIFIED');
        }
        budget=row.checkpoints.executionBudget.budget;
        expect(budget.entries.slice(0,originalBudget.length)).toEqual(originalBudget);
      }
      const accounting=await reportAiAccountingDelta(harness.pool,tenantId,`${recovering?'P11-R3':'P11-R2'}/FIXTURE/${resourceMode}`,aiUsageBefore);
      const calls=accounting.report.physicalCalls.filter(c=>c.workflowType==='AUTHORING_GENERATION');
      expect(calls.reduce((sum,c)=>sum+c.calls,0)).toBe(budget.entries.length);
      expect(calls.reduce((sum,c)=>sum+c.inputTokens+c.outputTokens,0)).toBe(budget.entries.reduce((sum,e)=>sum+e.usage.inputTokens+e.usage.outputTokens,0));
      const draft=(await harness.pool.query('SELECT status,config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,op.draftId])).rows[0];
      expect(draft.status).toBe('DRAFT');
      if(['recover-adopt','recover-adopt-historical'].includes(resourceMode))expect(draft.config.phases?.[0]?.items?.[1]?.question).toBeTruthy();
      else expect(draft.config.phases||[]).toHaveLength(0);
      writeFileSync(testInfo.outputPath('resource-result.json'),JSON.stringify({row,events,actions,accounting:accounting.report,numericValidation:numericAudit?.status||'FORMAT_INVALID',humanReview:'PENDING',published:false,
        adoptedPartial:['recover-adopt','recover-adopt-historical'].includes(resourceMode),sourceRevision:op.baseRevision,adoptedRevision:resourceMode==='recover-adopt-historical'?op.baseRevision+3:undefined,
        providerCallsAfterAdoption:['recover-adopt','recover-adopt-historical'].includes(resourceMode)?0:undefined,publications},null,2));
      await page.screenshot({path:testInfo.outputPath('resource-dom.png'),fullPage:true});
    }finally{harness.setAuthoringStageHandler(null);await ctx.close();}
  });

  test('Una operación PENDING muestra su estado sin abrir la revisión de candidato', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();

    await page.route('**/api/v1/authoring/drafts/*/generate', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          operation: {
            id: 'aop_pending_fixture',
            status: 'PENDING',
            scope: 'FULL',
            model: 'fixture',
            promptTokens: 0,
            completionTokens: 0
          }
        })
      });
    });
    let pollCount = 0;
    await page.route('**/api/v1/authoring/operations/aop_pending_fixture', async route => {
      pollCount++;
      const pending = pollCount === 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, operation: {
          id: 'aop_pending_fixture', status: pending ? 'PENDING' : 'FAILED', scope: 'FULL',
          stage: 'QUESTION_ITEM', progress: { message: 'Redactando la pregunta 1 de 1.' },
          errorMessage: pending ? null : 'Fixture terminado sin candidato.'
        } })
      });
    });

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
    await page.locator('[data-act=crPlanChat]').click();
    await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
    await page.waitForSelector('[data-testid="ai-generate-modal"]');
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();
    await page.fill('[data-testid="textarea-instruction"]', 'Prueba de estado pendiente');

    const pendingResponse = page.waitForResponse(response =>
      response.url().includes('/api/v1/authoring/drafts/') &&
      response.url().endsWith('/generate') &&
      response.request().method() === 'POST'
    );
    await page.locator('[data-testid="ai-prep-generate"]').click();
    expect((await pendingResponse).status()).toBe(200);

    await expect(page.getByTestId('creator-operation-progress')).toBeVisible();
    await expect(page.getByTestId('creator-operation-progress')).toHaveAttribute('aria-busy','true');
    await expect(page.getByTestId('creator-operation-progress')).toContainText('Daniela está trabajando');
    await expect(page.getByTestId('authoring-generation-progress')).toBeVisible();
    await expect(page.getByTestId('authoring-generation-progress')).toContainText('Redactando la pregunta 1 de 1.');
    await expect(page.getByTestId('authoring-generation-progress')).toContainText('Fixture terminado sin candidato.');
    await expect(page.getByTestId('authoring-generation-progress')).toHaveAttribute('aria-busy','false');
    await expect(page.getByTestId('authoring-generation-progress').locator('.authoring-generation-spinner')).toHaveCount(0);
    await expect(page.getByTestId('creator-operation-progress')).toHaveCount(0);
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).not.toBeVisible();
    await ctx.close();
  });

  test('P12-06b: el progreso muestra trabajo realizado y permite cancelar una operación activa con teclado', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    let cancellationConfirmed = false;
    const progress = {
      message: 'Ajustando la distribución de aprendizaje.', stage: 'PEDAGOGICAL_REPAIR',
      totalItems: 10, verifiedItems: 2, draftedItems: 3, phaseIndex: 0, itemIndex: 2,
      executionSummary: {
        calls: { used: 2, limit: 516 }, corrections: { used: 1, limit: 84 },
        tokens: { used: 117101, limit: 25800000 }
      }
    };
    await page.route('**/api/v1/authoring/drafts/*/generate', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, operation: {
        id: 'aop_p12_06b_active', status: 'PENDING', scope: 'FULL', stage: 'PEDAGOGICAL_REPAIR', progress
      } }) });
    });
    await page.route('**/api/v1/authoring/operations/aop_p12_06b_active/cancel', async route => {
      cancellationConfirmed = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'CANCELLED' }) });
    });
    await page.route('**/api/v1/authoring/operations/aop_p12_06b_active', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, operation: {
        id: 'aop_p12_06b_active', status: cancellationConfirmed ? 'CANCELLED' : 'PENDING', scope: 'FULL',
        stage: 'PEDAGOGICAL_REPAIR', progress
      } }) });
    });

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
    await page.locator('[data-act=crPlanChat]').click();
    await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
    await page.waitForSelector('[data-testid="ai-generate-modal"]');
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();
    await page.fill('[data-testid="textarea-instruction"]', 'P12-06b: prueba sintética de progreso y cancelación');
    const pendingResponse = page.waitForResponse(response => response.url().includes('/api/v1/authoring/drafts/') && response.url().endsWith('/generate') && response.request().method() === 'POST');
    await page.locator('[data-testid="ai-prep-generate"]').click();
    expect((await pendingResponse).status()).toBe(200);

    const banner = page.getByTestId('creator-operation-progress');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Curso: Física Clásica CT12');
    await expect(banner).toContainText('Taller: Taller sin título');
    await expect(banner).toContainText('2 llamadas ejecutadas');
    await expect(banner).toContainText('1 corrección realizada');
    await expect(banner).toContainText('2 verificadas · 3 redactadas · 7 sin iniciar');
    await expect(banner).not.toContainText('/516');
    await expect(banner).not.toContainText('/84');
    const cancel = page.getByTestId('creator-cancel-generation');
    await expect(cancel).toBeVisible();
    const currentDraftId = await page.evaluate(() => window.App.S().creator.draftId);
    await page.getByRole('button', { name: 'Volver al editor' }).click();
    await expect(page.locator('.stepper')).toBeVisible();
    await expect(page.getByTestId('creator-operation-progress')).toBeVisible();
    await page.getByRole('button', { name: 'Empezar de nuevo' }).click();
    expect(await page.evaluate(() => window.App.S().creator.draftId)).toBe(currentDraftId);
    await expect(page.getByTestId('creator-cancel-generation')).toBeVisible();
    await cancel.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Cancelar generación' });
    await expect(dialog).toBeVisible();
    const confirm = dialog.getByRole('button', { name: 'Cancelar generación' });
    await confirm.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => cancellationConfirmed).toBe(true);
    await expect(page.getByTestId('creator-operation-progress')).toHaveCount(0, { timeout: 10000 });
    await expect(page.getByTestId('ai-candidate-modal')).not.toBeVisible();
    await ctx.close();
  });

  test('Un fallo de generación vuelve a habilitar el botón y solo reintenta con click explícito', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const requests = [];
    await page.route('**/api/v1/authoring/drafts/*/generate', async route => {
      const body = route.request().postDataJSON();
      const path = new URL(route.request().url()).pathname;
      requests.push({ path, body });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, operation: {
        id: `aop_failed_fixture_${requests.length}`, status: 'FAILED', scope: 'FULL', model: 'fixture',
        errorMessage: 'Límite diario de autoría (995752 / 1000000 tokens).', progress: { stage: 'DESIGN', errorCode: 'QUOTA_EXCEEDED',message:'Límite diario de autoría (995752 / 1000000 tokens).',
          artifactState: 'NO_COMPLETE_CANDIDATE', recoverable: false, resumeAvailable: false }
      } }) });
    });
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);
      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
      await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
      await page.locator('[data-act=crPlanChat]').click();
      await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
      await page.waitForSelector('[data-testid="ai-generate-modal"]');
      await page.locator('[data-testid="ai-prep-tab-generate"]').click();
      await page.locator('[data-testid="textarea-instruction"]').fill('Conservar esta orientación entre intentos explícitos.');
      const emptyBefore=await page.evaluate(()=>({phases:App.S().creator.cfg.phases||[],rubric:App.S().creator.cfg.rubricCriteria||[]}));
      expect(emptyBefore.phases).toEqual([]);

      const generate = page.locator('[data-testid="ai-prep-generate"]');
      await generate.click();
      await expect.poll(() => page.evaluate(() => window.App.S().creator.generationDiagnostic?.status)).toBe('FAILED');
      await expect(generate).toBeEnabled();
      await expect.poll(() => page.evaluate(() => window.App.ui.f.aiPreparation.generating)).toBe(false);
      await expect.poll(() => page.evaluate(() => window.App.ui.f.aiPreparation.values.instruction))
        .toBe('Conservar esta orientación entre intentos explícitos.');
      expect(requests).toHaveLength(1);

      await page.locator('[data-act="crAiPrepClose"]').click();
      expect(await page.evaluate(()=>({phases:App.S().creator.cfg.phases||[],rubric:App.S().creator.cfg.rubricCriteria||[]}))).toEqual(emptyBefore);
      const emptySaved=(await harness.pool.query('SELECT config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,await page.evaluate(()=>App.S().creator.draftId)])).rows[0].config;
      expect(emptySaved.phases||[]).toEqual([]);expect(emptySaved.rubricCriteria||[]).toEqual([]);
      await expect(page.getByTestId('authoring-quota-detail')).toContainText('995752 / 1000000');
      await expect(page.getByTestId('authoring-generation-diagnostic')).toContainText('El intento anterior');
      await page.getByRole('button',{name:'Preparar un nuevo intento',exact:true}).click();
      await expect(page.locator('[data-testid="textarea-instruction"]')).toHaveValue('Conservar esta orientación entre intentos explícitos.');
      expect(requests).toHaveLength(1,'preparar el reintento no llama al proveedor ni crea otra operación');

      await generate.click();
      await expect.poll(() => requests.length).toBe(2);
      await expect(generate).toBeEnabled();
      expect(requests[1].path).toBe(requests[0].path);
      expect(requests[1].body.idempotencyKey).not.toBe(requests[0].body.idempotencyKey);
      expect(requests[1].body.instruction).toBe(requests[0].body.instruction);
      await page.waitForTimeout(100);
      expect(requests).toHaveLength(2, 'no debe iniciar reintentos automáticos después del segundo fallo');
    } finally {
      await ctx.close();
    }
  });

  test('Paso 2: Aplicación de candidato IA, edición docente manual y no publicación implícita', async ({ browser }) => {
    test.setTimeout(180000);
    const orientationText='Orientación: identifica primero la incógnita y la operación inversa; no anticipes el valor.';
    const instructionEvidence='Incluye antes de la consigna una orientación concreta para el estudiante, sin revelar la respuesta.';
    const stageCalls=[],reviewUnits=[],repairPaths=[],planRepairFindings=[],questionItemTargets=[],repairTrace=[];let initialScenario='',expectedScenario='',workshopReviews=0;
    const answerRevealingHint='La respuesta es x = 3.';
    const repairedHint='Comprueba cómo se relacionan los términos antes de decidir el valor de la incógnita.';
    harness.setAuthoringStageHandler(({stage,unit,defaultResponse,userPrompt,systemPrompt})=>{
      stageCalls.push(stage);
      if(stage==='DESIGN'){
        const response=structuredClone(defaultResponse);
        // Keep the positive apply journey within the shared default repair limit:
        // this case exercises two question repairs, so the plan starts structurally valid.
        response.design.caseAnchor??='';
        response.design.caseFactLedger??=[];
        for(const phase of response.design.phasePlan||[])for(const activity of phase.activities||[]){
          activity.caseFactIds??=[];
          activity.curriculum??={};
          activity.curriculum.competencyIds=[...new Set([...(activity.curriculum.competencyIds||[]),competencyId])];
        }
        response.design.phasePlan[0].activities[0].preparation.support=orientationText;
        return response;
      }
      if(stage==='DESIGN_REVIEW'){
        const issue=structuredClone(c00ReviewReplay.finalOrientationConcern);
        Object.assign(issue,{severity:'WARN',code:'DEMAND_CONFLICT',concern:'FUTURE_PRESENTATION',basis:'FUTURE_PRESENTATION_ABSENT',
          deferTo:'WORKSHOP_REVIEW',path:'phasePlan[0].activities[0].preparation.support',quote:orientationText,
          message:'La ubicación de la orientación pertenece a la etapa que redacta y revisa la pregunta; PLAN conserva la intención para materializarla después.',
          suggestedAction:'Comprueba en WORKSHOP_REVIEW que scenario comience con una orientación concreta y sin respuesta.'});
        issue.evidenceRefs=[{source:'INSTRUCTION',path:'instruction',quote:instructionEvidence}];
        return {review:{status:'NEEDS_REVIEW',issues:[issue]}};
      }
      if(stage==='QUESTION_ITEM'){
        const response=structuredClone(defaultResponse);
        const contractLine=userPrompt.match(/Contrato interno \(solo lectura\): ([^\r\n]+)/);
        const activityLine=userPrompt.match(/Ficha de actividad congelada: ([^\r\n]+)/);
        questionItemTargets.push({contract:contractLine?JSON.parse(contractLine[1]):null,activity:activityLine?JSON.parse(activityLine[1]):null,
          returnedActivityId:response.item?.activityId});
        initialScenario=String(response.item?.scenario||'');
        expectedScenario=`${orientationText}\n\n${initialScenario}`;
        response.item.hints[1]=answerRevealingHint;
        return response;
      }
      if(stage==='ITEM_ASSESSMENT'){
        const response=structuredClone(defaultResponse);
        response.supportHints=['¿Qué operación deshace la suma de 2?',answerRevealingHint,'Comprueba el resultado en la igualdad original.']
          .map((text,index)=>({id:`ct12_hint_${index+1}`,level:index+1,strategy:'GUIDED_QUESTION',status:'DRAFT',text}));
        return response;
      }
      if(stage==='COHERENCE_REVIEW'){
        expect((systemPrompt.match(/Política de preparación v2/g)||[]).length).toBe(1);
        const trace=JSON.parse(userPrompt);
        const sourceFor=(field,text)=>reviewSources(trace).find(source=>source.field===field&&(!text||source.text===text));
        expect(reviewSources(trace).every(source=>source.sourceId.startsWith('src_')&&!('canonicalPath' in source))).toBe(true);
        reviewUnits.push(trace.reviewUnit?.kind);
        workshopReviews++;
        if(workshopReviews===1){
          const content=trace.content;
          const scenarioSource=sourceFor('scenario',initialScenario),supportSource=sourceFor('workshop_field',orientationText),questionSource=sourceFor('question',content.phases[0].items[0].question);
          return {review:{status:'NEEDS_REVIEW',issues:[{
          severity:'BLOCKER',code:'PREPARATION_NOT_MATERIALIZED',concern:'FUTURE_PRESENTATION',basis:'FUTURE_PRESENTATION_ABSENT',
          preparation:{kind:'MISSING',supportKind:'GENERAL_RULE',relation:'BACKGROUND',action:'MATERIALIZE'},
          sourceId:scenarioSource.sourceId,quote:initialScenario,
          evidenceRefs:[
            {source:'WORKSHOP',sourceId:supportSource.sourceId,quote:orientationText},
            {source:'WORKSHOP',sourceId:questionSource.sourceId,quote:content.phases[0].items[0].question}
          ],
          message:'La orientación planificada no aparece como primer párrafo dirigido al estudiante.',
          suggestedAction:'Anteponer al scenario la orientación breve indicada en preparation.support, sin incluir la respuesta.'
        }]}};
        }
        if(workshopReviews===2){
          const request=JSON.parse(userPrompt);
          const scenarioSource=sourceFor('scenario',expectedScenario);
          expect(scenarioSource,'la revisión conserva la fuente canónica exacta del escenario parcheado').toBeDefined();
          expect(request.content.phases[0].items[0].scenario).toBe(`[source: ${scenarioSource.sourceId}]`,
            'la proyección compacta apunta a la fuente canónica producida por el patch aplicado');
          expect(scenarioSource.text).toBe(expectedScenario);
          const staleC07Quote='La derivada de x^n es n·x^(n−1).';
          const questionSource=sourceFor('question',request.content.phases[0].items[0].question),expectedSource=sourceFor('expected_solution','x = 3');
          const requirement=request.content.phases[0].items[0].assessmentSpec?.requirements?.[0];
          const requirementSource=requirement&&sourceFor('workshop_field',requirement.description);
          if(requirement)expect(requirementSource).toBeDefined();
          return {review:{status:'NEEDS_REVIEW',issues:[{
            severity:'BLOCKER',code:'PREPARATION_REVEALS_ANSWER',concern:'FUTURE_PRESENTATION',basis:'CURRENT_PLAN_CONTRADICTION',
            preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'REMOVE_EXPOSURE'},
          sourceId:scenarioSource.sourceId,quote:staleC07Quote,
            evidenceRefs:[
            {source:'WORKSHOP',sourceId:questionSource.sourceId,quote:request.content.phases[0].items[0].question},
            {source:'WORKSHOP',sourceId:expectedSource.sourceId,quote:'x = 3'},
            ...(requirementSource?[{source:'WORKSHOP',sourceId:requirementSource.sourceId,quote:requirement.description}]:[])
            ],
            message:'Replay C07: cita una orientación de una revisión anterior al patch.',
            suggestedAction:'No uses la cita antigua; revisa el estado actual.'
          }]}};
        }
        if(workshopReviews===3){
          const request=JSON.parse(userPrompt);
          expect(request.previousReviewError).toMatch(/quote-not-in-source/);
          expect(request.citationRules.rejectedReview.issues).toHaveLength(1);
          expect(Object.hasOwn(request.citationRules.rejectedReview.issues[0],'path')).toBe(false);
          const hintSource=sourceFor('hint_or_guidance',answerRevealingHint),questionSource=sourceFor('question',request.content.phases[0].items[0].question),expectedSource=sourceFor('expected_solution','x = 3');
          const requirement=request.content.phases[0].items[0].assessmentSpec?.requirements?.[0];
          const requirementSource=requirement&&sourceFor('workshop_field',requirement.description);
          if(requirement)expect(requirementSource).toBeDefined();
          return {review:{status:'NEEDS_REVIEW',issues:[{
          severity:'WARN',code:'HINT_SCOPE',sourceId:hintSource.sourceId,quote:answerRevealingHint,
          preparation:{kind:'EXPOSURE',supportKind:'TARGET_SOLUTION',relation:'ASSESSED_PRODUCT',action:'MATERIALIZE'},
          evidenceRefs:[
            {source:'WORKSHOP',sourceId:questionSource.sourceId,quote:request.content.phases[0].items[0].question},
            {source:'WORKSHOP',sourceId:expectedSource.sourceId,quote:'x = 3'},
            {source:'WORKSHOP',sourceId:hintSource.sourceId,quote:answerRevealingHint},
            ...(requirementSource?[{source:'WORKSHOP',sourceId:requirementSource.sourceId,quote:requirement.description}]:[])
          ],
          message:'La pista de nivel 2 revela la respuesta antes del intento.',
          suggestedAction:'Reescribe solo esa pista para orientar sin anticipar el resultado.'
          }]}};
        }
        return {review:{status:'PASS',issues:[]}};
      }
      if(stage==='PEDAGOGICAL_REPAIR'){
        const request=JSON.parse(userPrompt);
        repairTrace.push({scope:Array.isArray(request.content?.phasePlan)?'DESIGN':'WORKSHOP',unit,
          issues:(request.issues||[]).map(issue=>typeof issue==='string'?issue.slice(0,300):{code:issue.code,path:issue.path,reason:issue.reason})});
        // This synthetic course selects one competency. The fixture's initial
        // plan intentionally omits its mapping, so repair only that cited gap
        // before the question-writing stage; retain the plan's other fields.
        if(Array.isArray(request.content?.phasePlan)){
          const issues=(request.issues||[]).map(String);
          const competencyGap=issues.find(issue=>issue.includes('competencyIds')&&issue.includes(competencyId));
          if(competencyGap){
            planRepairFindings.push(competencyGap);
            const repaired=structuredClone(request.content);
            for(const phase of repaired.phasePlan)for(const activity of phase.activities||[]){
              activity.curriculum??={};
              activity.curriculum.competencyIds=[...new Set([...(activity.curriculum.competencyIds||[]),competencyId])];
            }
            return {design:repaired};
          }
          if(defaultResponse?.design?.phasePlan)return defaultResponse;
          return {design:request.content};
        }
        const issues=request.issues||[];
        repairPaths.push(...issues.map(issue=>issue.path));
        if(issues.some(issue=>issue.path==='phases[0].items[0].assessmentSpec.supportHints[1].text')){
          const repairedItem=request.content.phases[0].items[0];
          expect(issues[0]).toMatchObject({code:'PREPARATION_REVEALS_ANSWER',severity:'BLOCKER',preparation:{action:'REMOVE_EXPOSURE'}});
          expect(repairedItem.expectedSolution).toBe('x = 3');
          expect(repairedItem.assessmentSpec.requirements.length).toBeGreaterThan(0);
          expect(request.repairGuidance.join('\n')).toMatch(/(?:no|ni) cambies la evaluaci[oó]n/i);
          return {patches:[{path:'phases[0].items[0].assessmentSpec.supportHints[1].text',value:repairedHint}]};
        }
        return {patches:[{path:'phases[0].items[0].scenario',value:expectedScenario}]};
      }
      return undefined;
    });
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const publicationRequests=[];page.on('request',request=>{if(/\/publish(?:\/|$)/.test(request.url()))publicationRequests.push(request.url())});

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');
    await page.locator('button[data-act="crSetMode"][data-m="AI"]').click();
    await page.locator('[data-act=crPlanChat]').click();

    // Abrir asistente IA y generar FULL
    const aiBtn = page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]');
    await aiBtn.click();

    await page.waitForSelector('[data-testid="ai-generate-modal"]');
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();
    await page.fill('[data-testid="textarea-instruction"]', `EH05_V4: Generar taller cinemático con procedimiento y resultado independientes. ${instructionEvidence}`);
    await page.locator('[data-testid="ai-prep-generate"]').click();

    await page.waitForFunction(()=>{
      const creator=window.App.S().creator;
      return Boolean(creator.pendingOperation?.id||(creator.generationDiagnostic?.status==='FAILED'&&creator.generationDiagnostic?.operationId));
    },null,{timeout:20000});
    const generationUiState=await page.evaluate(()=>({pendingId:window.App.S().creator.pendingOperation?.id||null,
      diagnostic:window.App.S().creator.generationDiagnostic||null}));
    const submittedOperationId=generationUiState.pendingId||generationUiState.diagnostic?.operationId;
    if(generationUiState.diagnostic?.status==='FAILED'){
      const failed=(await harness.pool.query('SELECT status,stage,error_message,progress,checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,submittedOperationId])).rows[0];
      const checkpoints=typeof failed?.checkpoints==='string'?JSON.parse(failed.checkpoints):failed?.checkpoints||{};
      const progress=typeof failed?.progress==='string'?JSON.parse(failed.progress):failed?.progress||{};
      throw new Error(`P10-05 positive apply failed before candidate: ${JSON.stringify({stageCalls,workshopReviews,repairPaths,planRepairFindings,repairTrace,
        operation:{status:failed?.status,stage:failed?.stage,error:failed?.error_message,errorCode:progress.errorCode},
        repairBudget:checkpoints.reviewRepairBudget})}`);
    }
    await expect.poll(async()=>{
      const row=(await harness.pool.query(
        'SELECT status,error_message FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,submittedOperationId]
      )).rows[0];
      if(row?.status==='FAILED')throw new Error(`La generación falló en el worker: ${row.error_message}`);
      return row?.status;
    },{timeout:80000}).toBe('COMPLETED');

    // Esperar candidato y aplicar
    await page.waitForSelector('[data-testid="ai-candidate-modal"]');
    const completedOperationId=await page.evaluate(()=>window.App.S().creator.pendingOperation?.id);
    expect(completedOperationId).toBe(submittedOperationId);
    const completedOperation=(await harness.pool.query(
      'SELECT status,progress,candidate,checkpoints,draft_id,base_revision FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,completedOperationId]
    )).rows[0];
    expect(completedOperation?.status).toBe('COMPLETED');
    const draftId=completedOperation.draft_id,draftRevision=Number(completedOperation.base_revision);
    const operationProgress=typeof completedOperation.progress==='string'?JSON.parse(completedOperation.progress):completedOperation.progress;
    const operationCandidate=typeof completedOperation.candidate==='string'?JSON.parse(completedOperation.candidate):completedOperation.candidate;
    expect(operationCandidate.phases[0].items[0].scenario).toBe(expectedScenario);
    expect(operationCandidate.phases[0].items[0].expectedSolution).toBe('x = 3');
    expect(operationCandidate.phases[0].items[0].scenario).not.toContain('x = 3');
    expect(operationCandidate.phases[0].items[0].hints[1]).toBe(repairedHint);
    expect(operationCandidate.phases[0].items[0].assessmentSpec.supportHints[1]).toMatchObject({id:'ct12_hint_2',level:2,text:repairedHint});
    expect(stageCalls.filter(stage=>stage==='DESIGN_REVIEW')).toHaveLength(1);
    expect(questionItemTargets).toHaveLength(1);
    expect(questionItemTargets[0].contract).toMatchObject({stage:'QUESTION_ITEM',output:{kind:'QUESTION_ITEM',itemCount:1},target:{activityId:questionItemTargets[0].activity.activityId}});
    expect(questionItemTargets[0].returnedActivityId).toBe(questionItemTargets[0].activity.activityId);
    expect(planRepairFindings).toHaveLength(0,'el escenario positivo no debe pedir una tercera reparación tras el límite compartido');
    expect(operationCandidate.phases.flatMap(phase=>phase.items).every(item=>item.activityPlan?.curriculum?.competencyIds?.includes(competencyId))).toBe(true);
    console.log('[P10-05 apply review vector]',JSON.stringify({workshopReviews,reviewUnits,
      calls:stageCalls.filter(stage=>stage==='COHERENCE_REVIEW'),repairs:repairPaths}));
    expect(stageCalls.filter(stage=>stage==='COHERENCE_REVIEW')).toHaveLength(5,
      '4 revisiones locales con el retry de cita y una revisión RELATIONS; los recibos evitan repetir la revisión local al cierre');
    expect(operationCandidate.pedagogicalReview.manifest.units).toHaveLength(1);
    const checkpointReviews=Object.values(completedOperation.checkpoints).filter(row=>row?.stage==='COHERENCE_REVIEW');
    expect(checkpointReviews.length).toBeGreaterThanOrEqual(5);
    expect(checkpointReviews.every(row=>row.reviewInput?.userPrompt&&row.promptHash&&row.usage)).toBe(true);
    expect(stageCalls.indexOf('ITEM_ASSESSMENT')).toBeLessThan(stageCalls.indexOf('COHERENCE_REVIEW'));
    expect(operationCandidate.pedagogicalReview.manifest.units[0].state).toBe('PASS');
    expect(operationCandidate.pedagogicalReview.manifest.relations.state).toBe('PASS');
    expect(workshopReviews).toBe(5);
    expect(reviewUnits).toEqual(['ITEM','ITEM','ITEM','ITEM','RELATIONS']);
    expect(stageCalls.indexOf('DESIGN_REVIEW')).toBeLessThan(stageCalls.indexOf('QUESTION_ITEM'));
    expect(stageCalls.indexOf('QUESTION_ITEM')).toBeLessThan(stageCalls.indexOf('COHERENCE_REVIEW'));
    expect(repairPaths).toEqual(['phases[0].items[0].scenario','phases[0].items[0].assessmentSpec.supportHints[1].text']);
    const diagnostics=operationProgress?.authoringDiagnostics?.findings||[];
    expect(diagnostics.some(finding=>finding.code==='PREPARATION_NOT_MATERIALIZED'&&finding.severity==='ERROR')).toBe(false);
    const applyBtn = page.locator('[data-testid="btn-apply-candidate"]');
    await expect(applyBtn).toBeVisible();
    await expect(page.getByTestId('candidate-field-selection')).toBeVisible();
    await expect(page.locator('[data-candidate-field="title"]')).toBeChecked();
    await expect(page.locator('[data-candidate-field="phases"]')).toBeChecked();
    const candidatePreview = await page.evaluate(() => ({ title: window.App.S().creator.pendingOperation?.candidate?.title, exampleQ: window.App.S().creator.pendingOperation?.candidate?.exampleQ }));
    expect(candidatePreview.title).toBe('Taller Generado por Mock');
    expect(candidatePreview.exampleQ).toBe('Si x + 2 = 5, ¿qué operación permite despejar x?');
    const applyUrl=`${harness.webUrl}/api/v1/authoring/operations/${completedOperationId}/apply`;
    let applyResponseDropped=false;
    await page.route(applyUrl,async route=>{
      if(applyResponseDropped)return route.continue();
      applyResponseDropped=true;
      const response=await route.fetch();expect(response.status()).toBe(200);
      await route.abort('failed');
    });
    await applyBtn.click();

    // El servidor aplica el candidato, pero el navegador pierde la respuesta.
    // La UI consulta el recibo durable y el borrador antes de sugerir reintentar.
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).not.toBeVisible();
    await expect(page.getByTestId('candidate-application-receipt')).toContainText('aplicada');
    await expect(page.locator('[data-testid="ai-prep-tab-purpose"]')).toHaveCount(0);
    await expect(page.getByTestId('candidate-application-receipt')).toContainText(`revisión ${draftRevision+1}`);
    const applicationReceipt=await page.evaluate(async id=>(await App.api.get(`/api/v1/authoring/operations/${id}`)).operation.applicationReceipt,completedOperationId);
    expect(applicationReceipt).toMatchObject({operationId:completedOperationId,draftId,baseRevision:draftRevision,appliedRevision:draftRevision+1});
    expect(Number.isFinite(applicationReceipt.appliedAt)).toBe(true);
    expect(publicationRequests).toHaveLength(0);

    // El título y fases en el editor reflejan la propuesta aplicada
    await expect(page.locator('input[name="title"]')).toHaveValue('Taller Generado por Mock');
    await expect(page.getByTestId('question-card-0-0')).toContainText('¿Qué operación aplicas en ambos miembros para despejar x y cuánto vale si x + 2 = 5?');
    const generatedV4=await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0]);
    expect(generatedV4.scenario).toBe(expectedScenario);
    expect(generatedV4.assessmentSpec.version).toBe(4);
    expect(generatedV4.assessmentSpec.componentScoring.components.map(component=>component.mathRole)).toEqual(['PROCESS','RESULT']);
    expect(generatedV4.activityPlan.scoringComponents.map(component=>component.evidenceIds)).toEqual([['ev_mock_step'],['ev_mock_result']]);
    const generatedExample = await page.evaluate(() => ({ question: window.App.S().creator.cfg.exampleQ, answer: window.App.S().creator.cfg.exampleA }));
    expect(generatedExample.question).toBe('Si x + 2 = 5, ¿qué operación permite despejar x?');
    expect(generatedExample.answer).toBe('Restar 2 a ambos lados; x = 3.');
    await page.getByRole('tab', { name: /Rúbrica Analítica/ }).click();
    await expect(page.locator('#view')).toContainText('Suma 100 %');
    await page.getByRole('tab', { name: /Fases y Preguntas/ }).click();

    // Docente ajusta el título, las pistas y la explicación sin cambiar la respuesta.
    const updatedTitle = 'Taller Cinemática Ajustado por Docente';
    await page.locator('input[name="title"]').fill(updatedTitle);
    // Keep the accepted prompt and reference answer stable here so the existing
    // local assessment remains valid; this path checks teacher edits to guidance.
    const question = '¿Qué operación aplicas en ambos miembros para despejar x y cuánto vale si x + 2 = 5?';
    await editCreatorItemThroughDom(page, {
      question,
      expected: generatedV4.expectedSolution,
      hints: ['Localiza el término que se suma a x.', 'Aplica la operación inversa a ambos lados.', 'Sustituye el resultado para comprobar la igualdad.'],
      explanation: 'Restar 2 en ambos lados deja x = 3 y la sustitución confirma la igualdad.'
    });
    await editCreatorFieldThroughDom(page, 'example', {
      question: 'Ejemplo revisado: si x + 2 = 5, ¿cómo despejas x?',
      answer: 'Resto 2 a ambos lados y obtengo x = 3.'
    });
    await expect(page.locator('input[name="title"]')).toHaveValue(updatedTitle);
    await expect(page.getByTestId('question-card-0-0')).toContainText(question);
    const savedAfterTeacherEdit = (await harness.pool.query(
      'SELECT config FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',
      [tenantId, await page.evaluate(() => window.App.S().creator.draftId)]
    )).rows[0]?.config;
    const savedEditedItem = (typeof savedAfterTeacherEdit === 'string' ? JSON.parse(savedAfterTeacherEdit) : savedAfterTeacherEdit)?.phases?.[0]?.items?.[0];
    expect(savedEditedItem?.expectedSolution).toBe('x = 3');
    expect(savedEditedItem?.expectedAnswerRegexes).toEqual(generatedV4.expectedAnswerRegexes);
    expect(savedEditedItem?.assessmentSpec?.version).toBe(4);
    expect(savedEditedItem?.assessmentSpec?.componentScoring?.components?.map(component=>component.mathRole)).toEqual(['PROCESS','RESULT']);
    expect(savedEditedItem?.assessmentSpec, JSON.stringify({
      question: savedEditedItem?.question,
      expectedSolution: savedEditedItem?.expectedSolution,
      expectedAnswerRegexes: savedEditedItem?.expectedAnswerRegexes,
      activityPlan: savedEditedItem?.activityPlan,
      assessmentSpec: savedEditedItem?.assessmentSpec
    })).toBeTruthy();

    const editedDraftId=await page.evaluate(()=>window.App.S().creator.draftId);
    await page.reload();
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    // This fixture seeds the active course only in SPA memory. Restore that
    // context after reload so resuming the persisted draft can load its guide.
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),editedDraftId);
    await expect(page.locator('input[name="title"]')).toHaveValue(updatedTitle);
    const reloadedDraft=await page.evaluate(async id=>(await window.App.api.get('/api/v1/authoring/drafts/'+id)).draft,editedDraftId);
    expect(reloadedDraft.title).toBe(updatedTitle);
    expect(reloadedDraft.config.exampleQ).toBe('Ejemplo revisado: si x + 2 = 5, ¿cómo despejas x?');
    expect(reloadedDraft.config.exampleA).toBe('Resto 2 a ambos lados y obtengo x = 3.');
    expect(reloadedDraft.config.phases[0].items[0].assessmentSpec.version).toBe(4);
    expect(reloadedDraft.config.phases[0].items[0].activityPlan.scoringComponents.map(component=>component.mathRole)).toEqual(['PROCESS','RESULT']);
    expect(reloadedDraft.config.phases[0].items[0].scenario).toBe(expectedScenario,'la orientación revisada se conserva al guardar y reabrir el borrador');

    // C04 negative control: an irrecoverable local provider transport failure
    // must surface its diagnostic without changing the saved teacher draft.
    const beforeTerminalFailure=(await harness.pool.query(
      'SELECT version AS revision,status,config::text AS config,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',
      [tenantId,editedDraftId]
    )).rows[0];
    harness.setAuthoringStageHandler(({stage})=>stage==='DESIGN'
      ?{fixtureHttpError:{status:503,message:'Fallo de transporte del proveedor local controlado.'}}
      :undefined);
    const localRequestsBeforeFailure=harness.aiRequestCount;
    await page.locator('button[data-act="crOpenAiModal"][data-scope="FULL"]').click();
    await page.waitForSelector('[data-testid="ai-generate-modal"]');
    // R7 keeps question evidence separate. Select the workshop focus explicitly before testing persistence on failure.
    const explicitFocus=page.locator('#cr-ai-preparation input[name="focus_competencyIds_'+competencyId+'"]');
    await expect(explicitFocus).not.toBeChecked();
    await explicitFocus.check();
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();
    await page.locator('[data-testid="textarea-instruction"]').fill('Fallo controlado de contrato para verificar conservación del borrador.');
    await page.locator('[data-testid="ai-prep-generate"]').click();
    await expect.poll(async()=>{
      const row=(await harness.pool.query(
        'SELECT id FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at DESC LIMIT 1',
        [tenantId,editedDraftId]
      )).rows[0];
      return row?.id!==completedOperationId?row?.id:undefined;
    },{timeout:15000}).toBeTruthy();
    const failedOperationId=(await harness.pool.query(
      'SELECT id FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 ORDER BY created_at DESC LIMIT 1',
      [tenantId,editedDraftId]
    )).rows[0].id;
    await expect.poll(async()=>{
      const row=(await harness.pool.query(
        'SELECT status,error_message,progress FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,failedOperationId]
      )).rows[0];
      if(row?.status==='COMPLETED')throw new Error('El fixture inválido produjo un candidato inesperadamente.');
      return row?.status;
    },{timeout:30000}).toBe('FAILED');
    const failedOperation=(await harness.pool.query(
      'SELECT stage,error_message,progress FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,failedOperationId]
    )).rows[0];
    const failureProgress=typeof failedOperation.progress==='string'?JSON.parse(failedOperation.progress):failedOperation.progress;
    expect(failedOperation.stage).toBe('DESIGN');
    expect(failureProgress.recoverable).toBe(false);
    expect(failureProgress.resumeAvailable).toBe(false);
    expect(harness.aiRequestCount).toBeGreaterThan(localRequestsBeforeFailure);
    expect(harness.aiRequests.slice(localRequestsBeforeFailure).every(request=>request.url==='/v1/chat/completions')).toBe(true);
    await expect.poll(()=>page.evaluate(()=>window.App.S().creator.generationDiagnostic?.errorCode),{timeout:10000})
      .toBe(failureProgress.errorCode);
    await page.locator('[data-act="crAiPrepClose"]').click();
    const failureDiagnostic=page.getByTestId('authoring-generation-diagnostic');
    await expect(failureDiagnostic).toContainText('El contenido guardado del borrador permanece disponible.');
    await expect(failureDiagnostic.getByRole('button',{name:'Reanudar etapas compatibles'})).toHaveCount(0);
    await failureDiagnostic.getByText('Ver diagnóstico y etapas guardadas',{exact:true}).click();
    await expect(failureDiagnostic).toContainText(failureProgress.errorCode);
    const afterTerminalFailure=(await harness.pool.query(
      'SELECT version AS revision,status,config::text AS config,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',
      [tenantId,editedDraftId]
    )).rows[0];
    const beforeFailureConfig=JSON.parse(beforeTerminalFailure.config),afterFailureConfig=JSON.parse(afterTerminalFailure.config);
    const expectedPreflightConfig=structuredClone(beforeFailureConfig);
    expectedPreflightConfig.competencyIds=[competencyId];
    expectedPreflightConfig.curriculumFocus={...(expectedPreflightConfig.curriculumFocus||{}),competencyIds:[competencyId]};
    expect(afterTerminalFailure.revision).toBe(beforeTerminalFailure.revision+1,
      'la preparación persiste una vez la selección curricular antes de enviar la generación');
    expect(afterTerminalFailure.status).toBe(beforeTerminalFailure.status);
    expect(afterFailureConfig).toEqual(expectedPreflightConfig,
      'el error 503 no aplica contenido; solo queda guardada la selección curricular explícita del docente');
    expect(afterTerminalFailure.content_hash).toBe(beforeTerminalFailure.content_hash);

    const workshopCountBeforeReview = Number((await harness.pool.query(
      'SELECT count(*) FROM workshops WHERE tenant_id=$1', [tenantId]
    )).rows[0].count);
    await prepareCreatorPublicationThroughDom(page);
    const reviewResponseWait = page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/authoring/drafts/${editedDraftId}/review`);
    await page.locator('[data-act="crPub"][data-m="review"]').click();
    const reviewResponse = await reviewResponseWait;
    const reviewAfterEdit = await reviewResponse.json();
    expect(reviewResponse.status(),JSON.stringify(reviewAfterEdit)).toBe(200);
    expect(reviewAfterEdit.draft.status).toBe('IN_REVIEW');
    expect(reviewAfterEdit.draft.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // La revisión explícita no publica: el total de talleres debe quedar igual.
    const workshopCountAfterReview = Number((await harness.pool.query(
      'SELECT count(*) FROM workshops WHERE tenant_id=$1', [tenantId]
    )).rows[0].count);
    expect(workshopCountAfterReview, 'Revisar el borrador no debe crear una publicación').toBe(workshopCountBeforeReview);

    // Reuse this exact review snapshot for the fixture approval; do not ask the
    // model to repeat the review just to reach the student-facing lifecycle.
    const approval=await page.evaluate(async({draftId,revision,contentHash})=>window.App.api.post(
      `/api/v1/authoring/drafts/${encodeURIComponent(draftId)}/approve`,{expectedRevision:revision,contentHash}
    ),{draftId:editedDraftId,revision:reviewAfterEdit.draft.revision,contentHash:reviewAfterEdit.draft.contentHash});
    expect(approval.draft.status).toBe('APPROVED');
    expect(approval.draft.approval.contentHash).toBe(reviewAfterEdit.draft.contentHash);
    const publication=await page.evaluate(async({draftId,revision})=>window.App.api.post(
      `/api/v1/authoring/drafts/${encodeURIComponent(draftId)}/publish`,{expectedRevision:revision}
    ),{draftId:editedDraftId,revision:approval.draft.revision});
    expect(publication.assignments?.length).toBeGreaterThan(0);
    const assignmentId=publication.assignments?.[0]?.id;
    expect(assignmentId).toBeTruthy();
    const cycle=await completePublishedWorkshopCycle({browser,harness,assignmentId,studentCookie,teacherCookie,
      expectedQuestion:'¿Qué operación aplicas en ambos miembros para despejar x y cuánto vale si x + 2 = 5?',expectedAnswer:'3'});
    expect(cycle.sessionId).toBeTruthy();

    await ctx.close();
  });

  test('Paso 3: Regeneración selectiva de pistas (HINTS) conserva preguntas y rúbrica', async ({ browser }) => {
    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000
    });
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');

    // Configurar pregunta base y rúbrica en el editor (pestaña proposal)
    await page.evaluate(() => {
      const c = window.App.S().creator;
      c.step = 'proposal';
      c.title = 'Taller Preservación CT12';
      c.cfg.phases = [{
        name: 'Fase Fija',
        items: [{
          id: 'item_fijo_1',
          question: '¿Pregunta Intacta que jamás debe cambiar?',
          expectedAnswerRegexes: ['9.8'],
          hints: ['Pista previa 1', 'Pista previa 2', 'Pista previa 3']
        }]
      }];
      c.cfg.rubricCriteria = [
        { id: 'c1', name: 'Rigor Teórico', weight: 60, desc: 'Conceptos' },
        { id: 'c2', name: 'Procedimiento', weight: 40, desc: 'Cálculos' }
      ];
      window.App.refresh();
    });

    // Abrir asistente con scope HINTS
    const hintsBtn = page.locator('button[data-act="crOpenAiModal"][data-scope="HINTS"]');
    await expect(hintsBtn).toBeVisible();
    await hintsBtn.click();

    await page.waitForSelector('[data-testid="ai-generate-modal"]');
    await page.locator('[data-testid="ai-prep-tab-generate"]').click();
    const scopeSelect = page.locator('[data-testid="select-scope"]');
    await expect(scopeSelect).toHaveValue('HINTS');

    // Generar pistas
    await page.locator('[data-testid="ai-prep-generate"]').click();

    // Esperar candidato HINTS
    await page.waitForSelector('[data-testid="ai-candidate-modal"]');
    await expect(page.locator('[data-testid="candidate-scope"]')).toContainText('HINTS');

    expect(await page.evaluate(()=>App.ui.f.crDirty)).toBe(false);
    // Aplicar
    await page.locator('[data-testid="btn-apply-candidate"]').click();
    await expect(page.locator('[data-testid="ai-candidate-modal"]')).not.toBeVisible();

    // Verificar que la pregunta y la rúbrica NO cambiaron, solo las pistas
    const finalState = await page.evaluate(() => {
      const c = window.App.S().creator;
      return {
        question: c.cfg.phases[0].items[0].question,
        rubric: c.cfg.rubricCriteria,
        hints: c.cfg.phases[0].items[0].hints
      };
    });

    expect(finalState.question).toBe('¿Pregunta Intacta que jamás debe cambiar?');
    expect(finalState.rubric).toEqual([
      { id: 'c1', name: 'Rigor Teórico', weight: 60, desc: 'Conceptos' },
      { id: 'c2', name: 'Procedimiento', weight: 40, desc: 'Cálculos' }
    ]);
    expect(finalState.hints.length).toBe(3);
    expect(finalState.hints).not.toContain('Pista previa 1');

    await ctx.close();
  });

  test('D6: Preview etiqueta estimaciones y no contabiliza scoring determinístico como llamadas IA', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');
    await page.evaluate(({ sectionId, competencyId }) => {
      const c = window.App.S().creator;
      c.sectionId = sectionId;
      c.step = 'test';
      c.title = 'Preview determinístico TT11 L2';
      c.cfg = {
        schemaVersion: 2,
        creationMode: 'MANUAL',
        evalMode: 'Híbrida',
        knowledgeMode: 'AI_ONLY',
        scoringPolicy: 'QUESTION_HELP_V1',
        maxHints: 3,
        exampleA: '3*x^2',
        rubricCriteria: [{ id: 'criterion_preview_l2', name: 'Derivación', weight: 100, desc: 'Aplica la regla de la potencia.' }],
        phases: [{ name: 'Fase 1', items: [{
          id: 'item_preview_l2',
          question: 'Calcula la derivada de x^3.',
          expectedSolution: '3*x^2',
          mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2' },
          expectedAnswerRegexes: ['3\\*x\\^2'],
          hints: ['Identifica el exponente.', 'Multiplica por el exponente.', 'Reduce el exponente en uno.'],
          maxPoints: 10,
          curriculum: { competencyIds: [competencyId], criterionIds: ['criterion_preview_l2'] }
        }] }]
      };
      window.App.refresh();
    }, { sectionId, competencyId });

    const beforeCalls = Number((await harness.pool.query(
      'SELECT count(*) FROM ai_calls WHERE tenant_id=$1', [tenantId]
    )).rows[0].count);
    await page.locator('button[data-act="crSbStart"]').click();
    await expect(page.locator('[data-testid="preview-origin-tag"]')).toContainText('SERVER_PREVIEW_SANDBOX');
    await expect(page.locator('[data-testid="preview-usage-tag"]')).toContainText('0 llamadas IA');
    await expect(page.locator('[data-testid="preview-usage-tag"]')).toContainText('tokens estimados');

    let preview = await page.evaluate(() => window.App.S().creator.previewSession);
    expect(preview.previewUsage.measurement).toBe('ESTIMATE_ONLY');
    expect(preview.previewUsage.providerCalls).toBe(0);
    expect(preview.previewUsage.estimatedTokens).toBe(0);
    const workflowCalls = await harness.pool.query(
      'SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2', [tenantId, preview.previewId]
    );
    expect(Number(workflowCalls.rows[0].count)).toBe(0);

    const turnResponse = page.waitForResponse(response =>
      response.url().includes(`/api/v1/authoring/previews/${preview.previewId}/turn`) &&
      response.request().method() === 'POST'
    );
    await page.locator('#cr-sbin').fill('3*x^2');
    await page.locator('button[data-act="crSbSend"]').click();
    const turnHttpResponse = await turnResponse;
    expect(turnHttpResponse.status()).toBe(200);
    const turnResult = await turnHttpResponse.json();
    const previewStateRow = (await harness.pool.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2', [tenantId, preview.previewId])).rows[0];
    const previewState = typeof previewStateRow?.state === 'string' ? JSON.parse(previewStateRow.state) : previewStateRow?.state;
    expect(turnResult.currentItem?.status).toBe('CORRECT');
    expect(turnResult.currentItem?.points).toBe(10);
    expect(previewState?.items?.[0]?.verification?.status).toBe('CORRECT');
    await expect(page.locator('[data-testid="preview-score-tag"]')).toContainText('10/10');
    preview = await page.evaluate(() => window.App.S().creator.previewSession);
    expect(preview.origin).toBe('SERVER_PREVIEW_SANDBOX');
    expect(await page.evaluate(() => window.App.S().creator.sbEval)).toBeFalsy();
    await expect(page.getByText(/Nota sugerida RubricEngine/)).toHaveCount(0);
    expect(preview.previewUsage.measurement).toBe('ESTIMATE_ONLY');
    expect(preview.previewUsage.providerCalls).toBe(0);
    expect(preview.previewUsage.estimatedTokens).toBe(0);
    expect(Number((await harness.pool.query(
      'SELECT count(*) FROM ai_calls WHERE tenant_id=$1', [tenantId]
    )).rows[0].count)).toBe(beforeCalls);

    await ctx.close();
  });

  test('D6: fallos de preview no activan tutoría ni evaluación local', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName: 'Física Clásica CT12' });
    await page.waitForSelector('.stepper');
    await page.evaluate(({ sectionId, competencyId }) => {
      const c = window.App.S().creator;
      c.sectionId = sectionId;
      c.step = 'test';
      c.title = 'Preview fail closed TT10A-C03';
      c.cfg = {
        schemaVersion: 2, creationMode: 'MANUAL', evalMode: 'Híbrida', knowledgeMode: 'AI_ONLY',
        scoringPolicy: 'QUESTION_HELP_V1', maxHints: 3, exampleA: '3*x^2',
        rubricCriteria: [{ id: 'criterion_fail_closed', name: 'Derivación', weight: 100, desc: 'Aplica la regla de la potencia.' }],
        phases: [{ name: 'Fase 1', items: [{
          id: 'item_fail_closed', question: 'Calcula la derivada de x^3.', expectedSolution: '3*x^2',
          mathVerification: { kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2' },
          expectedAnswerRegexes: ['3\\*x\\^2'], hints: ['Identifica el exponente.'], maxPoints: 10,
          curriculum: { competencyIds: [competencyId], criterionIds: ['criterion_fail_closed'] }
        }] }]
      };
      window.App.refresh();
    }, { sectionId, competencyId });

    const previewStartRoute = '**/api/v1/authoring/drafts/*/preview';
    await page.route(previewStartRoute, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Vista previa no disponible: servicio temporalmente inalcanzable.' }) }));
    await page.locator('button[data-act="crSbStart"]').click();
    await expect(page.getByTestId('preview-error')).toContainText('Vista previa no disponible');
    expect(await page.evaluate(() => window.App.S().creator.sandbox)).toBeNull();
    expect(await page.evaluate(() => window.App.S().creator.previewSession)).toBeNull();
    expect(await page.evaluate(() => window.App.S().creator.sbEval)).toBeFalsy();
    await expect(page.getByText(/LOCAL_DEMO_FALLBACK|Nota sugerida RubricEngine/)).toHaveCount(0);
    await page.unroute(previewStartRoute);

    await page.locator('button[data-act="crSbStart"]').click();
    await expect(page.getByTestId('preview-origin-tag')).toContainText('SERVER_PREVIEW_SANDBOX');
    const preview = await page.evaluate(() => window.App.S().creator.previewSession);
    const previewTurnRoute = '**/api/v1/authoring/previews/*/turn';
    let failedRequestId = null;
    await page.route(previewTurnRoute, async route => {
      // El servidor confirma y persiste el turno, pero la respuesta se pierde en el proxy.
      // El navegador ve 503 y debe recuperar usando el mismo requestId para no duplicarlo.
      const committed = await route.fetch();
      expect(committed.status()).toBe(200);
      failedRequestId = route.request().postDataJSON().requestId;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'La respuesta se perdió después de guardar el turno.' }) });
    });
    const failedTurn = page.waitForResponse(response => response.url().includes(`/api/v1/authoring/previews/${preview.previewId}/turn`) && response.request().method() === 'POST');
    await page.locator('#cr-sbin').fill('3*x^2');
    await page.locator('button[data-act="crSbSend"]').click();
    expect((await failedTurn).status()).toBe(503);
    await expect(page.getByTestId('preview-error')).toContainText('recupera el resultado');
    await expect(page.getByTestId('preview-error').getByRole('button', { name: 'Recuperar resultado guardado' })).toBeVisible();
    await expect(page.locator('#cr-sbin')).toHaveValue('3*x^2');
    let state = await page.evaluate(() => window.App.S().creator);
    expect(state.previewSession.previewUsage.turnsExecuted).toBe(0);
    expect(state.previewSession.workshopScore.subtotalPoints).toBe(0);
    expect(state.sbEval).toBeFalsy();
    await expect(page.getByText(/LOCAL_DEMO_FALLBACK|Nota sugerida RubricEngine/)).toHaveCount(0);

    await page.unroute(previewTurnRoute);
    const recoveryTurn = page.waitForResponse(response => response.url().includes(`/api/v1/authoring/previews/${preview.previewId}/turn`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Recuperar resultado guardado' }).click();
    const recoveredResponse = await recoveryTurn;
    expect(recoveredResponse.status()).toBe(200);
    expect(await recoveredResponse.request().postDataJSON().requestId).toBe(failedRequestId);
    await expect(page.locator('[data-testid="preview-score-tag"]')).toContainText('10/10');
    state = await page.evaluate(() => window.App.S().creator);
    expect(state.previewSession.origin).toBe('SERVER_PREVIEW_SANDBOX');
    expect(state.sbEval).toBeFalsy();
    await expect(page.getByText(/Nota sugerida RubricEngine/)).toHaveCount(0);
    await ctx.close();
  });

  test('Paso 4: Confidencialidad: soluciones privadas no se filtran a la vista de estudiante', async ({ browser }) => {
    // 1. Docente publica taller con solución privada y regexes
    // La prueba valida exclusivamente la serialización privada de la API estudiantil.
    // Sembrar publicación en la base efímera evita invocar revisión pedagógica, que
    // exige un proveedor real y está prohibida en este runner.
    const workshopTitle=`Taller Confidencialidad ${Date.now()}`;
    const workshopId=`ws_ct12_confidential_${Date.now()}`;
    const assignmentId=`asg_ct12_confidential_${Date.now()}`;
    const versionId=`wv_${workshopId}_1`;
    const config={title:workshopTitle,objective:'Validar no filtrado de soluciones',phases:[{
      name:'Fase 1',items:[{id:'confidential_item',question:'¿Cuál es la respuesta secreta?',expectedSolution:'SOLUCION_CONFIDENCIAL_123',
        expectedAnswerRegexes:['SOLUCION_CONFIDENCIAL_123'],explanation:'EXPLICACION_DOCENTE_PRIVADA',hints:['Pista pública 1','Pista pública 2','Pista pública 3']}]}],
      rubricCriteria:[{id:'c1',name:'Único',weight:100,desc:'General'}]};
    const createdAt=Date.now(),dueDate=createdAt+7*86400000;
    const contentHash=createHash('sha256').update(JSON.stringify(config)).digest('hex');
    await harness.pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
      VALUES($1,$2,$3,$4,'PUBLISHED',1,$5::jsonb)`,[workshopId,tenantId,subjectId,workshopTitle,JSON.stringify(config)]);
    await harness.pool.query(`INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,
      tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash)
      VALUES($1,$2,1,$3,$4,'CT12 privacy fixture',$5::jsonb,'Tutor prompt','Evaluator prompt',$6,$7)`,
      [versionId,workshopId,createdAt,teacherId,JSON.stringify(config),tenantId,contentHash]);
    await harness.pool.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,
      eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,0,FALSE,'Híbrida',75,$5,'PUBLISHED')`,
      [assignmentId,tenantId,workshopId,sectionId,dueDate]);
    // 2. Alumno consulta su asignación: verificar que NO se filtra solución ni regexes
    const studentCtx = await browser.newContext();
    await studentCtx.addCookies([studentCookie]);
    const studentPage = await studentCtx.newPage();

    await studentPage.goto(`${harness.webUrl}/#/login`);
    await studentPage.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    const asgListRes = await studentPage.evaluate(async () => {
      return await window.App.api.get('/api/v1/student/assignments');
    });

    const studentAsg = asgListRes.assignments.find(a => a.assignment_id === assignmentId);
    expect(studentAsg).toBeTruthy();

    // Inspeccionar la carga del taller asignado
    const asgString = JSON.stringify(studentAsg);
    expect(asgString).not.toContain('SOLUCION_CONFIDENCIAL_123');
    expect(asgString).not.toContain('EXPLICACION_DOCENTE_PRIVADA');

    await studentCtx.close();
  });
});
