import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { E2EHarness } from './fixtures/harness.js';
import { config } from '../apps/api/dist/config.js';

test.describe('AP-05-03 gate de estado para login local y refresh', () => {
  let harness;
  let originalAuthMode;
  let originalDemoFlag;
  let originalAllowedOrigins;
  let originalAuthAccessEnv;
  let originalDefaultTenantId;
  let account;
  let tenantId;

  test.beforeAll(async () => {
    originalAuthMode = config.AUTH_MODE;
    originalDemoFlag = config.ENABLE_DEMO_ENDPOINTS;
    originalAllowedOrigins = config.ALLOWED_ORIGINS;
    originalAuthAccessEnv = Object.fromEntries(['APP_KEK','AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN'].map(key => [key, process.env[key]]));
    originalDefaultTenantId = process.env.DEFAULT_TENANT_ID;
    process.env.APP_KEK = 'AP05 disposable auth fixture key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ ap05e2e: crypto.randomBytes(32).toString('hex') });
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'ap05e2e';
    config.AUTH_MODE = 'local';
    config.ENABLE_DEMO_ENDPOINTS = 'false';

    harness = new E2EHarness();
    await harness.start();
    config.ALLOWED_ORIGINS = [...new Set(`${config.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(value => value.trim()).filter(Boolean))].join(',');

    const suffix = crypto.randomBytes(5).toString('hex');
    tenantId = `ap05_auth_ui_${suffix}`;
    process.env.DEFAULT_TENANT_ID = tenantId;
    account = {
      id: `ap05_user_ui_${suffix}`,
      email: `ap05-ui-${suffix}@example.test`,
      password: `AP05-ui-${suffix}-secure-password`
    };
    const now = Date.now();
    await harness.pool.query(
      `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
       VALUES($1,$1,'AP05 auth UI tenant','','ACTIVE','{}','{}',$2,$2);`,
      [tenantId, now]
    );
    // The login screen is email-first by default; this scenario exercises the
    // institution-specific local-password route and must seed its policy.
    const platformSchema = process.env.E2E_PLATFORM_SCHEMA;
    if (!/^test_e2e_[0-9]+_[a-f0-9]{8}_platform_control$/.test(platformSchema || '')) {
      throw new Error('AP-05-03 exige un esquema de plataforma E2E efímero.');
    }
    await harness.pool.query(
      `INSERT INTO "${platformSchema}".tenant_auth_policies AS policy(tenant_id,mode,provider_id,version,updated_at)
       VALUES($1,'LOCAL',NULL,1,$2) ON CONFLICT (tenant_id) DO UPDATE
       SET mode='LOCAL',provider_id=NULL,version=policy.version+1,updated_at=EXCLUDED.updated_at`,
      [tenantId, now]
    );
    await harness.pool.query(
      `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
       VALUES($1,$2,$3,'AP05 UI admin','admin','local','ACTIVE',$4);`,
      [account.id, tenantId, account.email, now]
    );
    await harness.pool.query(
      `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
       VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6);`,
      [`ap05_identity_ui_${suffix}`, tenantId, account.id, account.email, await hash(account.password), now]
    );
  });

  test.afterAll(async () => {
    if (harness) await harness.stop();
    if (originalAuthMode !== undefined) config.AUTH_MODE = originalAuthMode;
    if (originalDemoFlag !== undefined) config.ENABLE_DEMO_ENDPOINTS = originalDemoFlag;
    if (originalAllowedOrigins !== undefined) config.ALLOWED_ORIGINS = originalAllowedOrigins;
    for (const [key, value] of Object.entries(originalAuthAccessEnv || {})) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (originalDefaultTenantId === undefined) delete process.env.DEFAULT_TENANT_ID;
    else process.env.DEFAULT_TENANT_ID = originalDefaultTenantId;
  });

  test('mantiene las credenciales locales, informa el bloqueo y reanuda el acceso sin perder el refresh', async ({ page, browser }) => {
    const selectTenant = async targetPage => {
      await targetPage.goto(`${harness.webUrl}/#/login`);
      await expect(targetPage.getByRole('heading', { name: /iniciar sesión/i })).toBeVisible();
      await targetPage.getByRole('button', { name: 'Usar acceso institucional' }).click();
      await targetPage.getByLabel('Institución').fill(tenantId);
      const contextResponse = targetPage.waitForResponse(response =>
        response.request().method() === 'GET' && response.url().includes('/api/v1/auth/access-context?')
      );
      await targetPage.getByRole('button', { name: 'Continuar', exact: true }).click();
      const context = await contextResponse;
      if (context.status() !== 200) throw new Error(`Contexto de acceso rechazado (${context.status()}): ${await context.text()}`);
      await expect(targetPage.getByLabel('Correo institucional')).toBeVisible();
    };

    await selectTenant(page);

    const submit = async () => {
      const responsePromise = page.waitForResponse(response =>
        response.url().includes('/api/v1/auth/local/login') && response.request().method() === 'POST'
      );
      await page.getByLabel('Correo institucional').fill(account.email);
      await page.getByLabel('Contraseña').fill(account.password);
      await page.getByRole('button', { name: /^iniciar sesión$/i }).click();
      return responsePromise;
    };

    const activeLogin = await submit();
    expect(activeLogin.status()).toBe(200);
    const loginBody = await activeLogin.json();
    expect(loginBody.user.tenantId || loginBody.user.tenant_id).toBe(tenantId);
    await expect(page.locator('#app.role-admin')).toBeVisible();
    const onboarding = page.getByRole('button', { name: /explorar por mi cuenta/i });
    if (await onboarding.isVisible().catch(() => false)) await onboarding.click();

    const before = (await harness.pool.query(
      `SELECT id,refresh_token_hash,revoked FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1;`,
      [tenantId, account.id]
    )).rows[0];
    const sessionCount = (await harness.pool.query(
      'SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2;', [tenantId, account.id]
    )).rows[0].n;

    const deniedContext = await browser.newContext();
    const deniedPage = await deniedContext.newPage();
    try {
      // Resolve the login context while the tenant is active; then suspend it
      // before credentials are submitted to validate the server-side gate.
      await selectTenant(deniedPage);
      await deniedPage.getByLabel('Correo institucional').fill(account.email);
      await deniedPage.getByLabel('Contraseña').fill(account.password);
      await harness.pool.query(`UPDATE tenants SET status='SUSPENDED' WHERE id=$1;`, [tenantId]);
      const refreshResponse = await page.context().request.post(`${harness.apiUrl}/api/v1/auth/refresh`, {
        data: { tenantId, refreshToken: loginBody.refreshToken }
      });
      expect(refreshResponse.status()).toBe(401);
      expect((await refreshResponse.json()).code).toBe('TENANT_NOT_ACTIVE');
      const afterRefresh = (await harness.pool.query(
        'SELECT id,refresh_token_hash,revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2;', [tenantId, before.id]
      )).rows[0];
      expect(afterRefresh).toEqual(before);

      const loginResponse = () => deniedPage.waitForResponse(response =>
        response.url().includes('/api/v1/auth/local/login') && response.request().method() === 'POST'
      );
      const deniedResponse = loginResponse();
      await deniedPage.getByRole('button', { name: /^iniciar sesión$/i }).click();
      const deniedLogin = await deniedResponse;
      expect(deniedLogin.status()).toBe(403);
      await expect(deniedPage.getByRole('alert')).toContainText('La institución está suspendida');
      expect((await harness.pool.query(
        'SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2;', [tenantId, account.id]
      )).rows[0].n).toBe(sessionCount);

      await harness.pool.query(`UPDATE tenants SET status='ACTIVE' WHERE id=$1;`, [tenantId]);
      await deniedPage.getByLabel('Correo institucional').fill(account.email);
      await deniedPage.getByLabel('Contraseña').fill(account.password);
      const resumedResponse = loginResponse();
      await deniedPage.getByRole('button', { name: /^iniciar sesión$/i }).click();
      const resumedLogin = await resumedResponse;
      expect(resumedLogin.status()).toBe(200);
      await expect(deniedPage.locator('#app.role-admin')).toBeVisible();
    } finally {
      await deniedContext.close();
    }
  });
});
