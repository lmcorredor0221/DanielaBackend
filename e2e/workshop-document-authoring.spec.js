import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { documentPdf } from '../apps/api/test/helpers/document-pdf.js';
import { DocumentIngestionService } from '../apps/api/dist/application/documents/document-ingestion.service.js';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { editCreatorFieldThroughDom, editCreatorItemThroughDom, keepOnlyFirstCreatorPhaseThroughDom, saveCreatorDraftThroughDom, snapshotAiAccounting, reportAiAccountingDelta } from './fixtures/workshop-lifecycle.js';
import { aiService } from '../apps/api/dist/services/ai.service.js';

test.describe('CT13 - Modalidad documental durable, procedencia, cobertura y autoría mixta (D7 / D8)', () => {
  let harness;
  const tenantId = 'inst_andina';
  const now = Date.now();
  let teacherId;
  let studentId;
  let sectionId;
  let subjectId;
  let teacherCookie;
  let studentCookie;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();

    teacherId = `usr_doc_ct13_e2e_${now}`;
    studentId = `usr_est_ct13_e2e_${now}`;
    const facultyId = `fac_ct13_e2e_${now}`;
    const periodId = `prd_ct13_e2e_${now}`;
    subjectId = `sbj_ct13_e2e_${now}`;
    sectionId = `sec_ct13_e2e_${now}`;

    await harness.pool.query(
      `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
       VALUES ($1, $2, $3, 'Docente Documental CT13', 'docente', 'local', 'ACTIVE', $4),
              ($5, $2, $6, 'Estudiante Documental CT13', 'estudiante', 'local', 'ACTIVE', $4)
       ON CONFLICT (id) DO NOTHING;`,
      [teacherId, tenantId, `${teacherId}@andina.edu`, now, studentId, `${studentId}@andina.edu`]
    );

    await harness.pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, 'Facultad Ingeniería CT13', $3) ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `FI_CT13_${now}`]
    );

    await harness.pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `P_CT13_${now}`, now - 100000, now + 10000000]
    );

    await harness.pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits, tutor_config, grade_level)
       VALUES ($1, $2, $3, $4, 'Mecánica de Fluidos CT13', 4, '{"knowledgeMode":"STRICT_DOCS","gradeLevel":"Semestre 4"}', 'Semestre 4')
       ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `FLU_CT13_${now}`]
    );

    await harness.pool.query(
      `INSERT INTO competencies (id, tenant_id, subject_id, name, description)
       VALUES ($1, $2, $3, 'Ecuación de Bernoulli y Conservación', 'Flujo incompresible')
       ON CONFLICT (id) DO NOTHING;`,
      [`comp_flu_${now}`, tenantId, subjectId]
    );

    await harness.pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
       VALUES ($1, $2, $3, 'G1', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
      [sectionId, tenantId, subjectId, periodId, teacherId]
    );

    await harness.pool.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) ON CONFLICT (id) DO NOTHING;`,
      [`enr_${studentId}`, tenantId, studentId, subjectId, sectionId, now]
    );

    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 50000000,
      tokensPerMinute: 50000000,
      monthlyBudgetUsd: 5000
    });

    const teacherToken=await harness.createSessionToken({tenantId,userId:teacherId,email:`${teacherId}@andina.edu`,role:'docente',name:'Docente Documental CT13'});
    const studentToken=await harness.createSessionToken({tenantId,userId:studentId,email:`${studentId}@andina.edu`,role:'estudiante',name:'Estudiante Documental CT13'});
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
    await harness.stop();
  });

  async function selectDemoSection(page) {
    await page.goto(`${harness.webUrl}/#/docente/sections`);
    const card=page.locator(`[data-testid="teacher-section"][data-section-id="${sectionId}"]`);
    await card.waitFor({state:'visible'});
    await card.locator('[data-act="secPick"]').click();
  }

  // Opt-in reference corpus, supplied separately from the product and from teacher uploads.
  const corpusDir=path.resolve('test-results','fixtures','daniela-r7');
  if(fs.existsSync(path.join(corpusDir,'patron.json'))){
    test('R7-CP07: Historia conserva puntos y rúbrica explícitos al guardar y reabrir', async({browser},info)=>{
        test.setTimeout(105000);
      const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
      const page=await ctx.newPage();page.setDefaultTimeout(12000);
      try{
        await page.goto(harness.webUrl+'/#/login');
        await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
        await selectDemoSection(page);await page.goto(harness.webUrl+'/#/docente/create');
        await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&App.ui.f.authoringDraftsLoaded&&!App.ui.f.authoringDraftsLoading);
        await page.locator('[data-m=DOCUMENT]').click();
        const captureImport=async name=>{
          if(!fs.existsSync(path.join(corpusDir,'matrix.json')))return;
          const viewport=page.viewportSize(),metrics=[];
          try{
            for(const width of [1440,768,390,320]){
              const height=width>=768?900:844,file=name+'-'+width+'.png';
              await page.setViewportSize({width,height});
              await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
              const entry={file,width,height,...await page.evaluate(()=>({menu:!!document.querySelector('#side')?.getClientRects().length,
          viewOverflow:document.querySelector('#view').scrollWidth>document.querySelector('#view').clientWidth+1,
          documentWidth:document.documentElement.scrollWidth,
                overflow:document.documentElement.scrollWidth>innerWidth+1,headings:document.querySelectorAll('h1').length,
                controls:[...document.querySelectorAll('button,input,select,textarea,summary')].filter(n=>n.getClientRects().length).length}))};
              await page.screenshot({path:info.outputPath(file),animations:'disabled'});
              if(width===390){
                const audit=await harness.runAxe(page);
                entry.issues=audit.violations.map(v=>({id:v.id,impact:v.impact,count:v.nodes.length,examples:v.nodes.slice(0,15).map(n=>n.target)}));
              }
              metrics.push(entry);
            }
            fs.writeFileSync(info.outputPath(name+'.metrics.json'),JSON.stringify(metrics));
          }finally{await page.setViewportSize(viewport)}
        };
        await page.route('**/api/v1/authoring/parse-document',async route=>{
          await captureImport('cargando');
          await route.continue();
        },{times:1});
        const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v1/authoring/parse-document',{timeout:45000});
        await page.locator('#cr-pdf-file').setInputFiles(path.join(corpusDir,'originales','F01.pdf'));
        await page.getByRole('dialog',{name:'Importar archivo con IA'}).getByRole('button',{name:'Leer archivo'}).click();
        const parsed=await (await response).json();
        expect(parsed.success).toBe(true);
        const dialog=page.getByRole('dialog',{name:'Revisar propuesta del documento'});
        await expect(dialog).toBeVisible();
        await page.screenshot({path:info.outputPath('revision-documento.png')});
        await captureImport('parcial');
        await expect(dialog.locator('[name=literalPoints]')).not.toBeChecked();
        await dialog.locator('[name=literalPoints]').check();await dialog.locator('[name=literalRubric]').check();
        await dialog.getByRole('button',{name:'Aplicar campos seleccionados'}).click();
        await expect(dialog).toHaveCount(0);
        const data=()=>page.evaluate(()=>{
          const {cfg,draftId,revision}=App.S().creator;
          return {draftId,revision,points:cfg.phases.flatMap(p=>p.items.map(it=>it.maxPoints)),weights:cfg.rubricCriteria.map(r=>r.weight)};
        });
        await expect(page.getByTestId('question-card-0-1')).toContainText('Propón una fuente para contrastarlo.');
        const mapped=await data();
        expect(mapped).toMatchObject({points:[35,65],weights:[40,60]});
        await page.locator('[data-act=crSaveDraft]').first().click();
        await page.waitForFunction(r=>App.S().creator.revision>r&&!App.ui.f.crSending,mapped.revision);
        await page.evaluate(id=>App.openAuthoringDraft(id),mapped.draftId);
        expect(await data()).toMatchObject({draftId:mapped.draftId,points:[35,65],weights:[40,60]});
      }finally{await ctx.close()}
    });
    // Replay separately obtained synthetic outputs. No API key or inference in the suite.
    const replayDir=path.join(corpusDir,'live-r7');
    if(fs.existsSync(path.join(replayDir,'DOC-F01.check.json')))test('R7-REPLAY: consignas literales y sugerencias de IA en 32 propuestas grabadas',async({browser},info)=>{
      test.setTimeout(720000);
      const samples=Object.values(JSON.parse(fs.readFileSync(path.join(corpusDir,'patron.json'),'utf8')));
      const evidence=[];
      const norm=value=>String(value||'').normalize('NFC').replace(/\s+/gu,'');
      for(const sample of samples){
        const ctx=await browser.newContext();
        const row={id:sample.id};
        try{
          const recording=JSON.parse(fs.readFileSync(path.join(replayDir,'DOC-'+sample.id+'.check.json'),'utf8'));
          const hold=JSON.parse(fs.readFileSync(path.join(replayDir,'DOC-'+sample.id+'.hold.json'),'utf8'));
          expect(hold.hash).toBe(sample.sha256);
          await ctx.addCookies([teacherCookie]);
          const page=await ctx.newPage();page.setDefaultTimeout(13000);
          await page.route('**/api/v1/authoring/parse-document',async route=>{
            const response=await route.fetch();
            if(!response.ok())return route.fulfill({response});
            const body=await response.json();
            await route.fulfill({response,json:{...body,config:recording.candidate,extractionMethod:'LLM'}});
          });
          await page.goto(harness.webUrl+'/#/login');
          await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
          await selectDemoSection(page);
          const sources=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith('/sources'));
          await page.goto(harness.webUrl+'/#/docente/create');
          await (await sources).finished();
          await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&App.ui.f.authoringDraftsLoaded&&!App.ui.f.authoringDraftsLoading);
          await page.locator('[data-m=DOCUMENT]').first().click();
          const file=path.join(corpusDir,'originales',path.basename(sample.archivo));
          expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(sample.sha256);
          const ready=page.waitForResponse(res=>res.request().method()==='POST'&&new URL(res.url()).pathname.endsWith('/parse-document'),{timeout:45000});
          await page.locator('#cr-pdf-file').first().setInputFiles(file);
          await page.getByRole('dialog',{name:'Importar archivo con IA'}).getByRole('button',{name:'Leer archivo'}).click();
          expect((await ready).status()).toBe(200);
          const dialog=page.getByRole('dialog',{name:'Revisar propuesta del documento'});
          await expect(dialog.getByTestId('document-question-summary')).toBeVisible({timeout:15000});
          const list=dialog.getByTestId('document-review-question');
          row.total=await list.count();
          row.chosen=await list.locator('input:checked').count();
          row.optional=await list.filter({hasText:'Sugerida · opcional'}).count();
          expect(row.chosen).toBe(2);
          expect(row.total).toBe(row.chosen+row.optional);
          await expect(list.filter({hasText:'Sugerida · opcional'}).locator('input:checked')).toHaveCount(0);
          const points=dialog.locator('[name=literalPoints]');
          if(sample.puntos.length)await points.check();
          if(sample.id==='F02')await expect(dialog.getByTestId('document-support-note').first()).toBeVisible();
          await dialog.locator('input[name=selectSource]').uncheck();
          if(sample.id==='F01'){
            await dialog.getByTestId('document-question-summary').scrollIntoViewIfNeeded();
            await dialog.screenshot({path:info.outputPath('originales-y-sugerencias.png')});
          }
          await dialog.getByRole('button',{name:'Aplicar campos seleccionados'}).click();
          await expect(dialog).toHaveCount(0);
          const data=()=>page.evaluate(()=>{const {cfg,draftId,revision}=App.S().creator;return {draftId,revision,items:cfg.phases.flatMap(p=>p.items.map(it=>({q:it.question,pts:it.maxPoints}))),sources:cfg.knowledgeSourceIds||[]}});
          if(sample.id==='F22'){
            const questions=await page.evaluate(()=>App.S().creator.cfg.phases.flatMap(p=>p.items));
            expect(questions.map(it=>it.question.split(' ')[0])).toEqual(['Pregunta','Lee']);
            expect(questions.some(it=>it.supportPlan||it.expectedSolution)).toBe(false);
          }
          const applied=await data();
          expect(applied.items.length).toBe(2);
          expect(applied.sources).toHaveLength(0);
          const expected=sample.fragmentos.filter(x=>/^P[12]$/.test(x.ubicacion)).map(x=>x.texto.replace(/^[^:]+:\s*/,''));
          row.intact=expected.map((text,i)=>norm(applied.items[i].q).includes(norm(text)));
          expect(row.intact).toEqual([true,true]);
          if(sample.puntos.length)expect(applied.items.map(x=>x.pts)).toEqual(sample.puntos);
          await page.locator('[data-act=crSaveDraft]').first().click();
          await page.waitForFunction(r=>App.S().creator.revision>r&&!App.ui.f.crSending,applied.revision,{timeout:18000});
          await page.evaluate(id=>App.openAuthoringDraft(id),applied.draftId);
          expect((await data()).items).toEqual(applied.items);
          if(sample.id==='F02'){
            const phase=await page.evaluate(()=>App.S().creator.cfg.phases[0]);
            expect(phase.legacySupportDescription).toBeTruthy();
            expect(phase.supportPlan).toBeFalsy();
          }
          row.saved=true;
        }catch(e){row.error=String(e.message).slice(0,380);console.log('R7-REPLAY ISSUE',row.id,row.error)}
        finally{await ctx.close();evidence.push(row);fs.writeFileSync(info.outputPath('replay.json'),JSON.stringify(evidence,null,2))}
        if(evidence.filter(r=>r.error).length===4)break;
      }
      expect(evidence.filter(r=>r.error)).toEqual([]);
      expect(evidence).toHaveLength(32);
    });

    // Same ingestion API in both runs. Only the original static frontend is served from Git.
    for(const baseline of (fs.existsSync(path.join(corpusDir,'base-assets.json'))?[false,true]:[false]))test((baseline?'R7-BASE:':'R7-DOC:')+' importación, archivo trazable y revisión de los 32 originales simulados', async ({browser},info)=>{
      const dir=corpusDir,baseAssets=new Map();
      if(baseline){
        const ref='f5c0755895b403f2363746eae41287fe57536584';
        const snapshot=JSON.parse(fs.readFileSync(path.join(dir,'base-assets.json'),'utf8'));
        expect(snapshot.ref).toBe(ref);
        for(const [file,body] of Object.entries(snapshot.files))baseAssets.set(file,body);
      }
      test.setTimeout(720000);
      const samples=Object.values(JSON.parse(fs.readFileSync(path.join(dir,'patron.json'),'utf8')));
      expect(samples).toHaveLength(32);
      const evidence=[];
      const normalize=text=>String(text||'').normalize('NFC').replace(/\s+/gu,'');
      const ids=new Set();
      const before=await snapshotAiAccounting(harness.pool,tenantId);
      for(const sample of samples){
        const row={name:sample.archivo,sha:sample.sha256,expected:sample.estado};
        const ctx=await browser.newContext();
        try{
          await ctx.addCookies([teacherCookie]);
          const page=await ctx.newPage();page.setDefaultTimeout(12000);
          if(baseline)await page.route(harness.webUrl+'/**',async route=>{
            const name=new URL(route.request().url()).pathname.slice(1)||'index.html';
            if(!baseAssets.has(name))return route.continue();
            const contentType=({'html':'text/html','js':'text/javascript','json':'application/json'})[name.split('.').pop()];
            return route.fulfill({contentType:contentType+'; charset=utf-8',body:baseAssets.get(name)});
          });
          const file=path.join(dir,'originales',path.basename(row.name));
          expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(row.sha);
          await page.goto(harness.webUrl+'/#/login');
          await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
          await selectDemoSection(page);
          const sources=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith('/sources'));
          await page.goto(harness.webUrl+'/#/docente/create');
          await (await sources).finished();
          await page.waitForFunction(()=>App.ui.f.authoringQuestionsLoaded&&App.ui.f.authoringDraftsLoaded&&!App.ui.f.authoringDraftsLoading);
          await page.locator('[data-m=DOCUMENT]').first().click();
          expect(await page.evaluate(()=>!!App.authoringCoverage)).toBe(!baseline);
          const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v1/authoring/parse-document',{timeout:30000});
          await page.locator('#cr-pdf-file').first().setInputFiles(file);
          if(!baseline)await page.getByRole('dialog',{name:'Importar archivo con IA'}).getByRole('button',{name:'Leer archivo'}).click();
          const res=await response;
          const parsed=await res.json();
          row.http=res.status();row.code=parsed.code;
          expect(res.status(),row.name+' '+(row.code||'')).toBe(200);
          row.source=parsed.sourceId;row.chunks=parsed.persistedChunksCount;
          expect(row.source).toBeTruthy();expect(ids.has(row.source)).toBe(false);ids.add(row.source);
          const text=normalize(parsed.markdownText);
          row.missing=sample.fragmentos.filter(f=>!text.includes(normalize(f.texto))).map(f=>f.ubicacion);
          expect(row.missing).toEqual([]);
          const dialog=page.getByRole('dialog',{name:'Revisar propuesta del documento'});
          await expect(dialog).toBeVisible();
          row.questions=await dialog.getByTestId('document-review-question').count();
          expect(row.questions).toBe(2);
          row.literalPoints=await dialog.locator('[name=literalPoints]').count();
          row.literalRubric=await dialog.locator('[name=literalRubric]').count();
          const stems=sample.fragmentos.filter(f=>/^P[12]$/.test(f.ubicacion)).map(f=>f.texto.replace(/^[^:]+:\s*/,'').replace(/\s*\(\d+ (puntos|points|pontos)\)$/i,''));
          const rendered=await dialog.getByTestId('document-review-question').allTextContents();
          row.intact=stems.map((stem,index)=>normalize(rendered[index]).includes(normalize(stem)));
          row.warnings=(parsed.warnings||[]).length;
          const current=await page.evaluate(()=>JSON.stringify(App.S().creator.cfg));
          await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
          expect(await page.evaluate(()=>JSON.stringify(App.S().creator.cfg))).toBe(current);
          row.cancelled=true;
          if(!baseline){
            expect(row.intact).toEqual([true,true]);
            expect(row.literalPoints).toBe(Number(sample.puntos.length>0));
            expect(row.literalRubric).toBe(Number(sample.pesos.length>0));
          }
        }catch(error){
          row.error=String(error.message).slice(0,180);
          console.log('R7-DOC ISSUE',row.name,row.error);
        }finally{
          await ctx.close();evidence.push(row);
          fs.writeFileSync(info.outputPath(baseline?'corpus-base.json':'corpus-resultados.json'),JSON.stringify(evidence,null,2));
        }
        if(evidence.length===3&&evidence.every(r=>r.error))break;
      }
      const usage=await reportAiAccountingDelta(harness.pool,tenantId,'R7-DOC',before);
      expect(usage.report.physicalCalls).toHaveLength(0);
      expect(evidence.filter(r=>r.error).map(r=>r.name)).toEqual([]);
      expect(evidence).toHaveLength(32);expect(ids.size).toBe(32);
    });
  }

  test('R7-LINK: confirmar una relación documental conserva la otra pendiente al reabrir',async({browser})=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);
    const page=await ctx.newPage();page.setDefaultTimeout(12000);
    try{
      await page.goto(harness.webUrl+'/#/login');
      await page.waitForFunction(()=>App.S().session?.auth);
      await selectDemoSection(page);
      await page.goto(harness.webUrl+'/#/docente/create');
      await page.locator('[data-act=crProgram]').first().click();
      await page.locator('form.mod input[name=competencyIds]').first().check();
      await page.locator('form.mod button[type=submit]').click();
      await page.locator('[data-m=DOCUMENT]').first().click();
      const title='Ecuación de Bernoulli y Conservación';
      const text=['# Cambios de presión', 'En una tubería ideal sin pérdidas se registraron los valores de velocidad y presión en dos secciones.',
        'Pregunta 1: Explica el principio de '+title+' en el contexto de la tubería.',
        'Pregunta 2: Aplica '+title+' y justifica qué ocurre si el área de la sección disminuye a la mitad.'].join('\n');
      await page.locator('#cr-pdf-file').setInputFiles({name:'presion.md',mimeType:'text/markdown',buffer:Buffer.from(text)});
      await page.getByRole('dialog',{name:'Importar archivo con IA'}).getByRole('button',{name:'Leer archivo'}).click();
      const dialog=page.getByRole('dialog',{name:'Revisar propuesta del documento'});
      const choices=dialog.getByTestId('document-link');
      await expect(choices).toHaveCount(2);
      await expect(choices.last()).not.toBeChecked();
      await choices.first().check();
      await dialog.getByRole('button',{name:'Aplicar campos seleccionados'}).click();await expect(dialog).toHaveCount(0);
      const check=async()=>{
        const data=await page.evaluate(()=>App.S().creator.cfg.phases.flatMap(p=>p.items));
        expect(data[0].curriculum.competencyIds).toEqual(['comp_flu_'+now]);
        expect(data[1].curriculum.competencyIds).toEqual([]);
        expect(data[1].proposedCurriculum.competencyIds).toEqual(['comp_flu_'+now]);
      };
      await check();
      const before=await page.evaluate(()=>App.S().creator.revision);
      await page.locator('[data-act=crSaveDraft]').first().click();
      await page.waitForFunction(prev=>App.S().creator.revision>prev&&!App.ui.f.crSending,before);
      await page.evaluate(()=>App.openAuthoringDraft(App.S().creator.draftId));
      await check();
      await page.locator('[data-act=crCoverage]').first().click();
      const matrix=page.getByTestId('coverage-matrix');
      await matrix.locator('[data-filter=competencyIds]').click();
      await expect(matrix.locator('tbody strong')).toHaveText('1');
      const cell=matrix.locator('tbody button[data-ii="1"]');
      await expect(cell).toHaveText('?');await cell.click();
      await page.locator('form.mod [data-proposed] input').check();
      await page.keyboard.press('Escape');await check();
      await cell.click();await page.locator('form.mod [data-proposed] input').check();
      await page.locator('form.mod button[type=submit]').click();
      await expect(matrix.locator('tbody strong')).toHaveText('2');
    }finally{await ctx.close()}
  });

  test('D7: La fuente documental se incorpora una vez y queda seleccionada en el borrador', async ({ browser }) => {
    test.setTimeout(180000);
    harness.setAuthoringStageHandler(({stage,defaultResponse})=>stage==='COHERENCE_REVIEW'
      ?{review:{status:'PASS',issues:[]}}:defaultResponse);
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    try{
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await selectDemoSection(page);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.waitForSelector('.stepper');
    await page.locator('[name=lang]:visible').selectOption('pt');
    // Seleccionar modalidad DOCUMENT
    await page.click('button[data-act="crSetMode"][data-m="DOCUMENT"]');

    const docBuffer = Buffer.from([
      `# Guía de Hidrodinámica y Principio de Bernoulli (${now})`,
      'Pregunta 1: ¿Por qué disminuye la presión estática cuando aumenta la velocidad del fluido en un estrechamiento?',
      'Pregunta 2: ¿Cómo cambia la presión si el área del conducto se reduce a la mitad?',
      'En un flujo estacionario incompresible sin fricción, la suma de presión, energía cinética y potencial por unidad de volumen es constante.',
      'El tubo de Venturi permite medir el caudal a partir de la diferencia de presiones entre la sección ancha y la garganta.'
    ].join('\n'), 'utf-8');

    // Cargar archivo real mediante el input #cr-pdf-file
    const fileInput = page.locator('#cr-pdf-file').first();
    const documentUsageBefore = await snapshotAiAccounting(harness.pool, tenantId);
    const importResponseWait = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/authoring/parse-document');
    await fileInput.setInputFiles({
      name: 'guia_bernoulli.md',
      mimeType: 'text/markdown',
      buffer: docBuffer
    });
    await page.getByRole('dialog',{name:'Importar archivo con IA'}).getByRole('button',{name:'Leer archivo'}).click();
    const importResponse = await importResponseWait;
    expect(importResponse.request().postDataJSON().language).toBe('pt');
    const importResult = await importResponse.json();
    expect(importResponse.status(), JSON.stringify(importResult)).toBe(200);
    const beforeTeacherSelection=await harness.pool.query(`SELECT use_purpose FROM knowledge_source_bindings
      WHERE tenant_id=$1 AND source_id=$2 AND binding_type='REFERENCE'`,[tenantId,importResult.sourceId]);
    expect(beforeTeacherSelection.rows.map(row=>row.use_purpose)).toEqual(['AUTHORING_GUIDANCE']);
    await page.waitForFunction(()=>App.ui.typing!=='pdf');
    await expect(page.getByRole('dialog',{name:'Revisar propuesta del documento'})).toBeVisible({timeout:5000});
    const importedDraftId=await page.evaluate(()=>App.S().creator.draftId);
    await page.reload();
    await page.waitForFunction(()=>App.S().session?.auth===true);
    await selectDemoSection(page);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.evaluate(id=>App.openAuthoringDraft(id,{step:'proposal'}),importedDraftId);
    await expect(page.getByRole('dialog',{name:'Revisar propuesta del documento'})).toBeVisible({timeout:15000});
    const firstReview=page.getByRole('dialog',{name:'Revisar propuesta del documento'});
    await expect(firstReview.getByTestId('document-review-question')).toHaveCount(2);
    await firstReview.getByTestId('document-review-question').nth(1).locator('input[type="checkbox"]').uncheck();
    await page.getByRole('dialog',{name:'Revisar propuesta del documento'}).getByRole('button',{name:'Aplicar campos seleccionados'}).click();
    expect(await page.evaluate(()=>App.S().creator.cfg.phases.flatMap(phase=>phase.items||[]).map(item=>item.question||item.q))).toEqual([
      'Pregunta 1: ¿Por qué disminuye la presión estática cuando aumenta la velocidad del fluido en un estrechamiento?'
    ]);

    // Esperar a que procese el documento y muestre el banner de procedencia en la pestaña Propuesta
    await page.waitForSelector('[data-testid="document-provenance-banner"]');
    const documentUsage = await reportAiAccountingDelta(harness.pool, tenantId, 'DOCUMENT/D7 import', documentUsageBefore);
    expect(documentUsage.report.physicalCalls).toHaveLength(0);
    expect(documentUsage.report.logicalOperations).toHaveLength(1);
    expect(documentUsage.report.logicalOperations[0]).toMatchObject({
      scope: 'FULL', status: 'COMPLETED', operations: 1, usageStatus: 'NONE',
      inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0
    });
    await expect(page.locator('[data-testid="document-provenance-banner"]')).toContainText('guia_bernoulli.md');
    await expect(page.locator('[data-testid="document-coverage-badge"]')).toContainText('Texto indexado:');

    // La guía trae una pregunta explícita; comprobar procedencia extraída sin exigir
    // que el importador invente preguntas inferidas que el documento no contiene.
    await expect(page.locator('[data-testid="badge-provenance-extracted"]').first()).toBeVisible();

    // Verificar que la fuente quedó vinculada en knowledgeSourceIds
    const sourceIds = await page.evaluate(() => window.App.S().creator.cfg.knowledgeSourceIds || []);
    expect(sourceIds.length).toBe(1);
    const linkedSourceId = sourceIds[0];

    // Reintentar subir exactamente el mismo archivo: no debe duplicar la fuente en BD
    const teacherTitle='Título conservado por el docente';
    await page.locator('input[name="title"]').fill(teacherTitle);
    const secondImportResponseWait = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/authoring/parse-document');
    await fileInput.setInputFiles({
      name: 'guia_bernoulli.md',
      mimeType: 'text/markdown',
      buffer: docBuffer
    });
    const secondImportResponse = await secondImportResponseWait;
    const secondImportResult = await secondImportResponse.json();
    await expect(page.getByRole('dialog',{name:'Revisar propuesta del documento'})).toBeVisible();
    await expect(page.getByRole('dialog',{name:'Revisar propuesta del documento'}).getByTestId('document-review-field').filter({hasText:'Título'}).locator('input[type="checkbox"]')).not.toBeChecked();
    const secondReview=page.getByRole('dialog',{name:'Revisar propuesta del documento'});
    await secondReview.getByTestId('document-review-question').nth(1).locator('input[type="checkbox"]').check();
    await page.getByRole('dialog',{name:'Revisar propuesta del documento'}).getByRole('button',{name:'Aplicar campos seleccionados'}).click();
    await expect(page.locator('input[name="title"]')).toHaveValue(teacherTitle);
    expect(await page.evaluate(()=>App.S().creator.cfg.phases.flatMap(phase=>phase.items||[]).map(item=>item.question||item.q))).toEqual([
      'Pregunta 1: ¿Por qué disminuye la presión estática cuando aumenta la velocidad del fluido en un estrechamiento?',
      'Pregunta 2: ¿Cómo cambia la presión si el área del conducto se reduce a la mitad?'
    ]);
    expect(secondImportResult.sourceId).toBe(linkedSourceId);
    expect(secondImportResult.stagesReused.source).toBe(true);

    const dbSources = await harness.pool.query(
      'SELECT count(*)::int AS cnt FROM knowledge_sources WHERE tenant_id = $1 AND id = $2',
      [tenantId, linkedSourceId]
    );
    expect(dbSources.rows[0].cnt, JSON.stringify({ sourceId: linkedSourceId, persistedChunksCount: importResult.persistedChunksCount, warnings: importResult.warnings, stagesReused: importResult.stagesReused })).toBe(1);
    const dbChunks = await harness.pool.query(
      'SELECT count(*)::int AS cnt FROM knowledge_chunks WHERE tenant_id = $1 AND source_id = $2',
      [tenantId, linkedSourceId]
    );
    expect(dbChunks.rows[0].cnt).toBe(importResult.persistedChunksCount);
    expect(dbChunks.rows[0].cnt).toBeGreaterThan(0);

    const question = '¿Qué permanece constante según el principio de Bernoulli?';
    const title=`Taller Bernoulli Documental ${now}`;
    await page.locator('input[name="title"]').fill(title);
    // Regression: a visual reference hidden in a hint must be surfaced before
    // accepting content imported from a document, with a direct repair action.
    await editCreatorItemThroughDom(page, {
      question,
      expected: 'constante',
      hints: ['Compara los datos de la gráfica siguiente antes de concluir.', 'Identifica las formas de energía que aparecen en Bernoulli.', 'Comprueba qué cantidad permanece igual.'],
      explanation: 'La suma de presión, energía cinética y potencial por unidad de volumen se conserva.'
    });
    if(!await page.locator('#authoring-panel-config').isVisible())await page.locator('[data-act=crPanelPending]').click();
    const visualWarning=page.getByTestId('authoring-config-warning').filter({hasText:'Falta un recurso visual mencionado'});
    await expect(visualWarning).toBeVisible();
    await visualWarning.locator('[data-act="crItemSupport"]').click();
    await expect(page.getByRole('dialog',{name:/Apoyo visual · Fase 1 · Pregunta 1/})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog',{name:/Apoyo visual/})).toBeHidden();
    await editCreatorItemThroughDom(page, {
      question,
      expected: 'constante',
      hints: ['Identifica las tres formas de energía por unidad de volumen.', 'Observa qué relación establece el documento entre ellas.', 'Verifica qué valor mantiene la suma en distintos puntos.'],
      explanation: 'La suma de presión, energía cinética y potencial por unidad de volumen se conserva.'
    });
    // A document source supplies evidence, but the teacher still defines a
    // reviewable activity/evaluation contract before asking for approval.
    const documentCriterionId=await page.evaluate(()=>window.App.S().creator.cfg.rubricCriteria[0].id);
    await page.locator('[data-act="crItemAssessment"][data-pi="0"][data-ii="0"]').click();
    await page.locator('select[name="evidence"]').selectOption('NONE');
    await page.locator('details[data-detail-key="activity-plan"] summary').click();
    await page.locator('input[name="planEnabled"]').check();
    await page.locator('input[name="planPurpose"]').fill('Identificar qué combinación de magnitudes se conserva en el flujo.');
    await page.locator('input[name="planOperation"]').fill('Relacionar presión, energía cinética y energía potencial.');
    await page.locator('textarea[name="planProduct"]').fill('Enuncia la suma que permanece constante y explica su significado.');
    await page.locator('select[name="planProcedure"]').selectOption('REQUIRED');
    await page.locator('input[name="planNew"]').fill('Interpretar la conservación de energía por unidad de volumen.');
    await page.locator('textarea[name="planPreparationSupport"]').fill('Compara las magnitudes antes de formular la relación conservada.');
    await page.locator('textarea[name="planRationale"]').fill('El documento explica el principio de Bernoulli para flujo estacionario e incompresible.');
    await page.locator('textarea[name="planScenario"]').fill('El fluido es incompresible, el flujo es estacionario y se desprecia la fricción.');
    await page.locator('textarea[name="planEvidenceUnits"]').fill('ev_process | Relación entre presión y energías por unidad de volumen.\nev_result | Expresión de la suma que permanece constante.');
    await page.locator('textarea[name="planEvidenceUnits"]').press('Tab');
    await page.locator('input[name="planCriterion_0"]').check();
    await page.locator('textarea[name="planScoringComponents"]').fill([
      `doc_process | Relación física | ${documentCriterionId} | PROCEDURE | 40 | ev_process | PROCESS`,
      `doc_result | Magnitudes conservadas | ${documentCriterionId} | PRODUCT | 60 | ev_result | RESULT`
    ].join('\n'));
    await page.locator('textarea[name="planScoringComponents"]').press('Tab');
    await page.locator('button[data-act="crAssessmentAdd"]').click();
    await page.locator('button[data-act="crAssessmentAdd"]').click();
    await expect(page.locator('details[data-detail-key^="component:"]')).toHaveCount(2);
    await expect(page.locator('details[data-detail-key^="requirement:"]')).toHaveCount(2);
    for(const detail of await page.locator('details[data-detail-key^="component:"]').all())
      if(!(await detail.evaluate(node=>node.open)))await detail.locator('summary').first().click();
    for(const detail of await page.locator('details[data-detail-key^="requirement:"]').all())
      if(!(await detail.evaluate(node=>node.open)))await detail.locator('summary').first().click();
    await page.locator('input[name="r0_label"]').fill('Razonamiento físico');
    await page.locator('textarea[name="r0_description"]').fill('Relaciona las magnitudes del documento con la conservación de energía.');
    await page.locator('select[name="r0_criterion"]').selectOption(documentCriterionId);
    await page.locator('select[name="r0_demandRole"]').selectOption('PROCEDURE');
    await page.locator('input[name="r0_evidence_0"]').check();
    await page.locator('input[name="r1_label"]').fill('Resultado de conservación');
    await page.locator('textarea[name="r1_description"]').fill('Identifica la suma que permanece constante en el flujo.');
    await page.locator('select[name="r1_criterion"]').selectOption(documentCriterionId);
    await page.locator('select[name="r1_demandRole"]').selectOption('PRODUCT');
    await page.locator('input[name="r1_evidence_1"]').check();
    const documentRequirements=await page.evaluate(()=>[0,1].map(index=>document.querySelector(`input[name="r${index}_id"]`)?.value));
    expect(documentRequirements.every(Boolean)).toBe(true);
    await page.locator(`input[name="c0_req_${documentRequirements[0]}"]`).check();
    await page.locator(`input[name="c0_req_${documentRequirements[1]}"]`).uncheck();
    await page.locator(`input[name="c1_req_${documentRequirements[0]}"]`).uncheck();
    await page.locator(`input[name="c1_req_${documentRequirements[1]}"]`).check();
    await page.locator('select[name="c0_mathRole"]').selectOption('PROCESS');
    await page.locator('select[name="c1_mathRole"]').selectOption('RESULT');
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await expect(page.locator('#overlay form')).toBeHidden();
    await editCreatorFieldThroughDom(page,'example',{
      question:'Ejemplo: ¿qué se conserva en el flujo incompresible?',
      answer:'La suma de presión, energía cinética y potencial por unidad de volumen.'
    });
    await keepOnlyFirstCreatorPhaseThroughDom(page);
    const savedDraft=await saveCreatorDraftThroughDom(page,{type:'Calificable',weight:40,evalMode:'Híbrida'});
    expect(savedDraft.config.knowledgeSourceIds).toContain(linkedSourceId);
    const afterTeacherSelection=await harness.pool.query(`SELECT use_purpose FROM knowledge_source_bindings
      WHERE tenant_id=$1 AND source_id=$2 AND draft_id=$3 AND binding_type='REFERENCE'`,[tenantId,linkedSourceId,savedDraft.id]);
    expect(afterTeacherSelection.rows.map(row=>row.use_purpose)).toEqual(['COURSE_CONTENT']);
    expect(savedDraft.config.phases[0].items[0].question).toBe(question);
    await page.reload();
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await selectDemoSection(page);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.waitForSelector('.stepper');
    await page.evaluate(id=>window.App.openAuthoringDraft(id,{step:'proposal'}),savedDraft.id);
    const reloadedDocumentDraft=await page.evaluate(async id=>(await window.App.api.get(`/api/v1/authoring/drafts/${encodeURIComponent(id)}`)).draft,savedDraft.id);
    expect(reloadedDocumentDraft.config.knowledgeSourceIds).toContain(linkedSourceId);
    expect(reloadedDocumentDraft.config.phases[0].items[0].question).toBe(question);
    // This scenario proves document provenance and durable draft recovery only.
    // Pedagogical review/publication/student execution have dedicated gates and
    // would introduce provider quota and publication concerns outside this case.
    expect(reloadedDocumentDraft.status).toBe('DRAFT');
    }finally{harness.resetAuthoringStageHandler();await ctx.close()}
  });

  test('D9: libro de 292 páginas, revisión paginada y recuperación sin LLM',async({browser})=>{
    test.setTimeout(90000);
    const ctx=await browser.newContext();await ctx.addCookies([teacherCookie]);const page=await ctx.newPage();
    let running=null;
    const timer=setInterval(()=>{if(running)return;running=(async()=>{
      const row=(await harness.pool.query("SELECT id FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2 AND pipeline_version='course-pages-v2' AND status='PENDING' ORDER BY created_at LIMIT 1",[tenantId,subjectId])).rows[0];
      if(row)await new DocumentIngestionService(harness.pool).run(tenantId,row.id);
    })().finally(()=>{running=null;});},100);
    const callsBefore=harness.getAiRequestCount();
    try{
      await page.goto(`${harness.webUrl}/#/login`);await page.waitForFunction(()=>window.App?.S()?.session?.auth===true);
      await selectDemoSection(page);await page.goto(`${harness.webUrl}/#/docente/knowledge`);
      await page.locator('[data-act="pedAddSrc"]').click();
      const response=page.waitForResponse(r=>r.request().method()==='POST'&&/\/ingestions$/.test(new URL(r.url()).pathname));
      await page.locator('#ped-src-file').setInputFiles({name:'libro-292.pdf',mimeType:'application/pdf',buffer:documentPdf(292)});
      const created=await response;expect(created.status()).toBe(202);const operation=(await created.json()).ingestion;
      await expect(page.locator('#ped-src-msg')).toContainText('Extracción completa',{timeout:45000});
      await page.locator('#ped-doc-page').fill('292');await page.locator('[data-act="pedDocGo"]').click();
      await expect(page.locator('#ped-src-content')).toHaveValue(/MARCADOR292/);
      await page.setViewportSize({width:390,height:844});
      const footer=page.getByRole('dialog').getByRole('button',{name:'Guardar fuente en el curso',exact:true});
      const bounds=await footer.boundingBox();expect(bounds.y+bounds.height).toBeLessThanOrEqual(844);
      await page.screenshot({path:'test-results/document-pages-mobile.png'});
      await page.setViewportSize({width:1280,height:720});
      // Close and recover from the repository: no new upload or extraction request.
      await page.locator('#overlay').getByRole('button',{name:'Cancelar',exact:true}).click();
      await page.locator('[data-act="pedRecoverDocuments"]').click();
      await page.locator(`[data-act="pedResumeDocument"][data-id="${operation.id}"]`).click();
      await expect(page.locator('#ped-src-content')).toHaveValue(/MARCADOR1/);
      await page.locator('#ped-src-confirm').check();
      expect(await page.evaluate(()=>typeof window.App.ui.modal?.onSubmit)).toBe('function');
      const confirmed=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith('/confirm'));
      await page.locator('#overlay').getByRole('button',{name:'Guardar fuente en el curso',exact:true}).click();
      const confirmation=await confirmed;expect(confirmation.status(),await confirmation.text()).toBe(202);
      await expect(page.getByRole('dialog',{name:'Nueva fuente del repositorio del curso'})).not.toBeVisible({timeout:45000});
      const source=(await harness.pool.query('SELECT source_id,status FROM knowledge_ingestions WHERE tenant_id=$1 AND id=$2',[tenantId,operation.id])).rows[0];
      expect(source.status).toBe('COMPLETED');
      expect((await harness.pool.query('SELECT count(*)::int n FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2',[tenantId,source.source_id])).rows[0].n).toBe(292);
      // Persisting is not enough: the teacher must see the saved source in the catalog.
      const sourceRow=page.locator('.li').filter({has:page.locator(`[data-act="courseSourceStatus"][data-id="${source.source_id}"]`)});
      await expect(sourceRow).toContainText('libro 292');
      await expect(sourceRow).toContainText('292 fragmentos');
      await expect(page.getByText('Aún no hay fuentes cargadas para este curso.',{exact:true})).not.toBeVisible();
      await page.reload();
      await expect(sourceRow).toContainText('libro 292');
      await selectDemoSection(page);await page.goto(`${harness.webUrl}/#/docente/knowledge`);
      await expect(sourceRow).toContainText('libro 292');
      expect(harness.getAiRequestCount()).toBe(callsBefore);
    }finally{clearInterval(timer);if(running)await running;await ctx.close();}
  });

  test('D8: Edición manual conserva la selección de fuente STRICT_DOCS al guardar el borrador', async ({ browser }) => {
    test.setTimeout(120000);
    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'mock',
      monthlyTokenLimit: 50000000,
      tokensPerMinute: 50000000,
      monthlyBudgetUsd: 5000,
      purposeQuotaLimits: {}
    });
    const ctx = await browser.newContext();
    await ctx.addCookies([teacherCookie]);
    const page = await ctx.newPage();
    const documentPageErrors=[];page.on('pageerror',error=>documentPageErrors.push(error.message));

    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App && window.App.S && window.App.S().session && window.App.S().session.auth === true);

    await selectDemoSection(page);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.waitForSelector('.stepper');
    await page.click('button[data-act="crSetMode"][data-m="DOCUMENT"]');

    const docBuffer = Buffer.from([
      `# Guía Mixta de Caudal y Continuidad (${now})`,
      'Pregunta 1: ¿Cómo varía la velocidad media en una tubería si el diámetro se reduce a la mitad y cómo se justifica mediante continuidad?',
      'Por conservación de masa en fluido incompresible (A1*v1 = A2*v2), al reducirse el área a la cuarta parte, la velocidad se cuadruplica.'
    ].join('\n'), 'utf-8');

    const fileInput = page.locator('#cr-pdf-file').first();
    const mixedDocumentUsageBefore = await snapshotAiAccounting(harness.pool, tenantId);
    const importResponseWait = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/authoring/parse-document');
    await fileInput.setInputFiles({
      name: 'guia_continuidad.md',
      mimeType: 'text/markdown',
      buffer: docBuffer
    });
    await page.getByRole('dialog',{name:'Importar archivo con IA'}).getByRole('button',{name:'Leer archivo'}).click();
    const importResponse = await importResponseWait;
    const importResult = await importResponse.json();
    expect(importResponse.status(), JSON.stringify(importResult)).toBe(200);
    await page.waitForFunction(()=>App.ui.typing!=='pdf');

    await expect(page.getByRole('dialog',{name:'Revisar propuesta del documento'})).toBeVisible();
    await page.getByRole('dialog',{name:'Revisar propuesta del documento'}).getByRole('button',{name:'Aplicar campos seleccionados'}).click();

    await page.waitForSelector('[data-testid="document-provenance-banner"]');
    await expect.poll(() => page.evaluate(() => window.App?.ui?.f?.crSending === true)).toBe(false);
    const mixedSourceIds=await page.evaluate(()=>window.App.S().creator.cfg.knowledgeSourceIds||[]);
    expect(mixedSourceIds).toHaveLength(1);
    const mixedDocumentUsage = await reportAiAccountingDelta(harness.pool, tenantId, 'MIXED/D8 document import', mixedDocumentUsageBefore);
    expect(mixedDocumentUsage.report.physicalCalls).toHaveLength(0);
    expect(mixedDocumentUsage.report.logicalOperations).toHaveLength(1);
    expect(mixedDocumentUsage.report.logicalOperations[0]).toMatchObject({
      scope: 'FULL', status: 'COMPLETED', operations: 1, usageStatus: 'NONE',
      inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0
    });

    // 1. Edición manual visible sobre la propuesta documental.
    const mixedManualUsageBefore = mixedDocumentUsage.after;
    const callsBeforeManualEdits = Number((await harness.pool.query(
      'SELECT count(*) FROM ai_calls WHERE tenant_id=$1', [tenantId]
    )).rows[0].count);
    const title = 'Taller Mixto Continuidad y Bernoulli';
    const question = '¿Cómo varía la velocidad media si el diámetro se reduce a la mitad y cómo lo justificas mediante continuidad?';
    await page.locator('input[name="title"]').fill(title);
    await page.locator('select[name="knowledgeMode"]').selectOption('STRICT_DOCS');
    await editCreatorItemThroughDom(page, {
      question,
      expected: 'cuadruplica',
      hints: ['Compara el área antes y después del cambio.', 'Aplica la conservación de masa al flujo incompresible.', 'Relaciona el cambio de área con la velocidad.'],
      explanation: 'Al reducir el diámetro a la mitad, el área queda en una cuarta parte y la velocidad se cuadruplica.'
    });
    const documentCriterionId=await page.evaluate(()=>window.App.S().creator.cfg.rubricCriteria[0].id);
    await page.locator('[data-act="crItemAssessment"][data-pi="0"][data-ii="0"]').click();
    await page.locator('select[name="evidence"]').selectOption('NONE');
    await page.locator('details[data-detail-key="activity-plan"] summary').click();
    await page.locator('input[name="planEnabled"]').check();
    await page.locator('input[name="planPurpose"]').fill('Relacionar el cambio de área con la velocidad del fluido.');
    await page.locator('input[name="planOperation"]').fill('Aplicar continuidad y despejar la velocidad.');
    await page.locator('textarea[name="planProduct"]').fill('Indica el factor de cambio de la velocidad media.');
    await page.locator('select[name="planProcedure"]').selectOption('REQUIRED');
    await page.locator('input[name="planNew"]').fill('Relacionar área transversal y velocidad en un flujo incompresible.');
    await page.locator('textarea[name="planPreparationSupport"]').fill('Compara las áreas y conserva el caudal antes de concluir.');
    await page.locator('textarea[name="planRationale"]').fill('El documento presenta continuidad como relación entre área y velocidad.');
    await page.locator('textarea[name="planScenario"]').fill('El fluido es incompresible y el caudal se conserva.');
    await page.locator('textarea[name="planEvidenceUnits"]').fill('ev_process | Relación entre las áreas y las velocidades según continuidad.\nev_result | Factor de cambio de la velocidad media.');
    await page.locator('textarea[name="planEvidenceUnits"]').press('Tab');
    await page.locator('input[name="planCriterion_0"]').check();
    await page.locator('textarea[name="planScoringComponents"]').fill([
      `doc_process | Aplicación de continuidad | ${documentCriterionId} | PROCEDURE | 40 | ev_process | PROCESS`,
      `doc_result | Cambio de velocidad | ${documentCriterionId} | PRODUCT | 60 | ev_result | RESULT`
    ].join('\n'));
    await page.locator('textarea[name="planScoringComponents"]').press('Tab');
    await page.locator('button[data-act="crAssessmentAdd"]').click();
    await page.locator('button[data-act="crAssessmentAdd"]').click();
    await expect(page.locator('details[data-detail-key^="component:"]')).toHaveCount(2);
    await expect(page.locator('details[data-detail-key^="requirement:"]')).toHaveCount(2);
    for(const detail of await page.locator('details[data-detail-key^="component:"]').all())
      if(!(await detail.evaluate(node=>node.open)))await detail.locator('summary').first().click();
    for(const detail of await page.locator('details[data-detail-key^="requirement:"]').all())
      if(!(await detail.evaluate(node=>node.open)))await detail.locator('summary').first().click();
    await page.locator('input[name="r0_label"]').fill('Procedimiento de continuidad');
    await page.locator('textarea[name="r0_description"]').fill('Relaciona el cambio de área con la velocidad usando continuidad.');
    await page.locator('select[name="r0_criterion"]').selectOption(documentCriterionId);
    await page.locator('select[name="r0_demandRole"]').selectOption('PROCEDURE');
    await page.locator('input[name="r0_evidence_0"]').check();
    await page.locator('input[name="r1_label"]').fill('Resultado de velocidad');
    await page.locator('textarea[name="r1_description"]').fill('Indica el factor por el que cambia la velocidad media.');
    await page.locator('select[name="r1_criterion"]').selectOption(documentCriterionId);
    await page.locator('select[name="r1_demandRole"]').selectOption('PRODUCT');
    await page.locator('input[name="r1_evidence_1"]').check();
    const requirementIds=await page.evaluate(()=>[0,1].map(index=>document.querySelector(`input[name="r${index}_id"]`)?.value));
    expect(requirementIds.every(Boolean)).toBe(true);
    await page.locator(`input[name="c0_req_${requirementIds[0]}"]`).check();
    await page.locator(`input[name="c0_req_${requirementIds[1]}"]`).uncheck();
    await page.locator(`input[name="c1_req_${requirementIds[0]}"]`).uncheck();
    await page.locator(`input[name="c1_req_${requirementIds[1]}"]`).check();
    await page.locator('select[name="c0_mathRole"]').selectOption('PROCESS');
    await page.locator('select[name="c1_mathRole"]').selectOption('RESULT');
    await page.getByRole('button',{name:'Aplicar al borrador'}).click();
    await expect(page.locator('#overlay form')).toBeHidden();
    const appliedDocumentV4=await page.evaluate(()=>window.App.S().creator.cfg.phases[0].items[0]);
    expect(appliedDocumentV4.assessmentSpec.version).toBe(4);
    expect(appliedDocumentV4.assessmentSpec.componentScoring.components.map(component=>component.mathRole)).toEqual(['PROCESS','RESULT']);
    expect(appliedDocumentV4.activityPlan.criterionIds).toContain(documentCriterionId);
    expect(Number((await harness.pool.query(
      'SELECT count(*) FROM ai_calls WHERE tenant_id=$1', [tenantId]
    )).rows[0].count)).toBe(callsBeforeManualEdits);
    const mixedManualUsage = await reportAiAccountingDelta(harness.pool, tenantId, 'MIXED/D8 manual edits', mixedManualUsageBefore);
    expect(mixedManualUsage.report.physicalCalls).toHaveLength(0);
    expect(mixedManualUsage.report.logicalOperations).toHaveLength(0);

    // Comprobar que la pregunta manual, el título y la selección documental se conservaron.
    // La regeneración de pistas se valida en el flujo dedicado de autoría IA; no es
    // necesaria para esta prueba de repositorio compartido.
    await expect(page.locator('input[name="title"]')).toHaveValue(title);
    await expect(page.getByTestId('question-card-0-0')).toContainText(question);
    await expect(page.locator('select[name="knowledgeMode"]')).toHaveValue('STRICT_DOCS');
    await page.locator('[data-act="crEditItem"][data-pi="0"][data-ii="0"]').click();
    const editedItem = page.locator('form.mod');
    const savedHints = await editedItem.locator('[name="hints"]').inputValue();
    expect(savedHints.split('\n').filter(Boolean)).toHaveLength(3);
    await page.keyboard.press('Escape');
    await keepOnlyFirstCreatorPhaseThroughDom(page);
    // Guardar sin invocar revisión pedagógica/LLM: este E2E comprueba el repositorio y
    // la selección del consumidor, no la ruta independiente de aprobación académica.
    const savedDraft=await saveCreatorDraftThroughDom(page,{type:'Calificable',weight:60,evalMode:'Híbrida'});
    expect(savedDraft.config.knowledgeMode).toBe('STRICT_DOCS');
    expect(savedDraft.config.knowledgeSourceIds).toContain(mixedSourceIds[0]);
    expect(savedDraft.config.phases[0].items[0].question).toBe(question);
    expect(savedDraft.config.phases[0].items[0].assessmentSpec.version).toBe(4);
    expect(savedDraft.config.phases[0].items[0].assessmentSpec.componentScoring.components.map(component=>component.mathRole)).toEqual(['PROCESS','RESULT']);
    const documentDraftId=savedDraft.id;
    await page.reload();
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await selectDemoSection(page);
    await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.waitForSelector('.stepper');
    await page.waitForFunction(()=>window.App?.ui?.f?.authoringDraftsLoaded===true);
    const documentDraftRow=page.locator(`[data-testid="authoring-draft"][data-draft-id="${documentDraftId}"]`);
    await documentDraftRow.waitFor();
    await documentDraftRow.locator(`[data-act="crOpenDraft"][data-draft="${documentDraftId}"]`).click();
    await page.waitForFunction(id=>window.App?.S?.().creator?.draftId===id,documentDraftId);
    const reloadedDocumentDraft=await page.evaluate(async id=>(await window.App.api.get('/api/v1/authoring/drafts/'+id)).draft,documentDraftId);
    expect(reloadedDocumentDraft.config.phases[0].items[0].assessmentSpec.version).toBe(4);
    expect(reloadedDocumentDraft.config.phases[0].items[0].assessmentSpec.componentScoring.components.map(component=>component.mathRole)).toEqual(['PROCESS','RESULT']);
    expect(reloadedDocumentDraft.config.knowledgeSourceIds).toContain(mixedSourceIds[0]);
    const documentSourceId=mixedSourceIds[0];
    const publishStep=page.locator('[data-act="crStep"][data-k="publish"]').first();
    await expect(publishStep).toBeVisible();await publishStep.click();
    await page.waitForFunction(()=>window.App?.S?.().creator?.step==='publish');
    const needsExample=await page.evaluate(()=>!(window.App.S().creator.cfg.exampleQ&&window.App.S().creator.cfg.exampleA));
    if(needsExample){
      await page.locator('[data-act="crStep"][data-k="chat"]').first().click();
      const settings=page.locator('details.d7-details');
      if(!await settings.evaluate(el=>el.open))await settings.locator('summary').click();
      await page.locator('[data-act="crEdit"][data-k="example"]').click();
      const exampleModal=page.locator('form.mod');
      await exampleModal.locator('[name="a"]').fill('Si el diámetro de una tubería se reduce a la mitad, ¿qué sucede con su área transversal?');
      await exampleModal.locator('[name="b"]').fill('El área transversal se reduce a la cuarta parte.');
      await exampleModal.getByRole('button',{name:'Guardar'}).click();
      await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
      await page.waitForFunction(()=>window.App?.S?.().creator?.step==='publish');
    }
    const needsWelcome=await page.evaluate(()=>!window.App.S().creator.cfg.pedagogicalWelcome?.text);
    if(needsWelcome){
      const welcomeWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${documentDraftId}/pedagogical-welcome`);
      await page.locator('[data-act="crGenerateWelcome"]').click();
      const welcomeResponse=await welcomeWait;expect(welcomeResponse.status()).toBe(200);
    }
    // Reuse the E2E loopback adapter for the explicitly requested coherence review; do not call an external provider.
    await seedTenantAiConfig(harness.pool, tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,
      tokensPerMinute:5000000,dailyTokensPerUser:5000000,monthlyBudgetUsd:5000,purposeQuotaLimits:{}});
    const documentAiBeforeReview=harness.getAiRequestCount();
    const documentReviewWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${documentDraftId}/review`);
    await page.locator('[data-act="crPub"][data-m="review"]').click();
    const documentReviewResponse=await documentReviewWait,documentReviewBody=await documentReviewResponse.json();
    expect(documentReviewResponse.status(),JSON.stringify(documentReviewBody)).toBe(200);
    expect(documentReviewBody.draft.status).toBe('IN_REVIEW');
    const documentAiAfterReview=harness.getAiRequestCount();
    expect(documentAiAfterReview).toBeGreaterThan(documentAiBeforeReview);
    expect(documentReviewBody.draft.config.knowledgeMode).toBe('STRICT_DOCS');
    expect(documentReviewBody.draft.config.knowledgeSourceIds).toContain(documentSourceId);
    await expect(page.locator('[data-act="crPub"][data-m="prepare"]')).toBeVisible();
    const documentPrepareWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${documentDraftId}/prepare-publication`);
    await page.locator('[data-act="crPub"][data-m="prepare"]').click();
    const documentPrepareResponse=await documentPrepareWait,documentPrepareBody=await documentPrepareResponse.json();
    expect(documentPrepareResponse.status(),JSON.stringify(documentPrepareBody)).toBe(200);
    expect(documentPrepareBody.draft.status).toBe('IN_REVIEW');
    await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('Versión preparada para decisión docente');
    await expect(page.locator('[data-act="crPub"][data-m="publish"]')).toHaveCount(0);
    const documentApproveWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${documentDraftId}/approve`);
    await page.locator('[data-act="crPub"][data-m="approve"]').click();
    const documentApproveResponse=await documentApproveWait,documentApproveBody=await documentApproveResponse.json();
    expect(documentApproveResponse.status(),JSON.stringify(documentApproveBody)).toBe(200);
    expect(documentApproveBody.draft.status).toBe('APPROVED');
    expect(documentApproveBody.draft.config.knowledgeMode).toBe('STRICT_DOCS');
    expect(documentApproveBody.draft.config.knowledgeSourceIds).toContain(documentSourceId);
    await page.reload();await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await selectDemoSection(page);await page.goto(`${harness.webUrl}/#/docente/create`);
    await page.waitForFunction(()=>window.App?.ui?.f?.authoringDraftsLoaded===true);
    const approvedDocumentRow=page.locator(`[data-testid="authoring-draft"][data-draft-id="${documentDraftId}"]`);
    await approvedDocumentRow.waitFor();await approvedDocumentRow.locator(`[data-act="crOpenDraft"][data-draft="${documentDraftId}"]`).click();
    await page.waitForFunction(id=>window.App?.S?.().creator?.draftId===id,documentDraftId);
    await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
    await page.waitForFunction(()=>window.App?.S?.().creator?.step==='publish');
    await expect(page.locator('[data-testid="authoring-approval-progress"]')).toContainText('La aprobación quedó guardada');
    const readyDocumentDraft=await page.evaluate(async id=>(await window.App.api.get('/api/v1/authoring/drafts/'+id)).draft,documentDraftId);
    expect(readyDocumentDraft.status).toBe('APPROVED');
    expect(readyDocumentDraft.config.knowledgeMode).toBe('STRICT_DOCS');
    expect(readyDocumentDraft.config.knowledgeSourceIds).toContain(documentSourceId);
    const documentPublishWait=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/authoring/drafts/${documentDraftId}/publish`);
    await page.locator('[data-act="crPub"][data-m="publish"]').click();
    const documentPublishResponse=await documentPublishWait,documentPublishBody=await documentPublishResponse.json();
    expect(documentPublishResponse.status(),JSON.stringify(documentPublishBody)).toBe(200);
    const documentPersisted=await harness.pool.query('SELECT status,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,documentDraftId]);
    expect(documentPersisted.rows[0].status).toBe('PUBLISHED');
    expect(harness.getAiRequestCount()).toBe(documentAiAfterReview);
    expect(documentPageErrors).toEqual([]);
    console.log('P13-06b document evidence',JSON.stringify({draftId:documentDraftId,sourceId:documentSourceId,knowledgeMode:readyDocumentDraft.config.knowledgeMode,
      review:'IN_REVIEW',prepared:'PASS',approval:'APPROVED and recovered after reload',publication:'explicit click',persisted:documentPersisted.rows[0].status,
      sourceRetained:true,localReviewCalls:documentAiAfterReview-documentAiBeforeReview,localCallsAfterReview:0,pageErrors:documentPageErrors.length,
      externalProvider:false,disposableFixture:true}));
    await ctx.close();
  });
});
