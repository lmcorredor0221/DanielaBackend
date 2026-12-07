import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedGradingFixture } from '../apps/api/test/helpers/grading-fixture.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';
import { PgAssessmentPolicyRepository } from '../apps/api/dist/infrastructure/pg/assessment-policy.repo.js';
import { AuthoringDraftService } from '../apps/api/dist/application/authoring/draft-service.js';

test('percentages, independent cuts and question points save and reload through visible forms',async({browser})=>{
 test.setTimeout(90000);
 const harness=new E2EHarness();await harness.start();
 try{
  const f=await seedGradingFixture(harness.pool,'inst_andina');
  await new PgAssessmentPolicyRepository(harness.pool).append(f.tenant,f.admin,0,f.policy);
  const contexts=[];
  const open=async(role,id)=>{
   const token=await signAccessToken({sub:id,tid:f.tenant,role,email:id+'@fixture.invalid'});
   await createSession(harness.pool,{userId:id,tenantId:f.tenant,token,ipAddress:'127.0.0.1',userAgent:'grading-e2e'});
   const context=await browser.newContext();contexts.push(context);await context.addCookies([{name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
   const page=await context.newPage();await page.goto(harness.webUrl+'/#/login');await page.waitForFunction(()=>window.App?.S().session.auth);return page;
  };
  const admin=await open('admin',f.admin);await admin.goto(harness.webUrl+'/#/admin/academic');
  await admin.getByRole('tab',{name:'Política de evaluación'}).click();
  const policyForm=admin.locator('#assessment-policy-form');
  await expect(policyForm.locator('[name=penalty1Percent]')).toHaveValue('20');
  await policyForm.locator('[name=penalty1Percent]').fill('12.5');
  await policyForm.getByRole('button',{name:'Guardar política institucional'}).click();
  await expect(policyForm).toContainText('Versión vigente: 2');
  expect((await new PgAssessmentPolicyRepository(harness.pool).latest(f.tenant)).policy.helpFactorsBps[1]).toBe(8750);
  await admin.reload();await admin.getByRole('tab',{name:'Política de evaluación'}).click();await expect(admin.locator('[name=penalty1Percent]')).toHaveValue('12.5');

  const teacher=await open('docente',f.teacher);await teacher.goto(harness.webUrl+'/#/docente/weights');
  const form=teacher.locator('#workshop-weights-form');await expect(form).toBeVisible();
  const cutForm=teacher.locator('#grading-cuts-form');
  for(let i=0;i<2;i++){
   await cutForm.getByRole('button',{name:'Añadir corte'}).click();
   const row=cutForm.locator('[data-cut-id]').nth(i);
   await row.locator('[data-cut-weight]').fill(String([40,60][i]));
   await row.locator('[data-cut-share]').fill(String([50,60][i]));await row.locator('[data-cut-share]').blur();
  }
  await cutForm.getByRole('button',{name:'Guardar cortes',exact:true}).click();
  await expect(teacher.locator('.toast').last()).toContainText('Cortes guardados');
  const cutIds=await cutForm.locator('[data-cut-id]').evaluateAll(rows=>rows.map(row=>row.dataset.cutId));
  for(let i=0;i<4;i++){
   const row=form.locator('[data-assignment-id="'+f.assignments[i].assignmentId+'"]');
   await row.locator('[data-weight]').fill(String(f.assignments[i].weight));
   await row.locator('[data-assignment-cut]').selectOption(cutIds[i===3?1:0]);
  }
  await expect(form.locator('[data-effective-weight]').first()).toHaveText('7 %');
  await form.getByRole('button',{name:'Guardar pesos de talleres'}).click();
  await expect(teacher.locator('.toast').last()).toContainText('Pesos de talleres guardados');
  await teacher.reload();await expect(cutForm.locator('[data-cut-share]').nth(1)).toHaveValue('60');
  await cutForm.locator('[data-cut-share]').nth(1).fill('25');await cutForm.getByRole('button',{name:'Guardar cortes',exact:true}).click();
  await expect(teacher.locator('.toast').last()).toContainText('Cortes guardados');
  const saved=(await harness.pool.query('SELECT grading_policy_snapshot FROM class_sections WHERE id=$1',[f.section])).rows[0].grading_policy_snapshot;
  expect(saved.gradingScheme.cuts[1].workshopShareBps).toBe(2500);

  const draft=await new AuthoringDraftService(harness.pool).create({tenantId:f.tenant,userId:f.teacher,role:'docente'},{title:'Puntajes Excel',subjectId:f.subject,config:f.config,publication:{targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:0,isGraded:false,evalMode:'Híbrida'}});
  await teacher.goto(harness.webUrl+'/#/docente/create');
  await teacher.locator('[data-draft-id="'+draft.id+'"]').getByRole('button',{name:'Abrir borrador'}).click();
  await expect(teacher.getByText('Borrador reabierto.',{exact:false})).toBeVisible();
  await teacher.getByRole('button',{name:'Editor de Taller'}).click();
  await teacher.getByRole('tab',{name:'Puntajes y ayudas'}).click();
  await teacher.locator('[data-gr-points]').fill('12.5');await teacher.locator('[data-gr-points]').blur();
  await expect(teacher.locator('[data-testid=workshop-grading]')).toContainText('Total: 12.5 puntos');
  await teacher.screenshot({path:'test-results/grading-editor.png',fullPage:true});
  await teacher.getByRole('button',{name:'Configurar descuentos por ayudas'}).click();
  const dialog=teacher.getByRole('dialog');await dialog.locator('[name=mode]').selectOption('custom');
  for(const [i,value] of [[1,20],[2,30],[3,50]])await dialog.locator('[name=penalty'+i+']').fill(String(value));
  await dialog.locator('[name=basis]').selectOption('DELIVERED_COUNT');await dialog.getByRole('button',{name:'Aplicar al borrador'}).click();
  await teacher.getByRole('button',{name:'Probar en Sandbox'}).click();await teacher.getByRole('button',{name:'Iniciar simulación en Sandbox'}).click();
  await expect(teacher.locator('[data-testid=preview-score-tag]')).toContainText('/12.5');
  const stored=await new AuthoringDraftService(harness.pool).get({tenantId:f.tenant,userId:f.teacher,role:'docente'},draft.id);
  expect(stored.config.phases[0].items[0].maxPoints).toBe(12.5);
  expect(stored.config.assessmentPolicyOverride.helpFactorsBps).toEqual([10000,8000,7000,5000]);
  await teacher.screenshot({path:'test-results/grading-parameters.png',fullPage:true});
  for(const context of contexts)await context.close();
 }finally{await harness.stop()}
});
