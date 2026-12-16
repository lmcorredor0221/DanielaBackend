import { test, expect } from './fixtures/test.js';
import { hash } from '@node-rs/argon2';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';

test.describe('P12-08: aislamiento de cursos y borradores del asistente',()=>{
 let originalAccessEnv;
 let harness,teacherCookie,teacherId,subjectA,subjectB,sectionA,sectionB;
 const tenantId='inst_andina',password='P12-08-only-disposable!';

 test.beforeAll(async()=>{
  originalAccessEnv=Object.fromEntries(['AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN'].map(key=>[key,process.env[key]]));
  process.env.AUTH_ACCESS_HMAC_KEYS_JSON=JSON.stringify({fixture:crypto.randomBytes(32).toString('hex')});
  process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID='fixture';
  harness=new E2EHarness();await harness.start();
  process.env.PUBLIC_AUTH_ORIGIN=harness.webUrl;
  const stamp=Date.now();teacherId=`usr_p1208_${stamp}`;const facultyId=`fac_p1208_${stamp}`,periodId=`prd_p1208_${stamp}`;
  subjectA=`sbj_p1208_a_${stamp}`;subjectB=`sbj_p1208_b_${stamp}`;sectionA=`sec_p1208_a_${stamp}`;sectionB=`sec_p1208_b_${stamp}`;
  await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,'Docente P12-08','docente','local','ACTIVE',$4) ON CONFLICT(id) DO NOTHING`,[teacherId,tenantId,`${teacherId}@andina.edu`,stamp]);
  await harness.pool.query(`INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,'Facultad P12-08',$3) ON CONFLICT(id) DO NOTHING`,[facultyId,tenantId,`FAC_P1208_${stamp}`]);
  await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
    VALUES($1,$2,$3,TRUE,$4,$5) ON CONFLICT(id) DO NOTHING`,[periodId,tenantId,`Periodo P12-08 ${stamp}`,stamp-1000,stamp+86400000]);
  await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level)
    VALUES($1,$2,$3,$4,'Asignatura A P12-08',3,'Pregrado'),($5,$2,$3,$6,'Asignatura B P12-08',3,'Pregrado')
    ON CONFLICT(id) DO NOTHING`,[subjectA,tenantId,facultyId,`A_${stamp}`,subjectB,`B_${stamp}`]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
    VALUES($1,$2,$3,'A',$5,'[]',$6),($4,$2,$7,'B',$5,'[]',$6) ON CONFLICT(id) DO NOTHING`,[sectionA,tenantId,subjectA,sectionB,periodId,teacherId,subjectB]);
  const token=await harness.createSessionToken({userId:teacherId,tenantId,role:'docente',email:`${teacherId}@andina.edu`});
  await harness.pool.query(`INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at) VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)`,[`identity_${stamp}`,tenantId,teacherId,`${teacherId}@andina.edu`,await hash(password),stamp]);
  teacherCookie={name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
 });

 test.afterAll(async()=>{
  for(const [key,value] of Object.entries(originalAccessEnv||{})){if(value===undefined)delete process.env[key];else process.env[key]=value;}
await harness?.stop()});

 test('A→B→A separa el estado local, abre cada borrador correcto y descarta un fallo tardío',async({browser})=>{
  const context=await browser.newContext();await context.addCookies([teacherCookie]);const page=await context.newPage();
  let releaseLateFailure,releaseSave;const lateFailureGate=new Promise(resolve=>{releaseLateFailure=resolve});
  try{
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await expect(page.locator('[data-testid="teacher-section"]')).toHaveCount(2);
   const drafts=await page.evaluate(async({subjectA,subjectB,sectionA,sectionB})=>{
    const create=async(subjectId,sectionId,title)=>App.api.post('/api/v1/authoring/drafts',{title,subjectId,
     publication:{targetSectionIds:[sectionId],evalMode:'Híbrida',isGraded:false,weight:0},
     config:{creationMode:'AI',objective:`Contexto ${title}`,rubricCriteria:[],phases:[]}});
    return {a:(await create(subjectA,sectionA,'Borrador solo A')).draft,a2:(await create(subjectA,sectionA,'Segundo borrador A')).draft,b:(await create(subjectB,sectionB,'Borrador solo B')).draft};
   },{subjectA,subjectB,sectionA,sectionB});
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionA}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);
   const picker=page.locator('#studio-class');
   await expect(picker).toHaveValue(sectionA);
   await page.locator('[data-start-settings] summary').click();
   await page.locator('[name=title]').fill('Título inicial de A');
   page.once('dialog',dialog=>dialog.dismiss());
   await picker.selectOption(sectionB);
   await expect(picker).toHaveValue(sectionA);
   await expect(page.locator('[name=title]')).toHaveValue('Título inicial de A');
   page.once('dialog',dialog=>dialog.accept());
   await picker.selectOption(sectionB);
   await expect.poll(()=>page.evaluate(()=>App.S().creator.sectionId)).toBe(sectionB);
   await expect(page.getByTestId('authoring-draft').filter({hasText:'Borrador solo B'})).toBeVisible();
   await expect(page.getByTestId('authoring-draft').filter({hasText:'Borrador solo A'})).toHaveCount(0);
   await expect(page.locator('[name=title]')).toHaveValue('');
   await picker.selectOption(sectionA);
   await expect(page.getByTestId('authoring-draft').filter({hasText:'Borrador solo A'})).toBeVisible();
   await expect(page.locator('[name=title]')).toHaveValue('Título inicial de A');
   await page.locator('.d7-option[data-m="MANUAL"]').click();
   const title=page.locator('[data-bind="creator.title"]');await title.fill('Espacio local exclusivo A');
   await page.locator('[data-act="crOpenAiModal"]').first().click();
   await expect(page.getByTestId('ai-prep-tab-purpose')).toBeVisible();
   const workspaceA=await page.evaluate(()=>({id:App.S().creator.workspaceId,sectionId:App.S().creator.sectionId}));

   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionB}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);
   await expect.poll(()=>page.evaluate(()=>App.S().creator.sectionId)).toBe(sectionB);
   await expect.poll(()=>page.evaluate(()=>App.S().creator.title)).toBe('');
   expect(await page.evaluate(()=>App.ui.f.aiPreparation||null)).toBeNull();
   await page.locator('.d7-option[data-m="MANUAL"]').click();
   await page.locator('[data-bind="creator.title"]').fill('Espacio local exclusivo B');

   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionA}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);
   await expect.poll(()=>page.evaluate(()=>App.S().creator.title)).toBe('Espacio local exclusivo A');
   expect(await page.evaluate(()=>App.ui.f.crDirty)).toBe(true);
   expect(await page.evaluate(()=>({sectionId:App.S().creator.sectionId,workspaceId:App.S().creator.workspaceId})))
    .toEqual({sectionId:sectionA,workspaceId:workspaceA.id});
   const restoredPreparation=await page.evaluate(()=>App.ui.f.aiPreparation||null);
   expect(restoredPreparation?.open).toBe(true);expect(restoredPreparation?.key).toContain(workspaceA.id);
   await page.locator('[data-act="crAiPrepClose"]').click();

   await page.goto(`${harness.webUrl}/#/docente/create`);await expect(page.getByTestId('authoring-draft').filter({hasText:'Borrador solo A'})).toBeVisible();
   await page.getByTestId('authoring-draft').filter({hasText:'Segundo borrador A'}).getByRole('button',{name:'Abrir borrador'}).click();
   await expect.poll(()=>page.evaluate(()=>App.S().creator.draftId)).toBe(drafts.a2.id);
   expect(await page.evaluate(()=>App.S().creator.title)).toBe('Segundo borrador A');
   await page.evaluate(()=>App.mutate(state=>{state.creator.title='A guardado mientras activo B'}));
   let saveArrived;const saveRequestArrived=new Promise(resolve=>{saveArrived=resolve});const saveGate=new Promise(resolve=>{releaseSave=resolve});
   await page.route(`**/api/v1/authoring/drafts/${drafts.a2.id}*`,async route=>{
    const response=await route.fetch(),body=await response.body();saveArrived();await saveGate;await route.fulfill({response,body});
   });
   const saveRequest=page.waitForRequest(request=>request.method()==='PUT'&&request.url().endsWith(`/api/v1/authoring/drafts/${drafts.a2.id}`),{timeout:10000});
   await page.locator('[data-act="crSaveDraft"]').last().click({timeout:5000});
   const saveHeld=await Promise.race([saveRequestArrived.then(()=>true),page.waitForTimeout(10000).then(()=>false)]);
   if(!saveHeld)throw new Error(`No se interceptó guardado A2: ${JSON.stringify(await page.evaluate(()=>({draftId:App.S().creator.draftId,sectionId:App.S().creator.sectionId,sending:App.ui.f.crSending,error:App.ui.f.crSaveError,buttons:[...document.querySelectorAll('[data-act="crSaveDraft"]')].map(b=>({text:b.textContent,disabled:b.disabled,visible:!!b.offsetParent}))})))}`);
   await saveRequest;
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionB}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);await expect(page.getByTestId('authoring-draft').filter({hasText:'Borrador solo B'})).toBeVisible();
   await page.getByTestId('authoring-draft').filter({hasText:'Borrador solo B'}).getByRole('button',{name:'Abrir borrador'}).click();
   await expect.poll(()=>page.evaluate(()=>App.S().creator.draftId)).toBe(drafts.b.id);
   expect(await page.evaluate(()=>App.S().creator.title)).toBe('Borrador solo B');
   releaseSave();
   await expect.poll(()=>page.evaluate(()=>({draftId:App.S().creator.draftId,title:App.S().creator.title,error:App.ui.f.crSaveError||''})))
    .toEqual({draftId:drafts.b.id,title:'Borrador solo B',error:''});
   await page.unroute(`**/api/v1/authoring/drafts/${drafts.a2.id}`);
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionA}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);
   await expect.poll(()=>page.evaluate(()=>({draftId:App.S().creator.draftId,title:App.S().creator.title})))
    .toEqual({draftId:drafts.a2.id,title:'A guardado mientras activo B'});

   await page.goto(`${harness.webUrl}/#/docente/create`);
   await page.route(`**/api/v1/authoring/drafts/${drafts.a.id}/generation/latest`,async route=>{
    await lateFailureGate;
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({operation:{id:'op_late_p1208_A',status:'FAILED',stage:'COHERENCE_REVIEW',baseRevision:1,
     progress:{errorCode:'AUTHORING_REVIEW_INCONSISTENT',message:'Respuesta tardía sintética'}}})});
   });
   const latestRequestArrived=page.waitForRequest(request=>request.url().includes(`/api/v1/authoring/drafts/${drafts.a.id}/generation/latest`),{timeout:8000});
   await page.getByTestId('authoring-draft').filter({hasText:'Borrador solo A'}).getByRole('button',{name:'Abrir borrador'}).click();
   await expect.poll(()=>page.evaluate(()=>App.S().creator.draftId)).toBe(drafts.a.id);
   await latestRequestArrived;

   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionB}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);
   await expect.poll(()=>page.evaluate(()=>App.S().creator.draftId)).toBe(drafts.b.id);
   expect(await page.evaluate(()=>App.S().creator.title)).toBe('Borrador solo B');
   releaseLateFailure();
   await expect.poll(()=>page.evaluate(()=>App.S().creator.generationDiagnostic||null)).toBeNull();
   expect(await page.evaluate(()=>({sectionId:App.S().creator.sectionId,draftId:App.S().creator.draftId,title:App.S().creator.title})))
    .toEqual({sectionId:sectionB,draftId:drafts.b.id,title:'Borrador solo B'});

   expect(harness.getAiRequestCount()).toBe(0);
   await page.unroute(`**/api/v1/authoring/drafts/${drafts.a.id}/generation/latest`);
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.locator(`[data-testid="teacher-section"][data-section-id="${sectionA}"] button`).click();
   await page.goto(`${harness.webUrl}/#/docente/create`);await expect(page.getByTestId('authoring-draft').filter({hasText:'Borrador solo A'})).toBeVisible();
   await page.getByTestId('authoring-draft').filter({hasText:'Borrador solo A'}).getByRole('button',{name:'Abrir borrador'}).click();
   await expect.poll(()=>page.evaluate(()=>App.S().creator.draftId)).toBe(drafts.a.id);
   await page.locator('[data-act="crReset"]').click();
   const freshWorkspace=await page.evaluate(()=>({id:App.S().creator.workspaceId,draftId:App.S().creator.draftId,prep:App.ui.f.aiPreparation||null}));
   expect(freshWorkspace.draftId).toBeNull();expect(freshWorkspace.prep).toBeNull();
   await page.locator('[data-act="crOpenAiModal"]').first().click();
   const freshPreparationKey=await page.evaluate(()=>App.ui.f.aiPreparation.key);
   expect(freshWorkspace.id).not.toBe(workspaceA.id);expect(freshPreparationKey).toContain(freshWorkspace.id);
   await page.getByRole('button',{name:'Salir'}).click();await expect(page).toHaveURL(/#\/login$/);
   expect(await page.evaluate(()=>App.S().creator.workspaceId||null)).toBeNull();
   await page.getByRole('button',{name:'Usar acceso institucional'}).click();
   await page.getByLabel('Institución').fill(tenantId);await page.getByRole('button',{name:'Continuar',exact:true}).click();
   await page.getByLabel('Correo institucional').fill(`${teacherId}@andina.edu`);await page.getByLabel('Contraseña').fill(password);
   await page.getByRole('button',{name:'Iniciar sesión',exact:true}).click();
   await expect.poll(()=>page.evaluate(()=>App.S().session.auth)).toBe(true);
   expect(await page.evaluate(()=>({title:App.S().creator.title,draftId:App.S().creator.draftId,prep:App.ui.f.aiPreparation||null})))
    .toEqual({title:'',draftId:undefined,prep:null});
   console.log(JSON.stringify({p12_08:'PASS',flow:'A→B→A',drafts:'two A drafts and B isolated',lateResponse:'discarded',concurrentSave:'A persisted without changing B',freshStart:'unique workspace',logoutLogin:'new session starts without old course state',aiGenerationCalls:0,publication:0,disposableSchema:process.env.E2E_TEST_SCHEMA}));
  }finally{releaseSave?.();releaseLateFailure();await context.close().catch(()=>{})}
 });
});
