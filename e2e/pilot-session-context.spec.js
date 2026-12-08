import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { config } from '../apps/api/dist/config.js';

test.describe('PA08-T02: aislamiento de sesión y contexto',()=>{
  test.describe.configure({mode:'serial'});
  let harness,tenantA,tenantB,grantA,grantB,userA,userB,original,originalConfig;

  test.beforeAll(async()=>{
    test.setTimeout(120_000);
    original=Object.fromEntries(['AUTH_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID','APP_KEK',
      'AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN']
      .map(key=>[key,process.env[key]]));
    originalConfig={authMode:config.AUTH_MODE,demo:config.ENABLE_DEMO_ENDPOINTS,origins:config.ALLOWED_ORIGINS};
    const suffix=crypto.randomBytes(4).toString('hex');tenantA=`pa08ctxa_${suffix}`;tenantB=`pa08ctxb_${suffix}`;
    process.env.NODE_ENV='test';process.env.AUTH_MODE='local';process.env.ENABLE_DEMO_ENDPOINTS='false';process.env.DEFAULT_TENANT_ID=tenantA;
    process.env.APP_KEK='PA08 context E2E disposable encryption key';process.env.AUTH_ACCESS_DISCOVERY_ENABLED='false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON=JSON.stringify({pa08ctx:crypto.randomBytes(32).toString('hex')});process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID='pa08ctx';
    config.AUTH_MODE='local';config.ENABLE_DEMO_ENDPOINTS='false';
    harness=new E2EHarness();await harness.start();process.env.PUBLIC_AUTH_ORIGIN=harness.webUrl;
    config.ALLOWED_ORIGINS=[...new Set(`${config.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(v=>v.trim()).filter(Boolean))].join(',');
    await Promise.all([harness.ensureTenant(tenantA),harness.ensureTenant(tenantB)]);
    const platformSchema=process.env.E2E_PLATFORM_SCHEMA;
    if(!/^test_e2e_[0-9]+_[a-f0-9]{8}_platform_control$/.test(platformSchema||''))throw new Error('Schema de plataforma E2E no reconocido.');
    const now=Date.now(),poc={enabled:true,startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+24*60*60_000).toISOString(),channels:[],allowInstitutionalHandoff:true};
    await harness.pool.query(`UPDATE "${platformSchema}".tenant_auth_policies SET poc_access=$2::jsonb,poc_access_version=1,updated_at=$3 WHERE tenant_id=ANY($1::varchar[])`,[[tenantA,tenantB],JSON.stringify(poc),now]);
    const sameEmail=`recursante-${suffix}@campus.test`;
    userA={id:`pa08ctxusera_${suffix}`,tenant:tenantA,email:sameEmail};userB={id:`pa08ctxuserb_${suffix}`,tenant:tenantB,email:sameEmail};
    const adminA={id:`pa08ctxadmina_${suffix}`,email:`admin-a-${suffix}@campus.test`},adminB={id:`pa08ctxadminb_${suffix}`,email:`admin-b-${suffix}@campus.test`};
    const tokenA=await harness.createSessionToken({tenantId:tenantA,userId:adminA.id,email:adminA.email,role:'admin'});
    const tokenB=await harness.createSessionToken({tenantId:tenantB,userId:adminB.id,email:adminB.email,role:'admin'});
    await harness.createSessionToken({tenantId:tenantA,userId:userA.id,email:userA.email,role:'estudiante'});
    await harness.createSessionToken({tenantId:tenantB,userId:userB.id,email:userB.email,role:'estudiante'});
    async function issue(tenant,userId,token){
      const response=await fetch(`${harness.apiUrl}/api/v1/academic/users/${encodeURIComponent(userId)}/pilot-access-grants`,{method:'POST',headers:{Authorization:`Bearer ${token}`,Origin:harness.webUrl}});
      const body=await response.json();if(response.status!==201)throw new Error(`No se pudo emitir la concesión del fixture (${response.status}).`);return body;
    }
    grantA=await issue(tenantA,userA.id,tokenA);grantB=await issue(tenantB,userB.id,tokenB);
  });

  test.afterAll(async()=>{
    if(harness)await harness.stop();
    for(const [key,value] of Object.entries(original||{})){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    if(originalConfig){config.AUTH_MODE=originalConfig.authMode;config.ENABLE_DEMO_ENDPOINTS=originalConfig.demo;config.ALLOWED_ORIGINS=originalConfig.origins;}
  });

  test('PA08-T02: link B exige consentimiento, aborta una respuesta A tardía y autentica la identidad B del mismo correo',async({page})=>{
    test.setTimeout(120_000);
    const stalePath='**/api/v1/test/pa08-slow-domain';let markSeen,releaseRoute;
    const seen=new Promise(resolve=>{markSeen=resolve}),gate=new Promise(resolve=>{releaseRoute=resolve});
    await page.route(stalePath,async route=>{markSeen();await gate;try{await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({tenantId:tenantA,subjects:[{id:'private-a-marker'}]})})}catch{}});
    await page.goto(grantA.grant.accessUrl);
    await expect(page.getByLabel('Correo registrado')).toBeVisible();
    await page.getByLabel('Correo registrado').fill(userA.email);await page.getByLabel('Código de acceso de un solo uso').fill(grantA.token);
    await page.getByRole('button',{name:'Validar y entrar'}).click();
    await expect(page.locator('#app.role-estudiante')).toBeVisible();
    await expect.poll(()=>page.evaluate(()=>App.S().session.userId)).toBe(userA.id);
    const explore=page.getByRole('button',{name:/explorar por mi cuenta/i});
    await explore.waitFor({state:'visible',timeout:3000}).catch(()=>{});
    if(await explore.isVisible().catch(()=>false))await explore.click();
    await page.evaluate(()=>{
      App.ui.helpMode=true;App.store.ui.save();
      App.mutate(s=>{s.subjects.push({id:'private-a-marker',tenantId:s.session.tenantId})},true);
      window.__stalePromise=App.api.get('/api/v1/test/pa08-slow-domain').then(()=> 'unexpected-success').catch(error=>error.code);
      window.__staleResult=null;window.__stalePromise.then(result=>window.__staleResult=result);
    });
    await seen;
    await page.evaluate(hash=>{location.hash=hash},new URL(grantB.grant.accessUrl).hash);
    await expect(page.getByText(/ya hay una sesión iniciada/i)).toBeVisible();
    await expect(page.getByText(userA.email)).toBeVisible();
    await page.getByRole('button',{name:'Cambiar y continuar'}).click();
    releaseRoute();
    await expect(page.getByLabel('Correo registrado')).toBeVisible();
    await expect.poll(()=>page.evaluate(()=>window.__staleResult),{timeout:5000}).toBe('SESSION_CONTEXT_CHANGED');
    await page.getByLabel('Correo registrado').fill(userB.email);await page.getByLabel('Código de acceso de un solo uso').fill(grantB.token);
    await page.getByRole('button',{name:'Validar y entrar'}).click();
    await expect(page.locator('#app.role-estudiante')).toBeVisible();
    const final=await page.evaluate(()=>({tenantId:App.S().session.tenantId,userId:App.S().session.userId,userIds:App.S().users.map(user=>user.id),subjects:App.S().subjects.map(subject=>subject.id),helpMode:App.ui.helpMode,prefs:JSON.parse(localStorage.getItem('daniela-ui-prefs')||'{}')}));
    expect(final.tenantId).toBe(tenantB);expect(final.userId).toBe(userB.id);
    expect(final.userIds).not.toContain(userA.id);expect(final.subjects).not.toContain('private-a-marker');
    expect(final.helpMode).toBe(true);expect(final.prefs.helpMode).toBe(true);
  });

  test('PA08-T02: sin Web Locks se rechaza una transición concurrente con instrucción recuperable',async({browser})=>{
    const context=await browser.newContext();
    await context.addInitScript(()=>Object.defineProperty(navigator,'locks',{configurable:true,value:undefined}));
    const first=await context.newPage(),second=await context.newPage();
    await Promise.all([first.goto(harness.webUrl+'/#/login'),second.goto(harness.webUrl+'/#/login')]);
    await Promise.all([first,second].map(page=>page.getByLabel('Correo electrónico').waitFor()));
    await Promise.all([first,second].map(page=>page.waitForLoadState('networkidle')));
    await first.evaluate(()=>{
      window.__releaseAuthTransition=null;
      window.__activeAuthTransition=App.api.runAuthTransition('fixture-first',()=>new Promise(resolve=>{window.__releaseAuthTransition=resolve}));
    });
    await first.waitForFunction(()=>typeof window.__releaseAuthTransition==='function');
    await second.waitForTimeout(120);
    const rejected=await second.evaluate(()=>App.api.runAuthTransition('fixture-second',async()=> 'incorrectly-ran').then(()=> 'ran',error=>({code:error.code,message:error.message})));
    expect(rejected.code).toBe('AUTH_TRANSITION_IN_PROGRESS');
    expect(rejected.message).toMatch(/otra pestaña|vuelve a intentarlo/i);
    await first.evaluate(()=>window.__releaseAuthTransition());
    await context.close();
  });
});
