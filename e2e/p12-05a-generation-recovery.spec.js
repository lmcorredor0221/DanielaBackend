import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { PgAuthoringOperationRepository } from '../apps/api/dist/infrastructure/pg/authoring-operation.repo.js';

test.describe('P12-05a: recuperar inventario persistido e historial desde el borrador',()=>{
 let harness,cookie,teacherId,subjectId,sectionId,teacherIdStamp;
 const tenantId='inst_andina';
 test.beforeAll(async()=>{
  harness=new E2EHarness();await harness.start();
  const stamp=Date.now();teacherIdStamp=stamp;teacherId=`usr_p1205ae_${stamp}`;
  const facultyId=`fac_p1205ae_${stamp}`,periodId=`prd_p1205ae_${stamp}`;
  subjectId=`sub_p1205ae_${stamp}`;sectionId=`sec_p1205ae_${stamp}`;
  await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,'Docente P12-05a','docente','local','ACTIVE',$4) ON CONFLICT(id) DO NOTHING`,[teacherId,tenantId,`${teacherId}@andina.edu`,stamp]);
  await harness.pool.query(`INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,'Facultad P12-05a',$3) ON CONFLICT(id) DO NOTHING`,[facultyId,tenantId,`FAC_P1205AE_${stamp}`]);
  await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
    VALUES($1,$2,$3,TRUE,$4,$5) ON CONFLICT(id) DO NOTHING`,[periodId,tenantId,`Periodo P12-05a ${stamp}`,stamp-1000,stamp+86400000]);
  await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level)
    VALUES($1,$2,$3,$4,'Ciencias P12-05a',3,'Pregrado') ON CONFLICT(id) DO NOTHING`,[subjectId,tenantId,facultyId,`CB_${stamp}`]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
    VALUES($1,$2,$3,'A',$4,'[]',$5) ON CONFLICT(id) DO NOTHING`,[sectionId,tenantId,subjectId,periodId,teacherId]);
  const token=await harness.createSessionToken({userId:teacherId,tenantId,role:'docente',email:`${teacherId}@andina.edu`});
  cookie={name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
 });
 test.afterAll(async()=>{await harness?.stop()});

 test('abre y recarga cuatro fases con solo Q1/Q2 guardadas; el historial terminal se inspecciona sin aplicar',async({browser})=>{
  const context=await browser.newContext();await context.addCookies([cookie]);const page=await context.newPage();let draftId;
  try{
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionId}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);
   draftId=await page.evaluate(async({subjectId,sectionId})=>(await App.api.post('/api/v1/authoring/drafts',{title:'Recuperación sintética P12-05a',subjectId,
    publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},config:{creationMode:'AI',language:'pt',objective:'Fixture de recuperación',phases:[],rubricCriteria:[]}})).draft.id,{subjectId,sectionId});
   const repo=new PgAuthoringOperationRepository(harness.pool),stamp=teacherIdStamp;
   const failed={id:`aop_p1205ae_failed_${stamp}`,tenantId,teacherId,draftId,baseRevision:1,scope:'FULL',lockedFields:[],requestHash:'1'.repeat(64),
    status:'FAILED',model:'fixture-no-provider',promptTokens:0,completionTokens:0,cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'LOCAL',durationMs:0,
    repaired:false,stage:'AUTHORING_OPERATION_BUDGET_EXHAUSTED',errorMessage:'Fixture de recuperación',progress:{errorCode:'AUTHORING_OPERATION_BUDGET_EXHAUSTED',
     totalItems:4,verifiedItems:1,draftedItems:2,phaseIndex:1,itemIndex:0},createdAt:stamp+100,updatedAt:stamp+100};
   const cancelled={...failed,id:`aop_p1205ae_cancel_${stamp}`,requestHash:'2'.repeat(64),status:'CANCELLED',stage:'CANCELLED',progress:{errorCode:'AUTHORING_CANCELLED'},createdAt:stamp+200,updatedAt:stamp+200};
   await repo.create(failed);await repo.create(cancelled);
   const design={phasePlan:Array.from({length:4},(_,i)=>({name:`Fase ${i+1}`,activities:[{activityId:`act_${i+1}`}]}))};
   const q1={id:'q1',question:'Consigna recuperada de Q1',expectedSolution:'Respuesta Q1',hints:['Pista Q1-1','Pista Q1-2','Pista Q1-3']};
   const q2={id:'q2',question:'Consigna recuperada de Q2',expectedSolution:'Respuesta Q2',hints:['Pista Q2-1','Pista Q2-2','Pista Q2-3']};
   await repo.recordCheckpoint(tenantId,failed.id,{stage_DESIGN_workshop:{stage:'DESIGN',unit:'workshop',output:design,reviewInput:{userPrompt:'No se debe exponer'},finishReason:'stop'},
    stage_QUESTION_ITEM_phase_1_item_1:{stage:'QUESTION_ITEM',unit:'phase_1_item_1',output:{item:q1},finishReason:'stop',sourceRevision:1},
    stage_QUESTION_ITEM_phase_1_item_2:{stage:'QUESTION_ITEM',unit:'phase_1_item_2',output:{item:q2},finishReason:'stop',sourceRevision:1},
    partialCandidate:{phases:[{items:[q1,q2]}],sourceRevision:1}});
   await page.goto(`${harness.webUrl}/#/docente/workshops`);
   await page.locator(`[data-testid="library-row"][data-id="${draftId}"]`).getByRole('button',{name:'Abrir borrador'}).click();
   const inventory=page.getByTestId('authoring-recoverable-inventory');await expect(inventory).toBeVisible({timeout:15000});
   await expect(inventory.locator('summary').first()).toContainText('versiones recuperables');
   await inventory.locator('summary').first().click();
   await expect(inventory).toContainText('Consigna recuperada de Q1');await expect(inventory).toContainText('Consigna recuperada de Q2');
   await expect(inventory).toContainText('Fase 4');
   await expect(page.getByText(/Sin evaluar/).first()).toBeVisible();
   await expect(page.getByText('No se debe exponer')).toHaveCount(0);
   await page.getByTestId('authoring-generation-history-button').click();
   await expect(page.getByTestId('authoring-generation-history')).toContainText('FAILED');
   await expect(page.getByTestId('authoring-generation-history')).toContainText('CANCELLED');
   await page.getByTestId('authoring-generation-history').getByRole('button',{name:'Inspeccionar'}).nth(1).click();
   await expect(page.getByTestId('authoring-history-read-only')).toBeVisible();
   await expect(page.getByTestId('authoring-recoverable-inventory')).toBeVisible();
   await expect(page.locator('[data-act="crResumeGeneration"]')).toHaveCount(0);
   await page.reload();
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionId}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/workshops`);
   await page.locator(`[data-testid="library-row"][data-id="${draftId}"]`).getByRole('button',{name:'Abrir borrador'}).click();
   await expect(page.getByTestId('authoring-recoverable-inventory')).toBeVisible({timeout:15000});
   await expect(page.getByTestId('authoring-recoverable-inventory')).toContainText('Consigna recuperada de Q1');
   await page.locator('[data-act="crOpenAiModal"][data-scope="FULL"]').first().click();
   await page.getByTestId('ai-prep-tab-generate').click();
   await expect(page.locator('[name=lang]:visible')).toHaveValue('pt');
   await page.locator('[name=targetCount]').fill('2');
   await page.locator('[data-act=crAiPrepClose]').click();
   await expect(page.getByTestId('authoring-recoverable-inventory')).toContainText('Consigna recuperada de Q1');
   expect(harness.getAiRequestCount()).toBe(0);
   console.log(JSON.stringify({p12_05a_e2e:'PASS',storedItems:2,plannedPhases:4,history:['FAILED','CANCELLED'],
    readOnly:'PASS',reloadRecovery:'PASS',aiGenerationCalls:0,publication:0,disposableSchema:process.env.E2E_TEST_SCHEMA}));
  }finally{await context.close()}
 });
});
