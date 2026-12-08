import { test, expect } from '@playwright/test';
import { hash } from '@node-rs/argon2';
import { E2EHarness } from './fixtures/harness.js';
import { config } from '../apps/api/dist/config.js';
import { setDatabaseDownForTesting } from '../apps/api/dist/db/pool.js';
import fs from 'node:fs';
import path from 'node:path';
import { writePublicClientConfig } from '../scripts/demo-local.cjs';

test.describe('U40: Login local y cliente HTTP alineados con API', () => {
  let harness;
  let accounts;
  let originalAuthMode;
  let originalDemoFlag;
  let originalDefaultTenantId;
  let originalAuthAccessEnv;

  test.beforeAll(async () => {
    writePublicClientConfig();
    originalAuthMode = config.AUTH_MODE;
    originalDemoFlag = config.ENABLE_DEMO_ENDPOINTS;
    originalDefaultTenantId = process.env.DEFAULT_TENANT_ID;
    originalAuthAccessEnv = Object.fromEntries(['AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN'].map(key => [key, process.env[key]]));
    config.AUTH_MODE = 'local';
    config.ENABLE_DEMO_ENDPOINTS = 'false';
    process.env.DEFAULT_TENANT_ID = 'inst_andina';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ e2e: 'a'.repeat(64) });
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'e2e';

    harness = new E2EHarness();
    await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN = harness.webUrl;

    const now = Date.now();
    const runId = `e2e_${now}`;
    accounts = {
      admin: { id: `${runId}_admin`, email: `${runId}.admin@andina.test`, name: 'Admin E2E', password: `andina-${runId}-admin-password` },
      docente: { id: `${runId}_teacher`, email: `${runId}.teacher@andina.test`, name: 'Docente E2E', password: `andina-${runId}-teacher-password` },
      estudiante: { id: `${runId}_student`, email: `${runId}.student@andina.test`, name: 'Estudiante E2E', password: `andina-${runId}-student-password` }
    };

    for (const [role, account] of Object.entries(accounts)) {
      await harness.pool.query(`
        INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
        VALUES ($1, 'inst_andina', $2, $3, $4, 'local', 'ACTIVE', $5);
      `, [account.id, account.email, account.name, role, now]);
      await harness.pool.query(`
        INSERT INTO auth_identities (id, tenant_id, user_id, provider_type, provider_user_id, password_hash, created_at, updated_at)
        VALUES ($1, 'inst_andina', $2, 'LOCAL', $3, $4, $5, $5);
      `, [`${runId}_identity_${role}`, account.id, account.email, await hash(account.password), now]);
    }
  });

  test.afterAll(async () => {
    setDatabaseDownForTesting(false);
    if (harness) await harness.stop();
    if (originalAuthMode !== undefined) config.AUTH_MODE = originalAuthMode;
    if (originalDemoFlag !== undefined) config.ENABLE_DEMO_ENDPOINTS = originalDemoFlag;
    if (originalDefaultTenantId === undefined) delete process.env.DEFAULT_TENANT_ID;
    else process.env.DEFAULT_TENANT_ID = originalDefaultTenantId;
    for (const [key, value] of Object.entries(originalAuthAccessEnv || {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    if (testInfo.title.startsWith('PA08-T03:')) return;
    await page.route('**/api/v1/auth/access-context?tenant=inst_andina', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ tenantId: 'inst_andina', name: 'Institución fixture', branding: {}, methods: ['LOCAL'], csrfToken: 'A'.repeat(43) })
    }));
  });

  async function dismissOnboarding(page) {
    if (!await page.locator('#app').isVisible().catch(() => false)) return;
    const explore = page.getByRole('button', { name: /explorar por mi cuenta/i });
    await explore.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
    if (await explore.isVisible()) await explore.click();
  }

  async function openInstitutionAccess(page) {
    const emailField = page.getByLabel('Correo institucional');
    if (await emailField.isVisible().catch(() => false)) return;
    const manualAccess = page.getByRole('button', { name: 'Usar acceso institucional' });
    await expect(manualAccess).toBeVisible();
    await manualAccess.click();
    await page.getByLabel('Institución').fill('inst_andina');
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  }

  async function loginAs(page, role, password = accounts[role].password) {
    const account = accounts[role];
    await openInstitutionAccess(page);
    const emailField = page.getByLabel('Correo institucional');
    await expect(emailField).toBeVisible();
    await emailField.fill(account.email);
    await page.getByLabel('Contraseña').fill(password);
    const response = page.waitForResponse(candidate =>
      candidate.url().includes('/api/v1/auth/local/login') && candidate.request().method() === 'POST'
    );
    await page.getByRole('button', { name: /^iniciar sesión$/i }).click();
    return response;
  }

  test.afterEach(async ({ page }) => {
    await dismissOnboarding(page);
    const logout = page.locator('#side').getByRole('button', { name: /^(salir|sign out)$/i });
    if (await logout.isVisible().catch(() => false)) {
      await logout.click();
      await expect(page.getByRole('heading', { name: /iniciar sesión/i })).toBeVisible();
    }
  });

  test('AC0: error de API y credenciales inválidas no crean sesión; login real restaura identidad exacta', async ({ page }) => {
    await page.goto(harness.webUrl + '/#/login');
    await expect(page.locator('#root')).toBeVisible();
    await expect(page.getByRole('heading', { name: /iniciar sesión/i })).toBeVisible();

    await page.route('**/api/v1/auth/local/login', route => route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ status: 401, code: 'INVALID_CREDENTIALS', detail: 'Acceso de prueba rechazado.' })
    }));
    await loginAs(page, 'docente');
    await expect(page.getByRole('alert')).toContainText('Acceso de prueba rechazado.');
    await expect(page.locator('#app')).toHaveCount(0);
    await page.unroute('**/api/v1/auth/local/login');

    await loginAs(page, 'docente', 'contraseña-e2e-incorrecta');
    await expect(page.getByRole('alert')).toContainText('Credenciales inválidas');
    await expect(page.locator('#app')).toHaveCount(0);

    await loginAs(page, 'docente');
    await expect(page.locator('#app.role-docente')).toBeVisible();
    const meResponse = await page.context().request.get(`${harness.apiUrl}/api/v1/auth/me`);
    expect(meResponse.ok(), 'La cookie emitida por el login local debe autenticar /me').toBe(true);
    const signedIn = await meResponse.json();
    expect(signedIn.role).toBe('docente');
    expect(signedIn.tenantId).toBe('inst_andina');
    expect(signedIn.id).toBe(accounts.docente.id);

    await page.reload();
    await expect(page.locator('#app.role-docente')).toBeVisible();
    const restored = await page.context().request.get(`${harness.apiUrl}/api/v1/auth/me`);
    expect((await restored.json()).id).toBe(signedIn.id);
  });

  test('AC1: los tres perfiles autentican con Argon2 y logout por teclado revoca el acceso', async ({ page }) => {
    for (const role of ['admin', 'docente', 'estudiante']) {
      await page.goto(harness.webUrl + '/#/login');
      const loginResponse = await loginAs(page, role);
      await expect(page.locator(`#app.role-${role}`)).toBeVisible();
      expect(loginResponse.ok()).toBe(true);
      const token = (await loginResponse.json()).token;
      expect(token).toBeTruthy();

      const signedInResponse = await page.context().request.get(`${harness.apiUrl}/api/v1/auth/me`);
      expect(signedInResponse.ok()).toBe(true);
      const signedIn = await signedInResponse.json();
      expect(signedIn.role).toBe(role);
      expect(signedIn.id).toBe(accounts[role].id);
      expect(signedIn.tenantId).toBe('inst_andina');

      if (role === 'admin') {
        await expect(page.getByRole('heading', { name: 'Panel de la institución' })).toBeVisible();
        await expect(page.getByText('Error de render')).toHaveCount(0);
        await expect(page.getByText('Sin período vigente')).toBeVisible();
        await expect(page.getByText('Idiomas español e inglés habilitados')).toBeVisible();
      }

      await dismissOnboarding(page);
      const logout = page.locator('#side').getByRole('button', { name: /^(salir|sign out)$/i });
      await logout.focus();
      await expect(logout).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: /iniciar sesión/i })).toBeVisible();
      const rejected = await page.context().request.get(`${harness.apiUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(rejected.status()).toBe(401);
      await page.reload();
      await expect(page.getByRole('heading', { name: /iniciar sesión/i })).toBeVisible();
      await expect(page.locator('#app')).toHaveCount(0);
    }
  });

  test('POC-FE-02: ayuda única, tour y guía corresponden al rol autenticado', async ({ page }, testInfo) => {
    const evidenceDir = testInfo.outputPath('screenshots');
    fs.mkdirSync(evidenceDir, { recursive: true });
    for (const role of ['admin', 'docente', 'estudiante']) {
      await page.goto(harness.webUrl + '/#/login');
      await loginAs(page, role);
      await expect(page.locator(`#app.role-${role}`)).toBeVisible();
      await dismissOnboarding(page);

      let helpMenu = page.locator('#top details.product-help-menu');
      await expect(helpMenu).toBeVisible();
      await helpMenu.locator('summary').click();
      await page.screenshot({ path: path.join(evidenceDir, `help-menu-${role}.png`), fullPage: true });
      await expect(helpMenu.getByRole('button', { name: 'Tour guiado' })).toBeVisible();
      const contextualHelp = helpMenu.locator('[data-act="toggleHelpMode"]');
      const wasEnabled = (await contextualHelp.getAttribute('aria-pressed')) === 'true';
      await expect(contextualHelp).toContainText(/Ayuda contextual: (activada|desactivada)/);
      await expect(helpMenu.locator(`[data-go="${role}/guide"]`)).toBeVisible();
      for (const otherRole of ['admin', 'docente', 'estudiante'].filter(candidate => candidate !== role)) {
        await expect(helpMenu.locator(`[data-go="${otherRole}/guide"]`)).toHaveCount(0);
      }

      await contextualHelp.click();
      if (wasEnabled) await expect(page.locator('body')).not.toHaveClass(/help-mode/);
      else await expect(page.locator('body')).toHaveClass(/help-mode/);
      if (!wasEnabled) {
        helpMenu = page.locator('#top details.product-help-menu');
        await helpMenu.locator('summary').click();
        await helpMenu.locator('[data-act="toggleHelpMode"]').click();
        await expect(page.locator('body')).not.toHaveClass(/help-mode/);
      }

      helpMenu = page.locator('#top details.product-help-menu');
      await helpMenu.locator('summary').click();
      await helpMenu.locator(`[data-go="${role}/guide"]`).click();
      await expect(page).toHaveURL(new RegExp(`#/${role}/guide`));
      await expect(page.getByRole('heading', { name: new RegExp(`Guía de`) })).toBeVisible();
      await expect(page.locator('#view')).not.toContainText(/Escenario sugerido para la demostración|Programación I|Fracciones I|Laura/);
      await page.screenshot({ path: path.join(evidenceDir, `role-guide-${role}.png`), fullPage: true });
      const guideRoutes = await page.locator('#view [data-go]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-go')));
      expect(guideRoutes.every(route => route?.startsWith(`${role}/`))).toBe(true);

      helpMenu = page.locator('#top details.product-help-menu');
      await helpMenu.locator('summary').click();
      await helpMenu.getByRole('button', { name: 'Tour guiado' }).click();
      await expect(page.getByRole('button', { name: /iniciar recorrido interactivo/i })).toBeVisible();
      await page.getByRole('button', { name: /explorar por mi cuenta/i }).click();

      await page.locator('#side').getByRole('button', { name: /^(salir|sign out)$/i }).click();
      await expect(page.getByRole('heading', { name: /iniciar sesión/i })).toBeVisible();
      await page.reload();
      await openInstitutionAccess(page);
      await expect(page.getByLabel('Correo institucional')).toBeVisible();
    }
  });

  test('POC-FE-03: el acceso POC requiere credenciales y no expone inicio de sesión demo', async ({ page }, testInfo) => {
    const evidenceDir = testInfo.outputPath('screenshots');
    fs.mkdirSync(evidenceDir, { recursive: true });
    const demoLoginRequests = [];
    page.on('request', request => {
      if (request.url().includes('/api/v1/auth/demo-login')) demoLoginRequests.push(request.url());
    });
    await page.goto(harness.webUrl + '/#/login');
    await openInstitutionAccess(page);
    await expect(page.getByLabel('Correo institucional')).toBeVisible();
    await expect(page.getByLabel('Contraseña')).toBeVisible();
    await expect(page.getByText(/elige con qué perfil deseas entrar a la demostración/i)).toHaveCount(0);
    await expect(page.locator('input[name="lr"], [data-act="loginDemo"], [data-act="loginRoleCard"], [data-chg="loginRole"]')).toHaveCount(0);
    await page.screenshot({ path: path.join(evidenceDir, 'login-local.png'), fullPage: true });

    const publicAuth = await page.evaluate(async () => ({
      authMode: (await App.api.loadConfig())?.authMode,
      loginDemoAction: typeof App.acts.loginDemo,
      loginRoleAction: typeof App.acts.loginRole
    }));
    expect(publicAuth.authMode).toBe('local');
    expect(publicAuth.loginDemoAction).toBe('undefined');
    expect(publicAuth.loginRoleAction).toBe('undefined');

    const loginResponse = await loginAs(page, 'docente');
    expect(loginResponse.ok()).toBe(true);
    await expect(page.locator('#app.role-docente')).toBeVisible();
    expect(demoLoginRequests).toEqual([]);
    await page.screenshot({ path: path.join(evidenceDir, 'docente-autenticado.png'), fullPage: true });
  });

  test('POC-FE-04: el acceso a notificaciones sigue disponible en el encabezado del producto', async ({ page }, testInfo) => {
    const evidenceDir = testInfo.outputPath('screenshots');
    fs.mkdirSync(evidenceDir, { recursive: true });
    await page.route('**/api/v1/notifications', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, notifications: [{
        id: 'notif_poc_fe04', type: 'info', title: 'Aviso del curso', body: 'Tienes una actualización pendiente.',
        createdAt: Date.now(), read: false
      }] })
    }));

    await page.goto(harness.webUrl + '/#/login');
    const loginResponse = await loginAs(page, 'docente');
    expect(loginResponse.ok()).toBe(true);
    await expect(page.locator('#app.role-docente')).toBeVisible();
    await dismissOnboarding(page);
    await page.getByRole('button', { name: 'Notificaciones' }).click();
    await expect(page.getByRole('heading', { name: 'Centro de notificaciones' })).toBeVisible();
    await expect(page.locator('[data-notification-id="notif_poc_fe04"]')).toContainText('Aviso del curso');
    await expect(page.locator('[data-notification-id="notif_poc_fe04"]')).toHaveAttribute('data-read', 'false');
    await page.screenshot({ path: path.join(evidenceDir, 'notificaciones-docente.png'), fullPage: true });
  });

  test('AC2: base de datos caída no autentica y el formulario permanece recuperable', async ({ page }) => {
    await page.goto(harness.webUrl + '/#/login');
    setDatabaseDownForTesting(true);
    try {
      await loginAs(page, 'estudiante');
      await expect(page.getByRole('alert')).toContainText('No fue posible validar las credenciales');
      await expect(page.locator('#app')).toHaveCount(0);
      const response = await page.context().request.post(`${harness.apiUrl}/api/v1/auth/local/login`, {
        data: { email: accounts.estudiante.email, password: accounts.estudiante.password, tenantId: 'inst_andina' }
      });
      expect(response.status()).toBe(503);
      expect(response.headers()['set-cookie']).toBeUndefined();
      expect((await response.json()).token).toBeUndefined();
    } finally {
      setDatabaseDownForTesting(false);
    }
  });

  test('AC3: cliente HTTP usa /api/v1 y no guarda tokens en localStorage', async ({ page }) => {
    await page.goto(harness.webUrl + '/#/login');
    await page.waitForFunction(() => window.App && typeof window.App.api === 'function' || (window.App && window.App.api));
    await openInstitutionAccess(page);
    await expect(page.getByRole('button', { name: /^iniciar sesión$/i })).toBeEnabled();

    const checkApi = await page.evaluate(async () => {
      const hasPatch = typeof window.App.api.patch === 'function';
      const hasGet = typeof window.App.api.get === 'function';
      const hasPost = typeof window.App.api.post === 'function';
      const hasPut = typeof window.App.api.put === 'function';
      const hasDelete = typeof window.App.api.delete === 'function' && typeof window.App.api.del === 'function';
      const cfg = await window.App.api.loadConfig();
      const localKeys = Object.keys(localStorage);
      const suspiciousKeys = localKeys.filter(k => /token|secret|jwt|auth_token|session_id/i.test(k));
      const suspiciousValues = localKeys.map(k => localStorage.getItem(k)).filter(v => /bearer|eyJ[a-zA-Z0-9_-]+/i.test(v));
      return { hasPatch, hasGet, hasPost, hasPut, hasDelete, authMode: cfg?.authMode, tenantId: cfg?.tenantId, suspiciousKeys, suspiciousValues };
    });

    expect(checkApi.hasPatch).toBe(true);
    expect(checkApi.hasGet).toBe(true);
    expect(checkApi.hasPost).toBe(true);
    expect(checkApi.hasPut).toBe(true);
    expect(checkApi.hasDelete).toBe(true);
    expect(checkApi.authMode).toBe('local');
    expect(checkApi.tenantId).toBe('inst_andina');
    expect(checkApi.suspiciousKeys).toHaveLength(0);
    expect(checkApi.suspiciousValues).toHaveLength(0);
  });

  test('PA08-T03: métodos del tenant gobiernan LOCAL/OIDC y OIDC usa la ruta fixture sin IdP externo',async({page})=>{
    const csrf='A'.repeat(43);let oidcStarts=0,demoRequests=0;
    page.on('request',request=>{if(request.url().includes('/api/v1/auth/demo-login'))demoRequests++});
    await page.route('**/api/v1/auth/access-context?tenant=inst_andina',route=>route.fulfill({status:200,contentType:'application/json',headers:{'set-cookie':`poc-csrf=${csrf}; Path=/; SameSite=Strict`},body:JSON.stringify({tenantId:'inst_andina',name:'Institución OIDC fixture',branding:{color:'#315eea',tagline:'Acceso institucional fixture'},methods:['OIDC'],csrfToken:csrf})}));
    await page.route('**/api/v1/auth/oidc/start?tenant=inst_andina',route=>{oidcStarts++;return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({authUrl:harness.webUrl+'/oidc-fixture'})})});
    await page.route('**/oidc-fixture',route=>route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><title>OIDC fixture</title><p>Proveedor de identidad local de prueba</p>'}));
    await page.goto(harness.webUrl+'/#/login');
    await openInstitutionAccess(page);
    await expect(page.getByRole('button',{name:'Continuar con identidad institucional'})).toBeVisible();
    await expect(page.getByLabel('Contraseña')).toHaveCount(0);
    await expect(page.getByRole('link',{name:'Administración de plataforma'})).toBeVisible();
    await page.getByRole('button',{name:'Continuar con identidad institucional'}).click();
    await page.waitForURL('**/oidc-fixture');
    expect(oidcStarts).toBe(1);expect(demoRequests).toBe(0);
    await expect(page.getByText('Proveedor de identidad local de prueba')).toBeVisible();
  });
});
