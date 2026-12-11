import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import pg from 'pg';
import { withPlatformRuntimeRole } from '../apps/api/test/helpers/platform-role.js';
import { loadPlatformConfig } from '../apps/api/dist/config/platform-config.js';
import { createPlatformApp } from '../apps/api/dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';
import { handleLocalLogin } from '../apps/api/dist/security/oidc.js';
import { OutboxWorker } from '../apps/api/dist/jobs/outbox-worker.js';
import { registerBossWorkers, registerHandler } from '../apps/api/dist/jobs/handlers.js';
import { E2EHarness } from './fixtures/harness.js';
import { withTenant } from '../apps/api/dist/db/tenant-context.js';

test.describe('AP-04 consola global y AP-05-04 pausa/reanudación de trabajos', () => {
  let fixtureDone;
  let fixturePromise;
  let server;
  let baseUrl;
  let platformAccount;
  let platformSchemaName;
  let workerPool;
  let pauseFixture;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    platformSchemaName = process.env.E2E_PLATFORM_SCHEMA;
    if (!platformSchemaName) throw new Error('E2E_PLATFORM_SCHEMA no fue creado por el setup desechable.');
    let signalReady;
    const ready = new Promise(resolve => { signalReady = resolve; });
    fixturePromise = withPlatformRuntimeRole(process.env.TEST_DATABASE_URL, platformSchemaName, async ({ pool, connectionString }) => {
      const probe = net.createServer();
      const port = await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => { const value = probe.address().port; probe.close(error => error ? reject(error) : resolve(value)); });
      });
      baseUrl = `http://127.0.0.1:${port}`;
      platformAccount = { username: 'e2e_platform_admin', password: 'E2E-local-password-safe-2026!' };
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        APP_KEK: 'AP09-05-E2E-shared-credential-key-2026', PLATFORM_PORT: String(port), PLATFORM_ALLOWED_ORIGINS: baseUrl, PLATFORM_COOKIE_SECURE: 'false' });
      await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'create', ...platformAccount });
      await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'reset-password', ...platformAccount });
      const app = createPlatformApp(pool, config);
      app.get('/platform-admin.html', (_req, res) => {
        const html = fs.readFileSync(path.resolve('dist/platform-admin.html'), 'utf8').replace('data-platform-api-base=""', `data-platform-api-base="${baseUrl}"`);
        res.type('html').send(html);
      });
      app.use(express.static(path.resolve('dist'), { fallthrough: true, index: false, etag: false, maxAge: 0 }));
      server = await new Promise((resolve, reject) => {
        const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
        listener.once('error', reject);
      });
      signalReady();
      await new Promise(resolve => { fixtureDone = resolve; });
    });
    await ready;
  });

  test.afterAll(async () => {
    if (workerPool) await workerPool.end();
    server?.closeAllConnections?.();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    fixtureDone?.();
    await fixturePromise;
  });

  test('login → crear → configurar/recargar → auditoría → enlace → activar → login tenant', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/platform-admin.html`);
    await expect(page.getByRole('heading', { name: 'Administración de plataforma' })).toBeVisible();
    const usernameField = page.getByLabel('Usuario', { exact: true });
    const passwordField = page.getByLabel('Contraseña', { exact: true });
    await usernameField.focus();
    await page.keyboard.press('Tab');
    await expect(passwordField).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Iniciar sesión' })).toBeFocused();
    await usernameField.fill(platformAccount.username);
    await passwordField.fill('incorrect-password');
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('alert')).toContainText('Usuario o contraseña incorrectos');
    await expect(usernameField).toHaveValue(platformAccount.username);
    await expect(passwordField).toHaveValue('');
    await passwordField.fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();
    await expect(page.getByText('Administrador de plataforma · acceso global')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 390, height: 844 });

    const slug = `ap04-${crypto.randomBytes(4).toString('hex')}`;
    await page.getByRole('button', { name: 'Crear institución' }).click();
    await page.getByLabel('Nombre institucional').fill('Institución de Consola AP04');
    await page.getByLabel('Identificador URL (slug)').fill(slug);
    await page.getByLabel('Usuario del primer administrador').fill('admin.ap04');
    await page.getByLabel('Nombre del primer administrador').fill('Administradora de Prueba');
    await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
    await expect(page.getByText(`admin.ap04@${slug}.invalid`, { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Institución de Consola AP04' })).toBeVisible();

    await page.getByLabel('Nombre institucional', { exact: true }).fill('Institución AP04 Persistida');
    await page.getByLabel('Dominio (opcional)').fill('');
    await page.getByRole('button', { name: 'Guardar configuración' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Configuración guardada' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/platform-admin\\.html#/institutions/.+/general$`));
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Institución AP04 Persistida' })).toBeVisible();

    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    const aiForm = page.locator('#tenant-ai-config');
    await expect(aiForm).toBeVisible();
    await aiForm.locator('[name="model_openai"]').fill('ap09-e2e-model');
    await aiForm.locator('[name="secret_openai"]').fill('ap09-e2e-secret-not-for-response');
    await aiForm.locator('[name="activeProvider"]').selectOption('openai');
    await aiForm.getByRole('button', { name: 'Guardar configuración de IA' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'guardada y leída nuevamente' })).toBeVisible();
    await expect(aiForm.locator('[name="secret_openai"]')).toHaveValue('');
    await expect(aiForm.locator('[name="model_openai"]')).toHaveValue('ap09-e2e-model');
    await expect(page).toHaveURL(new RegExp(`/platform-admin\\.html#/institutions/.+/ai$`));
    await page.reload();
    const aiFormReloaded = page.locator('#tenant-ai-config');
    await expect(aiFormReloaded).toBeVisible();
    await expect(aiFormReloaded.locator('[name="model_openai"]')).toHaveValue('ap09-e2e-model');
    await expect(aiFormReloaded).toContainText('credencial configurada');
    expect(await page.locator('#platform-app').innerText()).not.toContain('ap09-e2e-secret-not-for-response');

    const probeCalls = [];
    const probeOperationId = `paip_e2e_${crypto.randomBytes(5).toString('hex')}`;
    const probeRoute = /\/api\/v1\/platform\/tenants\/[^/]+\/ai-config\/tests?\/?[^?]*$/;
    await page.route(probeRoute, async route => {
      const request = route.request();
      probeCalls.push({ method: request.method(), url: request.url() });
      const receipt = request.method() === 'POST'
        ? { operationId:probeOperationId,tenantId:'fixture',configVersion:1,status:'PENDING',provider:'openai',model:'ap09-e2e-model',
            resultCode:'PROBE_QUEUED',message:'Prueba solicitada; esperando al worker.',createdAt:Date.now() }
        : { operationId:probeOperationId,tenantId:'fixture',configVersion:1,status:'COMPLETED',provider:'openai',model:'ap09-e2e-model',
            resultCode:'PROVIDER_RESPONDED',message:'El adaptador de prueba respondió; no se contactó un proveedor externo.',
            consumption:{inputTokens:19,outputTokens:4,costUsd:0.0001},simulated:true,createdAt:Date.now(),completedAt:Date.now() };
      await route.fulfill({ status:request.method()==='POST'?202:200,contentType:'application/json',headers:{'cache-control':'no-store'},body:JSON.stringify(receipt) });
    });
    await page.getByRole('button',{name:'Probar proveedor guardado'}).click();
    await expect(page.getByText('Prueba completada')).toBeVisible();
    await expect(page.locator('#platform-app .notice.success').filter({hasText:'Prueba completada'})).toContainText('El adaptador de prueba respondió');
    await expect(page.getByText('19 tokens de entrada')).toBeVisible();
    expect(probeCalls.map(call=>call.method)).toEqual(['POST','GET']);
    expect(await page.locator('#platform-app').innerText()).not.toContain('ap09-e2e-secret-not-for-response');
    await page.unroute(probeRoute);

    await page.getByRole('tab', { name: 'Autenticación' }).click();
    await page.getByRole('button', { name: 'Añadir proveedor OIDC' }).click();
    const authForm = page.locator('#tenant-auth-provider');
    await authForm.locator('[name="name"]').fill('IdP AP09 E2E');
    await authForm.locator('[name="clientId"]').fill('ap09-e2e-client');
    await authForm.locator('[name="issuer"]').fill('https://idp.example.test/issuer');
    await authForm.locator('[name="clientSecret"]').fill('ap09-e2e-oidc-secret');
    await authForm.getByRole('button', { name: 'Guardar proveedor' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Proveedor OIDC guardado' })).toBeVisible();
    await expect(page.locator('#tenant-auth-provider')).toHaveCount(0);
    expect(await page.locator('#platform-app').innerText()).not.toContain('ap09-e2e-oidc-secret');
    await page.reload();
    await expect(page.locator('#tenant-auth-policy')).toBeVisible();
    await expect(page.locator('.tenant-row').filter({ hasText: 'IdP AP09 E2E' })).toBeVisible();
    await expect(page.locator('#platform-app')).toContainText('Modo actual: LOCAL');
    await expect(page.locator('#tenant-auth-policy [name="providerId"] option')).toHaveCount(2);

    await page.getByRole('link', { name: 'Actividad y auditoría' }).click();
    await expect(page.getByText('TENANT_PROVISION_INITIAL_ADMIN')).toBeVisible();
    await expect(page.getByText('TENANT_CONFIGURATION_UPDATED')).toBeVisible();
    await page.getByRole('link', { name: 'Instituciones', exact: true }).click();
    await page.locator('.tenant-row').filter({ hasText: slug }).getByRole('button', { name: 'Ver institución' }).click();

    await page.getByRole('button', { name: 'Emitir enlace' }).click();
    await page.getByLabel('Confirma la contraseña global').fill(platformAccount.password);
    await page.getByRole('button', { name: 'Confirmar y emitir' }).click();
    const activationUrl = await page.locator('#activation-url').textContent();
    expect(activationUrl).toContain('/platform-admin.html#/platform/activate?token=');

    await page.goto(activationUrl);
    await expect(page.getByRole('heading', { name: 'Define la contraseña institucional' })).toBeVisible();
    const adminPassword = 'AP04-Institution-password-2026!';
    await page.getByLabel('Nueva contraseña').fill(adminPassword);
    await page.getByLabel('Confirma la contraseña').fill(adminPassword);
    await page.getByRole('button', { name: 'Activar acceso' }).click();
    await expect(page.getByRole('heading', { name: 'Institución AP04 Persistida' })).toBeVisible();
    await expect(page.getByText(`admin.ap04@${slug}.invalid`, { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Ir al inicio de sesión de la institución' })).toHaveAttribute('href', new RegExp(`tenantId=tenant_`));

    const appSchema = platformSchemaName.slice(0, -'_platform_control'.length);
    const verifyPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${appSchema},public`, max: 1 });
    workerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${appSchema},public`, max: 10 });
    let tenantId;
    try {
      tenantId = await page.locator('a[href*="tenantId="]').getAttribute('href').then(href => new URLSearchParams(href.split('?')[1]).get('tenantId'));
      const result = await handleLocalLogin(verifyPool, { tenantId,
        email: `admin.ap04@${slug}.invalid`, password: adminPassword });
      expect(result.user.status).toBe('ACTIVE');
      expect(result.user.tenant_id).toBeTruthy();
    } finally { await verifyPool.end(); }

    // Seed one already-dispatched A job and one pending job; the UI-driven
    // suspension below must hold A without retries while B remains runnable.
    const tenantB = `ap05_b_${crypto.randomBytes(5).toString('hex')}`;
    const eventType = `ap05_pause_${crypto.randomBytes(4).toString('hex')}`;
    const eventA = `evt_a_${crypto.randomBytes(5).toString('hex')}`;
    const eventAWhilePaused = `evt_a_paused_${crypto.randomBytes(5).toString('hex')}`;
    const eventB = `evt_b_${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    await workerPool.query(
      `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
       VALUES($1,$1,'Tenant B AP05','','ACTIVE','{}','{}',$2,$2);`, [tenantB, now]
    );
    for (const [id, idTenant] of [[eventA, tenantId], [eventB, tenantB]]) {
      await workerPool.query(
        `INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
         VALUES($1,$2,$3,$4,'PENDING',$5);`, [id, idTenant, eventType, { marker: id }, now]
      );
    }
    const queued = [];
    const callbacks = new Map();
    const boss = {
      async createQueue(name) {},
      async work(name, options, callback) { callbacks.set(name, { callback, options }); },
      async send(queue, data, options) { queued.push({ queue, data, options }); return options.id; },
      async cancel() {}
    };
    const queuePrefix = 'ap05_e2e_';
    const outboxA = new OutboxWorker(workerPool, boss, { tenantId, eventTypes: [eventType], queuePrefix });
    const outboxB = new OutboxWorker(workerPool, boss, { tenantId: tenantB, eventTypes: [eventType], queuePrefix });
    expect(await outboxA.processBatch()).toBe(1);
    expect(queued.some(job => job.data.eventId === eventA)).toBe(true);
    expect(queued.find(job => job.data.eventId === eventA).options.group).toEqual({ id: tenantId });
    pauseFixture = { tenantId, tenantB, eventType, eventA, eventAWhilePaused, eventB, outboxA, outboxB, queued, callbacks, boss };

    const started = [];
    registerHandler(eventType, async data => { started.push(data.tenantId); return { success: true, tenantId: data.tenantId }; });
    await registerBossWorkers(boss, {
      eventTypes: [eventType], queuePrefix, pool: workerPool, availabilityPollIntervalMs: 30, localConcurrency: 2
    });
    expect(callbacks.get(`${queuePrefix}${eventType}`).options).toEqual({
      batchSize: 1, localConcurrency: 2, groupConcurrency: 1
    });

    await page.goto(`${baseUrl}/platform-admin.html`);
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();
    await page.locator('.tenant-row').filter({ hasText: slug }).getByRole('button', { name: 'Ver institución' }).click();
    await page.getByLabel('Acción').selectOption('SUSPENDED');
    await page.getByLabel('Motivo del cambio').fill('Motivo conservado durante conflicto de versión');
    await page.locator('#tenant-status input[name="expectedVersion"]').evaluate(element => { element.value = '1'; });
    await page.getByRole('button', { name: 'Actualizar estado' }).click();
    await expect(page.locator('.notice.warning')).toContainText('cambió en otra sesión');
    await expect(page.getByLabel('Acción')).toHaveValue('SUSPENDED');
    await expect(page.getByLabel('Motivo del cambio')).toHaveValue('Motivo conservado durante conflicto de versión');
    await page.reload();
    await expect(page.getByTestId('tenant-context')).toContainText(slug);
    await expect(page.getByLabel('Acción')).toHaveValue('SUSPENDED');
    await page.getByLabel('Acción').selectOption('SUSPENDED');
    await page.getByLabel('Motivo del cambio').fill('Prueba de suspensión E2E');
    await page.getByRole('button', { name: 'Actualizar estado' }).click();
    await expect(page.getByText('SUSPENDED', { exact: true })).toBeVisible();

    await workerPool.query(
      `INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
       VALUES($1,$2,$3,$4,'PENDING',$5);`,
      [pauseFixture.eventAWhilePaused, pauseFixture.tenantId, pauseFixture.eventType, { marker: pauseFixture.eventAWhilePaused }, Date.now()]
    );
    expect(await pauseFixture.outboxA.processBatch()).toBe(0);
    const held = (await workerPool.query(
      'SELECT status,retry_count FROM outbox_events WHERE tenant_id=$1 AND id=$2;',
      [pauseFixture.tenantId, pauseFixture.eventAWhilePaused]
    )).rows[0];
    expect(held).toEqual({ status: 'PENDING', retry_count: 0 });
    expect(await pauseFixture.outboxB.processBatch()).toBe(1);

    const callback = pauseFixture.callbacks.get(`ap05_e2e_${pauseFixture.eventType}`).callback;
    const waitA = callback([{ id: 'job-held-a', data: { tenantId: pauseFixture.tenantId, eventId: pauseFixture.eventA } }]);
    await page.waitForTimeout(120);
    expect(started).toEqual([]);
    const resultB = await callback([{ id: 'job-active-b', data: { tenantId: pauseFixture.tenantB, eventId: pauseFixture.eventB } }]);
    expect(resultB.success).toBe(true);
    expect(started).toEqual([pauseFixture.tenantB]);

    await page.getByLabel('Acción').selectOption('ACTIVE');
    await page.getByLabel('Motivo del cambio').fill('Prueba de reactivación E2E');
    await page.getByRole('button', { name: 'Actualizar estado' }).click();
    await expect(page.getByText('ACTIVE', { exact: true })).toBeVisible();
    expect((await waitA).success).toBe(true);
    expect(started).toEqual([pauseFixture.tenantB, pauseFixture.tenantId]);
    expect(await pauseFixture.outboxA.processBatch()).toBe(1);
    expect(pauseFixture.queued.filter(job => job.data.eventId === pauseFixture.eventAWhilePaused)).toHaveLength(1);
    await page.getByLabel('Acción').selectOption('ARCHIVED');
    await page.getByLabel('Motivo del cambio').fill('Prueba de archivo lógico E2E');
    await page.getByRole('button', { name: 'Actualizar estado' }).click();
    await expect(page.getByText('ARCHIVED', { exact: true })).toBeVisible();
    await page.getByLabel('Acción').selectOption('RESTORE');
    await page.getByLabel('Motivo del cambio').fill('Prueba de restauración E2E');
    await page.getByRole('button', { name: 'Actualizar estado' }).click();
    await expect(page.getByText('ACTIVE', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Actividad y auditoría' }).click();
    await expect(page.getByText('TENANT_SUSPENDED')).toBeVisible();
    await expect(page.getByText('TENANT_REACTIVATED')).toBeVisible();
    await expect(page.getByText('TENANT_ARCHIVED')).toBeVisible();
    await expect(page.getByText('TENANT_RESTORED')).toBeVisible();
    await expect(page.getByText('Motivo: Prueba de suspensión E2E')).toBeVisible();
  });

  test('AP-11-01: rutas enlazables, búsqueda, cancelación y regreso conservan el contexto', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    const catalogRequests = [];
    let pagingFixture = false;
    await page.route('**/api/v1/platform/tenants?*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET' || url.pathname !== '/api/v1/platform/tenants') return route.continue();
      const offset = Number(url.searchParams.get('offset') || 0);
      catalogRequests.push({ limit: url.searchParams.get('limit'), offset });
      const all = pagingFixture
        ? Array.from({ length: 21 }, (_, index) => ({ id: `fixture-tenant-${index + 1}`, name: `Institución de página ${index + 1}`, slug: `pagina-${index + 1}`, status: 'ACTIVE', initialAdmin: { login: `admin${index + 1}` } }))
        : [{ id: 'fixture-tenant-reference', name: 'Instituto Aurora', slug: 'instituto-aurora', status: 'ACTIVE', initialAdmin: { login: 'admin.aurora' } }];
      await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify({ tenants: all.slice(offset, offset + Number(url.searchParams.get('limit') || 21)) }) });
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();
    await expect(page.locator('.tenant-row')).toContainText('Instituto Aurora');
    const screenshotDir = test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-01');
    fs.mkdirSync(screenshotDir, { recursive: true });
    await page.screenshot({ path: path.join(screenshotDir, 'catalogo-escritorio.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: path.join(screenshotDir, 'catalogo-movil.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });

    pagingFixture = true;
    await page.getByRole('button', { name: 'Actualizar' }).click();
    await expect(page.locator('.tenant-row')).toHaveCount(20);
    await expect(page.getByText('Institución de página 20')).toBeVisible();
    await expect(page.getByText('Institución de página 21')).toHaveCount(0);
    await page.getByRole('button', { name: 'Siguiente' }).click();
    await expect(page.locator('.tenant-row')).toHaveCount(1);
    await expect(page.getByText('Institución de página 21')).toBeVisible();
    await expect(page).toHaveURL(/\/platform-admin\.html#\/institutions\?offset=20$/);
    await page.getByRole('button', { name: 'Anterior' }).click();
    await expect(page.locator('.tenant-row')).toHaveCount(20);
    expect(catalogRequests.slice(-3).map(request => request.offset)).toEqual([0, 20, 0]);
    await page.unroute('**/api/v1/platform/tenants?*');
    await page.getByRole('button', { name: 'Actualizar' }).click();
    await expect(page.getByText('Institución de página 21')).toHaveCount(0);

    await page.getByRole('button', { name: 'Crear institución' }).click();
    await expect(page.getByRole('heading', { name: 'Crear institución y su primer administrador' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancelar' }).click();
    await expect(page.getByRole('heading', { name: 'Crear institución y su primer administrador' })).toHaveCount(0);

    const slug = `ap11-route-${crypto.randomBytes(4).toString('hex')}`;
    await page.getByRole('button', { name: 'Crear institución' }).click();
    await page.getByLabel('Nombre institucional').fill('Institución AP11 Ruta');
    await page.getByLabel('Identificador URL (slug)').fill(slug);
    await page.getByLabel('Usuario del primer administrador').fill(`admin.${slug}`);
    await page.getByLabel('Nombre del primer administrador').fill('Admin AP11 Ruta');
    await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
    await expect(page.getByTestId('tenant-context')).toContainText('Institución AP11 Ruta');
    const tenantIdText = await page.locator('[data-testid="tenant-context"] .tenant-context-meta .code').nth(1).textContent();
    const tenantId = tenantIdText.replace(/^ID\s*/, '');
    await expect(page).toHaveURL(new RegExp(`/platform-admin\\.html#/institutions/${tenantId}/general$`));

    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    await expect(page).toHaveURL(new RegExp(`/platform-admin\\.html#/institutions/${tenantId}/ai$`));
    await page.reload();
    await expect(page.locator('#tenant-ai-config')).toBeVisible();
    await expect(page.getByTestId('tenant-context')).toContainText('Institución AP11 Ruta');
    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    // The heading is visible before the catalog/usage responses replace the form.
    // Exercise filters on the completed catalog, not a detached loading input.
    await expect(page.locator('#platform-app')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('.tenant-table caption')).toContainText('Consumo IA · últimos 30 días · corte');
    await page.getByLabel('Buscar instituciones').fill(slug);
    await expect(page.getByLabel('Buscar instituciones')).toHaveValue(slug);
    await page.getByLabel('Estado', { exact: true }).selectOption('PROVISIONING');
    await page.getByRole('button', { name: 'Aplicar filtros' }).click();
    await expect(page).toHaveURL(new RegExp(`/platform-admin\\.html#/institutions\\?search=${slug}&status=PROVISIONING$`));
    const row = page.locator('.tenant-row').filter({ hasText: slug });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Ver institución' }).click();
    await expect(page.getByTestId('tenant-context')).toContainText('Institución AP11 Ruta');
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();
    await expect(page.getByLabel('Buscar instituciones')).toHaveValue(slug);
    await expect(page.locator('.tenant-row').filter({ hasText: slug })).toBeVisible();
  });

  test('ID05a-T01 · configura Entra/Workspace por tenant, persiste, aplica CAS y oculta secretos', async ({ page, browser }) => {
    test.setTimeout(120_000);
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    async function createTenant(label) {
      const slug = `id05a-${label.toLowerCase()}-${crypto.randomBytes(4).toString('hex')}`;
      const response = await page.evaluate(async ({ slug, label }) => {
        const csrf = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('platform_csrf='))?.slice('platform_csrf='.length) || '';
        const result = await fetch('/api/v1/platform/tenants', { method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Platform-CSRF': decodeURIComponent(csrf), 'X-Request-Id': crypto.randomUUID() },
          body: JSON.stringify({ idempotencyKey: crypto.randomUUID(), slug, name: `Institución ID05a ${label}`,
            adminUsername: `admin_${slug}`, adminName: `Administración ID05a ${label}` }) });
        return { status: result.status, body: await result.json() };
      }, { slug, label });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return { id: response.body.tenantId, label };
    }
    const tenantA = await createTenant('A');
    const tenantB = await createTenant('B');
    const secret = 'id05a-fake-oidc-secret-never-returned';
    const directoryId = '11111111-2222-4333-8444-555555555555';

    async function configureProvider(tenant, { kind, name, value }) {
      await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenant.id)}/auth`);
      await expect(page.getByTestId('tenant-context')).toContainText(`Institución ID05a ${tenant.label}`);
      await page.getByRole('button', { name: 'Añadir proveedor OIDC' }).click();
      const form = page.locator('#tenant-auth-provider');
      await form.locator('[name="providerKind"]').selectOption(kind);
      await form.locator('[name="name"]').fill(name);
      await form.locator('[name="clientId"]').fill(`${kind.toLowerCase()}-client`);
      await form.locator('[name="issuer"]').fill(`${baseUrl}/oidc/${tenant.label.toLowerCase()}`);
      await form.locator('[name="clientSecret"]').fill(secret);
      if (kind === 'ENTRA') await form.locator('[name="allowedDirectoryIdsText"]').fill(value);
      else await form.locator('[name="allowedHostedDomainsText"]').fill(value);
      await form.getByRole('button', { name: 'Guardar proveedor' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Proveedor OIDC guardado' })).toBeVisible();
      await expect(page.locator('#tenant-auth-provider')).toHaveCount(0);
      await expect(page.locator('#platform-app')).not.toContainText(secret);
      await expect(page.locator('.tenant-row').filter({ hasText: name })).toContainText(kind === 'ENTRA' ? 'Microsoft Entra ID' : 'Google Workspace');
    }

    await configureProvider(tenantA, { kind: 'ENTRA', name: 'Entra de A', value: directoryId });
    await configureProvider(tenantB, { kind: 'GOOGLE_WORKSPACE', name: 'Workspace de B', value: 'universidad-b.example.test' });

    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA.id)}/auth`);
    await page.getByRole('button', { name: 'Editar' }).click();
    const entraForm = page.locator('#tenant-auth-provider');
    await expect(entraForm.locator('[name="providerKind"]')).toHaveValue('ENTRA');
    await expect(entraForm.locator('[name="allowedDirectoryIdsText"]')).toHaveValue(directoryId);
    await entraForm.locator('[name="name"]').fill('Nombre local sin guardar');
    const providerId = await entraForm.getAttribute('data-id');
    const expectedVersion = await entraForm.getAttribute('data-version');
    const providerPath = `/api/v1/platform/tenants/${encodeURIComponent(tenantA.id)}/auth-providers/${encodeURIComponent(providerId)}`;
    const concurrent = await page.evaluate(async ({ providerPath, expectedVersion, directoryId, secret }) => {
      const csrf = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('platform_csrf='))?.slice('platform_csrf='.length) || '';
      const response = await fetch(providerPath, { method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Platform-CSRF': decodeURIComponent(csrf), 'X-Request-Id': crypto.randomUUID() },
        body: JSON.stringify({ expectedVersion: Number(expectedVersion), name: 'Nombre actualizado en paralelo', clientId: 'entra-client',
          issuer: `${location.origin}/oidc/a`, domainRestriction: '', defaultRole: 'estudiante', enabled: false,
          clientSecret: { action: 'replace', secret }, providerKind: 'ENTRA',
          claimsPolicy: { providerKind: 'ENTRA', allowedDirectoryIds: [directoryId], jitMode: 'DISABLED' } }) });
      return { status: response.status, body: await response.json() };
    }, { providerPath, expectedVersion, directoryId, secret });
    expect(concurrent.status, JSON.stringify(concurrent.body)).toBe(200);
    await entraForm.getByRole('button', { name: 'Guardar proveedor' }).click();
    await expect(page.locator('[data-form-message]')).toContainText(/actualiz|cambi|versión/i);
    await expect(entraForm.locator('[name="name"]')).toHaveValue('Nombre local sin guardar');
    await expect(page.locator('#platform-app')).not.toContainText(secret);
    await page.reload();
    await expect(page.locator('.tenant-row').filter({ hasText: 'Nombre actualizado en paralelo' })).toBeVisible();
    await expect(page.locator('#platform-app')).not.toContainText(secret);

    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantB.id)}/auth`);
    await expect(page.locator('.tenant-row').filter({ hasText: 'Workspace de B' })).toContainText('Google Workspace');
    await page.getByRole('button', { name: 'Editar' }).click();
    const googleForm = page.locator('#tenant-auth-provider');
    await expect(googleForm.locator('[name="providerKind"]')).toHaveValue('GOOGLE_WORKSPACE');
    await expect(googleForm.locator('[name="allowedHostedDomainsText"]')).toHaveValue('universidad-b.example.test');
    await page.reload();
    await expect(page.locator('.tenant-row').filter({ hasText: 'Entra de A' })).toHaveCount(0);
    await expect(page.locator('.tenant-row').filter({ hasText: 'Workspace de B' })).toBeVisible();

    const anonymous = await browser.newPage();
    await anonymous.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA.id)}/auth`);
    await expect(anonymous.getByRole('heading', { name: 'Administración de plataforma' })).toBeVisible();
    await expect(anonymous.locator('#tenant-auth-provider')).toHaveCount(0);
    await expect(anonymous.locator('body')).not.toContainText(secret);
    await anonymous.close();
  });

  test('ID05a-T02 · AP-10-03 descarta cargas obsoletas A→B y A→B→A', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto(`${baseUrl}/platform-admin.html`);
    const username = page.getByLabel('Usuario', { exact: true });
    const password = page.getByLabel('Contraseña', { exact: true });
    await username.fill(platformAccount.username);
    await password.fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    const suffix = crypto.randomBytes(4).toString('hex');
    async function createTenant(name, slug, adminLogin) {
      await page.getByRole('button', { name: 'Crear institución' }).click();
      await page.getByLabel('Nombre institucional').fill(name);
      await page.getByLabel('Identificador URL (slug)').fill(slug);
      await page.getByLabel('Usuario del primer administrador').fill(adminLogin);
      await page.getByLabel('Nombre del primer administrador').fill(`Admin ${name}`);
      await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
      await expect(page.getByTestId('tenant-context')).toContainText(name);
      await page.getByRole('button', { name: 'Volver al catálogo' }).click();
      const row = page.locator('.tenant-row').filter({ hasText: slug });
      return row.getByRole('button', { name: 'Ver institución' }).getAttribute('data-id');
    }
    const tenantA = await createTenant('AP10 Contexto A', `ap10-context-a-${suffix}`, `admin.ap10a.${suffix}`);
    const tenantB = await createTenant('AP10 Contexto B', `ap10-context-b-${suffix}`, `admin.ap10b.${suffix}`);

    let holdNextA = true, notifyHeld;
    let nextHeldResponse = new Promise(resolve => { notifyHeld = resolve; });
    await page.route('**/api/v1/platform/tenants/*/ai-config', async route => {
      const requestTenantId = new URL(route.request().url()).pathname.split('/').at(-2);
      if (route.request().method() !== 'GET' || requestTenantId !== tenantA || !holdNextA) return route.continue();
      holdNextA = false;
      const stale = {
        version: 1, activeProvider: 'openai', configured: false, temperature: 0.2, maxOutputTokens: 4096, forcePromptCache: false,
        providers: { deepseek: { model: 'fixture-deepseek', credentialConfigured: false }, openai: { model: 'stale-a-response-must-not-win', credentialConfigured: false }, gemini: { model: 'fixture-gemini', credentialConfigured: false } },
        quotas: { monthlyTokenLimit: 1000000, monthlyBudgetUsd: 1000, dailyTokensPerUser: 100000, tokensPerMinute: 100000, alertThresholdPct: 80, purposeQuotaLimits: {} }
      };
      let release, entered, completed;
      const gate = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { entered = resolve; });
      const done = new Promise(resolve => { completed = resolve; });
      const held = { release, started, done };
      entered();
      notifyHeld(held);
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(stale) });
      completed();
    });

    await page.locator('.tenant-row').filter({ hasText: `ap10-context-a-${suffix}` }).getByRole('button', { name: 'Ver institución' }).click();
    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    const held0 = await nextHeldResponse;
    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    await page.locator('.tenant-row').filter({ hasText: `ap10-context-b-${suffix}` }).getByRole('button', { name: 'Ver institución' }).click();
    await expect(page.getByTestId('tenant-context')).toContainText('AP10 Contexto B');
    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    const formB = page.locator('#tenant-ai-config');
    await expect(formB).toBeVisible();
    const modelB = await formB.locator('[name="model_openai"]').inputValue();
    held0.release();
    await held0.done;
    await expect(page.getByTestId('tenant-context')).toContainText('AP10 Contexto B');
    await expect(formB.locator('[name="model_openai"]')).toHaveValue(modelB);
    expect(await page.locator('#platform-app').innerText()).not.toContain('stale-a-response-must-not-win');

    holdNextA = true;
    nextHeldResponse = new Promise(resolve => { notifyHeld = resolve; });
    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    await page.locator('.tenant-row').filter({ hasText: `ap10-context-a-${suffix}` }).getByRole('button', { name: 'Ver institución' }).click();
    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    const held1 = await nextHeldResponse;
    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    await page.locator('.tenant-row').filter({ hasText: `ap10-context-b-${suffix}` }).getByRole('button', { name: 'Ver institución' }).click();
    await expect(page.getByTestId('tenant-context')).toContainText('AP10 Contexto B');
    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    await page.locator('.tenant-row').filter({ hasText: `ap10-context-a-${suffix}` }).getByRole('button', { name: 'Ver institución' }).click();
    await expect(page.getByTestId('tenant-context')).toContainText('AP10 Contexto A');
    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    const formA = page.locator('#tenant-ai-config');
    await expect(formA).toBeVisible();
    const currentModelA = await formA.locator('[name="model_openai"]').inputValue();
    expect(currentModelA).not.toBe('stale-a-response-must-not-win');
    held1.release();
    await held1.done;
    await expect(formA.locator('[name="model_openai"]')).toHaveValue(currentModelA);
    expect(await page.locator('#platform-app').innerText()).not.toContain('stale-a-response-must-not-win');

    const aiPath = `**/api/v1/platform/tenants/${tenantA}/ai-config`;
    await page.route(aiPath, route => route.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ title: 'Fixture AI failure', detail: 'AI panel fixture failure.' }) }));
    await page.getByRole('button', { name: 'Actualizar' }).click();
    await expect(page.getByRole('alert')).toContainText('AI panel fixture failure');
    await page.unroute(aiPath);
    await page.getByRole('tab', { name: 'Autenticación' }).click();
    await expect(page.getByRole('heading', { name: 'Acceso institucional' })).toBeVisible();

    const authPath = `**/api/v1/platform/tenants/${tenantA}/auth-settings`;
    await page.route(authPath, route => route.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ title: 'Fixture auth failure', detail: 'Auth panel fixture failure.' }) }));
    await page.getByRole('button', { name: 'Actualizar' }).click();
    await expect(page.getByRole('alert')).toContainText('Auth panel fixture failure');
    await page.unroute(authPath);
    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    await expect(page.locator('#tenant-ai-config')).toBeVisible();
  });

  test('AP-11-04 resumen y consumo conservan filtros, estados y aislamiento global', async ({ page }) => {
    test.setTimeout(60_000);
    const requests = [];
    let failSummary = false, exportTooLarge = false, delayExport = false;
    const exportRequests = [];
    const overview = { success: true, asOf: Date.now(), timezone: 'America/Bogota', quality: { simulatedIncluded: false },
      summary: { calls: 4, providerAttempts: 5, inputTokens: 100, knownInputCalls: 4, outputTokens: 40, knownOutputCalls: 4,
        estimatedCostUsd: 0.2, knownCostCalls: 3, callsWithUnknownCost: 1, callsWithUnknownTokens: 0, averageLatencyMs: 145, simulatedCalls: 0 },
      groups: [{ tenantId: 'fixture-tenant-1', tenantName: 'Universidad de prueba', feature: 'AUTHORING', calls: 3,
        inputTokens: 80, knownInputCalls: 3, outputTokens: 30, knownOutputCalls: 3, estimatedCostUsd: 0.15, knownCostCalls: 2 }, { tenantId: 'fixture-tenant-1', tenantName: 'Universidad de prueba',
        feature: 'TUTORING', calls: 1, inputTokens: 20, knownInputCalls: 1, outputTokens: 10, knownOutputCalls: 1, estimatedCostUsd: 0.05, knownCostCalls: 1 }],
      licenseTotals: { contracted: 100, used: 25, available: 75, overage: 0, utilizationPct: 25 } };
    const series = { success: true, timezone: 'America/Bogota', quality: { simulatedIncluded: false }, series: [
      { day: '2026-12-01', feature: 'AUTHORING', calls: 2, inputTokens: 60, outputTokens: 20, estimatedCostUsd: 0.1 },
      { day: '2026-12-01', feature: 'TUTORING', calls: 1, inputTokens: 20, outputTokens: 10, estimatedCostUsd: 0.05 },
      { day: '2026-12-02', feature: 'AUTHORING', calls: 1, inputTokens: 20, outputTokens: 10, estimatedCostUsd: 0.05 }
    ] };
    await page.route('**/api/v1/platform/tenants?*', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tenants: [{ id: 'fixture-tenant-1', name: 'Universidad de prueba' }] }) }));
    await page.route('**/api/v1/platform/analytics/**', async route => {
      const url = new URL(route.request().url());
      const pathname = url.pathname;
      requests.push({ pathname, query: url.searchParams.toString() });
      if (pathname.endsWith('/analytics/usage/export')) {
        exportRequests.push({ query: url.searchParams.toString() });
        if (delayExport) await new Promise(resolve => setTimeout(resolve, 1200));
        try {
          if (exportTooLarge) return await route.fulfill({ status: 413, contentType: 'application/problem+json',
            body: JSON.stringify({ title: 'PLATFORM_EXPORT_TOO_LARGE', detail: 'El filtro supera el máximo.', count: 10001, maxRows: 10000 }) });
          return await route.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8',
            headers: { 'content-disposition': 'attachment; filename="daniela-consumo-ia-2026-12-02.csv"', 'cache-control': 'no-store', 'x-export-rows': '3', 'x-export-as-of': String(Date.now()) },
            body: '\uFEFFFecha UTC,Institución,Proveedor\r\n2026-12-02T16:00:00.000Z,Universidad de prueba,openai\r\n' });
        } catch { return; }
      }
      if (pathname.endsWith('/analytics/overview')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(overview) });
      if (pathname.endsWith('/analytics/usage/timeseries')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(series) });
      if (pathname.endsWith('/analytics/usage/summary')) {
        if (failSummary) return route.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ title: 'ANALYTICS_TEMPORARY', detail: 'Servicio analítico temporalmente no disponible.' }) });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...overview, summary: overview.summary }) });
      }
      if (pathname.endsWith('/analytics/usage/breakdown')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ groupBy: url.searchParams.get('groupBy'), breakdown: overview.groups }) });
      if (pathname.endsWith('/analytics/usage/calls')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ calls: [
        { createdAt: Date.now(), tenantId: 'fixture-tenant-1', tenantName: 'Universidad de prueba', provider: 'openai', model: 'gpt-test',
          feature: 'AUTHORING', stage: 'DESIGN', inputTokens: 70, outputTokens: 30, estimatedCostUsd: 0.2, callStatus: 'COMPLETED', simulated: false }
      ] }) });
      return route.fulfill({ status: 404, contentType: 'application/problem+json', body: JSON.stringify({ detail: 'Endpoint de fixture desconocido.' }) });
    });

    await page.setViewportSize({ width: 1440, height: 1000 });
    const from = Date.parse('2026-12-01T05:00:00Z');
    const to = Date.parse('2026-12-03T05:00:00Z');
    await page.goto(`${baseUrl}/platform-admin.html#/overview?from=${from}&to=${to}&timezone=America%2FBogota&groupBy=FEATURE&limit=20`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Tu plataforma, en perspectiva' })).toBeVisible();
    await expect(page.locator('.overview-primary-metrics .analytics-metric')).toHaveCount(4);
    await expect(page.locator('.analytics-metric').filter({ hasText: 'Llamadas registradas' })).toContainText('4');
    await expect(page.locator('.overview-license-strip')).toContainText('100 contratadas');
    await expect(page.locator('.analytics-chart svg')).toHaveAttribute('aria-label', /2 días/);
    await expect(page.locator('.overview-attention')).toContainText('Universidad de prueba');
    await expect(page.locator('.overview-attention')).toContainText('Costo sin dato en 1 de 4 llamadas');
    await page.screenshot({ path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-07/M01-resumen-filtros-desktop.png'), fullPage: true, style: '.platform-header{position:static!important;top:auto!important}' });
    await page.getByRole('link', { name: 'Consumo y costos' }).click();
    await expect(page.getByRole('heading', { name: 'Consumo y costos de IA' })).toBeVisible();
    await expect(page.locator('.usage-primary-metrics .analytics-metric')).toHaveCount(4);
    await expect(page.locator('.usage-visual-grid .card')).toHaveCount(2);
    await expect(page.locator('.usage-breakdown-detail')).toContainText('Funcionalidad');
    await expect(page.locator('.analytics-metric').filter({ hasText: 'Tokens de entrada' })).toContainText('100');
    await page.screenshot({ path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-07/M06-consumo-desktop.png'), fullPage: true, style: '.platform-header{position:static!important;top:auto!important}' });
    await page.locator('.usage-calls-details > summary').click();
    await expect(page.locator('.analytics-table').last()).toContainText('Universidad de prueba');
    await expect(page.locator('.analytics-table').last()).not.toContainText(/prompt|respuesta/i);
    await expect(page.getByText('Campos incluidos en el archivo')).toBeVisible();
    await page.getByText('Campos incluidos en el archivo').click();
    await expect(page.getByText(/No incluye prompts, respuestas, credenciales ni claves/)).toBeVisible();
    await page.locator('.analytics-export-panel').screenshot({ path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-07/M06-export-desktop.png') });

    await page.locator('.analytics-advanced-filters > summary').click();
    await page.locator('#analytics-tenant').selectOption('fixture-tenant-1');
    await page.locator('#analytics-group').selectOption('MODEL');
    await page.locator('#analytics-filters [name="includeSimulated"]').check();
    failSummary = true;
    await page.getByRole('button', { name: 'Aplicar filtros' }).click();
    await expect(page.getByRole('alert')).toContainText('Servicio analítico temporalmente no disponible.');
    await expect(page).toHaveURL(/tenantId=fixture-tenant-1/);
    await expect(page).toHaveURL(/groupBy=MODEL/);
    expect(requests.some(item => item.query.includes('tenantId=fixture-tenant-1') && item.query.includes('includeSimulated=true'))).toBe(true);
    failSummary = false;
    await page.getByRole('button', { name: 'Reintentar consulta' }).click();
    await expect(page.locator('.analytics-table').last()).toContainText('Universidad de prueba');
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Exportar reporte' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('daniela-consumo-ia-2026-12-02.csv');
    const exportedCsv = fs.readFileSync(await download.path(), 'utf8');
    expect(exportedCsv).toContain('Universidad de prueba');
    expect(exportedCsv).not.toMatch(/student-secret|prompt|respuesta|api.?key/i);
    const exportedQuery = new URLSearchParams(exportRequests.at(-1).query);
    expect(exportedQuery.get('tenantId')).toBe('fixture-tenant-1');
    expect(exportedQuery.get('includeSimulated')).toBe('true');
    expect(exportedQuery.get('groupBy')).toBeNull();
    expect(exportedQuery.get('limit')).toBeNull();

    exportTooLarge = true;
    await page.getByRole('button', { name: 'Exportar reporte' }).click();
    await expect(page.getByRole('alert')).toContainText('10.001 llamadas');
    await expect(page.getByRole('alert')).toContainText('Ajusta el período');
    exportTooLarge = false;
    const retryDownloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Reintentar descarga' }).click();
    await retryDownloadPromise;

    delayExport = true;
    await page.getByRole('button', { name: 'Exportar reporte' }).click();
    await page.getByRole('button', { name: 'Cancelar descarga' }).click();
    await expect(page.getByRole('status')).toContainText('Descarga cancelada');
    delayExport = false;
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Consumo y costos de IA' })).toBeVisible();
    await expect(page.locator('#analytics-tenant')).toHaveValue('fixture-tenant-1');
    await expect(page.locator('#analytics-group')).toHaveValue('MODEL');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(page.getByRole('link', { name: 'Consumo y costos' })).toBeInViewport();
    expect(await page.evaluate(() => {
      const nav = document.querySelector('.platform-nav'), active = nav?.querySelector('.platform-nav-link.active');
      const frame = nav?.getBoundingClientRect(), item = active?.getBoundingClientRect();
      return Boolean(frame && item && item.left >= frame.left && item.right <= frame.right);
    })).toBeTruthy();
    await page.locator('.analytics-export-panel').screenshot({ path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-07/M06-export-movil.png') });
  });

  test('AP-11-04 filtra instituciones A/B y conserva métricas parciales, vacío y 429 recuperable', async ({ page }) => {
    test.setTimeout(60_000);
    const requests = [];
    let empty = false;
    let rateLimited = false;
    const tenantA = { id: 'fixture-tenant-a', name: 'Institución A de prueba' };
    const tenantB = { id: 'fixture-tenant-b', name: 'Institución B de prueba' };
    await page.route('**/api/v1/platform/tenants?*', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tenants: [tenantA, tenantB] }) }));
    await page.route('**/api/v1/platform/analytics/**', async route => {
      const url = new URL(route.request().url());
      const pathname = url.pathname;
      const selected = url.searchParams.get('tenantId');
      requests.push({ pathname, query: url.searchParams.toString() });
      if (rateLimited) return route.fulfill({ status: 429, contentType: 'application/problem+json', body: JSON.stringify({ title: 'PLATFORM_RATE_LIMITED', detail: 'La consulta alcanzó el límite temporal.' }) });
      const summary = empty ? { calls: 0, providerAttempts: 0, inputTokens: 0, knownInputCalls: 0, outputTokens: 0, knownOutputCalls: 0,
        estimatedCostUsd: 0, knownCostCalls: 0, callsWithUnknownCost: 0, callsWithUnknownTokens: 0, averageLatencyMs: null, simulatedCalls: 0 }
        : selected === tenantB.id ? { calls: 1, providerAttempts: 1, inputTokens: null, knownInputCalls: 0, outputTokens: 12, knownOutputCalls: 1,
          estimatedCostUsd: null, knownCostCalls: 0, callsWithUnknownCost: 1, callsWithUnknownTokens: 1, averageLatencyMs: null, simulatedCalls: 0 }
          : { calls: 2, providerAttempts: 3, inputTokens: 70, knownInputCalls: 2, outputTokens: 25, knownOutputCalls: 2,
            estimatedCostUsd: 0.12, knownCostCalls: 2, callsWithUnknownCost: 0, callsWithUnknownTokens: 0, averageLatencyMs: 120, simulatedCalls: 1 };
      if (pathname.endsWith('/analytics/usage/summary')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ summary, quality: { simulatedIncluded: url.searchParams.get('includeSimulated') === 'true' } }) });
      if (pathname.endsWith('/analytics/usage/timeseries')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ timezone: 'America/Bogota', series: empty ? [] : [{ day: '2026-12-01', calls: summary.calls, feature: 'AUTHORING', inputTokens: summary.inputTokens, outputTokens: summary.outputTokens, estimatedCostUsd: summary.estimatedCostUsd }] }) });
      if (pathname.endsWith('/analytics/usage/breakdown')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ groupBy: url.searchParams.get('groupBy'), breakdown: empty ? [] : [{ key: selected || 'ALL', label: selected === tenantB.id ? tenantB.name : tenantA.name, calls: summary.calls, estimatedCostUsd: summary.estimatedCostUsd, knownCostCalls: summary.knownCostCalls }] }) });
      if (pathname.endsWith('/analytics/usage/calls')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ calls: empty ? [] : [{ createdAt: Date.parse('2026-12-02T16:00:00Z'), tenantId: selected || tenantA.id,
        tenantName: selected === tenantB.id ? tenantB.name : tenantA.name, provider: 'deepseek', model: 'model-a', feature: 'AUTHORING', stage: 'DESIGN',
        inputTokens: summary.inputTokens, outputTokens: summary.outputTokens, estimatedCostUsd: summary.estimatedCostUsd, callStatus: 'COMPLETED', simulated: false }] }) });
      return route.fulfill({ status: 404, contentType: 'application/problem+json', body: JSON.stringify({ detail: 'Endpoint inesperado.' }) });
    });
    const from = Date.parse('2026-12-01T05:00:00Z'), to = Date.parse('2026-12-03T05:00:00Z');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${baseUrl}/platform-admin.html#/usage?from=${from}&to=${to}&timezone=America%2FBogota&groupBy=FEATURE&limit=20`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Consumo y costos de IA' })).toBeVisible();
    await page.locator('#analytics-from').fill('2026-11-30');
    await page.locator('#analytics-to').fill('2026-12-02');
    await page.locator('#analytics-tenant').selectOption(tenantA.id);
    await page.locator('#analytics-provider').fill('deepseek');
    await page.locator('#analytics-model').fill('model-a');
    await page.locator('.analytics-advanced-filters > summary').click();
    await page.locator('#analytics-feature').selectOption('AUTHORING');
    await page.locator('#analytics-group').selectOption('STAGE');
    await page.locator('#analytics-filters [name="includeSimulated"]').check();
    await page.getByRole('button', { name: 'Aplicar filtros' }).click();
    await expect(page).toHaveURL(/tenantId=fixture-tenant-a/);
    await expect(page.locator('.analytics-table').last()).toContainText('Institución A de prueba');
    await expect.poll(()=>requests.some(item => item.query.includes('tenantId=fixture-tenant-a') && item.query.includes('provider=deepseek') && item.query.includes('model=model-a') && item.query.includes('feature=AUTHORING') && item.query.includes('groupBy=STAGE') && item.query.includes('includeSimulated=true'))).toBe(true);

    await page.locator('#analytics-tenant').selectOption(tenantB.id);
    await page.getByRole('button', { name: 'Aplicar filtros' }).click();
    await expect(page.locator('.analytics-table').last()).toContainText('Institución B de prueba');
    await expect(page.locator('.analytics-table').last()).not.toContainText('Institución A de prueba');
    await expect(page.locator('#analytics-from')).toHaveValue('2026-11-30');
    await expect(page.locator('#analytics-to')).toHaveValue('2026-12-02');
    await expect(page.locator('.analytics-metric').filter({ hasText: 'Tokens de entrada' })).toContainText('N/D');
    await expect(page.locator('.analytics-metric').filter({ hasText: 'Costo IA estimado' })).toContainText('N/D');
    await page.setViewportSize({ width: 768, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(768);
    await page.screenshot({ path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-04/consumo-tablet.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });

    empty = true;
    await page.getByRole('button', { name: 'Actualizar datos' }).click();
    await page.locator('.usage-calls-details > summary').click();
    await expect(page.getByText('No hay llamadas registradas en este rango.')).toBeVisible();
    rateLimited = true;
    await page.getByRole('button', { name: 'Actualizar datos' }).click();
    await expect(page.getByRole('status')).toContainText('La consulta alcanzó el límite temporal.');
    rateLimited = false;
    empty = false;
    await page.getByRole('button', { name: 'Reintentar' }).click();
    await expect(page.locator('.analytics-table').last()).toContainText('Institución B de prueba');
    await expect(page).toHaveURL(/tenantId=fixture-tenant-b/);
    await expect(page).toHaveURL(/groupBy=STAGE/);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Consumo y costos de IA' })).toBeVisible();
    await expect(page.locator('#analytics-tenant')).toHaveValue(tenantB.id);
    await expect(page.locator('#analytics-provider')).toHaveValue('deepseek');
    await expect(page.locator('#analytics-model')).toHaveValue('model-a');
    await expect(page.locator('#analytics-from')).toHaveValue('2026-11-30');
    await expect(page.locator('#analytics-to')).toHaveValue('2026-12-02');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('AP-11-UX-04 representa medidas y cobertura reales sin recortar categorías ni días', async ({ page }) => {
    test.setTimeout(90_000);
    const days=Array.from({length:65},(_,index)=>{
      const date=new Date(Date.UTC(2026,8,30+index));return `${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,'0')}-${String(date.getUTCDate()).padStart(2,'0')}`;
    });
    const series=days.flatMap((day,index)=>[
      {day,feature:'AUTHORING',calls:2,inputTokens:index===10?null:1000+index,knownInputCalls:index===10?0:2,outputTokens:200+index,knownOutputCalls:2,estimatedCostUsd:index===10?null:0.1+index/1000,knownCostCalls:index===10?0:2},
      {day,feature:'TUTORING',calls:1,inputTokens:50,knownInputCalls:1,outputTokens:index===20?null:25,knownOutputCalls:index===20?0:1,estimatedCostUsd:0.02,knownCostCalls:1}
    ]);
    const groups=Array.from({length:10},(_,index)=>({tenantId:'fixture-tenant-ux04',tenantName:'Institución UX04',feature:`FEATURE_${String(index+1).padStart(2,'0')}`,calls:10-index,
      inputTokens:index===9?null:1000*(index+1),knownInputCalls:index===9?0:10-index,outputTokens:index===9?null:200*(index+1),knownOutputCalls:index===9?0:10-index,estimatedCostUsd:index===9?null:0.05*(index+1),knownCostCalls:index===9?0:10-index}));
    const summary={calls:55,providerAttempts:60,inputTokens:45000,knownInputCalls:54,outputTokens:9000,knownOutputCalls:54,estimatedCostUsd:2.25,knownCostCalls:54,callsWithUnknownCost:1,callsWithUnknownTokens:1,averageLatencyMs:100,simulatedCalls:0};
    const overview={success:true,asOf:Date.now(),timezone:'America/Bogota',quality:{simulatedIncluded:false},summary,groups,licenseTotals:{contracted:100,used:10,available:90,overage:0,utilizationPct:10}};
    const breakdown=groups.map(row=>({key:row.feature,label:row.feature,calls:row.calls,inputTokens:row.inputTokens,knownInputCalls:row.knownInputCalls,outputTokens:row.outputTokens,knownOutputCalls:row.knownOutputCalls,estimatedCostUsd:row.estimatedCostUsd,knownCostCalls:row.knownCostCalls}));
    const requests=[];
    await page.route('**/api/v1/platform/tenants?*',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({tenants:[{id:'fixture-tenant-ux04',name:'Institución UX04'}]})}));
    await page.route('**/api/v1/platform/analytics/**',route=>{
      const url=new URL(route.request().url());requests.push(url.pathname);
      if(url.pathname.endsWith('/analytics/overview'))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(overview)});
      if(url.pathname.endsWith('/analytics/usage/timeseries'))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,timezone:'America/Bogota',quality:{simulatedIncluded:false},series})});
      if(url.pathname.endsWith('/analytics/usage/summary'))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,summary,quality:{simulatedIncluded:false}})});
      if(url.pathname.endsWith('/analytics/usage/breakdown'))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({groupBy:url.searchParams.get('groupBy'),breakdown})});
      if(url.pathname.endsWith('/analytics/usage/calls'))return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({calls:[]})});
      return route.fulfill({status:404,contentType:'application/problem+json',body:JSON.stringify({detail:'Endpoint de fixture desconocido.'})});
    });
    const from=Date.parse('2026-09-30T05:00:00Z'),to=Date.parse('2026-12-04T05:00:00Z');
    const evidenceDir=test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-07');fs.mkdirSync(evidenceDir,{recursive:true});
    await page.setViewportSize({width:1440,height:1000});
    await page.goto(`${baseUrl}/platform-admin.html#/overview?from=${from}&to=${to}&timezone=America%2FBogota`);
    await page.getByLabel('Usuario',{exact:true}).fill(platformAccount.username);await page.getByLabel('Contraseña',{exact:true}).fill(platformAccount.password);await page.getByRole('button',{name:'Iniciar sesión'}).click();
    await expect(page.getByRole('heading',{name:'Tu plataforma, en perspectiva'})).toBeVisible();
    await expect(page.locator('.analytics-chart svg')).toHaveAttribute('aria-label',/Tokens de entrada y salida por día; 65 días/);
    await expect(page.getByText('Se muestran todos los 65 días con actividad')).toBeVisible();
    await expect(page.getByText('Otras 3 categorías')).toBeVisible();
    await expect(page.locator('.overview-attention')).toContainText('Instituciones que requieren atención');
    await page.locator('details').filter({hasText:'Ver tabla accesible de 10 categorías'}).locator('summary').click();
    await expect(page.locator('.analytics-bars + p + details .analytics-table tbody tr')).toHaveCount(10);
    const metricRow=page.locator('.analytics-table tbody tr').filter({hasText:'2026-10-10'}).first();
    await expect(metricRow).toContainText('N/D');
    await page.locator('[data-analytics-chart="series"]').selectOption('cost');
    await expect(page.locator('.analytics-chart svg')).toHaveAttribute('aria-label',/Costo IA estimado por día, USD; 65 días/);
    await page.locator('[data-analytics-chart="series"]').selectOption('calls');
    await expect(page.locator('.analytics-chart svg')).toHaveAttribute('aria-label',/Llamadas registradas por día; 65 días/);
    await page.screenshot({path:path.join(evidenceDir,'M01-resumen-65-dias.png'),fullPage:true,style:'.platform-header{position:static!important;top:auto!important}'});
    await page.goto(`${baseUrl}/platform-admin.html#/overview`);await expect(page.locator('.overview-filter-details')).not.toHaveAttribute('open', '');await expect(page.getByRole('heading',{name:'Tu plataforma, en perspectiva'})).toBeVisible();await page.screenshot({path:path.join(evidenceDir,'M01-resumen-desktop.png'),fullPage:true,style:'.platform-header{position:static!important;top:auto!important}'});

    await page.getByRole('link',{name:'Consumo y costos'}).click();
    await expect(page.getByRole('heading',{name:'Consumo y costos de IA'})).toBeVisible();
    await expect(page.locator('.usage-primary-metrics .analytics-metric')).toHaveCount(4);
    const categoryTable=page.locator('.usage-breakdown-detail .analytics-table');
    await expect(categoryTable.locator('tbody tr')).toHaveCount(10);
    await expect(categoryTable).toContainText('FEATURE_01');
    await page.locator('[data-analytics-chart="breakdown"]').selectOption('cost');
    await expect(page.locator('.analytics-bars')).toContainText('USD estimados');
    await page.locator('[data-analytics-chart="breakdown"]').selectOption('calls');
    await expect(page.locator('.analytics-bars')).toContainText('llamadas');
    await page.screenshot({path:path.join(evidenceDir,'M06-consumo-desktop.png'),fullPage:true,style:'.platform-header{position:static!important;top:auto!important}'});
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({path:path.join(evidenceDir,'M06-consumo-movil.png'),fullPage:true,style:'.platform-header{position:static!important;top:auto!important}'});
    expect(requests).toContain('/api/v1/platform/analytics/usage/breakdown');
  });

  test('AP-11-04a gestiona períodos, revisiones, activaciones y costos desde la consola', async ({ page }) => {
    test.setTimeout(120_000);
    const suffix = crypto.randomBytes(5).toString('hex');
    const slug = `ap11-license-${suffix}`;
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    const created = await page.evaluate(async ({ slug }) => {
      const csrf = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('platform_csrf='))?.slice('platform_csrf='.length) || '';
      const response = await fetch('/api/v1/platform/tenants', { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Platform-CSRF': decodeURIComponent(csrf), 'X-Request-Id': crypto.randomUUID() },
        body: JSON.stringify({ idempotencyKey: crypto.randomUUID(), slug, name: `Institución licencias ${slug}`,
          adminUsername: `admin_${slug}`, adminName: 'Administrador de pruebas' }) });
      return { status: response.status, body: await response.json() };
    }, { slug });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const tenantId = created.body.tenantId;
    await page.goto(`${baseUrl}/platform-admin.html#/licenses?tenantId=${encodeURIComponent(tenantId)}`);
    await expect(page.getByRole('heading', { name: 'Licencias y períodos' })).toBeVisible();
    await expect(page.getByTestId('license-tenant-context')).toContainText(`Institución licencias ${slug}`);
    const evidenceDir = test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-04a');
    fs.mkdirSync(evidenceDir, { recursive: true });
    await page.screenshot({ path: path.join(evidenceDir, 'licencias-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 768, height: 960 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(768);
    await page.screenshot({ path: path.join(evidenceDir, 'licencias-tablet.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: path.join(evidenceDir, 'licencias-movil.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });

    async function createPeriod(name, startDate, endDate) {
      await page.getByRole('button', { name: 'Crear período' }).click();
      const form = page.locator('#license-create-period');
      await form.locator('[name="name"]').fill(name);
      await form.locator('[name="startDate"]').fill(`${startDate}T00:00`);
      await form.locator('[name="endDate"]').fill(`${endDate}T00:00`);
      await form.getByRole('button', { name: 'Guardar borrador' }).click();
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      await expect(page.getByRole('status')).toContainText('Borrador contractual guardado');
    }
    await createPeriod('Agosto–noviembre 2027', '2027-08-01', '2027-12-01');
    const firstPeriodId = new URLSearchParams(new URL(page.url()).hash.split('?')[1] || '').get('periodId');
    expect(firstPeriodId).toBeTruthy();
    await page.locator('#license-confirm-form [name="capacity"]').fill('5000');
    await page.locator('#license-confirm-form [name="contractTotal"]').fill('50000000');
    await page.locator('#license-confirm-form [name="currency"]').fill('COP');
    await page.locator('#license-confirm-form [name="effectiveDate"]').fill('2027-08-01');
    await page.locator('#license-confirm-form [name="reason"]').fill('Contrato académico 2027-2');
    await page.getByRole('button', { name: 'Confirmar período' }).click();
    await expect(page.locator('.license-detail .tag.active')).toContainText('CONFIRMED');
    await expect(page.locator('.license-metrics .analytics-metric').filter({ hasText: 'Licencias contratadas' }).locator('strong')).toHaveText('5.000');
    await expect(page.locator('.license-metrics .analytics-metric').filter({ hasText: 'Licencias utilizadas' }).locator('strong')).toHaveText('0');

    await page.locator('#license-amend-form [name="capacity"]').fill('5200');
    await page.locator('#license-amend-form [name="contractTotal"]').fill('52000000');
    await page.locator('#license-amend-form [name="effectiveDate"]').fill('2027-09-01');
    await page.locator('#license-amend-form [name="reason"]').fill('Adición contractual documentada');
    await page.getByRole('button', { name: 'Guardar enmienda' }).click();
    await expect(page.locator('#license-amend-form [name="capacity"]')).toHaveValue('5200');
    await expect(page.locator('.license-history').first()).toContainText('Adición contractual documentada');
    await expect(page.locator('.license-history').first()).toContainText('52.000.000');

    await page.locator('#license-cost-form [name="category"]').selectOption('INFRASTRUCTURE');
    await page.locator('#license-cost-form [name="amount"]').fill('250000');
    await page.locator('#license-cost-form [name="currency"]').fill('COP');
    await page.locator('#license-cost-form [name="sourceType"]').selectOption('INVOICE');
    await page.locator('#license-cost-form [name="sourceReference"]').fill(`factura-${suffix}`);
    await page.locator('#license-cost-form [name="serviceFrom"]').fill('2027-08-01');
    await page.locator('#license-cost-form [name="serviceTo"]').fill('2027-11-30');
    await page.getByRole('button', { name: 'Registrar costo' }).click();
    await expect(page.locator('.license-history').last()).toContainText(`factura-${suffix}`);
    await expect(page.locator('.license-history').last()).toContainText('250.000');
    await page.locator('.license-history').last().getByText('Revertir', { exact: true }).click();
    await page.locator('.license-reversal-form [name="reason"]').fill('Factura cargada por duplicado en fixture');
    await page.getByRole('button', { name: 'Confirmar reversión' }).click();
    await expect(page.locator('.license-history').last()).toContainText('Factura cargada por duplicado en fixture');
    await expect(page).toHaveURL(new RegExp(`periodId=${firstPeriodId}`));

    // Seed one activation only in the isolated disposable schema. A new term
    // must start with zero usage, while the previous term retains its usage.
    const owner = new pg.Client({ connectionString: process.env.E2E_BASE_DATABASE_URL });
    await owner.connect();
    try {
      await owner.query(`INSERT INTO "${platformSchemaName}".license_activations
        (tenant_id,license_period_id,student_key,first_interaction_id,origin,activated_at,recorded_at,provenance)
        VALUES($1,$2,$3,$4,'WORKSHOP',$5,$5,'LIVE')`, [tenantId, firstPeriodId, crypto.createHash('sha256').update(`student_${suffix}`).digest('hex'), `interaction_${suffix}`,
        Date.parse('2027-10-01T12:00:00Z')]);
    } finally { await owner.end(); }
    await page.getByRole('button', { name: 'Actualizar datos' }).click();
    await expect(page.locator('.license-metrics .analytics-metric').filter({ hasText: 'Licencias utilizadas' }).locator('strong')).toHaveText('1');

    await createPeriod('Febrero–mayo 2028', '2028-02-01', '2028-06-01');
    const secondPeriodId = new URLSearchParams(new URL(page.url()).hash.split('?')[1] || '').get('periodId');
    expect(secondPeriodId).not.toBe(firstPeriodId);
    await page.locator('#license-confirm-form [name="capacity"]').fill('5100');
    await page.locator('#license-confirm-form [name="effectiveDate"]').fill('2028-02-01');
    await page.locator('#license-confirm-form [name="reason"]').fill('Contrato académico 2028-1 independiente');
    await page.getByRole('button', { name: 'Confirmar período' }).click();
    await expect(page.locator('.license-metrics .analytics-metric').filter({ hasText: 'Licencias utilizadas' }).locator('strong')).toHaveText('0');
    await expect(page.getByText('Licencias utilizadas')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Licencias y períodos' })).toHaveAttribute('aria-current', 'page');
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Febrero–mayo 2028', exact: true })).toBeVisible();
    await expect(page.locator('#license-confirm-form')).toHaveCount(0);
    await expect(page.locator('.license-history').first()).toContainText('Contrato académico 2028-1 independiente');
    await page.locator(`[data-action="select-license-period"][data-id="${firstPeriodId}"]`).click();
    await expect(page.locator('.license-metrics .analytics-metric').filter({ hasText: 'Licencias utilizadas' }).locator('strong')).toHaveText('1');
    await expect(page.locator('#license-amend-form [name="capacity"]')).toHaveValue('5200');
    await page.locator(`[data-action="select-license-period"][data-id="${secondPeriodId}"]`).click();
    await expect(page.locator('#license-amend-form [name="capacity"]')).toHaveValue('5100');
    await page.locator('#license-transition-form [name="reason"]').fill('Cierre administrativo de fixture');
    await page.getByRole('button', { name: 'Cerrar período' }).click();
    await expect(page.locator('.license-detail .tag')).toContainText('CLOSED');

    await page.getByRole('button', { name: 'Crear período' }).click();
    const canceledName = 'Borrador 2029 para cancelar';
    const cancelForm = page.locator('#license-create-period');
    await cancelForm.locator('[name="name"]').fill(canceledName);
    await cancelForm.locator('[name="startDate"]').fill('2029-08-01T00:00');
    await cancelForm.locator('[name="endDate"]').fill('2029-12-01T00:00');
    await cancelForm.getByRole('button', { name: 'Guardar borrador' }).click();
    await expect(page.getByRole('heading', { name: canceledName, exact: true })).toBeVisible();
    await page.locator('#license-transition-form [name="reason"]').fill('Cancelación de borrador de prueba');
    await page.getByRole('button', { name: 'Cancelar período' }).click();
    await expect(page.locator('.license-detail .tag.suspended')).toContainText('CANCELLED');
    await expect(page.getByRole('status')).toContainText('El registro y su auditoría se conservaron');

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('AP-11-04b compara instituciones por período y evita conservar resultados de una selección anterior', async ({ page }) => {
    test.setTimeout(120_000);
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now(),startAt=now-24*60*60*1000,endAt=now+30*24*60*60*1000;
    await page.setViewportSize({width:1440,height:1050});await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario',{exact:true}).fill(platformAccount.username);await page.getByLabel('Contraseña',{exact:true}).fill(platformAccount.password);
    await page.getByRole('button',{name:'Iniciar sesión'}).click();await expect(page.getByRole('heading',{name:'Instituciones', exact:true})).toBeVisible();
    async function platformApi(path,method,body){return page.evaluate(async({path,method,body})=>{
      const cookie=document.cookie.split(';').map(v=>v.trim()).find(v=>v.startsWith('platform_csrf='))?.slice('platform_csrf='.length)||'';
      const response=await fetch(path,{method,credentials:'include',headers:{'Content-Type':'application/json','X-Platform-CSRF':decodeURIComponent(cookie),'X-Request-Id':crypto.randomUUID()},body:body===undefined?undefined:JSON.stringify(body)});
      return {status:response.status,body:await response.json().catch(()=>null)};
    },{path,method,body});}
    const cohorts=[];
    for(const [index,label] of ['A','B','C'].entries()){
      const slug=`ap11-compare-${label.toLowerCase()}-${suffix}`;
      const created=await platformApi('/api/v1/platform/tenants','POST',{idempotencyKey:crypto.randomUUID(),slug,name:`Comparación ${label} ${suffix}`,adminUsername:`admin_${slug}`,adminName:'Administrador de comparación'});
      expect(created.status,JSON.stringify(created.body)).toBe(201);
      const tenantId=created.body.tenantId;
      const period=await platformApi(`/api/v1/platform/tenants/${tenantId}/license-periods`,'POST',{idempotencyKey:crypto.randomUUID(),name:`Período ${label} ${suffix}`,timezone:'America/Bogota',startAt,endAt});
      expect(period.status,JSON.stringify(period.body)).toBe(201);
      const capacity=100*(index+1);
      const confirmed=await platformApi(`/api/v1/platform/tenants/${tenantId}/license-periods/${period.body.id}/confirm`,'POST',{expectedVersion:0,idempotencyKey:crypto.randomUUID(),capacity,effectiveAt:startAt,reason:'Fixture de comparación institucional'});
      expect(confirmed.status,JSON.stringify(confirmed.body)).toBe(200);
      cohorts.push({tenantId,periodId:period.body.id,name:`Comparación ${label} ${suffix}`,capacity});
    }
    const owner=new pg.Client({connectionString:process.env.DATABASE_URL});await owner.connect();
    try{
      const studentA=crypto.createHash('sha256').update(`ap11_cmp_A_${suffix}`).digest('hex');
      const studentB=crypto.createHash('sha256').update(`ap11_cmp_B_${suffix}`).digest('hex');
      const studentC=crypto.createHash('sha256').update(`ap11_cmp_C_${suffix}`).digest('hex');
      for(const [index,cohort] of cohorts.entries()){
        const students=[studentA,studentB,studentC].slice(0,index+1);
        for(const [studentIndex,student] of students.entries()){
          await owner.query(`INSERT INTO "${platformSchemaName}".license_activations
            (tenant_id,license_period_id,student_key,first_interaction_id,origin,activated_at,recorded_at,provenance)
            VALUES($1,$2,$3,$4,'WORKSHOP',$5,$5,'LIVE')`,[cohort.tenantId,cohort.periodId,student,`ap11_cmp_activation_${index}_${studentIndex}_${suffix}`,now]);
          for(const origin of studentIndex===0?['WORKSHOP','TUTOR']:['WORKSHOP']){
            const interaction=`ap11_cmp_receipt_${index}_${studentIndex}_${origin}_${suffix}`;
            await owner.query(`INSERT INTO "${platformSchemaName}".student_interaction_receipts
              (tenant_id,interaction_id,student_key,origin,resource_id,request_hash,accepted_at,recorded_at,license_period_id,period_resolution,activation_created)
              VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8,'ASSIGNED',$9)`,[cohort.tenantId,interaction,student,origin,`${origin.toLowerCase()}_${index}`,
              crypto.createHash('sha256').update(interaction).digest('hex'),now,cohort.periodId,origin==='WORKSHOP']);
          }
        }
        await owner.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,estimated_cost_usd,created_at,
          simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count,license_period_id)
          VALUES($1,$2,'tutor',$3,$4,100,50,0,20,0.25,$5,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1,$6)`,
          [`ap11_cmp_ai_${index}_${suffix}`,cohort.tenantId,index===1?'openai':'deepseek',index===1?'model-b':'deepseek-flash',now,cohort.periodId]);
      }
    }finally{await owner.end();}
    const compareHash=(first,second,query='')=>`#/comparison?pairCount=2&tenant0=${encodeURIComponent(first.tenantId)}&period0=${encodeURIComponent(first.periodId)}&tenant1=${encodeURIComponent(second.tenantId)}&period1=${encodeURIComponent(second.periodId)}&mode=FULL_PERIOD${query}`;
    await page.goto(`${baseUrl}/platform-admin.html${compareHash(cohorts[0],cohorts[1],'&provider=deepseek&run=true')}`);
    await expect(page.getByRole('heading',{name:'Comparar instituciones'})).toBeVisible();
    await expect(page.locator('.comparison-table tbody tr')).toHaveCount(2);
    const table=page.locator('.comparison-table');
    await expect(table).toContainText(cohorts[0].name);await expect(table).toContainText(cohorts[1].name);
    await expect(table).toContainText('Completitud no certificada');
    await expect(table).toContainText('100');await expect(table).toContainText('200');
    await expect(page.locator('.comparison-results .analytics-metric').filter({hasText:'Estudiantes-período activos'}).locator('strong')).toHaveText('3');
    await expect(page.locator('.comparison-results .analytics-metric').filter({hasText:'Tokens de IA'})).toContainText('150');
    await expect(page.getByText('Vista previa de los datos para exportar')).toBeVisible();
    await expect(page).toHaveURL(/provider=deepseek/);
    const evidenceDir=test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-04b');fs.mkdirSync(evidenceDir,{recursive:true});
    await page.screenshot({path:path.join(evidenceDir,'comparacion-desktop.png'),fullPage:true});
    const uxEvidence=test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-05');fs.mkdirSync(uxEvidence,{recursive:true});
    await page.screenshot({path:path.join(uxEvidence,'M10-comparacion.png'),fullPage:true});
    const contractLink=page.getByTestId('comparison-contract-link').first();
    await contractLink.click();
    await expect(page).toHaveURL(new RegExp(`#\\/licenses\\?tenantId=${cohorts[0].tenantId}.*periodId=${cohorts[0].periodId}.*returnTo=`));
    await expect(page.getByTestId('license-detail')).toContainText(cohorts[0].name);
    await expect(page.getByTestId('comparison-return')).toBeVisible();
    await page.screenshot({path:path.join(uxEvidence,'M09-licencia-desde-comparacion.png'),fullPage:true});
    await page.getByTestId('comparison-return').click();
    await expect.poll(()=>page.evaluate(()=>location.hash)).toMatch(/^#\/comparison\?.*run=true/);
    await expect(page.locator('.comparison-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.comparison-table')).toContainText(cohorts[1].name);
    await page.setViewportSize({width:768,height:960});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(768);
    await page.screenshot({path:path.join(evidenceDir,'comparacion-tablet.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({path:path.join(evidenceDir,'comparacion-movil.png'),fullPage:true});
    await page.setViewportSize({width:1440,height:1050});await page.reload();await expect(page.locator('.comparison-table tbody tr')).toHaveCount(2);
    await page.goto(`${baseUrl}/platform-admin.html${compareHash(cohorts[0],cohorts[2],'&run=true')}`);
    await expect(page.locator('.comparison-table tbody tr')).toHaveCount(2);await expect(page.locator('.comparison-table')).toContainText(cohorts[2].name);
    await expect(page.locator('.comparison-table')).not.toContainText(cohorts[1].name);
  });

  test('AP-11-UX-05 pagina el selector de comparación más allá de 100 y permite volver al par seleccionado', async ({ page }) => {
    test.setTimeout(120_000);
    const suffix=crypto.randomBytes(4).toString('hex'),firstPage=Array.from({length:51},(_,i)=>({id:`ux05_tenant_${String(i).padStart(3,'0')}_${suffix}`,name:`UX05 institución ${i}`,slug:`ux05-${i}-${suffix}`,status:'ACTIVE'}));
    const secondPage=Array.from({length:51},(_,i)=>({id:`ux05_tenant_${String(i+50).padStart(3,'0')}_${suffix}`,name:`UX05 institución ${i+50}`,slug:`ux05-${i+50}-${suffix}`,status:'ACTIVE'}));
    const periodFor=id=>({success:true,periods:[{id:`period_${id}`,tenantId:id,name:'Período demo',status:'CONFIRMED',startAt:Date.now()-86400000,endAt:Date.now()+86400000,timezone:'America/Bogota'}]});
    await page.setViewportSize({width:1280,height:900});await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario',{exact:true}).fill(platformAccount.username);await page.getByLabel('Contraseña',{exact:true}).fill(platformAccount.password);
    await page.getByRole('button',{name:'Iniciar sesión'}).click();await expect(page.getByRole('heading',{name:'Instituciones',exact:true})).toBeVisible();
    await page.route(url=>url.pathname==='/api/v1/platform/tenants'&&url.searchParams.has('offset'),async route=>{
      const url=new URL(route.request().url()),offset=Number(url.searchParams.get('offset')||0);
      const tenants=offset===0?firstPage:offset===50?secondPage:[];
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({tenants,limit:50,offset})});
    });
    await page.route('**/api/v1/platform/tenants/*/license-periods',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(periodFor(new URL(route.request().url()).pathname.split('/').at(-2)))}));
    await page.route('**/api/v1/platform/tenants/*',async route=>{
      if(route.request().method()!=='GET')return route.continue();
      const id=new URL(route.request().url()).pathname.split('/').at(-1);const row=[...firstPage,...secondPage].find(item=>item.id===id);
      if(row)return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({tenant:row})});
      return route.continue();
    });
    await page.goto(`${baseUrl}/platform-admin.html#/comparison?pairCount=2&mode=FULL_PERIOD`);
    await expect(page.getByRole('heading',{name:'Comparar instituciones'})).toBeVisible();
    await expect(page.getByRole('button',{name:'Cargar más instituciones'})).toBeEnabled();
    await page.getByRole('button',{name:'Cargar más instituciones'}).click();
    await expect(page.locator('[data-comparison-tenant="1"] option')).toHaveCount(101);
    await page.locator('[data-comparison-tenant="1"]').selectOption(secondPage[0].id);
    await expect(page.locator('[data-comparison-period="1"]')).toHaveValue(`period_${secondPage[0].id}`);
    await expect(page).toHaveURL(new RegExp(`tenant1=${secondPage[0].id}`));
    await page.reload();
    await expect(page.locator('[data-comparison-tenant="1"]')).toHaveValue(secondPage[0].id);
    await expect(page.locator('[data-comparison-period="1"]')).toHaveValue(`period_${secondPage[0].id}`);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  });

  test('AP-11-UX-05 acredita licencia en primera interacción de taller/tutor y reinicia el conteo por período', async ({page}) => {
    test.setTimeout(120_000);
    const suffix=crypto.randomBytes(5).toString('hex'),slug=`ap11-ux05-activation-${suffix}`,now=Date.now();
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario',{exact:true}).fill(platformAccount.username);await page.getByLabel('Contraseña',{exact:true}).fill(platformAccount.password);
    await page.getByRole('button',{name:'Iniciar sesión'}).click();await expect(page.getByRole('heading',{name:'Instituciones',exact:true})).toBeVisible();
    async function platformApi(path,method,body){return page.evaluate(async({path,method,body})=>{
      const cookie=document.cookie.split(';').map(v=>v.trim()).find(v=>v.startsWith('platform_csrf='))?.slice('platform_csrf='.length)||'';
      const response=await fetch(path,{method,credentials:'include',headers:{'Content-Type':'application/json','X-Platform-CSRF':decodeURIComponent(cookie),'X-Request-Id':crypto.randomUUID()},body:body===undefined?undefined:JSON.stringify(body)});
      return {status:response.status,body:await response.json().catch(()=>null)};
    },{path,method,body});}
    const created=await platformApi('/api/v1/platform/tenants','POST',{idempotencyKey:crypto.randomUUID(),slug,name:`AP11 UX05 ${suffix}`,adminUsername:`admin_${slug}`,adminName:'Administrador de activación'});
    expect(created.status,JSON.stringify(created.body)).toBe(201);const tenantId=created.body.tenantId;
    const activationLink=await platformApi(`/api/v1/platform/tenants/${tenantId}/initial-admin-link`,'POST',{password:platformAccount.password});
    expect(activationLink.status,JSON.stringify(activationLink.body)).toBe(200);
    const invitationToken=decodeURIComponent(new URL(activationLink.body.activationUrl).hash.match(/[?&]token=([^&]+)/)?.[1]||'');
    expect(invitationToken).toHaveLength(43);
    const activated=await platformApi('/api/v1/platform/activation/initial-admin','POST',{token:invitationToken,password:'AP11-UX05-Institution-password-2026!'});
    expect(activated.status,JSON.stringify(activated.body)).toBe(200);
    const harness=new E2EHarness();let owner,studentContext;
    try{
      await harness.start();await harness.ensureTenant(tenantId);
      const studentId=`usr_ap11ux05_${suffix}`,teacherId=`doc_ap11ux05_${suffix}`,facultyId=`fac_ap11ux05_${suffix}`,academicPeriodId=`prd_ap11ux05_${suffix}`,subjectId=`sub_ap11ux05_${suffix}`,sectionId=`sec_ap11ux05_${suffix}`,workshopId=`ws_ap11ux05_${suffix}`,assignmentId=`asg_ap11ux05_${suffix}`;
      const subjectConfig={knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],objective:'Resolver consultas de matemáticas básicas.',concepts:'Ecuaciones lineales',tutorRules:[],language:'es'};
      const workshopConfig={title:'Taller de activación UX05',objective:'Resolver una ecuación lineal.',competencyIds:['algebra'],evalMode:'Híbrida',knowledgeMode:'AI_ONLY',rubricCriteria:[{id:'resultado',name:'Resultado',weight:100,description:'Encuentra el valor correcto.'}],phases:[{name:'Ecuaciones',items:[{question:'Resuelve 2x = 8. ¿Cuánto vale x?',scenario:'Encuentra la incógnita de la ecuación.',expectedSolution:'x = 4',expectedAnswerRegexes:['4','cuatro'],mathVerification:{kind:'NUMERIC',expectedExpression:'4'},hints:['Despeja x dividiendo ambos miembros entre 2.'],explanation:'x = 8 / 2 = 4'}]}]};
      await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$3,$4,'Estudiante UX05','estudiante','local','ACTIVE',$5),($2,$3,$6,'Docente UX05','docente','local','ACTIVE',$5) ON CONFLICT(id) DO NOTHING`,[studentId,teacherId,tenantId,`${studentId}@fixture.invalid`,now,`${teacherId}@fixture.invalid`]);
      await harness.pool.query(`INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,'Facultad UX05',$1) ON CONFLICT(id) DO NOTHING`,[facultyId,tenantId]);
      await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,'Período académico UX05',TRUE,$3,$4) ON CONFLICT(id) DO NOTHING`,[academicPeriodId,tenantId,now-60000,now+86400000]);
      await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,$4,'Matemáticas UX05',3,$5::jsonb) ON CONFLICT(id) DO NOTHING`,[subjectId,tenantId,facultyId,subjectId,JSON.stringify(subjectConfig)]);
      await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'Grupo UX05',$4,'[]',$5) ON CONFLICT(id) DO NOTHING`,[sectionId,tenantId,subjectId,academicPeriodId,teacherId]);
      await harness.pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6) ON CONFLICT(id) DO NOTHING`,[`enr_${studentId}`,tenantId,studentId,subjectId,sectionId,now]);
      await harness.pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,$4,'PUBLISHED',1,$5::jsonb) ON CONFLICT(id) DO NOTHING`,[workshopId,tenantId,subjectId,workshopConfig.title,JSON.stringify(workshopConfig)]);
      await harness.pool.query(`INSERT INTO workshop_versions(id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,tenant_id,content_hash) VALUES($1,$2,1,$3,$4,'UX05 fixture',$5::jsonb,'tutor','evaluator',$6,'ux05_hash') ON CONFLICT(workshop_id,version_number) DO NOTHING`,[`wv_${workshopId}_1`,workshopId,now,teacherId,JSON.stringify(workshopConfig),tenantId]);
      await harness.pool.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status) VALUES($1,$2,$3,$4,1,0,FALSE,'Híbrida',75,$5,'PUBLISHED') ON CONFLICT(id) DO NOTHING`,[assignmentId,tenantId,workshopId,sectionId,now+86400000]);
      await seedTenantAiConfig(harness.pool, tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:1000000,monthlyBudgetUsd:50});
      const sessionToken=await harness.createSessionToken({tenantId,userId:studentId,email:`${studentId}@fixture.invalid`,role:'estudiante'});
      const sessionId=JSON.parse(Buffer.from(sessionToken.split('.')[1],'base64url').toString('utf8')).sid;
      const authFixtureState=await withTenant(harness.pool,tenantId,async client=>{
        const policy=(await client.query('SELECT app_tenant_auth_policy() AS value')).rows[0]?.value;
        const session=(await client.query(`SELECT s.auth_method,s.auth_policy_version,u.role,u.status AS user_status,t.status AS tenant_status
          FROM auth_sessions s JOIN users u ON u.tenant_id=s.tenant_id AND u.id=s.user_id
          JOIN tenants t ON t.id=s.tenant_id WHERE s.tenant_id=$1 AND s.id=$2 AND s.user_id=$3`,[tenantId,sessionId,studentId])).rows[0]||null;
        return {policy,session};
      });
      const period1End=Date.now()+30000,period2Start=period1End,period2End=period2Start+10*60*1000,period1Start=Date.now()-60000;
      async function createConfirmedPeriod(name,startAt,endAt){
        const createdPeriod=await platformApi(`/api/v1/platform/tenants/${tenantId}/license-periods`,'POST',{idempotencyKey:crypto.randomUUID(),name,timezone:'America/Bogota',startAt,endAt});
        expect(createdPeriod.status,JSON.stringify(createdPeriod.body)).toBe(201);
        const confirmed=await platformApi(`/api/v1/platform/tenants/${tenantId}/license-periods/${createdPeriod.body.id}/confirm`,'POST',{expectedVersion:0,idempotencyKey:crypto.randomUUID(),capacity:10,effectiveAt:startAt,reason:'Período de fixture E2E'});
        expect(confirmed.status,JSON.stringify(confirmed.body)).toBe(200);return createdPeriod.body.id;
      }
      const period1Id=await createConfirmedPeriod('Periodo UX05 uno',period1Start,period1End);
      const period2Id=await createConfirmedPeriod('Periodo UX05 dos',period2Start,period2End);
      owner=new pg.Client({connectionString:process.env.E2E_BASE_DATABASE_URL});await owner.connect();
      const studentKey=crypto.createHash('sha256').update(`${tenantId}\0${studentId}`).digest('hex');
      async function activationRows(){return (await owner.query(`SELECT license_period_id,count(*)::int AS used FROM "${platformSchemaName}".license_activations WHERE tenant_id=$1 AND student_key=$2 GROUP BY license_period_id`,[tenantId,studentKey])).rows;}
      studentContext=await page.context().browser().newContext();const studentPage=await studentContext.newPage();
      await studentContext.addCookies([{name:'at',value:sessionToken,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
      const appAuth=studentPage.waitForResponse(response=>new URL(response.url()).pathname==='/api/v1/auth/me');
      await studentPage.goto(`${harness.webUrl}/#/login`);const appAuthResponse=await appAuth;expect(appAuthResponse.status(),`${await appAuthResponse.text()} · ${JSON.stringify(authFixtureState)}`).toBe(200);
      await studentPage.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      await studentPage.goto(`${harness.webUrl}/#/estudiante/workshop/${assignmentId}`);
      await expect(studentPage.getByText('Resuelve 2x = 8. ¿Cuánto vale x?')).toBeVisible();
      expect(await activationRows()).toEqual([]);
      await studentPage.getByRole('textbox',{name:'Tu respuesta'}).fill('4');
      const workshopTurn=studentPage.waitForResponse(response=>response.request().method()==='POST'&&/\/api\/v1\/tutor\/sessions\/[^/]+\/turn$/.test(new URL(response.url()).pathname));
      await studentPage.getByRole('button',{name:'Enviar respuesta',exact:true}).click();
      const workshopResponse=await workshopTurn;expect(workshopResponse.status(),await workshopResponse.text()).toBe(200);
      await expect.poll(async()=>activationRows()).toEqual([expect.objectContaining({license_period_id:period1Id,used:1})]);
      const chat=async requestId=>studentPage.evaluate(async({subjectId,requestId})=>window.App.api.post('/api/v1/tutor/subject/chat',{subjectId,studentMessage:'Explícame cómo despejar la variable.',requestId}),{subjectId,requestId});
      const samePeriodTutor=await chat(`ux05_same_${suffix}`);expect(samePeriodTutor.success).toBe(true);
      expect(await activationRows()).toEqual([expect.objectContaining({license_period_id:period1Id,used:1})]);
      await page.waitForTimeout(Math.max(0,period2Start-Date.now()+200));
      const nextPeriodTutor=await chat(`ux05_next_${suffix}`);expect(nextPeriodTutor.success).toBe(true);
      const activations=await activationRows();expect(activations).toHaveLength(2);
      expect(activations).toEqual(expect.arrayContaining([expect.objectContaining({license_period_id:period1Id,used:1}),expect.objectContaining({license_period_id:period2Id,used:1})]));
      expect(harness.getAiRequestCount()).toBeGreaterThan(0);
      await page.goto(`${baseUrl}/platform-admin.html#/licenses?tenantId=${encodeURIComponent(tenantId)}&periodId=${encodeURIComponent(period1Id)}`);
      await expect(page.locator('.license-metrics .analytics-metric').filter({hasText:'Licencias utilizadas'}).locator('strong')).toHaveText('1');
      const evidenceDir=test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-05');fs.mkdirSync(evidenceDir,{recursive:true});
      await page.screenshot({path:path.join(evidenceDir,'M09-activacion-periodo-1.png'),fullPage:true});
      await page.goto(`${baseUrl}/platform-admin.html#/licenses?tenantId=${encodeURIComponent(tenantId)}&periodId=${encodeURIComponent(period2Id)}`);
      await expect(page.locator('.license-metrics .analytics-metric').filter({hasText:'Licencias utilizadas'}).locator('strong')).toHaveText('1');
      await page.screenshot({path:path.join(evidenceDir,'M09-activacion-periodo-2.png'),fullPage:true});
    }finally{if(owner)await owner.end();if(studentContext)await studentContext.close();await harness.stop();}
  });

  test('AP-11-05 consulta operación por institución, conserva filtros, enlaza auditoría y se adapta a móvil', async ({ page }) => {
    test.setTimeout(120_000);
    const suffix = crypto.randomBytes(5).toString('hex'), slug = `ap11-operations-${suffix}`;
    await page.setViewportSize({width:1440,height:1050});
    await page.goto(`${baseUrl}/platform-admin.html#/operations`);
    await page.getByLabel('Usuario',{exact:true}).fill(platformAccount.username);
    await page.getByLabel('Contraseña',{exact:true}).fill(platformAccount.password);
    await page.getByRole('button',{name:'Iniciar sesión'}).click();
    await expect(page.getByRole('heading',{name:'Operación y adopción'})).toBeVisible();
    async function platformApi(path,method,body){return page.evaluate(async({path,method,body})=>{
      const cookie=document.cookie.split(';').map(v=>v.trim()).find(v=>v.startsWith('platform_csrf='))?.slice('platform_csrf='.length)||'';
      const response=await fetch(path,{method,credentials:'include',headers:{'Content-Type':'application/json','X-Platform-CSRF':decodeURIComponent(cookie),'X-Request-Id':crypto.randomUUID()},body:body===undefined?undefined:JSON.stringify(body)});
      return {status:response.status,body:await response.json().catch(()=>null)};
    },{path,method,body});}
    const created=await platformApi('/api/v1/platform/tenants','POST',{idempotencyKey:crypto.randomUUID(),slug,name:`Operación ${suffix}`,adminUsername:`admin_${slug}`,adminName:'Administración de prueba'});
    expect(created.status,JSON.stringify(created.body)).toBe(201);
    const tenantId=created.body.tenantId, appSchema=platformSchemaName.slice(0,-'_platform_control'.length), now=Date.now();
    const owner=new pg.Client({connectionString:process.env.E2E_BASE_DATABASE_URL});await owner.connect();
    try {
      const studentKey=crypto.createHash('sha256').update(`ap11_operation_student_${suffix}`).digest('hex');
      const interactionId=`ap11_operation_interaction_${suffix}`;
      await owner.query(`INSERT INTO "${platformSchemaName}".student_interaction_receipts
        (tenant_id,interaction_id,student_key,origin,resource_id,request_hash,accepted_at,recorded_at,license_period_id,period_resolution,activation_created)
        VALUES($1,$2,$3,'TUTOR','resource_operations',$4,$5,$5,NULL,'NO_ACTIVE_PERIOD',false)`,
        [tenantId,interactionId,studentKey,crypto.createHash('sha256').update(interactionId).digest('hex'),now]);
      await owner.query(`INSERT INTO "${appSchema}".outbox_events(id,tenant_id,event_type,payload,status,created_at,processed_at)
        VALUES($1,$2,'test_operations_pending','{"privatePayload":"DO_NOT_RENDER"}','PENDING',$3,NULL)`,[`ap11_operation_outbox_${suffix}`,tenantId,now]);
      await owner.query(`INSERT INTO "${appSchema}".ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,estimated_cost_usd,created_at,simulated)
        VALUES($1,$2,'tutor','fixture','operations-test',1,1,0,123,0,$3,false)`,[`ap11_operation_ai_${suffix}`,tenantId,now]);
    } finally { await owner.end(); }
    const from=now-24*60*60*1000,to=now+1000;
    await page.goto(`${baseUrl}/platform-admin.html#/operations?from=${from}&to=${to}`);
    await expect(page.getByRole('heading',{name:'Operación y adopción'})).toBeVisible();
    const row=page.locator('.operations-table tbody tr').filter({hasText:`Operación ${suffix}`});
    await expect(row).toContainText('1 estudiantes');
    await expect(row).toContainText('Pend. publicación 1');
    await expect(row).toContainText('p50 123 ms');
    await expect(page.getByText('estudiantes con interacción aceptada',{exact:false})).toBeVisible();
    await expect(row).not.toContainText('DO_NOT_RENDER');
    await page.locator('#operations-tenant').selectOption(tenantId);
    await page.getByRole('button',{name:'Aplicar filtros'}).click();
    await expect(page).toHaveURL(new RegExp(`tenantId=${tenantId}`));
    await expect(page.locator('.operations-table tbody tr')).toHaveCount(1);
    await page.reload();
    await expect(page.locator('#operations-tenant')).toHaveValue(tenantId);
    await expect(page.locator('.operations-table tbody tr')).toContainText(`Operación ${suffix}`);
    const auditRequests=[];page.on('request',request=>{const url=new URL(request.url());if(url.pathname.endsWith('/api/v1/platform/audit'))auditRequests.push(url);});
    await page.locator('.operations-table tbody tr').getByRole('link',{name:'Auditoría'}).click();
    await expect(page).toHaveURL(new RegExp(`#\\/activity\\?tenantId=${tenantId}$`));
    await expect(page.getByRole('heading',{name:'Actividad y auditoría'})).toBeVisible();
    await expect(page.locator('#audit-tenant')).toHaveValue(tenantId);
    await page.locator('#audit-action').selectOption('TENANT_PROVISION_INITIAL_ADMIN');
    await page.getByRole('button',{name:'Aplicar filtros'}).click();
    await expect(page).toHaveURL(/action=TENANT_PROVISION_INITIAL_ADMIN/);
    await expect(page).toHaveURL(new RegExp(`tenantId=${tenantId}`));
    await expect(page.locator('.audit-table tbody tr')).toHaveCount(1);
    await expect(page.locator('.audit-table')).toContainText('Institución creada');
    await expect(page.locator('.audit-table')).toContainText(tenantId);
    expect(auditRequests.at(-1).searchParams.get('tenantId')).toBe(tenantId);
    await expect.poll(()=>auditRequests.at(-1)?.searchParams.get('action')).toBe('TENANT_PROVISION_INITIAL_ADMIN');
    expect(Number(auditRequests.at(-1).searchParams.get('from'))).toBeLessThan(Number(auditRequests.at(-1).searchParams.get('to')));
    const auditDownload=page.waitForEvent('download');await page.getByRole('button',{name:'Exportar resultados'}).click();
    const auditCsv=fs.readFileSync(await (await auditDownload).path(),'utf8');
    expect(auditCsv).toContain('TENANT_PROVISION_INITIAL_ADMIN');expect(auditCsv).toContain(tenantId);expect(auditCsv).not.toMatch(/password|token_hash|secret|prompt/i);
    await page.screenshot({path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-07/M08-auditoria-filtrada-desktop.png'),fullPage:true});
    await page.getByRole('link',{name:'Volver a operación'}).click();
    await expect(page.locator('#operations-tenant')).toHaveValue('');
    await page.screenshot({path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-05/operacion-desktop.png'),fullPage:true});
    await page.setViewportSize({width:768,height:960});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(768);
    await page.screenshot({path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-05/operacion-tablet.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({path: test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-05/operacion-movil.png'),fullPage:true});
  });

  test('AP-11-05 descarta respuestas obsoletas y ofrece estados vacío, error y reintento', async ({ page }) => {
    test.setTimeout(60_000);
    const from=Date.now()-7*24*60*60*1000,to=Date.now()+1000,tenantA='fixture-operation-a',tenantB='fixture-operation-b';
    const baseRow=(tenantId,name)=>({tenantId,name,status:'ACTIVE',operations:{authoring:{pending:0,startedInWindow:0,completedInWindow:0,failedInWindow:0},workshopGeneration:{pending:0,startedInWindow:0,completedInWindow:0,failedInWindow:0},documentExtraction:{pending:0,startedInWindow:0,completedInWindow:0,failedInWindow:0},courseKnowledge:{pending:0,startedInWindow:0,completedInWindow:0,failedInWindow:0},tutorTurns:{pending:0,startedInWindow:0,completedInWindow:0,failedInWindow:0},outboxPublication:{pendingPublication:0,eventsCreated:0,publishedInWindow:0}},adoption:{activeStudents:1,interactions:1,workshopStudents:1,tutorStudents:0,reinforcementStudents:0,licensedStudents:0},aiLatency:{samples:1,p50Ms:10,p95Ms:20}});
    const rowA=baseRow(tenantA,'Institución Operativa A'),rowB=baseRow(tenantB,'Institución Operativa B');
    const snapshot=rows=>({success:true,generatedAt:to,asOf:to,window:{from,to,timezone:'America/Bogota'},tenantCount:rows.length,truncated:false,tenants:rows,quality:{adoptionBasis:'ACCEPTED_INTERACTION_PSEUDONYMOUS_STUDENT_KEY',accountActivity:'NOT_AVAILABLE',outboxIsPgBossBacklog:false,aiLatencyBasis:'RECORDED_NON_SIMULATED_CALLS'}});
    let releaseA,signalA; const gateA=new Promise(resolve=>{releaseA=resolve;}),startedA=new Promise(resolve=>{signalA=resolve;});
    let fail=false,empty=false;
    await page.route('**/api/v1/platform/tenants?limit=100&offset=0',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({tenants:[{id:tenantA,name:rowA.name},{id:tenantB,name:rowB.name}]})}));
    await page.route('**/api/v1/platform/analytics/operations?*',async route=>{
      const query=new URL(route.request().url()).searchParams,selected=query.get('tenantId');
      if(selected===tenantA){signalA();await gateA;return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(snapshot([rowA]))});}
      if(fail)return route.fulfill({status:503,contentType:'application/problem+json',body:JSON.stringify({title:'PLATFORM_OPERATIONS_UNAVAILABLE',detail:'Fallo temporal de operación.'})});
      const rows=empty?[]:selected===tenantB?[rowB]:[rowA,rowB];
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(snapshot(rows))});
    });
    await page.goto(`${baseUrl}/platform-admin.html#/operations?from=${from}&to=${to}`);
    await page.getByLabel('Usuario',{exact:true}).fill(platformAccount.username);await page.getByLabel('Contraseña',{exact:true}).fill(platformAccount.password);
    await page.getByRole('button',{name:'Iniciar sesión'}).click();await expect(page.locator('.operations-table tbody tr')).toHaveCount(2);
    await page.locator('#operations-tenant').selectOption(tenantA);await page.getByRole('button',{name:'Aplicar filtros'}).click();await startedA;
    await expect(page.getByRole('status')).toContainText('Consultando actividad operacional agregada');
    await page.locator('#operations-tenant').selectOption(tenantB);await page.getByRole('button',{name:'Aplicar filtros'}).click();
    await expect(page.locator('.operations-table tbody tr')).toHaveCount(1);await expect(page.locator('.operations-table')).toContainText(rowB.name);
    releaseA();await expect(page.locator('.operations-table')).toContainText(rowB.name);await expect(page.locator('.operations-table')).not.toContainText(rowA.name);
    fail=true;await page.locator('[data-action="retry-operations"]').click();await expect(page.getByRole('status')).toContainText('Fallo temporal de operación');
    await expect(page.locator('.operations-table')).toContainText(rowB.name);
    fail=false;await page.getByRole('button',{name:'Reintentar'}).click();await expect(page.getByRole('status')).toHaveCount(0);
    empty=true;await page.evaluate(()=>{location.hash='#/operations';});await expect(page.getByText('No hay instituciones que coincidan con este filtro en el corte consultado.')).toBeVisible();
  });

  test('AP-11-UX-01 el catálogo autenticado entrega estados agregados sin credenciales', async ({ page }) => {
    test.setTimeout(60_000);
    const slug = `ux01-e2e-${crypto.randomBytes(4).toString('hex')}`;
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Crear institución' }).click();
    await page.getByLabel('Nombre institucional').fill('Institución Resumen UX01');
    await page.getByLabel('Identificador URL (slug)').fill(slug);
    await page.getByLabel('Usuario del primer administrador').fill(`admin.${slug}`);
    await page.getByLabel('Nombre del primer administrador').fill('Administración UX01');
    await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
    await expect(page.getByRole('heading', { name: 'Institución Resumen UX01' })).toBeVisible();
    const result = await page.evaluate(async () => {
      const response = await fetch('/api/v1/platform/tenants?limit=100&offset=0', { credentials: 'include' });
      return { status: response.status, body: await response.json() };
    });
    expect(result.status).toBe(200);
    const row = result.body.tenants.find(item => item.slug === slug);
    expect(row?.aiSummary).toEqual({ status: 'NOT_CONFIGURED' });
    expect(row?.accessSummary).toEqual({ mode: 'LOCAL', providerStatus: 'NOT_REQUIRED', configured: true });
    const json = JSON.stringify(result.body);
    expect(json).not.toMatch(/api_key_enc|client_secret_encrypted|encrypted-secret/i);
  });

  test('AP-11-UX-02 catálogo M02 muestra datos, estados parciales, reintento y responsive', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    const slug = `ux02-e2e-${crypto.randomBytes(4).toString('hex')}`;
    await page.getByRole('button', { name: 'Crear institución' }).click();
    await page.getByLabel('Nombre institucional').fill('Institución M02 UX02');
    await page.getByLabel('Identificador URL (slug)').fill(slug);
    await page.getByLabel('Usuario del primer administrador').fill(`admin.${slug}`);
    await page.getByLabel('Nombre del primer administrador').fill('Administración UX02');
    await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
    await expect(page.getByRole('heading', { name: 'Institución M02 UX02' })).toBeVisible();
    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    let row = page.locator('.tenant-row').filter({ hasText: slug });
    await expect(row).toBeVisible();
    await expect(row).toContainText('En preparación');
    await expect(row).toContainText('Sin configurar');
    await expect(row).toContainText('Usuario y contraseña');
    await expect(row).toContainText('Sin consumo registrado');
    for (const [width, height, image] of [[1440, 1000, 'catalogo-escritorio.png'], [768, 1024, 'catalogo-tableta.png'], [390, 844, 'catalogo-movil.png']]) {
      await page.setViewportSize({ width, height });
      await expect(row).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const responsiveLayout = await row.evaluate(element => {
        const cell = element.querySelector('td[data-label="Proveedor IA"]');
        const style = getComputedStyle(cell);
        const columns = style.gridTemplateColumns.split(' ');
        const firstValue = cell.firstElementChild.getBoundingClientRect();
        const cellRect = cell.getBoundingClientRect();
        return { rowDisplay: getComputedStyle(element).display, cellDisplay: style.display, firstColumn: parseFloat(columns[0]), valueLeft: firstValue.left, cellLeft: cellRect.left };
      });
      if (width > 900) expect(responsiveLayout.rowDisplay).toBe('table-row');
      else {
        expect(responsiveLayout.rowDisplay).toBe('block');
        expect(responsiveLayout.cellDisplay).toBe('grid');
        expect(responsiveLayout.valueLeft).toBeGreaterThan(responsiveLayout.cellLeft + responsiveLayout.firstColumn);
      }
      const screenshotDir = test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-02');
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, image), fullPage: true });
    }

    let signalFirst;
    let releaseFirst;
    const firstUsageStarted = new Promise(resolve => { signalFirst = resolve; });
    const firstUsageGate = new Promise(resolve => { releaseFirst = resolve; });
    let usageCalls = 0;
    const catalogTenantId = await row.getAttribute('data-id');
    await page.route('**/api/v1/platform/analytics/usage/summary?*', async route => {
      usageCalls++;
      if (usageCalls === 1) {
        signalFirst();
        await firstUsageGate;
        return route.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ title: 'PLATFORM_ANALYTICS_UNAVAILABLE', detail: 'Analítica temporalmente no disponible.' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        success: true, asOf: Date.now(), timezone: 'America/Bogota', quality: { truncated: false, simulatedIncluded: false },
        groups: [{ tenantId: catalogTenantId, calls: 2, inputTokens: 100, outputTokens: 220, knownInputCalls: 2, knownOutputCalls: 2, estimatedCostUsd: 0.03, knownCostCalls: 2 }]
      }) });
    });
    await page.getByRole('button', { name: 'Actualizar' }).click();
    await firstUsageStarted;
    await expect(row).toContainText('Consultando consumo');
    releaseFirst();
    await expect(row).toContainText('Consumo no disponible');
    await page.getByRole('button', { name: 'Reintentar consumo' }).click();
    await expect(row).toContainText('320 tokens');
    await expect(row).toContainText('0,03');
    expect(usageCalls).toBe(2);

    await page.unroute('**/api/v1/platform/analytics/usage/summary?*');
    await page.route('**/api/v1/platform/analytics/usage/summary?*', route => route.fulfill({ status: 403, contentType: 'application/problem+json', body: JSON.stringify({ title: 'FORBIDDEN', detail: 'Analítica no autorizada.' }) }));
    await page.getByRole('button', { name: 'Actualizar' }).click();
    await expect(row).toContainText('Sin permiso analítico');
    await expect(page.getByRole('button', { name: 'Reintentar consumo' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Ver institución' })).toBeVisible();
  });

  test('AP-11-UX-06 descarga CSV con sesión real desde la API local', async ({ page }) => {
    test.setTimeout(60_000);
    const exportRequests = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname.endsWith('/api/v1/platform/analytics/usage/export')) exportRequests.push(url);
    });
    await page.goto(`${baseUrl}/platform-admin.html#/overview`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Tu plataforma, en perspectiva' })).toBeVisible();
    await page.getByRole('link', { name: 'Consumo y costos' }).click();
    await expect(page.getByRole('heading', { name: 'Consumo y costos de IA' })).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Exportar reporte' }).click()
    ]);
    expect(download.suggestedFilename()).toMatch(/^daniela-consumo-ia-\d{4}-\d{2}-\d{2}\.csv$/);
    const csv = fs.readFileSync(await download.path(), 'utf8');
    expect(csv).toContain('"Fecha UTC"');
    expect(csv).toContain('"Institución"');
    expect(csv).not.toMatch(/student-secret|prompt|respuesta|api.?key/i);
    expect(exportRequests).toHaveLength(1);
    expect(exportRequests[0].searchParams.has('from')).toBe(true);
    expect(exportRequests[0].searchParams.has('to')).toBe(true);
  });

  test('AP-11-UX-03 ficha institucional conserva el tenant en seis pestañas, período y retorno', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    async function createTenant(label) {
      const slug = `ux03-${label}-${crypto.randomBytes(4).toString('hex')}`;
      const response = await page.evaluate(async ({ slug, label }) => {
        const csrf = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('platform_csrf='))?.slice('platform_csrf='.length) || '';
        const result = await fetch('/api/v1/platform/tenants', { method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Platform-CSRF': decodeURIComponent(csrf), 'X-Request-Id': crypto.randomUUID() },
          body: JSON.stringify({ idempotencyKey: crypto.randomUUID(), slug, name: `Institución UX03 ${label}`,
            adminUsername: `admin_${slug}`, adminName: `Administración UX03 ${label}` }) });
        return { status: result.status, body: await result.json() };
      }, { slug, label });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return { id: response.body.tenantId, slug };
    }

    const tenantA = await createTenant('A');
    const tenantB = await createTenant('B');
    const evidenceDir = test.info().outputPath('docs/plans/administracion-plataforma/2026-12-01/evidence/AP-11/AP-11-UX-03');
    fs.mkdirSync(evidenceDir, { recursive: true });
    const observed = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/v1/platform/tenants/') || url.pathname.startsWith('/api/v1/platform/audit') || url.pathname.startsWith('/api/v1/platform/analytics/usage/')) observed.push(url);
    });

    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA.id)}/general`);
    await expect(page.getByTestId('tenant-context')).toContainText(`Institución UX03 A`);
    for (const label of ['General', 'Licencias y períodos', 'IA y cuotas', 'Autenticación', 'Consumo y costos', 'Actividad']) {
      await expect(page.getByRole('tab', { name: label, exact: true })).toBeVisible();
    }

    const configFormA = page.locator('#tenant-config');
    const currentVersionA = Number(await configFormA.locator('[name="expectedVersion"]').inputValue());
    await configFormA.locator('[name="name"]').fill('Institución UX03 A Configurada');
    await configFormA.locator('[name="expectedVersion"]').evaluate((input, version) => { input.value = version; }, String(currentVersionA + 1000));
    const staleSaveResponse = page.waitForResponse(response => response.url().includes(`/tenants/${tenantA.id}/configuration`) && response.request().method() === 'PATCH');
    await configFormA.getByRole('button', { name: 'Guardar configuración' }).click();
    const staleSave = await staleSaveResponse;
    console.log(`UX03 stale configuration response=${staleSave.status()} version=${currentVersionA}`);
    await expect(page.locator('.notice').filter({ hasText: 'cambió en otra sesión' })).toBeVisible();
    await expect(page.locator('#config-name')).toHaveValue('Institución UX03 A Configurada');
    await configFormA.getByRole('button', { name: 'Guardar configuración' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Configuración guardada' })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('tenant-context')).toContainText('Institución UX03 A Configurada');
    await page.screenshot({ path: path.join(evidenceDir, 'M03-ficha-general.png'), fullPage: true });
    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantB.id)}/general`);
    await page.locator('#config-name').fill('Institución UX03 B Configurada');
    await page.getByRole('button', { name: 'Guardar configuración' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Configuración guardada' })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('tenant-context')).toContainText('Institución UX03 B Configurada');
    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA.id)}/general`);
    await expect(page.getByTestId('tenant-context')).toContainText('Institución UX03 A Configurada');

    await page.getByRole('tab', { name: 'IA y cuotas' }).click();
    await expect(page).toHaveURL(new RegExp(`/institutions/${tenantA.id}/ai$`));
    await expect(page.locator('#tenant-ai-config')).toBeVisible();
    await page.screenshot({ path: path.join(evidenceDir, 'M04-ia-cuotas.png'), fullPage: true });
    await page.getByRole('tab', { name: 'Autenticación' }).click();
    await expect(page).toHaveURL(new RegExp(`/institutions/${tenantA.id}/auth$`));
    await expect(page.locator('#tenant-auth-policy')).toBeVisible();
    await page.screenshot({ path: path.join(evidenceDir, 'M05-autenticacion.png'), fullPage: true });

    await page.getByRole('tab', { name: 'Licencias y períodos' }).click();
    await expect(page).toHaveURL(new RegExp(`/institutions/${tenantA.id}/licenses$`));
    await expect(page.locator('[data-tenant-panel-context="licenses"]')).toHaveAttribute('data-tenant-id', tenantA.id);
    await page.locator('[data-action="new-license-period"]').click();
    const periodForm = page.locator('#license-create-period');
    await periodForm.locator('[name="name"]').fill('Período contractual UX03 A');
    await periodForm.locator('[name="startDate"]').fill('2027-08-01T00:00');
    await periodForm.locator('[name="endDate"]').fill('2027-11-30T23:59');
    await periodForm.locator('[name="contractReference"]').fill('ux03-fixture-a');
    await periodForm.getByRole('button', { name: 'Guardar borrador' }).click();
    await expect(page).toHaveURL(new RegExp(`/institutions/${tenantA.id}/licenses\\?periodId=.+`));
    await expect(page.getByRole('heading', { name: 'Período contractual UX03 A' })).toBeVisible();
    const periodId = new URL(page.url()).hash.match(/periodId=([^&]+)/)?.[1];
    expect(periodId).toBeTruthy();
    await page.reload();
    await expect(page.locator('[data-tenant-panel-context="licenses"]')).toHaveAttribute('data-tenant-id', tenantA.id);
    await expect(page.getByRole('heading', { name: 'Período contractual UX03 A' })).toBeVisible();
    await page.screenshot({ path: path.join(evidenceDir, 'M09-licencias-contextuales.png'), fullPage: true });

    await page.getByRole('tab', { name: 'Consumo y costos' }).click();
    await expect(page).toHaveURL(new RegExp(`/institutions/${tenantA.id}/usage(?:\\?.*)?$`));
    await expect(page.locator('#analytics-tenant')).toHaveValue(tenantA.id);
    await expect(page.getByRole('heading', { name: 'Consumo de IA y costos' })).toBeVisible();
    await expect(page.locator('.usage-primary-metrics')).toBeVisible();
    await expect(page.locator('.usage-secondary-metrics')).toBeVisible();
    await expect(page.locator('.platform-footer')).toContainText('se limita a la institución seleccionada');
    await expect(page.locator('.platform-footer')).not.toContainText('Los datos analíticos son globales');
    const tenantAAnalytics = observed.filter(url => url.pathname.includes('/analytics/usage/'));
    expect(tenantAAnalytics.length).toBeGreaterThan(0);
    expect(tenantAAnalytics.every(url => url.searchParams.get('tenantId') === tenantA.id)).toBe(true);
    await page.screenshot({ path: path.join(evidenceDir, 'E02-consumo-institucional.png'), fullPage: true });

    await page.getByRole('tab', { name: 'Actividad' }).click();
    await expect(page).toHaveURL(new RegExp(`/institutions/${tenantA.id}/audit$`));
    await expect(page.getByRole('heading', { name: 'Actividad y auditoría' })).toBeVisible();
    expect(observed.some(url => url.pathname.endsWith('/audit') && url.searchParams.get('tenantId') === tenantA.id)).toBe(true);
    await page.screenshot({ path: path.join(evidenceDir, 'M08-actividad-institucional.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantB.id)}/usage`);
    await expect(page.locator('#analytics-tenant')).toHaveValue(tenantB.id);
    await expect(page.getByTestId('tenant-context')).toContainText('Institución UX03 B');
    await page.goto(`${baseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA.id)}/usage`);
    await expect(page.locator('#analytics-tenant')).toHaveValue(tenantA.id);
    await expect(page.getByTestId('tenant-context')).toContainText('Institución UX03 A');
    await expect(page.locator('#analytics-filters')).toHaveAttribute('data-tenant-context-id', tenantA.id);

    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    await expect(page).toHaveURL(/#\/institutions(?:\?.*)?$/);
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();
  });
});
