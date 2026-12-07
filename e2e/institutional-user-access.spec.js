import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { encrypt } from '../apps/api/dist/security/crypto.js';
import { config } from '../apps/api/dist/config.js';

test.describe('ID05b-T01: acceso institucional accionable', () => {
  test.describe.configure({ mode: 'serial' });
  let harness;
  let fixture;
  let savedEnv;
  let savedConfig;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    const envKeys = ['NODE_ENV','AUTH_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID','APP_KEK',
      'AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN'];
    savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    savedConfig = { authMode:config.AUTH_MODE, demo:config.ENABLE_DEMO_ENDPOINTS, origins:config.ALLOWED_ORIGINS };
    process.env.NODE_ENV='test';process.env.AUTH_MODE='local';process.env.ENABLE_DEMO_ENDPOINTS='false';
    process.env.APP_KEK='ID05b E2E disposable encryption key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED='false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON=JSON.stringify({id05be2e:crypto.randomBytes(32).toString('hex')});
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID='id05be2e';
    config.AUTH_MODE='local';config.ENABLE_DEMO_ENDPOINTS='false';
    harness=new E2EHarness();await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN=harness.webUrl;
    config.ALLOWED_ORIGINS=[...new Set(`${config.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(value=>value.trim()).filter(Boolean))].join(',');

    const suffix=crypto.randomBytes(4).toString('hex'),now=Date.now();
    fixture={
      localTenant:`id05bl_${suffix}`,oidcTenant:`id05bo_${suffix}`,
      localAdmin:{id:`id05bla_${suffix}`,email:`admin-${suffix}@local.id05b.test`},
      localUser:{id:`id05blu_${suffix}`,email:`student-${suffix}@local.id05b.test`,name:'Estudiante LOCAL_SETUP'},
      oidcAdmin:{id:`id05boa_${suffix}`,email:`admin-${suffix}@oidc.id05b.test`},
      oidcUser:{id:`id05bou_${suffix}`,email:`teacher-${suffix}@oidc.id05b.test`,name:'Docente OIDC_LINK'},
      tokenByTenant:{},
      invitation:null
    };
    await Promise.all([harness.ensureTenant(fixture.localTenant),harness.ensureTenant(fixture.oidcTenant)]);
    const control=`"${String(process.env.E2E_PLATFORM_SCHEMA||'').replace(/"/g,'""')}"`;
    if(!/^"test_e2e_[0-9]+_[a-f0-9]{8}_platform_control"$/.test(control))throw new Error('ID05b exige esquema plataforma E2E efímero.');
    const providerId=`id05bp_${suffix}`;
    await harness.pool.query(
      `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
        issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at,
        provider_kind,claims_policy)
       VALUES($1,$2,'ID05b loopback OIDC','OIDC',TRUE,FALSE,'id05b-client',$3,$4,NULL,'docente',$5,$5,1,
        'VALID',$5,'GENERIC_OIDC','{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb)`,
      [providerId,fixture.oidcTenant,encrypt('ID05b loopback secret'),harness.idpUrl,now]
    );
    await harness.pool.query(
      `UPDATE ${control}.tenant_auth_policies SET mode='LOCAL_AND_OIDC',provider_id=$2,version=1,updated_at=$3 WHERE tenant_id=$1`,
      [fixture.oidcTenant,providerId,now]
    );
    await harness.pool.query(
      `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
       VALUES($1,$3,$4,'Admin LOCAL','admin','local','ACTIVE',$6),
             ($2,$3,$5,'Estudiante LOCAL_SETUP','estudiante','local','ACTIVE',$6),
             ($7,$8,$9,'Admin OIDC','admin','local','ACTIVE',$6),
             ($10,$8,$11,'Docente OIDC_LINK','docente','oidc','ACTIVE',$6)`,
      [fixture.localAdmin.id,fixture.localUser.id,fixture.localTenant,fixture.localAdmin.email,fixture.localUser.email,now,
        fixture.oidcAdmin.id,fixture.oidcTenant,fixture.oidcAdmin.email,fixture.oidcUser.id,fixture.oidcUser.email]
    );
    fixture.tokenByTenant.local=await harness.createSessionToken({tenantId:fixture.localTenant,userId:fixture.localAdmin.id,email:fixture.localAdmin.email,role:'admin'});
    fixture.tokenByTenant.oidc=await harness.createSessionToken({tenantId:fixture.oidcTenant,userId:fixture.oidcAdmin.id,email:fixture.oidcAdmin.email,role:'admin'});
  });

  test.afterAll(async()=>{
    if(harness)await harness.stop();
    for(const [key,value] of Object.entries(savedEnv||{})){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    if(savedConfig){config.AUTH_MODE=savedConfig.authMode;config.ENABLE_DEMO_ENDPOINTS=savedConfig.demo;config.ALLOWED_ORIGINS=savedConfig.origins;}
  });

  async function openAdmin(browser,tenantId,token){
    const context=await browser.newContext();
    await context.addCookies([
      {name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'},
      {name:'th',value:tenantId,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}
    ]);
    const page=await context.newPage();
    await page.goto(`${harness.webUrl}/#/admin/users`);
    await expect(page.getByRole('heading',{name:'Usuarios y roles'})).toBeVisible();
    return {context,page};
  }

  async function issueFromUi(page,email,purpose='LOCAL_SETUP'){
    const row=page.getByRole('row').filter({hasText:email});
    await row.getByRole('button',{name:'Gestionar acceso'}).click();
    await expect(page.getByRole('dialog',{name:'Acceso institucional'})).toBeVisible();
    await page.getByLabel('Mecanismo de acceso').selectOption(purpose);
    const response=page.waitForResponse(value=>value.url().includes('/access-invitations')&&value.request().method()==='POST');
    await page.getByRole('button',{name:'Emitir invitación'}).click();
    const result=await response;
    expect(result.status()).toBe(201);
    await expect(page.getByTestId('institutional-access-one-time')).toBeVisible();
    const accessUrl=await page.getByLabel('Enlace de invitación').inputValue();
    const token=await page.getByLabel('Código de invitación').inputValue();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(accessUrl).not.toContain(token);
    expect(accessUrl).not.toMatch(/[?&#]token=/i);
    const route=new URL(accessUrl).hash.slice(1),params=new URLSearchParams(route.split('?')[1]||'');
    expect(params.get('tenant')).toBeTruthy();expect(params.get('invitationId')).toBeTruthy();expect(params.get('purpose')).toBe(purpose);
    return {accessUrl,token,invitationId:params.get('invitationId')};
  }

  test('ID05b-T01: emite/revoca tras reload, activa LOCAL y presenta OIDC al proveedor loopback',async({browser})=>{
    test.setTimeout(180_000);
    const admin=await openAdmin(browser,fixture.localTenant,fixture.tokenByTenant.local);
    const issued=await issueFromUi(admin.page,fixture.localUser.email);
    fixture.invitation=issued;
    const persisted=await admin.page.evaluate(()=>JSON.stringify({local:localStorage,session:sessionStorage}));
    expect(persisted).not.toContain(issued.token);
    await admin.page.getByRole('contentinfo').getByRole('button',{name:'Cerrar',exact:true}).click();
    await admin.page.reload();
    const userRow=admin.page.getByRole('row').filter({hasText:fixture.localUser.email});
    await expect(userRow.getByText('Invitación pendiente')).toBeVisible();
    await userRow.getByRole('button',{name:'Gestionar acceso'}).click();
    await expect(admin.page.getByTestId('access-invitation-LOCAL_SETUP')).toBeVisible();
    await admin.page.getByRole('button',{name:'Revocar',exact:true}).click();
    const revokeResponse=admin.page.waitForResponse(value=>value.url().includes('/access-invitations/')&&value.url().endsWith('/revoke'));
    await admin.page.locator('#overlay [role="dialog"]').last().getByRole('button',{name:'Revocar',exact:true}).click();
    expect((await revokeResponse).status()).toBe(200);
    await expect(admin.page.getByRole('dialog')).toHaveCount(0);

    const stale=await browser.newPage();
    await stale.goto(issued.accessUrl);
    await expect(stale.getByLabel('Código de un solo uso')).toBeVisible();
    await stale.getByLabel('Código de un solo uso').fill(issued.token);
    await stale.getByLabel('Nueva contraseña').fill('new-safe-password-id05b');
    await stale.getByLabel('Confirmar contraseña').fill('new-safe-password-id05b');
    const staleRedeem=stale.waitForResponse(value=>value.url().includes('/access-invitations/redeem')&&value.request().method()==='POST');
    await stale.getByRole('button',{name:'Activar contraseña'}).click();
    expect((await staleRedeem).status()).toBe(401);
    await expect(stale.getByText(/expiró, fue revocado o ya se utilizó/i)).toBeVisible();
    await stale.close();

    const fresh=await issueFromUi(admin.page,fixture.localUser.email);
    fixture.invitation=fresh;
    await admin.page.getByRole('contentinfo').getByRole('button',{name:'Cerrar',exact:true}).click();
    const activationContext=await browser.newContext();
    const activation=await activationContext.newPage();
    await activation.goto(fresh.accessUrl);
    await expect(activation.getByLabel('Código de un solo uso')).toBeVisible();
    await activation.reload();
    expect(activation.url()).toContain(`invitationId=${fresh.invitationId}`);
    expect(activation.url()).toContain('purpose=LOCAL_SETUP');
    expect(activation.url()).not.toContain(fresh.token);
    await expect(activation.getByLabel('Código de un solo uso')).toBeVisible();
    await activation.getByLabel('Código de un solo uso').fill(fresh.token);
    await activation.getByLabel('Nueva contraseña').fill('new-safe-password-id05b');
    await activation.getByLabel('Confirmar contraseña').fill('new-safe-password-id05b');
    const activate=activation.waitForResponse(value=>value.url().includes('/access-invitations/redeem')&&value.request().method()==='POST');
    await activation.getByRole('button',{name:'Activar contraseña'}).click();
    expect((await activate).status()).toBe(200);
    await expect(activation.getByText(/Contraseña configurada/i)).toBeVisible();
    expect(activation.url()).not.toContain('invitationId=');
    const activationStorage=await activation.evaluate(()=>JSON.stringify({local:localStorage,session:sessionStorage}));
    expect(activationStorage).not.toContain(fresh.token);
    await activation.getByLabel('Correo institucional').fill(fixture.localUser.email);
    await activation.getByLabel('Contraseña',{exact:true}).fill('new-safe-password-id05b');
    await activation.getByRole('button',{name:'Iniciar sesión'}).click();
    await expect(activation.locator('#app.role-estudiante')).toBeVisible();
    await expect.poll(()=>activation.evaluate(()=>App.S().session.userId)).toBe(fixture.localUser.id);
    await activationContext.close();
    await admin.context.close();

    const oidcAdmin=await openAdmin(browser,fixture.oidcTenant,fixture.tokenByTenant.oidc);
    const oidcInvite=await issueFromUi(oidcAdmin.page,fixture.oidcUser.email,'OIDC_LINK');
    await oidcAdmin.page.getByRole('contentinfo').getByRole('button',{name:'Cerrar',exact:true}).click();
    const oidcContext=await browser.newContext();
    const oidcPage=await oidcContext.newPage();
    await oidcPage.route(`${harness.idpUrl}/auth**`,route=>route.fulfill({status:200,contentType:'text/html',body:'<main>Proveedor loopback de pruebas</main>'}));
    const start=oidcPage.waitForResponse(value=>value.url().includes('/api/v1/auth/oidc/link/start')&&value.request().method()==='POST');
    await oidcPage.goto(oidcInvite.accessUrl);
    await expect(oidcPage.getByLabel('Código de un solo uso')).toBeVisible();
    await oidcPage.getByLabel('Código de un solo uso').fill(oidcInvite.token);
    await oidcPage.getByRole('button',{name:'Vincular con identidad institucional'}).click();
    expect((await start).status()).toBe(200);
    await expect(oidcPage.getByText('Proveedor loopback de pruebas')).toBeVisible();
    expect(oidcPage.url()).not.toContain(oidcInvite.token);
    const oidcStorage=await oidcPage.evaluate(()=>JSON.stringify({local:localStorage,session:sessionStorage}));
    expect(oidcStorage).not.toContain(oidcInvite.token);
    await oidcContext.close();await oidcAdmin.context.close();
  });
});
