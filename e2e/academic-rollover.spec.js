import crypto from 'node:crypto';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';

test.describe('HA09a: navegación de herencia por período',()=>{
 let harness,tenantId,adminToken,teacherToken,subjectId,sourceOfferingId,targetOfferingId,targetOffering2Id,sourceSectionId,targetSectionId,targetSection2Id,targetPeriod2Id,sourceWorkshopId,queuePrefix;
 let workerSend,registered;
 const now=()=>Date.now();

 test.beforeAll(async()=>{
  test.setTimeout(120_000);process.env.AI_MODE='simulated';
  harness=new E2EHarness();await harness.start();
  const suffix=crypto.randomBytes(6).toString('hex'),stamp=now();
  tenantId=`ha09a_${suffix}`;subjectId=`ha09a_subject_${suffix}`;sourceOfferingId=`ha09a_source_${suffix}`;targetOfferingId=`ha09a_target_${suffix}`;
  sourceSectionId=`ha09a_sourcesec_${suffix}`;targetSectionId=`ha09a_section_${suffix}`;targetSection2Id=`ha09a_section2_${suffix}`;targetOffering2Id=`ha09a_target2_${suffix}`;
  sourceWorkshopId=`ha09a_workshop_${suffix}`;queuePrefix=`ha09a_${suffix}_`;
  const facultyId=`ha09a_faculty_${suffix}`,sourcePeriodId=`ha09a_period_a_${suffix}`,targetPeriodId=`ha09a_period_b_${suffix}`;targetPeriod2Id=`ha09a_period_c_${suffix}`;
  const tokens=await harness.createTokens(tenantId);adminToken=tokens.admin;teacherToken=tokens.docente;
  const adminId=`u_admin_${tenantId}`,teacherId=`u_docente_${tenantId}`;
  await harness.pool.query(`INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,'HA09a Facultad',$3)`,[facultyId,tenantId,`H09A${suffix}`]);
  await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
    ($1,$4,'2026-2',TRUE,$5,$6),($2,$4,'2027-1',FALSE,$5,$6),($3,$4,'2027-2',FALSE,$5,$6)`,[sourcePeriodId,targetPeriodId,targetPeriod2Id,tenantId,stamp-86400000,stamp+86400000]);
  await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES($1,$2,$3,$4,'Cálculo HA09a',4,'Pregrado')`,[subjectId,tenantId,facultyId,`H09A${suffix}`]);
  await harness.pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'PREPARING',1,$2)`,[tenantId,stamp]);
  await harness.pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`,[sourceOfferingId,tenantId,subjectId,sourcePeriodId,adminId,stamp]);
  await harness.pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,source_offering_id,status,revision,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,'PREPARING',1,$6,$7,$7)`,[targetOfferingId,tenantId,subjectId,targetPeriodId,sourceOfferingId,adminId,stamp]);
  await harness.pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,source_offering_id,status,revision,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,'PREPARING',1,$6,$7,$7)`,[targetOffering2Id,tenantId,subjectId,targetPeriod2Id,sourceOfferingId,adminId,stamp]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
    VALUES($1,$2,$3,'Grupo fuente',$4,'{}',$5,30,0,$6,'RESOLVED')`,[sourceSectionId,tenantId,subjectId,sourcePeriodId,teacherId,sourceOfferingId]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
    VALUES($1,$2,$3,'Grupo destino',$4,'{}',$5,30,0,$6,'RESOLVED')`,[targetSectionId,tenantId,subjectId,targetPeriodId,teacherId,targetOfferingId]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
    VALUES($1,$2,$3,'Grupo siguiente',$4,'{}',$5,30,0,$6,'RESOLVED')`,[targetSection2Id,tenantId,subjectId,targetPeriod2Id,teacherId,targetOffering2Id]);
  const competencyId=`ha09a_comp_${suffix}`,versionId=`ha09a_version_${suffix}`;
  await harness.pool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
    VALUES($1,$2,$3,'Competencia fuente','Competencia para la copia',$4,'RESOLVED')`,[competencyId,tenantId,subjectId,sourceOfferingId]);
  const config={schemaVersion:1,competencyIds:[competencyId],phases:[{id:'phase_1',title:'Fundamentos',items:[]}]};
  await harness.pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config,offering_id,scope_resolution)
    VALUES($1,$2,$3,'Taller HA09a origen','PUBLISHED',1,$4::jsonb,$5,'RESOLVED')`,[sourceWorkshopId,tenantId,subjectId,config,sourceOfferingId]);
  await harness.pool.query(`INSERT INTO workshop_versions(id,workshop_id,tenant_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash)
    VALUES($1,$2,$3,1,$4,$5,'HA09a E2E',$6::jsonb,'','',$7)`,[versionId,sourceWorkshopId,tenantId,stamp,adminId,config,'a'.repeat(64)]);
  const {OutboxWorker}=await import('../apps/api/dist/jobs/outbox-worker.js');
  const {registerBossWorkers}=await import('../apps/api/dist/jobs/handlers.js');
  registered=new Map();workerSend=[];
  await registerBossWorkers({async createQueue(){},async work(queue,_options,handler){registered.set(queue,handler)}},
   {eventTypes:['academic_rollover'],queuePrefix,pool:harness.pool,localConcurrency:2,availabilityPollIntervalMs:1});
  const outbox=new OutboxWorker(harness.pool,{async send(queue,data){workerSend.push({queue,data});return 'ha09a_job'}},
   {tenantId,eventTypes:['academic_rollover'],queuePrefix,batchSize:1});
  harness.ha09aDispatch=async()=>{
   const count=await outbox.processBatch();expect(count).toBe(1);
   const job=workerSend.shift();expect(job).toBeTruthy();const handler=registered.get(job.queue);expect(typeof handler).toBe('function');
   await handler({id:`ha09a_${crypto.randomUUID()}`,data:job.data});
  };
 });

 test.afterAll(async()=>{
  if(harness){
   const tables=['academic_rollover_items','academic_rollover_operations','outbox_events','workshop_drafts','workshop_versions','workshops','competencies','class_sections','subject_offerings','academic_tenant_settings','subjects','academic_periods','faculties','auth_sessions','users'];
   for(const table of tables){try{await harness.pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`,[tenantId])}catch{}}
   try{await harness.pool.query('DELETE FROM tenants WHERE id=$1',[tenantId])}catch{}
   await harness.stop();
  }
 });

 test('HA09a-T01 admin prepara sin publicar, recupera recibo y docente abre el borrador destino',async({browser})=>{
  test.setTimeout(90_000);
  const context=await browser.newContext(),page=await context.newPage();
  try{
   await context.addCookies([{name:'at',value:adminToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
   await page.goto(`${harness.webUrl}/#/admin/academic`);
   await expect(page.getByRole('tab',{name:/Preparar período/})).toBeVisible();
   await page.getByRole('tab',{name:/Preparar período/}).click();
   await expect(page.getByLabel('Edición de origen')).toBeVisible();
   await page.getByLabel('Edición de origen').selectOption(sourceOfferingId);
   await page.getByLabel('Edición de destino').selectOption(targetOfferingId);
   await page.getByRole('button',{name:'Generar vista previa'}).click();
   await expect(page.getByTestId('rollover-receipt')).toBeVisible();
   await expect(page.getByText('Vista previa',{exact:true})).toBeVisible();
   const preview=await page.evaluate(()=>App.store.server.get(App.store.scopedKey('academic-rollover',{tenantId:App.S().session.tenantId,userId:App.S().session.userId})).data.receipt);
   expect(preview.manifest.targetOffering.id).toBe(targetOfferingId);
   expect(preview.manifest.counts.WORKSHOP).toBe(1);
   await page.getByRole('button',{name:'Confirmar y preparar copias'}).click();
   await page.getByRole('button',{name:'Confirmar copia'}).click();
   await expect.poll(()=>page.evaluate(()=>App.store.server.get(App.store.scopedKey('academic-rollover',{tenantId:App.S().session.tenantId,userId:App.S().session.userId})).data?.receipt?.status)).toBe('QUEUED');
   await harness.ha09aDispatch();
   await expect.poll(()=>page.evaluate(()=>App.store.server.get(App.store.scopedKey('academic-rollover',{tenantId:App.S().session.tenantId,userId:App.S().session.userId})).data?.receipt?.status),{timeout:15000}).toBe('COMPLETED');
   await page.reload();await page.getByRole('tab',{name:/Preparar período/}).click();
   await expect(page.getByTestId('rollover-receipt')).toContainText('Completada');
   const persisted=await harness.pool.query(`SELECT id,status,offering_id FROM workshop_drafts WHERE tenant_id=$1 AND offering_id=$2 AND source_workshop_id=$3`,[tenantId,targetOfferingId,sourceWorkshopId]);
   expect(persisted.rowCount).toBe(1);expect(persisted.rows[0].status).toBe('DRAFT');
   expect(await harness.pool.query(`SELECT count(*)::int AS count FROM workshops WHERE tenant_id=$1 AND offering_id=$2`,[tenantId,targetOfferingId]).then(result=>result.rows[0].count)).toBe(0);

   const {AuthoringDraftService}=await import('../apps/api/dist/application/authoring/draft-service.js');
   const authoringDrafts=new AuthoringDraftService(harness.pool);
   const nextPeriodDraft=await authoringDrafts.create({tenantId,userId:`u_docente_${tenantId}`,role:'docente'},
    {title:'Taller HA09a segundo período',subjectId,offeringId:targetOffering2Id,config:{schemaVersion:1,phases:[]},publication:{}});
   expect(nextPeriodDraft.status).toBe('DRAFT');
   // Model the already-gated tenant while keeping the copied offering in PREPARING.
   await harness.pool.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE',offering_revision=offering_revision+1 WHERE tenant_id=$1",[tenantId]);
   const targetState=await harness.pool.query('SELECT status FROM subject_offerings WHERE tenant_id=$1 AND id=$2',[tenantId,targetOffering2Id]);
   expect(targetState.rows[0].status).toBe('PREPARING');
   const readinessResponse=await fetch(`${harness.apiUrl}/api/v1/authoring/drafts/${nextPeriodDraft.id}/publication-readiness`,
    {headers:{Authorization:`Bearer ${teacherToken}`}});
   expect(readinessResponse.status).toBe(200);
   const readiness=(await readinessResponse.json()).readiness;
   expect(readiness).toMatchObject({status:'DRAFT',state:'PEDAGOGICAL_CHANGES_REQUIRED',nextAction:'RESOLVE_REVIEW_BLOCKERS'});
   await harness.pool.query(`UPDATE workshop_drafts SET source_workshop_id=$3,base_published_version=1 WHERE tenant_id=$1 AND id=$2`,[tenantId,nextPeriodDraft.id,sourceWorkshopId]);
   const inheritedLibraryResponse=await fetch(`${harness.apiUrl}/api/v1/authoring/library?subjectId=${encodeURIComponent(subjectId)}&offeringId=${encodeURIComponent(targetOfferingId)}`,{headers:{Authorization:`Bearer ${teacherToken}`}});
   expect(inheritedLibraryResponse.status).toBe(200);expect((await inheritedLibraryResponse.json()).drafts.some(draft=>draft.id===persisted.rows[0].id)).toBe(true);
   const nextLibraryResponse=await fetch(`${harness.apiUrl}/api/v1/authoring/library?subjectId=${encodeURIComponent(subjectId)}&offeringId=${encodeURIComponent(targetOffering2Id)}`,{headers:{Authorization:`Bearer ${teacherToken}`}});
   expect(nextLibraryResponse.status).toBe(200);expect((await nextLibraryResponse.json()).drafts.some(draft=>draft.id===nextPeriodDraft.id)).toBe(true);

   let releaseFirstResponse,markFirstStarted,markFirstFinished;
   const firstResponseStarted=new Promise(resolve=>{markFirstStarted=resolve});
   const firstResponseFinished=new Promise(resolve=>{markFirstFinished=resolve});
   const firstResponseGate=new Promise(resolve=>{releaseFirstResponse=resolve});
   await page.route('**/api/v1/authoring/library**',async route=>{
    const response=await route.fetch(),url=new URL(route.request().url());
    if(url.searchParams.get('offeringId')===targetOfferingId){markFirstStarted();await firstResponseGate;}
    try{await route.fulfill({response});}finally{if(url.searchParams.get('offeringId')===targetOfferingId)markFirstFinished();}
   });
   await context.addCookies([{name:'at',value:teacherToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
   const curriculumRequests=[];
   page.on('request',request=>{const url=new URL(request.url());if(url.pathname.includes('/curriculum'))curriculumRequests.push(url.searchParams.get('offeringId')||null)});
   await page.reload();
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await expect(page.locator(`[data-testid="teacher-section"][data-section-id="${targetSectionId}"]`)).toContainText('2027-1');
   await expect(page.locator(`[data-testid="teacher-section"][data-section-id="${sourceSectionId}"]`)).toContainText('2026-2');
   expect(curriculumRequests).toEqual([]);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sourceSectionId}"]`).getByRole('button').click();
   await page.locator('a[data-go="docente/pedagogy"]').first().click();
   await expect.poll(()=>curriculumRequests).toContain(sourceOfferingId);
   expect(curriculumRequests).not.toContain(targetOfferingId);expect(curriculumRequests).not.toContain(targetOffering2Id);
   await page.locator('a[data-go="docente/sections"]').first().click();
   await page.locator(`[data-testid="teacher-section"][data-section-id="${targetSectionId}"]`).getByRole('button').click();
   await page.locator('a[data-go="docente/workshops"]').first().click();
   await firstResponseStarted;
   await page.locator('a[data-go="docente/sections"]').first().click();
   await expect(page.locator(`[data-testid="teacher-section"][data-section-id="${targetSection2Id}"]`)).toContainText('2027-2');
   await page.locator(`[data-testid="teacher-section"][data-section-id="${targetSection2Id}"]`).getByRole('button').click();
   await page.locator('a[data-go="docente/workshops"]').first().click();
   await expect(page.getByText('Taller HA09a segundo período',{exact:true})).toBeVisible();
   await expect(page.getByText('Taller HA09a origen',{exact:true})).toHaveCount(0);
   releaseFirstResponse();await firstResponseFinished;
   await expect(page.getByText('Taller HA09a segundo período',{exact:true})).toBeVisible();
   await expect(page.getByText('Taller HA09a origen',{exact:true})).toHaveCount(0);
   const cacheScope=await page.evaluate(()=>({offeringId:App.ui.f.workshopLibrary.offeringId,periodId:App.ui.f.workshopLibrary.periodId,sectionId:App.ui.f.workshopLibrary.sectionId}));
   expect(cacheScope).toEqual({offeringId:targetOffering2Id,periodId:targetPeriod2Id,sectionId:targetSection2Id});
   expect(harness.getAiRequestCount()).toBe(0);expect(harness.getIdpRequestCount()).toBe(0);
   console.log(JSON.stringify({ha09a:'PASS',ha09cT03:'PASS',sourceOffering:sourceOfferingId,targetOffering:targetOfferingId,nextOffering:targetOffering2Id,
    nextOfferingStatus:targetState.rows[0].status,readiness:readiness.state,draftStatus:persisted.rows[0].status,published:0,aiCalls:0,identityProviderCalls:0,staleLibraryResponseDropped:true,cacheScope}));
  }finally{await context.close()}
 });
});
