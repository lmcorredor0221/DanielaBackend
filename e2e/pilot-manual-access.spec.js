import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { config } from '../apps/api/dist/config.js';

test.describe('PA08-T01: canje manual por tenant', () => {
  test.describe.configure({ mode: 'serial' });
  let harness;
  let tenants;
  let grants;
  let original;
  let originalConfig;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    original = Object.fromEntries(['AUTH_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID','APP_KEK',
      'AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN']
      .map(key => [key, process.env[key]]));
    originalConfig={authMode:config.AUTH_MODE,demo:config.ENABLE_DEMO_ENDPOINTS,origins:config.ALLOWED_ORIGINS};
    const suffix = crypto.randomBytes(4).toString('hex');
    tenants = { a:`pa08a_${suffix}`, b:`pa08b_${suffix}` };
    process.env.NODE_ENV='test';process.env.AUTH_MODE='local';process.env.ENABLE_DEMO_ENDPOINTS='false';
    process.env.DEFAULT_TENANT_ID=tenants.a;process.env.APP_KEK='PA08 E2E disposable encryption key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED='false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON=JSON.stringify({pa08e2e:crypto.randomBytes(32).toString('hex')});
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID='pa08e2e';
    config.AUTH_MODE='local';config.ENABLE_DEMO_ENDPOINTS='false';
    harness=new E2EHarness();await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN=harness.webUrl;
    config.ALLOWED_ORIGINS=[...new Set(`${config.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(v=>v.trim()).filter(Boolean))].join(',');
    await Promise.all([harness.ensureTenant(tenants.a),harness.ensureTenant(tenants.b)]);
    const platformSchema=process.env.E2E_PLATFORM_SCHEMA;
    if(!/^test_e2e_[0-9]+_[a-f0-9]{8}_platform_control$/.test(platformSchema||''))throw new Error('Schema de plataforma E2E no reconocido.');
    const now=Date.now(),poc={enabled:true,startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+24*60*60_000).toISOString(),channels:[],allowInstitutionalHandoff:true};
    await harness.pool.query(`UPDATE "${platformSchema}".tenant_auth_policies SET poc_access=$2::jsonb,poc_access_version=1,updated_at=$3 WHERE tenant_id=ANY($1::varchar[])`,[[tenants.a,tenants.b],JSON.stringify(poc),now]);

    const email=`same-${suffix}@campus.test`;
    const records={
      adminA:{id:`pa08admina_${suffix}`,email:`admin-a-${suffix}@campus.test`,role:'admin',tenant:tenants.a},
      adminB:{id:`pa08adminb_${suffix}`,email:`admin-b-${suffix}@campus.test`,role:'admin',tenant:tenants.b},
      studentA:{id:`pa08studenta_${suffix}`,email,role:'estudiante',tenant:tenants.a},
      studentB:{id:`pa08studentb_${suffix}`,email,role:'estudiante',tenant:tenants.b},
      teacherA:{id:`pa08teacher_${suffix}`,email:`teacher-${suffix}@campus.test`,role:'docente',tenant:tenants.a}
    };
    const adminTokens={
      a:await harness.createSessionToken({tenantId:tenants.a,userId:records.adminA.id,email:records.adminA.email,role:'admin'}),
      b:await harness.createSessionToken({tenantId:tenants.b,userId:records.adminB.id,email:records.adminB.email,role:'admin'})
    };
    for(const record of [records.studentA,records.studentB,records.teacherA])await harness.createSessionToken({tenantId:record.tenant,userId:record.id,email:record.email,role:record.role});

    async function issue(tenant,userId,adminToken){
      const response=await fetch(`${harness.apiUrl}/api/v1/academic/users/${encodeURIComponent(userId)}/pilot-access-grants`,{
        method:'POST',headers:{Authorization:`Bearer ${adminToken}`,Origin:harness.webUrl}
      });
      const body=await response.json();if(response.status!==201)throw new Error(`PA08 fixture no pudo emitir la concesión (${response.status}: ${JSON.stringify(body)}).`);
      return {tenantId:tenant,userId,...body};
    }
    grants={
      studentA:await issue(tenants.a,records.studentA.id,adminTokens.a),
      studentB:await issue(tenants.b,records.studentB.id,adminTokens.b),
      teacherA:await issue(tenants.a,records.teacherA.id,adminTokens.a),
      users:records
    };
  });

  test.afterAll(async()=>{
    if(harness)await harness.stop();
    for(const [key,value] of Object.entries(original||{})){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    if(originalConfig){config.AUTH_MODE=originalConfig.authMode;config.ENABLE_DEMO_ENDPOINTS=originalConfig.demo;config.ALLOWED_ORIGINS=originalConfig.origins;}
  });

  async function redeem(page,grant,email){
    await page.goto(grant.grant.accessUrl);
    await expect(page.getByRole('heading',{name:/iniciar sesión/i})).toBeVisible();
    await expect(page.getByLabel('Correo registrado')).toBeVisible();
    await page.getByLabel('Correo registrado').fill(email);
    await page.getByLabel('Código de acceso de un solo uso').fill(grant.token);
    const response=page.waitForResponse(r=>r.url().includes('/api/v1/auth/pilot-grants/redeem')&&r.request().method()==='POST');
    await page.getByRole('button',{name:'Validar y entrar'}).click();
    return response;
  }

  test('PA08-T01: estudiante y docente ingresan con identidad preexistente; recarga conserva tenant y no persiste el código',async({browser})=>{
    test.setTimeout(120_000);
    const studentContext=await browser.newContext();const student=await studentContext.newPage();
    const studentResponse=await redeem(student,grants.studentA,grants.users.studentA.email);
    expect(studentResponse.status()).toBe(200);
    await expect(student.locator('#app.role-estudiante')).toBeVisible();
    await expect.poll(()=>student.evaluate(()=>App.S().session.userId)).toBe(grants.users.studentA.id);
    expect(new URL(student.url()).hash).not.toContain(grants.studentA.token);
    const persisted=await student.evaluate(()=>JSON.stringify({local:localStorage,session:sessionStorage}));
    expect(persisted).not.toContain(grants.studentA.token);
    await student.reload();await expect(student.locator('#app.role-estudiante')).toBeVisible();
    await expect.poll(()=>student.evaluate(()=>App.S().session.tenantId)).toBe(tenants.a);
    await studentContext.close();

    const teacherContext=await browser.newContext();const teacher=await teacherContext.newPage();
    const teacherResponse=await redeem(teacher,grants.teacherA,grants.users.teacherA.email);
    expect(teacherResponse.status()).toBe(200);
    await expect(teacher.locator('#app.role-docente')).toBeVisible();
    await expect.poll(()=>teacher.evaluate(()=>App.S().session.userId)).toBe(grants.users.teacherA.id);
    await teacherContext.close();
  });

  test('PA08-T01: reintentar una concesión consumida muestra alternativa y no dispara refresh ni segundo POST',async({browser})=>{
    const context=await browser.newContext();const page=await context.newPage();
    const redeems=[],refreshes=[];
    page.on('request',request=>{
      if(request.url().includes('/api/v1/auth/pilot-grants/redeem'))redeems.push(request);
      if(request.url().includes('/api/v1/auth/refresh'))refreshes.push(request);
    });
    await page.goto(grants.studentA.grant.accessUrl);
    await expect(page.getByLabel('Correo registrado')).toBeVisible();
    const refreshCount=refreshes.length,redeemCount=redeems.length;
    await page.getByLabel('Correo registrado').fill(grants.users.studentA.email);
    await page.getByLabel('Código de acceso de un solo uso').fill(grants.studentA.token);
    await page.getByRole('button',{name:'Validar y entrar'}).click();
    await expect(page.getByText(/nueva concesión/i)).toBeVisible();
    expect(redeems.length-redeemCount).toBe(1);
    expect(refreshes.length-refreshCount).toBe(0);
    await expect(page.getByLabel('Código de acceso de un solo uso')).toHaveCount(0);
    expect(page.url()).not.toContain(grants.studentA.token);
    await context.close();
  });
});
