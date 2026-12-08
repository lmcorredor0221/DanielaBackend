import { test, expect } from '@playwright/test';
import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { E2EHarness } from './fixtures/harness.js';
import { seedGradingFixture } from '../apps/api/test/helpers/grading-fixture.js';
import { PgAssessmentPolicyRepository } from '../apps/api/dist/infrastructure/pg/assessment-policy.repo.js';
import { reviewFixture } from '../apps/api/test/helpers/authoring-review-fixture.js';
import { AuthoringDraftService } from '../apps/api/dist/application/authoring/draft-service.js';

test('empty section saves cuts, survives failures and reloads, then distributes its first published workshop',async({browser})=>{
 test.setTimeout(90000);
 const harness=new E2EHarness(),contexts=[];await harness.start();
 try{
  const f=await seedGradingFixture(harness.pool,undefined,{workshopCount:0});
  await seedTenantAiConfig(harness.pool,f.tenant,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,monthlyBudgetUsd:5000,dailyTokensPerUser:5000000,tokensPerMinute:5000000,purposeQuotaLimits:{}});
  await new PgAssessmentPolicyRepository(harness.pool).append(f.tenant,f.admin,0,f.policy);
  const open=async(role='docente',id=f.teacher)=>{
   const token=await harness.createSessionToken({userId:id,tenantId:f.tenant,role,email:id+'@fixture.invalid'});
   const context=await browser.newContext({viewport:{width:1440,height:1250}});contexts.push(context);
   await context.addCookies([{name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
   const page=await context.newPage();await page.goto(harness.webUrl+'/#/login');
   await page.waitForFunction(()=>window.App?.S().session.auth);
   if(role==='docente')await page.goto(harness.webUrl+'/#/docente/weights');
   return page;
  };
  const page=await open(),form=page.locator('#grading-cuts-form'),weights=page.locator('#workshop-weights-form');
  const save=form.getByRole('button',{name:'Guardar cortes',exact:true});
  await expect(form).toBeVisible();
  await expect(page.getByText('Política institucional vigente: versión 1.')).toBeVisible();
  await expect(page.getByText('Aún no se ha fijado una política de evaluación en esta sección.')).toBeVisible();
  await expect(weights.locator('[data-assignment-id]')).toHaveCount(0);
  await expect(weights.getByRole('button',{name:'Guardar pesos de talleres'})).toBeDisabled();
  for(let i=0;i<2;i++){
   await form.getByRole('button',{name:'Añadir corte'}).click();
   await form.locator('[data-cut-weight]').nth(i).fill(String([40,60][i]));
   await form.locator('[data-cut-share]').nth(i).fill('50');
  }
  await expect(save).toBeEnabled();
  for(const value of ['50','70']){
   await form.locator('[data-cut-weight]').nth(1).fill(value);
   await expect(save).toBeDisabled();await expect(form.locator('[data-cut-summary]')).toContainText('sumar exactamente 100 %');
  }
  await form.locator('[data-cut-weight]').nth(1).fill('60');
  for(const value of ['','-1','101']){
   await form.locator('[data-cut-share]').nth(1).fill(value);await expect(save).toBeDisabled();
  }
  await form.locator('[data-cut-share]').nth(1).fill('50');
  const endpoint='**/api/v1/academic/sections/'+f.section+'/grading-scheme';
  await page.route(endpoint,route=>route.fulfill({status:503,contentType:'application/problem+json',body:JSON.stringify({detail:'Fallo temporal de prueba.'})}));
  await save.click();await expect(form.locator('[data-save-error]')).toContainText('Fallo temporal');
  await expect(form.locator('[data-cut-weight]').nth(0)).toHaveValue('40');
  await expect(form.locator('[data-cut-share]').nth(1)).toHaveValue('50');
  await expect(form.locator('[data-cuts-revision]')).toHaveText('Todavía no hay cortes guardados.');
  await page.screenshot({path:'test-results/cuts-save-error.png',fullPage:true});
  await page.unroute(endpoint);await save.click();
  await expect(form.locator('[data-cuts-revision]')).toContainText('revisión 1');
  await expect(weights.locator('[data-pending-cuts]')).toContainText('Corte 1, Corte 2');
  await page.reload();await expect(form.locator('[data-cut-weight]').nth(1)).toHaveValue('60');
  await expect(form.locator('[data-cut-share]').nth(0)).toHaveValue('50');
  await expect(form.locator('[data-cut-share]').nth(1)).toHaveValue('50');
  await page.screenshot({path:'test-results/cuts-empty-saved.png',fullPage:true});

  const second=await open(),secondForm=second.locator('#grading-cuts-form');
  await expect(secondForm.locator('[data-cut-weight]').nth(0)).toHaveValue('40');
  await form.locator('[data-cut-share]').nth(1).fill('25');await save.click();
  await expect(form.locator('[data-cuts-revision]')).toContainText('revisión 2');
  await secondForm.locator('[data-cut-name]').nth(1).fill('Corte final');
  await secondForm.getByRole('button',{name:'Guardar cortes',exact:true}).click();
  await expect(secondForm.locator('[data-save-error]')).toContainText('otra sesión');
  await expect(secondForm.locator('[data-cut-name]').nth(1)).toHaveValue('Corte final');

  const actor={tenantId:f.tenant,userId:f.teacher,role:'docente'},service=new AuthoringDraftService(harness.pool);
  const before=(await harness.pool.query('SELECT grading_policy_snapshot FROM class_sections WHERE id=$1',[f.section])).rows[0].grading_policy_snapshot;
  let draft=await service.create(actor,{title:'Primer taller',subjectId:f.subject,config:f.config,publication:{targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:100,isGraded:true,evalMode:'Manual'}});
  draft=await reviewFixture(service,harness.pool,actor,draft.id,draft.revision);
  draft=await service.approve(actor,draft.id,draft.revision,draft.contentHash);
  await service.publish(actor,draft.id,draft.revision);
  const after=(await harness.pool.query('SELECT grading_policy_snapshot FROM class_sections WHERE id=$1',[f.section])).rows[0].grading_policy_snapshot;
  expect(after.gradingScheme).toEqual(before.gradingScheme);
  await page.getByRole('button',{name:'Actualizar',exact:true}).click();
  await expect(weights.locator('[data-assignment-id]')).toHaveCount(1);
  const cutId=await form.locator('[data-cut-id]').first().getAttribute('data-cut-id');
  const row=weights.locator('[data-assignment-id]');await row.locator('[data-assignment-cut]').selectOption(cutId);
  await row.locator('[data-weight]').fill('90');
  await weights.getByRole('button',{name:'Guardar pesos de talleres'}).click();
  await expect(weights.locator('[data-save-error]')).toContainText('sumar 100 %');
  await expect(row.locator('[data-weight]')).toHaveValue('90');
  await row.locator('[data-weight]').fill('100');
  await weights.getByRole('button',{name:'Guardar pesos de talleres'}).click();
  await expect(form.locator('[data-cuts-revision]')).toContainText('revisión 3');
  await expect(weights.locator('[data-pending-cuts]')).toHaveText('Pendientes de talleres: Corte 2. La nota del período permanecerá pendiente.');
  await page.reload();await expect(row.locator('[data-assignment-cut]')).toHaveValue(cutId);
  await expect(row.locator('[data-effective-weight]')).toHaveText('20 %');
  await page.screenshot({path:'test-results/cuts-first-workshop.png',fullPage:true});
  await form.locator('[data-cut-id]').first().getByRole('button',{name:'Quitar'}).click();
  await form.locator('[data-cut-weight]').fill('100');await save.click();
  await expect(form.locator('[data-save-error]')).toContainText('Reasigna los talleres');
  await expect(form.locator('[data-cut-weight]')).toHaveValue('100');
  const student=await open('estudiante',f.student);
  const denied=await student.request.put(harness.webUrl+'/api/v1/academic/sections/'+f.section+'/grading-scheme',{
   headers:{'x-requested-with':'XMLHttpRequest'},data:{expectedRevision:3,cuts:before.gradingScheme.cuts}});
  expect(denied.status()).toBe(403);
 }finally{for(const context of contexts)await context.close();await harness.stop()}
});
