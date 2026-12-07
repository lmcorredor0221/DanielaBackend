import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { PgAuthoringOperationRepository } from '../apps/api/dist/infrastructure/pg/authoring-operation.repo.js';
import { AuthoringGenerationService } from '../apps/api/dist/application/authoring/generation.service.js';

test.describe('P12-07: cancelar, retirar y restaurar sin perder evidencia',()=>{
 let harness,cookie,teacherId,subjectId,sectionId,stamp;
 const tenantId='inst_andina';
 test.beforeAll(async()=>{
  harness=new E2EHarness();await harness.start();
  clearInterval(harness.authoringWorkerTimer);harness.authoringWorkerTimer=null;
  stamp=Date.now();teacherId=`usr_p1207_${stamp}`;const facultyId=`fac_p1207_${stamp}`,periodId=`prd_p1207_${stamp}`;
  subjectId=`sub_p1207_${stamp}`;sectionId=`sec_p1207_${stamp}`;
  await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,'Docente P12-07','docente','local','ACTIVE',$4) ON CONFLICT(id) DO NOTHING`,[teacherId,tenantId,`${teacherId}@andina.edu`,stamp]);
  await harness.pool.query(`INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,'Facultad P12-07',$3) ON CONFLICT(id) DO NOTHING`,[facultyId,tenantId,`FAC_P1207_${stamp}`]);
  await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
    VALUES($1,$2,$3,TRUE,$4,$5) ON CONFLICT(id) DO NOTHING`,[periodId,tenantId,`Periodo P12-07 ${stamp}`,stamp-1000,stamp+86400000]);
  await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level)
    VALUES($1,$2,$3,$4,'Ciencias P12-07',3,'Pregrado') ON CONFLICT(id) DO NOTHING`,[subjectId,tenantId,facultyId,`CB_${stamp}`]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
    VALUES($1,$2,$3,'A',$4,'[]',$5) ON CONFLICT(id) DO NOTHING`,[sectionId,tenantId,subjectId,periodId,teacherId]);
  const token=await harness.createSessionToken({tenantId,userId:teacherId,email:`${teacherId}@andina.edu`,role:'docente',name:'Docente P12-07'});
  cookie={name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
 });
 test.afterAll(async()=>{await harness?.stop()});

 test('la biblioteca retira un borrador, cancela la cola, preserva evidencia y restaura sin reencolar',async({browser})=>{
  const context=await browser.newContext();await context.addCookies([cookie]);const page=await context.newPage();
  try{
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionId}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/workshops`);
   const created=await page.evaluate(async({subjectId,sectionId})=>App.api.post('/api/v1/authoring/drafts',{title:'P12-07 borrador con trabajo en cola',subjectId,
    publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
    config:{creationMode:'AI',objective:'Fixture de ciclo de vida',phases:[],rubricCriteria:[]}}),{subjectId,sectionId});
   const draftId=created.draft.id;
   const repo=new PgAuthoringOperationRepository(harness.pool);
   const op={id:`aop_p1207_${stamp}`,tenantId,teacherId,draftId,baseRevision:1,scope:'FULL',lockedFields:[],requestHash:'e'.repeat(64),status:'PENDING',
    model:'fixture-offline',promptTokens:0,completionTokens:0,cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'LOCAL',durationMs:0,
    repaired:false,createdAt:stamp+10,updatedAt:stamp+10};
   await repo.createQueuedIfAbsent(op,{actor:{tenantId,userId:teacherId,role:'docente'},options:{},draft:{title:created.draft.title}},`p1207-${stamp}`);
   await repo.recordCheckpoint(tenantId,op.id,{stage_DESIGN_workshop:{stage:'DESIGN',unit:'workshop',output:{title:'Evidencia conservada'},finishReason:'stop'}});
   await page.evaluate(()=>App.loadWorkshopsData(true));
   const row=page.locator(`[data-testid="library-row"][data-id="${draftId}"]`);
   await expect(row).toBeVisible();await row.getByRole('button',{name:'Eliminar'}).click();
   const deleteDialog=page.getByRole('dialog',{name:'Eliminar borrador'});await expect(deleteDialog).toBeVisible();
   await deleteDialog.getByRole('button',{name:'Eliminar borrador'}).click();
   await expect(row).toContainText('Eliminado');
   await expect(row.getByRole('button',{name:'Restaurar'})).toBeVisible();
   let operation=await repo.findById(tenantId,op.id);
   expect(operation.status).toBe('CANCELLED');expect(operation.progress.cancelReason).toBe('DRAFT_DELETED');
   expect((await repo.getCheckpoints(tenantId,op.id)).stage_DESIGN_workshop.output.title).toBe('Evidencia conservada');
   expect((await harness.pool.query("SELECT status FROM outbox_events WHERE tenant_id=$1 AND payload->>'operationId'=$2",[tenantId,op.id])).rows[0].status).toBe('CANCELLED');
   expect((await new AuthoringGenerationService(harness.pool).runQueuedOperation(tenantId,op.id)).status).toBe('CANCELLED');
   expect(harness.getAiRequestCount()).toBe(0);
   await page.locator('#f-wsf').selectOption('Eliminados');
   const deleted=page.locator(`[data-testid="library-row"][data-id="${draftId}"]`);await expect(deleted).toBeVisible();
   await deleted.getByRole('button',{name:'Restaurar'}).click();
   const restoreDialog=page.getByRole('dialog',{name:'Restaurar borrador'});await expect(restoreDialog).toBeVisible();
   await restoreDialog.getByRole('button',{name:'Restaurar'}).click();
   await expect(deleted).toHaveCount(0);
   await page.locator('#f-wsf').selectOption('');
   await expect(page.locator(`[data-testid="library-row"][data-id="${draftId}"]`)).toContainText('Borrador');
   operation=await repo.findById(tenantId,op.id);expect(operation.status).toBe('CANCELLED','restaurar no reencola la generación anterior');
   expect(harness.getAiRequestCount()).toBe(0);
   const draftState=(await harness.pool.query('SELECT status,deleted_at FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
   expect(draftState.status).toBe('DRAFT');expect(draftState.deleted_at).toBeNull();
   const second=await page.evaluate(async({subjectId,sectionId})=>App.api.post('/api/v1/authoring/drafts',{title:'P12-07 cancelación desde el asistente',subjectId,
    publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
    config:{creationMode:'AI',objective:'Fixture de cancelación directa',phases:[],rubricCriteria:[]}}),{subjectId,sectionId});
   const cancelDraftId=second.draft.id,cancelOpId=`aop_p1207_direct_${stamp}`;
   await repo.createQueuedIfAbsent({...op,id:cancelOpId,draftId:cancelDraftId,requestHash:'a'.repeat(64),createdAt:stamp+20,updatedAt:stamp+20},
    {actor:{tenantId,userId:teacherId,role:'docente'},options:{},draft:{title:second.draft.title}},`p1207-direct-${stamp}`);
   await page.evaluate(()=>App.loadWorkshopsData(true));
   const secondRow=page.locator(`[data-testid="library-row"][data-id="${cancelDraftId}"]`);
   await expect(secondRow).toBeVisible();
   await secondRow.getByRole('button',{name:'Abrir borrador'}).click();
   await expect(page).toHaveURL(/#\/docente\/create/);
   const cancelButton=page.getByTestId('authoring-cancel-operation');await expect(cancelButton).toBeVisible({timeout:15000});
   await cancelButton.click();const cancelDialog=page.getByRole('dialog',{name:'Cancelar generación'});await expect(cancelDialog).toBeVisible();
   await cancelDialog.getByRole('button',{name:'Cancelar generación'}).click();
   await expect.poll(async()=> (await repo.findById(tenantId,cancelOpId)).status,{timeout:10000}).toBe('CANCELLED');
   await expect(page.getByTestId('authoring-generation-diagnostic')).toBeVisible({timeout:10000});
   expect(harness.getAiRequestCount()).toBe(0,'cancelar desde el asistente no debe despachar IA en cola');
   const concurrent=await page.evaluate(async({subjectId,sectionId})=>App.api.post('/api/v1/authoring/drafts',{title:'P12-07 revisión concurrente',subjectId,
    publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
    config:{creationMode:'AI',objective:'Probar confirmación segura después de un conflicto de revisión.',phases:[],rubricCriteria:[]}}),{subjectId,sectionId});
   const concurrentId=concurrent.draft.id;
   await page.goto(`${harness.webUrl}/#/docente/workshops`);
   await page.evaluate(()=>App.loadWorkshopsData(true));
   const concurrentRow=page.locator(`[data-testid="library-row"][data-id="${concurrentId}"]`);
   await expect(concurrentRow).toContainText('revisión 1');
   const changed=await page.evaluate(async({id,draft})=>App.api.put(`/api/v1/authoring/drafts/${encodeURIComponent(id)}`,{
    expectedRevision:draft.revision,title:'P12-07 revisión concurrente actualizada',subjectId:draft.subjectId,config:draft.config,publication:draft.publication
   }),{id:concurrentId,draft:concurrent.draft});
   expect(changed.draft.revision).toBe(2);
   const crossDraftApply=await page.evaluate(async({operationId,draftId})=>{
    try{await App.api.post(`/api/v1/authoring/operations/${encodeURIComponent(operationId)}/apply`,{draftId,expectedRevision:1});return {accepted:true}}
    catch(error){return {accepted:false,status:error.status,code:error.code}}
   },{operationId:op.id,draftId:concurrentId});
   expect(crossDraftApply).toMatchObject({accepted:false,status:404,code:'NOT_FOUND'});
   await concurrentRow.getByRole('button',{name:'Eliminar'}).click();
   const staleDialog=page.getByRole('dialog',{name:'Eliminar borrador'});
   await staleDialog.getByRole('button',{name:'Eliminar borrador'}).click();
   await expect(page.locator('#toasts')).toContainText('El borrador cambió mientras confirmabas');
   await expect(concurrentRow).toContainText('revisión 2');
   expect((await harness.pool.query('SELECT deleted_at FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,concurrentId])).rows[0].deleted_at).toBeNull();
   await concurrentRow.getByRole('button',{name:'Eliminar'}).click();
   const freshDialog=page.getByRole('dialog',{name:'Eliminar borrador'});
   await expect(freshDialog).toContainText('revisión 2');
   await freshDialog.getByRole('button',{name:'Eliminar borrador'}).click();
   await expect(concurrentRow).toContainText('Eliminado');
   expect((await harness.pool.query('SELECT deleted_at FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,concurrentId])).rows[0].deleted_at).not.toBeNull();
   console.log(JSON.stringify({p12_07_e2e:'PASS',delete:'PASS',cancelledQueuedOperation:'PASS',checkpointPreserved:'PASS',outboxCancelled:'PASS',
    workerNoOp:'PASS',restore:'PASS',restoreDoesNotRequeue:'PASS',cancelFromAssistant:'PASS',staleRevisionReconfirmed:'PASS',
    previousOperationCannotApplyToNewDraft:'PASS',aiRequests:harness.getAiRequestCount(),publication:0,disposableSchema:process.env.E2E_TEST_SCHEMA}));
  }finally{await context.close()}
 });

 test('la respuesta que llega después de cancelar queda conciliada una vez y no resucita el borrador',async({browser})=>{
  const context=await browser.newContext();await context.addCookies([cookie]);const page=await context.newPage();
  let releaseProvider;
  let signalProviderStarted;
  const providerStarted=new Promise(resolve=>{signalProviderStarted=resolve});
  const providerGate=new Promise(resolve=>{releaseProvider=resolve});
  let workerPromise;
  try{
   await seedTenantAiConfig(harness.pool, tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',openaiModel:'gpt-4o-mini',
    monthlyTokenLimit:1000000,monthlyBudgetUsd:1000,dailyTokensPerUser:1000000,tokensPerMinute:150000,purposeQuotaLimits:{}});
   await page.goto(`${harness.webUrl}/#/docente/workshops`);
   const created=await page.evaluate(async({subjectId,sectionId,stamp})=>App.api.post('/api/v1/authoring/drafts',{title:`P12-07 respuesta tardía ${stamp}`,subjectId,
    publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
    config:{creationMode:'AI',objective:'Probar cancelación durable durante una respuesta del proveedor local.',evalMode:'Híbrida',
     rubricCriteria:[{id:`crit_p1207_${stamp}`,name:'Razonamiento',weight:100,desc:'Explica el criterio que aplica.'}],phases:[]}}),{subjectId,sectionId,stamp});
   const draftId=created.draft.id;
   const queued=await page.evaluate(async({draftId,revision,stamp})=>App.api.post(`/api/v1/authoring/drafts/${draftId}/generate`,{
    scope:'FULL',expectedRevision:revision,instruction:'Fixture E2E: interrumpir durante DESIGN sin continuar a otras etapas.',idempotencyKey:`p1207-flight-${stamp}`}),
    {draftId,revision:created.draft.revision,stamp});
   expect(queued.operation.status).toBe('PENDING');
   const operationId=queued.operation.id;
   const callsBefore=harness.getAiRequestCount();
   harness.setAiHandler(async(_req,res)=>{
    signalProviderStarted();
    await providerGate;
    if(res.destroyed)return;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({id:`p1207-late-${stamp}`,model:'gpt-4o-mini',choices:[{index:0,message:{role:'assistant',content:'{}'},finish_reason:'stop'}],
     usage:{prompt_tokens:23,completion_tokens:11,total_tokens:34}}));
   });
   workerPromise=new AuthoringGenerationService(harness.pool).runQueuedOperation(tenantId,operationId);
   await Promise.race([providerStarted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('El proveedor local no recibió el despacho DESIGN en 10 segundos.')),10000))]);
   const cancelResult=await page.evaluate(operationId=>App.api.post(`/api/v1/authoring/operations/${operationId}/cancel`,{}),operationId);
   expect(cancelResult.status).toBe('CANCELLED');expect(cancelResult.cancelled).toBe(true);
   releaseProvider();
   await workerPromise;
   const operation=await new PgAuthoringOperationRepository(harness.pool).findById(tenantId,operationId);
   const checkpoints=await new PgAuthoringOperationRepository(harness.pool).getCheckpoints(tenantId,operationId);
   const receiptKeys=Object.keys(checkpoints).filter(key=>key.startsWith('responseReceipt_'));
   const observedLedger=(await harness.pool.query(`SELECT call_status,usage_source,input_tokens,output_tokens,workflow_id,request_id
    FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2`,[tenantId,operationId])).rows;
   expect(operation.status).toBe('CANCELLED');expect(operation.candidate).toBeNull();expect(operation.usageStatus).toBe('KNOWN');
   expect(receiptKeys).toHaveLength(1);
   const receipt=checkpoints[receiptKeys[0]];
   expect(receipt.capture.response.usage).toMatchObject({inputTokens:23,outputTokens:11});
   expect(receipt.capture.response.output).toEqual({reply:'{}'});
   expect(checkpoints.stage_DESIGN_workshop,'la respuesta es recuperable desde el recibo; no se exige publicar un checkpoint de etapa después de cancelar').toBeUndefined();
   const ledger=observedLedger;
   expect(ledger).toHaveLength(1);expect(ledger[0].call_status).toBe('COMPLETED');
   expect(Number(ledger[0].input_tokens)).toBe(23);expect(Number(ledger[0].output_tokens)).toBe(11);
   expect(ledger[0].request_id).toBe(receipt.providerRequestId);
   const draftState=(await harness.pool.query('SELECT status,deleted_at,version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
   expect(draftState.status).toBe('DRAFT');expect(draftState.deleted_at).toBeNull();expect(Number(draftState.version)).toBe(created.draft.revision);
   expect(harness.getAiRequestCount()-callsBefore).toBe(1);
   console.log(JSON.stringify({p12_07_in_flight:'PASS',cancelledStatusPreserved:'PASS',lateResponseReceipt:'PASS',receiptCount:receiptKeys.length,
    aiCallSettledOnce:ledger.length===1,usageTokens:{input:Number(ledger[0].input_tokens),output:Number(ledger[0].output_tokens)},candidate:null,
    draftResurrected:false,provider:'local-fixture',externalNetwork:false,publication:0,disposableSchema:process.env.E2E_TEST_SCHEMA}));
  }finally{
   releaseProvider?.();
   if(workerPromise)await workerPromise.catch(()=>{});
   harness.resetAiHandler();
   await context.close();
  }
 });
});
