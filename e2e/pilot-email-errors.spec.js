import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { config as apiConfig } from '../apps/api/dist/config.js';

test.describe('PA13-T02: errores visibles y alternativas del acceso por correo', () => {
  let harness, tenant, email, savedEnv, savedAllowedOrigins;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    const keys=['APP_KEK','AUTH_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID','AUTH_ACCESS_DISCOVERY_ENABLED',
      'AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','AUTH_ACCESS_DELIVERY_KEYRING_JSON',
      'AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID','AUTH_MAIL_READY','AUTH_MAIL_ENABLED','PUBLIC_AUTH_ORIGIN'];
    savedEnv=Object.fromEntries(keys.map(key=>[key,process.env[key]]));savedAllowedOrigins=apiConfig.ALLOWED_ORIGINS;
    const suffix=crypto.randomBytes(4).toString('hex');tenant=`pa13err_${suffix}`;email=`pa13-error-${suffix}@example.test`;
    process.env.NODE_ENV='test';process.env.AI_MODE='simulated';process.env.AUTH_MODE='local';process.env.ENABLE_DEMO_ENDPOINTS='false';process.env.DEFAULT_TENANT_ID=tenant;
    process.env.APP_KEK='PA13 disposable error fixture key only';process.env.AUTH_ACCESS_DISCOVERY_ENABLED='true';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON=JSON.stringify({pa13err:crypto.randomBytes(32).toString('hex')});process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID='pa13err';
    process.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON=JSON.stringify({pa13err:crypto.randomBytes(32).toString('hex')});process.env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID='pa13err';
    // Readiness fixture permits enqueueing only. No mail worker or SMTP transport starts in this negative-code scenario.
    process.env.AUTH_MAIL_READY='true';process.env.AUTH_MAIL_ENABLED='false';
    harness=new E2EHarness();await harness.start();process.env.PUBLIC_AUTH_ORIGIN=harness.webUrl;
    apiConfig.ALLOWED_ORIGINS=[...new Set(`${apiConfig.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(value=>value.trim()).filter(Boolean))].join(',');
    await harness.ensureTenant(tenant);
    await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'PA13 Error Student','estudiante','local','ACTIVE',$4)`,[`pa13err_student_${suffix}`,tenant,email,Date.now()]);
    const now=Date.now(),poc={enabled:true,startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+24*60*60_000).toISOString(),channels:['EMAIL_OTP'],allowInstitutionalHandoff:false};
    await harness.pool.query(`UPDATE "${process.env.E2E_PLATFORM_SCHEMA}".tenant_auth_policies SET poc_access=$2::jsonb,poc_access_version=1,updated_at=$3 WHERE tenant_id=$1`,[tenant,JSON.stringify(poc),now]);
  });

  test.afterAll(async()=>{
    await harness?.stop();apiConfig.ALLOWED_ORIGINS=savedAllowedOrigins;
    for(const [key,value] of Object.entries(savedEnv||{})){if(value===undefined)delete process.env[key];else process.env[key]=value}
  });

  test('PA13-T02: código incorrecto conserva el paso, no reintenta y ofrece acceso institucional',async({page})=>{
    const requests=[];
    page.on('request',request=>{if(request.url().includes('/api/v1/auth/email/verify'))requests.push(request);});
    await page.goto(`${harness.webUrl}/#/login`);
    await expect(page.getByLabel('Correo electrónico')).toBeVisible();
    await page.getByLabel('Correo electrónico').fill(email);
    const requested=page.waitForResponse(response=>response.url().includes('/api/v1/auth/email/request')&&response.request().method()==='POST');
    await page.getByRole('button',{name:'Continuar con código'}).click();
    expect((await requested).status()).toBe(202);
    await expect(page.getByLabel('Código de acceso')).toBeVisible();
    await page.getByLabel('Código de acceso').fill('00000000');
    const rejected=page.waitForResponse(response=>response.url().includes('/api/v1/auth/email/verify')&&response.request().method()==='POST');
    await page.getByRole('button',{name:'Verificar correo'}).click();
    expect((await rejected).status()).toBe(401);
    await expect(page.getByRole('alert').filter({hasText:'código'})).toBeVisible();
    expect(requests).toHaveLength(1);
    await expect(page.getByRole('button',{name:'Usar acceso institucional'})).toBeVisible();
    await page.getByRole('button',{name:'Usar acceso institucional'}).click();
    await expect(page.getByLabel('Institución')).toBeVisible();
  });
});
