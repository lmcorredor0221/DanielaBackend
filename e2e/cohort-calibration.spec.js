import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { seedCohortFixture } from '../apps/api/test/helpers/cohort-fixture.ts';
import path from 'node:path';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('[GC-READ] consulta de cohorte, privacidad, accesibilidad y aislamiento de contexto', async ({ browser }) => {
  test.setTimeout(120000);
  const harness = new E2EHarness();
  const contexts = [];
  await harness.start();
  try {
    const f = await seedCohortFixture(harness.pool);
    const otherSection = `${f.tenant}_gauss_section_empty`;
    const otherWorkshop = `${f.tenant}_gauss_workshop_empty`;
    const otherAssignment = `${f.tenant}_gauss_assignment_empty`;
    const now = Date.now();
    await harness.pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
       VALUES($1,$2,$3,'B',$4,'[]',$5)`,
      [otherSection, f.tenant, f.subject, f.periodId, f.teacher]
    );
    await harness.pool.query(
      `INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,valid_to,reason,created_by,created_at)
       VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,NULL,NULL,$6,$7)`,
      [f.tenant, `${f.tenant}_gauss_section_grant`, otherSection, f.teacher, now - 60000, f.admin, now]
    );
    await harness.pool.query(
      `INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
       VALUES($1,$2,$3,'Taller sin notas de prueba','PUBLISHED',1,'{}')`,
      [otherWorkshop, f.tenant, f.subject]
    );
    await harness.pool.query(
      `INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
       VALUES($1,$2,$3,$4,1,100,true,'Manual',80,$5,'PUBLISHED')`,
      [otherAssignment, f.tenant, otherWorkshop, otherSection, now + 86400000]
    );

    const token = await harness.createSessionToken({
      tenantId: f.tenant, userId: f.teacher, email: `${f.teacher}@fixture.invalid`, role: 'docente', name: 'Docente GC07'
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    contexts.push(context);
    await context.addCookies([{ name: 'at', value: token, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    await page.goto(harness.webUrl + '/#/login');
    await page.waitForFunction(() => window.App?.S().session.auth);

    const analyticsPath = `/api/v1/analytics/section/${f.section}/gauss`;
    const analyticsUrl = url => url.pathname === analyticsPath;
    const analyticsRequest = request => {
      try { return new URL(request.url()).pathname === analyticsPath; } catch { return false; }
    };
    const dtoPromise = page.waitForResponse(response => analyticsRequest(response.request()) && response.status() === 200);
    await page.goto(harness.webUrl + '/#/docente/gauss');
    await expect(page.locator('#gauss-assignment-selector')).toHaveValue(f.assignments[0].assignmentId);
    await expect(page.locator('.cohort-gauss-chart')).toBeVisible();
    await expect(page.locator('.cohort-gauss-table')).toBeVisible();
    await expect(page.locator('#view')).toContainText('Materia de notas · Grupo A');
    const dtoResponse = await dtoPromise;
    const envelope = await dtoResponse.json();
    const dto = envelope;
    expect(dto.sectionId).toBe(f.section);
    expect(dto.assignmentId).toBe(f.assignments[0].assignmentId);
    expect(dto.suppression.isSuppressed).toBe(false);
    const tableCounts = await page.locator('.cohort-gauss-table tbody tr td:first-of-type').allTextContents();
    expect(tableCounts.map(Number)).toEqual(dto.histogram.map(item => item.count));
    await expect(page.locator('.cohort-gauss-chart .cohort-gauss-bar')).toHaveCount(dto.histogram.length);
    await expect(page.locator('.cohort-gauss-chart > path.cohort-gauss-normal')).toBeVisible();
    await expect(page.locator('#view')).not.toContainText(f.student);
    await expect(page.locator('#view')).not.toContainText('@fixture.invalid');

    await page.locator('#ctx-sec').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#gauss-assignment-selector')).toBeFocused();

    for (const width of [360, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const dimensions = await page.locator('.cohort-gauss-page').evaluate(element => ({
        client: element.clientWidth,
        scroll: element.scrollWidth,
        chartClient: element.querySelector('.cohort-gauss-chart-scroll').clientWidth,
        chartScroll: element.querySelector('.cohort-gauss-chart-scroll').scrollWidth
      }));
      expect(dimensions.scroll, `desbordamiento de la vista a ${width}px`).toBeLessThanOrEqual(dimensions.client + 2);
      if (width === 360) expect(dimensions.chartScroll).toBeGreaterThan(dimensions.chartClient);
    }
    await page.setViewportSize({ width: 1440, height: 1600 });
    await page.screenshot({ path: path.join(process.env.DANIELA_E2E_OUTPUT_DIR, 'gc07-read-desktop.png'), fullPage: true });

    const failOnce = route => route.fulfill({
      status: 503, contentType: 'application/problem+json', body: JSON.stringify({ code: 'TEMPORARY_FAILURE', error: 'Fallo temporal controlado.' })
    });
    await page.route(analyticsUrl, failOnce);
    await page.getByRole('button', { name: 'Actualizar', exact: true }).click();
    await expect(page.locator('.cohort-gauss-results')).toContainText('Fallo temporal controlado');
    await page.unroute(analyticsUrl, failOnce);
    await page.getByRole('button', { name: 'Reintentar consulta' }).click();
    await expect(page.locator('.cohort-gauss-chart')).toBeVisible();

    await harness.pool.query(
      `INSERT INTO tenant_analytics_thresholds(tenant_id,min_k_anonymity,green_min_percentage,yellow_min_percentage,updated_at)
       VALUES($1,7,70,50,$2)
       ON CONFLICT(tenant_id) DO UPDATE SET min_k_anonymity=7,updated_at=EXCLUDED.updated_at`,
      [f.tenant, Date.now()]
    );
    await page.getByRole('button', { name: 'Actualizar', exact: true }).click();
    await expect(page.locator('.cohort-gauss-results')).toContainText('no alcanza el umbral de privacidad');
    await expect(page.locator('.cohort-gauss-kpis')).toHaveCount(0);
    await expect(page.locator('.cohort-gauss-chart')).toHaveCount(0);
    await expect(page.locator('.cohort-gauss-table')).toHaveCount(0);
    const suppressedText = await page.locator('.cohort-gauss-results').innerText();
    expect(suppressedText).not.toContain('officialIncludedCount');
    expect(suppressedText).not.toContain(String(dto.counts.officialIncludedCount));
    await page.screenshot({ path: path.join(process.env.DANIELA_E2E_OUTPUT_DIR, 'gc07-read-suppressed.png'), fullPage: true });

    await expect(page.locator('#ctx-sec option')).toHaveCount(2);
    await page.locator('#ctx-sec').selectOption(otherSection);
    await expect(page.locator('#gauss-assignment-selector')).toHaveValue(otherAssignment);
    await expect(page.locator('#view')).toContainText('Materia de notas · Grupo B');
    await expect(page.locator('.cohort-gauss-results')).toContainText('no alcanza el umbral de privacidad');
    await expect(page.locator('#view')).not.toContainText('Taller 1');
    await page.locator('#ctx-sec').selectOption(f.section);
    await expect(page.locator('#gauss-assignment-selector')).toHaveValue(f.assignments[0].assignmentId);
    await expect(page.locator('#view')).toContainText('Materia de notas · Grupo A');

    const delayed = async route => { await wait(350); await route.continue(); };
    await page.route(analyticsUrl, delayed);
    const pendingAnalyticsRequest = page.waitForRequest(analyticsRequest);
    await page.getByRole('button', { name: 'Actualizar', exact: true }).click();
    await pendingAnalyticsRequest;
    await expect(page.locator('.cohort-gauss-results')).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => window.App.go('docente', 'group'));
    await page.waitForFunction(() => window.App?.parse().key === 'group');
    await wait(500);
    await expect(page.locator('.cohort-gauss-page')).toHaveCount(0);
    await page.unroute(analyticsUrl, delayed);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter(message => !message.includes('503 (Service Unavailable)'))).toEqual([]);
    expect(consoleErrors.some(message => message.includes('503 (Service Unavailable)'))).toBe(true);
    expect(harness.aiRequestCount).toBe(0);
    expect(harness.idpRequestCount).toBe(0);
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})));
    await harness.stop();
  }
});

async function seedCalibrationPolicy(pool,f,{allowDecreaseOnRevert=false,revision=1}={}){
  const policy={schemaVersion:1,calibrationEnabled:true,minCohortSize:2,allowedModes:['POSITIVE_DELTA','TARGET_MEAN'],allowDecreaseOnRevert,studentHistoryVisibility:'OWN_SUMMARY',maxOperationSize:1000};
  await pool.query(`INSERT INTO cohort_policy_versions(tenant_id,id,revision,policy,created_by_id,created_at)
    VALUES($1,$2,$3,$4,$5,$6)`,[f.tenant,`${f.tenant}_gc08_policy_${revision}`,revision,JSON.stringify(policy),f.admin,Date.now()]);
  return policy;
}

async function openTeacherCohort(browser,harness,f){
  const token=await harness.createSessionToken({tenantId:f.tenant,userId:f.teacher,email:`${f.teacher}@fixture.invalid`,role:'docente',name:'Docente GC08'});
  const context=await browser.newContext({viewport:{width:1280,height:1000}});
  await context.route('**/config.json',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({authMode:'local',tenantId:f.tenant,timeoutProfiles:{aiInteractiveMs:120000,aiMinimumMs:45000}})}));
  await context.addCookies([{name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
  const page=await context.newPage(),pageErrors=[],consoleErrors=[],serverErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text())});
  page.on('response',response=>{if(response.status()>=500)serverErrors.push({status:response.status(),url:response.url()})});
  await page.goto(harness.webUrl+'/#/login');
  await page.waitForFunction(()=>window.App?.S().session.auth);
  await page.goto(harness.webUrl+'/#/docente/gauss');
  await expect(page.locator('.cohort-gauss-chart')).toBeVisible();
  await expect(page.locator('.cohort-gauss-operation')).toBeVisible();
  return {context,page,pageErrors,consoleErrors,serverErrors};
}

async function previewAdjustment(page,{mode='POSITIVE_DELTA',value='0.2'}={}){
  await page.getByRole('button',{name:'Simular impacto'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.locator('select[name="mode"]').selectOption(mode);
  await dialog.locator('input[name="value"]').fill(value);
  await dialog.getByRole('button',{name:'Calcular impacto'}).click();
  const preview=page.getByRole('dialog');
  await expect(preview).toContainText(/Impacto estimado|objetivo no se alcanza exactamente/);
  return preview;
}

async function continueToApply(page,preview){
  await preview.getByRole('button',{name:'Continuar a confirmación'}).click();
  return page.getByRole('dialog');
}

async function applyFromPreview(page,reason='Ajuste de cohorte por revisión docente'){
  const preview=await previewAdjustment(page);
  const confirmation=await continueToApply(page,preview);
  await confirmation.locator('textarea[name="reason"]').fill(reason);
  await confirmation.getByRole('button',{name:'Aplicar ajuste'}).click();
}

test('[GC-FLOW] cancelar no escribe; aplicar y recargar recupera historial persistido',async({browser})=>{
  test.setTimeout(120000);
  const harness=new E2EHarness(),contexts=[];await harness.start();
  try{
    const f=await seedCohortFixture(harness.pool);await seedCalibrationPolicy(harness.pool,f);
    const app=await openTeacherCohort(browser,harness,f);contexts.push(app.context);
    const targetPreview=await previewAdjustment(app.page,{mode:'TARGET_MEAN',value:'3.5'});
    await targetPreview.getByRole('button',{name:'Cancelar'}).click();
    const none=await harness.pool.query('SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1',[f.tenant]);
    expect(none.rows[0].n).toBe(0);
    await applyFromPreview(app.page);
    await expect(app.page.locator('.cohort-gauss-history li')).toHaveCount(1);
    const saved=await harness.pool.query('SELECT count(*)::int AS n,count(*) FILTER(WHERE score>base_score)::int AS raised FROM grades WHERE tenant_id=$1 AND assignment_id=$2 AND is_published=true',[f.tenant,f.assignments[0].assignmentId]);
    expect(saved.rows[0].n).toBeGreaterThan(0);expect(saved.rows[0].raised).toBeGreaterThan(0);
    await app.page.reload();
    await expect(app.page.locator('.cohort-gauss-history li')).toHaveCount(1);
    await expect(app.page.locator('.cohort-gauss-history')).toContainText('Vigente');
    expect(app.pageErrors).toEqual([]);
    expect(app.serverErrors).toEqual([]);
    expect(app.consoleErrors).toEqual([]);
    expect(harness.aiRequestCount).toBe(0);expect(harness.idpRequestCount).toBe(0);
  }finally{await Promise.all(contexts.map(context=>context.close().catch(()=>{})));await harness.stop()}
});

test('[GC-FLOW] una respuesta perdida se recupera por requestKey sin duplicar aplicación',async({browser})=>{
  test.setTimeout(120000);
  const harness=new E2EHarness(),contexts=[];await harness.start();
  try{
    const f=await seedCohortFixture(harness.pool);await seedCalibrationPolicy(harness.pool,f);
    const app=await openTeacherCohort(browser,harness,f);contexts.push(app.context);
    const preview=await previewAdjustment(app.page),confirmation=await continueToApply(app.page,preview);
    await confirmation.locator('textarea[name="reason"]').fill('Prueba controlada de recuperación idempotente');
    const endpoint=`/api/v1/evaluator/sections/${f.section}/calibrations`;
    await app.page.route(url=>url.pathname===endpoint,async route=>{
      if(route.request().method()!=='POST')return route.continue();
      const response=await route.fetch();expect(response.status()).toBe(200);await route.abort('failed');
    });
    await confirmation.getByRole('button',{name:'Aplicar ajuste'}).click();
    await expect(confirmation).toContainText('La respuesta no llegó');
    await app.page.unrouteAll({behavior:'wait'});
    await confirmation.getByRole('button',{name:'Recuperar una solicitud anterior'}).click();
    await expect(app.page.getByRole('dialog')).toContainText('Operación confirmada');
    const rows=await harness.pool.query(`SELECT count(*)::int AS n,count(*) FILTER(WHERE kind='APPLY')::int AS applies
      FROM cohort_calibrations WHERE tenant_id=$1`,[f.tenant]);
    expect(rows.rows[0].n).toBe(1);expect(rows.rows[0].applies).toBe(1);
    expect(harness.aiRequestCount).toBe(0);expect(harness.idpRequestCount).toBe(0);
  }finally{await Promise.all(contexts.map(context=>context.close().catch(()=>{})));await harness.stop()}
});

test('[GC-FLOW] reversión bloqueada por política y permitida solo tras versión explícita',async({browser})=>{
  test.setTimeout(120000);
  const harness=new E2EHarness(),contexts=[];await harness.start();
  try{
    const f=await seedCohortFixture(harness.pool);await seedCalibrationPolicy(harness.pool,f,{allowDecreaseOnRevert:false});
    const app=await openTeacherCohort(browser,harness,f);contexts.push(app.context);
    await applyFromPreview(app.page,'Prueba de política de reversión');
    await expect(app.page.locator('.cohort-gauss-history li')).toHaveCount(1);
    await app.page.getByRole('button',{name:'Previsualizar reversión'}).click();
    let dialog=app.page.getByRole('dialog');
    await expect(dialog).toContainText('no autoriza disminuir notas');
    await expect(dialog.getByRole('button',{name:'Reversión bloqueada por política'})).toBeDisabled();
    await dialog.getByRole('button',{name:'Cancelar'}).click();
    const blockedCount=await harness.pool.query("SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1 AND kind='REVERT'",[f.tenant]);
    expect(blockedCount.rows[0].n).toBe(0);
    await seedCalibrationPolicy(harness.pool,f,{allowDecreaseOnRevert:true,revision:2});
    await app.page.getByRole('button',{name:'Actualizar',exact:true}).click();
    await app.page.getByRole('button',{name:'Previsualizar reversión'}).click();
    dialog=app.page.getByRole('dialog');
    await expect(dialog).toContainText('Permite disminución');
    await dialog.getByRole('button',{name:'Continuar a confirmación'}).click();
    const confirmation=app.page.getByRole('dialog');
    await confirmation.locator('textarea[name="reason"]').fill('Reversión autorizada por fixture institucional');
    await confirmation.getByRole('button',{name:'Confirmar reversión'}).click();
    await expect(app.page.locator('.cohort-gauss-history li')).toHaveCount(2);
    await expect(app.page.locator('.cohort-gauss-history')).toContainText('Revertido');
    const reverted=await harness.pool.query("SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1 AND kind='REVERT'",[f.tenant]);
    expect(reverted.rows[0].n).toBe(1);
    expect(harness.aiRequestCount).toBe(0);expect(harness.idpRequestCount).toBe(0);
  }finally{await Promise.all(contexts.map(context=>context.close().catch(()=>{})));await harness.stop()}
});

test('[GC-FLOW] conflicto de política conserva el motivo; respuesta tardía no reaparece tras cambiar de ruta',async({browser})=>{
  test.setTimeout(120000);
  const harness=new E2EHarness(),contexts=[];await harness.start();
  try{
    const f=await seedCohortFixture(harness.pool);await seedCalibrationPolicy(harness.pool,f);
    const app=await openTeacherCohort(browser,harness,f);contexts.push(app.context);
    const preview=await previewAdjustment(app.page),confirmation=await continueToApply(app.page,preview);
    await confirmation.locator('textarea[name="reason"]').fill('Motivo que debe conservarse tras un conflicto');
    await seedCalibrationPolicy(harness.pool,f,{revision:2});
    await confirmation.getByRole('button',{name:'Aplicar ajuste'}).click();
    await expect(confirmation).toContainText('La política de calibración cambió');
    await expect(confirmation.locator('textarea[name="reason"]')).toHaveValue('Motivo que debe conservarse tras un conflicto');
    await confirmation.getByRole('button',{name:'Volver a simular'}).click();
    const simulation=app.page.getByRole('dialog');
    await expect(simulation.getByRole('button',{name:'Calcular impacto'})).toBeVisible();
    await simulation.getByRole('button',{name:'Cancelar'}).click();
    const previewPath=`/api/v1/evaluator/sections/${f.section}/calibrations/preview`;
    await app.page.route(url=>url.pathname===previewPath,async route=>{if(route.request().method()!=='POST')return route.continue();await new Promise(resolve=>setTimeout(resolve,300));await route.continue()});
    await app.page.getByRole('button',{name:'Simular impacto'}).click();
    const dialog=app.page.getByRole('dialog'),delayedPreview=app.page.waitForRequest(request=>new URL(request.url()).pathname===previewPath);
    await dialog.getByRole('button',{name:'Calcular impacto'}).click();
    await delayedPreview;
    await app.page.evaluate(()=>window.App.go('docente','group'));
    await expect(app.page.locator('#view')).not.toContainText('Simular ajuste de cohorte');
    await new Promise(resolve=>setTimeout(resolve,500));
    await expect(app.page.locator('.cohort-gauss-page')).toHaveCount(0);
    const rows=await harness.pool.query('SELECT count(*)::int AS n FROM cohort_calibrations WHERE tenant_id=$1',[f.tenant]);
    expect(rows.rows[0].n).toBe(0);
    expect(app.pageErrors).toEqual([]);
    expect(harness.aiRequestCount).toBe(0);expect(harness.idpRequestCount).toBe(0);
  }finally{await Promise.all(contexts.map(context=>context.close().catch(()=>{})));await harness.stop()}
});

test('[GC-ROLES] atribución consistente en grupo, revisión, perfil estudiantil y resumen institucional',async({browser})=>{
  test.setTimeout(180000);
  const harness=new E2EHarness(),contexts=[];await harness.start();
  try{
    const f=await seedCohortFixture(harness.pool);await seedCalibrationPolicy(harness.pool,f);
    const studentId=f.publishedStudents[1],grade=f.grades[1];
    const teacher=await openTeacherCohort(browser,harness,f);contexts.push(teacher.context);
    await applyFromPreview(teacher.page,'Ajuste aprobado en E2E GC-ROLES');
    await expect(teacher.page.locator('.cohort-gauss-history li')).toHaveCount(1);

    // Math-trace ACL hardening is unrelated to GC09 and is blocked by the disposable
    // runner's subprocess egress guard on Windows; keep this read-only dependency isolated.
    await teacher.page.route(url=>url.pathname==='/api/v1/tutor/math-traces',route=>
      route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,traces:[]})}));
    await teacher.page.evaluate(()=>window.App.go('docente','group'));
    await teacher.page.getByRole('button',{name:'Resultados',exact:true}).click();
    await expect(teacher.page.locator('[data-testid="group-open-review"][data-id="'+grade.evalId+'"][data-assignment="'+f.assignments[0].assignmentId+'"]').first()).toBeVisible();
    await teacher.page.locator('[data-testid="group-open-review"][data-id="'+grade.evalId+'"][data-assignment="'+f.assignments[0].assignmentId+'"]').first().click();
    await expect(teacher.page).toHaveURL(new RegExp(`/docente/review/${grade.evalId}/${f.assignments[0].assignmentId}$`));
    await expect(teacher.page.locator('[data-testid="review-detail"]')).toHaveAttribute('data-evaluation-id',grade.evalId);
    await expect(teacher.page.locator('[data-testid="review-cohort-adjustment"]')).toContainText('1 ajuste(s) vigentes');
    await expect(teacher.page.locator('[data-testid="review-cohort-adjustment"]')).toContainText('+0.2000 puntos');

    const studentToken=await harness.createSessionToken({tenantId:f.tenant,userId:studentId,email:`${studentId}@fixture.invalid`,role:'estudiante',name:'Estudiante GC09'});
    const studentContext=await browser.newContext({viewport:{width:1280,height:1000}});contexts.push(studentContext);
    await studentContext.route('**/config.json',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({authMode:'local',tenantId:f.tenant,timeoutProfiles:{aiInteractiveMs:120000,aiMinimumMs:45000}})}));
    await studentContext.addCookies([{name:'at',value:studentToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
    const studentPage=await studentContext.newPage();await studentPage.goto(harness.webUrl+'/#/login');
    await studentPage.waitForFunction(()=>window.App?.S().session.auth);
    await studentPage.goto(harness.webUrl+'/#/estudiante/profile');
    await expect(studentPage.locator('[data-profile-grades][data-state="success"]')).toContainText('incluye 1 ajuste(s) de cohorte (+0.2000 puntos).');
    await expect(studentPage.locator('[data-profile-grades]')).toContainText('Nota base publicada: 2.0000/5.0');

    const adminToken=await harness.createSessionToken({tenantId:f.tenant,userId:f.admin,email:`${f.admin}@fixture.invalid`,role:'admin',name:'Admin GC09'});
    const adminContext=await browser.newContext({viewport:{width:1280,height:1000}});contexts.push(adminContext);
    await adminContext.route('**/config.json',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({authMode:'local',tenantId:f.tenant,timeoutProfiles:{aiInteractiveMs:120000,aiMinimumMs:45000}})}));
    await adminContext.addCookies([{name:'at',value:adminToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
    const adminPage=await adminContext.newPage();await adminPage.goto(harness.webUrl+'/#/login');
    await adminPage.waitForFunction(()=>window.App?.S().session.auth);
    await adminPage.goto(harness.webUrl+'/#/admin/analytics');
    await adminPage.locator('#an-tab-cohort').click();
    await expect(adminPage.locator('#view')).toContainText('Ajustes de cohorte por período');
    await expect(adminPage.locator('#view')).toContainText('5');
    await expect(adminPage.locator('#view')).not.toContainText(f.student);
    await adminPage.goto(harness.webUrl+'/#/admin/academic');
    await expect(adminPage.locator('#ac-tab-cohort')).toBeVisible();
    await adminPage.locator('#ac-tab-cohort').click();
    const policyForm=adminPage.locator('[data-testid="cohort-policy-form"]');
    await expect(policyForm).toBeVisible();
    await policyForm.locator('input[name="minCohortSize"]').fill('3');
    await policyForm.getByRole('button',{name:'Guardar política'}).click();
    await expect(policyForm).toContainText('Revisión vigente: 2');
    await expect(policyForm.locator('input[name="minCohortSize"]')).toHaveValue('3');
    await policyForm.locator('select[name="allowDecreaseOnRevert"]').selectOption('true');
    await policyForm.getByRole('button',{name:'Guardar política'}).click();
    const decreaseConfirmation=adminPage.getByRole('dialog');
    await expect(decreaseConfirmation).toContainText('una reversión autorizada por un docente podrá reducir calificaciones oficiales');
    await decreaseConfirmation.getByRole('button',{name:'Cancelar'}).click();
    await adminPage.reload();
    await expect(adminPage.locator('#ac-tab-cohort')).toBeVisible();
    await adminPage.locator('#ac-tab-cohort').click();
    const reloadedPolicyForm=adminPage.locator('[data-testid="cohort-policy-form"]');
    await expect(reloadedPolicyForm.locator('select[name="allowDecreaseOnRevert"]')).toHaveValue('false');
    await expect(reloadedPolicyForm.locator('input[name="minCohortSize"]')).toHaveValue('3');
    expect(harness.aiRequestCount).toBe(0);expect(harness.idpRequestCount).toBe(0);
    expect(teacher.pageErrors).toEqual([]);expect(teacher.serverErrors).toEqual([]);
  }finally{await Promise.all(contexts.map(context=>context.close().catch(()=>{})));await harness.stop()}
});
