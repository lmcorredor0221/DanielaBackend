import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';

test.describe('HA04b-T02: aislamiento del catálogo curricular por oferta en la UI',()=>{
 let harness,tenantId,teacherId,subjectId,sectionA,sectionB,offerA,offerB,teacherCookie,fixtureTag;

 test.beforeAll(async()=>{
  harness=new E2EHarness();await harness.start();
  fixtureTag=Date.now().toString(36);tenantId=`ha04b_e2e_t_${fixtureTag}`;teacherId=`ha04b_e2e_d_${fixtureTag}`;
  const facultyId=`ha04b_e2e_f_${fixtureTag}`,periodA=`ha04b_e2e_pa_${fixtureTag}`,periodB=`ha04b_e2e_pb_${fixtureTag}`;
  subjectId=`ha04b_e2e_s_${fixtureTag}`;sectionA=`ha04b_e2e_sa_${fixtureTag}`;sectionB=`ha04b_e2e_sb_${fixtureTag}`;offerA=`ha04b_e2e_oa_${fixtureTag}`;offerB=`ha04b_e2e_ob_${fixtureTag}`;
  const now=Date.now();
  await harness.ensureTenant(tenantId);
  await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Docente HA04b','docente','local','ACTIVE',$4)`,[teacherId,tenantId,`${teacherId}@fixture.invalid`,now]);
  await harness.pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,'Facultad HA04b')`,[facultyId,tenantId]);
  await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$3,'Período A',false,$4,$5),($2,$3,'Período B',false,$4,$5)`,[periodA,periodB,tenantId,now,now+86400000]);
  await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,'Materia HA04b',3)`,[subjectId,tenantId,facultyId,`HA04B_${fixtureTag}`]);
  await harness.pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'PREPARING',1,$2)`,[tenantId,now]);
  await harness.pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'PREPARING',1,$5,$6,$6),($7,$2,$3,$8,'PREPARING',1,$5,$6,$6)`,[offerA,tenantId,subjectId,periodA,teacherId,now,offerB,periodB]);
  await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution) VALUES($1,$2,$3,'HA04b A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'HA04b B',$8,'{}',$5,30,0,$9,'RESOLVED')`,[sectionA,tenantId,subjectId,periodA,teacherId,offerA,sectionB,periodB,offerB]);
  await harness.pool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,'Sólo edición A','Fixture A',$4,'RESOLVED'),($5,$2,$3,'Sólo edición B','Fixture B',$6,'RESOLVED')`,[`ha04b_e2e_ca_${fixtureTag}`,tenantId,subjectId,offerA,`ha04b_e2e_cb_${fixtureTag}`,offerB]);
  const conceptA=`ha04b_e2e_cona_${fixtureTag}`,conceptB=`ha04b_e2e_conb_${fixtureTag}`,competencyA=`ha04b_e2e_ca_${fixtureTag}`,competencyB=`ha04b_e2e_cb_${fixtureTag}`;
  await harness.pool.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,'Concepto sólo A','Fixture',$4,'RESOLVED'),($5,$2,$3,'Concepto sólo B','Fixture',$6,'RESOLVED')`,[conceptA,tenantId,subjectId,offerA,conceptB,offerB]);
  await harness.pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES
    ($1,$2,$3,$4,$5),($1,$2,$6,$7,$8)`,[tenantId,subjectId,`OFFER:${offerA}`,competencyA,conceptA,`OFFER:${offerB}`,competencyB,conceptB]);
  const sid=`ha04b_e2e_sid_${fixtureTag}`;
  await harness.pool.query(`INSERT INTO auth_sessions(id,tenant_id,user_id,family_id,refresh_token_hash,user_agent,expires_at,revoked,created_at,last_used_at,auth_method,auth_policy_version) VALUES($1,$2,$3,$4,$5,'Playwright HA04b',$6,FALSE,$7,$7,'DEMO',1)`,[sid,tenantId,teacherId,`ha04b_e2e_fam_${fixtureTag}`,`ha04b_e2e_refresh_${fixtureTag}`,now+3600000,now]);
  const token=await signAccessToken({sub:teacherId,tid:tenantId,role:'docente',email:`${teacherId}@fixture.invalid`,sid});
  teacherCookie={name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
 });

 test.afterAll(async()=>{
  if(harness){try{for(const table of ['files','curriculum_criteria','learning_objectives','concepts','competencies','class_sections','subject_offerings','enrollments','auth_sessions','academic_tenant_settings','subjects','academic_periods','faculties','users'])await harness.pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`,[tenantId]);await harness.pool.query('DELETE FROM tenants WHERE id=$1',[tenantId])}catch{}await harness.stop()}
 });

 test('cambiar período aísla el catálogo y una importación documental obsoleta no se aplica',async({browser})=>{
  const page=await browser.newPage();await page.context().addCookies([teacherCookie]);
  const selectSection=async(sectionId)=>{
   const selector=page.locator('#ctx-sec');await selector.selectOption(sectionId);
   await expect.poll(()=>page.evaluate(()=>App.S().ctx.sectionId)).toBe(sectionId);
  };
  await test.step('seleccionar sección A y abrir catálogo desde navegación',async()=>{
   await page.goto(`${harness.webUrl}/#/docente/sections`);
   await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
   await expect(page.locator('[data-testid="teacher-section"]')).toHaveCount(2);
   const sectionCard=page.locator(`[data-testid="teacher-section"][data-section-id="${sectionA}"]`);
   await sectionCard.getByRole('button').click();
   await page.locator('#side [data-go="docente/pedagogy"]').click();
   await expect(page.getByRole('heading',{name:'Catálogo pedagógico estructurado'})).toBeVisible();
   await expect(page.getByText('Sólo edición A',{exact:true})).toBeVisible();
   await expect(page.getByText('Sólo edición B',{exact:true})).toHaveCount(0);
  });
  await test.step('cambiar sección a B y comprobar alcance exacto',async()=>{
   await selectSection(sectionB);
   await expect(page.getByText('Sólo edición B',{exact:true})).toBeVisible();
   await expect(page.getByText('Sólo edición A',{exact:true})).toHaveCount(0);
  });

  await test.step('rechazar propuesta abierta para otro período y conservar la propuesta vigente',async()=>{
   const fileId=`ha04b_file_${fixtureTag}`,operationId=`ha04b_import_${fixtureTag}`;
   await harness.pool.query(`INSERT INTO files(id,tenant_id,uploaded_by,filename,mime_type,size_bytes,storage_key,created_at,sha256,course_subject_id) VALUES($1,$2,$3,'programa-sintetico.md','text/markdown',24,$4,$5,$6,$7)`,[fileId,tenantId,teacherId,`fixture/${fileId}`,Date.now(),'a'.repeat(64),subjectId]);
   await page.route('**/api/v1/files/upload',route=>route.fulfill({status:201,contentType:'application/json',body:JSON.stringify({success:true,file:{id:fileId}})}));
   const proposal={summary:'Propuesta sintética',competencies:[{clientKey:'ha04b-new-comp',name:'Competencia importada B',description:'Fixture de UI',origin:'EXPLICIT',evidence:'Programa fixture',confidence:1}],concepts:[],objectives:[{clientKey:'ha04b-new-objective',text:'Objetivo importado B',competencyNames:['Competencia importada B'],conceptNames:[],origin:'EXPLICIT',evidence:'Programa fixture',confidence:1}],criteria:[],sources:[],additionalInformation:[]};
   await page.route('**/api/v1/authoring/curriculum-imports',async route=>{
    const payload=route.request().postDataJSON();expect(payload.fileId).toBe(fileId);expect(payload.subjectId).toBe(subjectId);
    await route.fulfill({status:202,contentType:'application/json',body:JSON.stringify({success:true,id:operationId,subjectId,fileId,status:'QUEUED',stage:'QUEUED'})});
   });
   await page.route(`**/api/v1/authoring/curriculum-imports/${operationId}`,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,id:operationId,subjectId,fileId,fileName:'programa-sintetico.md',status:'READY_FOR_REVIEW',stage:'READY_FOR_REVIEW',model:'fixture-no-live',markdownText:'# Programa fixture',proposal,usage:{inputTokens:0,outputTokens:0,cachedTokens:0,latencyMs:0,estimatedCostUsd:0}})}));
   await page.getByRole('button',{name:'Importar programa con IA'}).click();
   await page.locator('#ped-curriculum-file').setInputFiles({name:'programa.md',mimeType:'text/markdown',buffer:Buffer.from('# Programa sintético')});
   const dialog=page.getByRole('dialog',{name:'Revisar propuesta curricular del programa'});await expect(dialog).toBeVisible();
   await page.evaluate(id=>App.mutate(state=>{state.ctx.sectionId=id},true),sectionA);
   await dialog.getByRole('button',{name:'Aprobar e incorporar al catálogo'}).click();
   await expect(page.getByText(/cambió mientras revisabas el programa/i)).toBeVisible();
   let persisted=await harness.pool.query(`SELECT count(*)::int AS count FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND name='Competencia importada B'`,[tenantId,subjectId,offerB]);
   expect(persisted.rows[0].count).toBe(0);
   await page.evaluate(id=>App.mutate(state=>{state.ctx.sectionId=id},true),sectionB);
   await dialog.getByRole('button',{name:'Aprobar e incorporar al catálogo'}).click();
   await expect(page.getByText(/Catálogo actualizado:/)).toBeVisible();
   persisted=await harness.pool.query(`SELECT count(*)::int AS count FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND name='Competencia importada B' AND scope_resolution='RESOLVED'`,[tenantId,subjectId,offerB]);
   expect(persisted.rows[0].count).toBe(1);
   expect(harness.aiRequestCount).toBe(0);
   await selectSection(sectionA);
   await expect(page.getByText('Competencia importada B',{exact:true})).toHaveCount(0);
  });
 });
});
