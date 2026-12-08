import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { withPlatformRuntimeRole } from '../apps/api/test/helpers/platform-role.js';
import { loadPlatformConfig } from '../apps/api/dist/config/platform-config.js';
import { createPlatformApp } from '../apps/api/dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';
import { config as apiConfig } from '../apps/api/dist/config.js';
import { E2EHarness } from './fixtures/harness.js';

test.describe('PA07 acceso de piloto por institución', () => {
  let harness;
  let platformServer;
  let platformBaseUrl;
  let platformAccount;
  let releasePlatformFixture;
  let platformFixturePromise;
  let savedEnvironment;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    const platformSchemaName = process.env.E2E_PLATFORM_SCHEMA;
    if (!platformSchemaName) throw new Error('E2E_PLATFORM_SCHEMA no fue creado por el setup desechable.');

    savedEnvironment = Object.fromEntries([
      'APP_KEK', 'AUTH_ACCESS_DISCOVERY_ENABLED', 'AUTH_ACCESS_HMAC_KEYS_JSON',
      'AUTH_ACCESS_HMAC_ACTIVE_KEY_ID', 'PUBLIC_AUTH_ORIGIN'
    ].map(key => [key, process.env[key]]));
    process.env.APP_KEK = 'PA07 disposable fixture encryption key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ pa07e2e: crypto.randomBytes(32).toString('hex') });
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'pa07e2e';

    harness = new E2EHarness();
    await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN = harness.webUrl;
    apiConfig.ALLOWED_ORIGINS = [...new Set(`${apiConfig.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(value => value.trim()).filter(Boolean))].join(',');

    let signalReady;
    const ready = new Promise(resolve => { signalReady = resolve; });
    platformFixturePromise = withPlatformRuntimeRole(process.env.TEST_DATABASE_URL, platformSchemaName, async ({ pool, connectionString }) => {
      const probe = net.createServer();
      const port = await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
          const value = probe.address().port;
          probe.close(error => error ? reject(error) : resolve(value));
        });
      });
      platformBaseUrl = `http://127.0.0.1:${port}`;
      platformAccount = { username: `pa07-platform-${crypto.randomBytes(4).toString('hex')}`, password: 'PA07-local-fixture-password-2026!' };
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: platformBaseUrl, PLATFORM_COOKIE_SECURE: 'false', APP_KEK: process.env.APP_KEK });
      await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'create', ...platformAccount });
      await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'reset-password', ...platformAccount });
      const app = createPlatformApp(pool, config);
      app.get('/platform-admin.html', (_req, res) => {
        const html = fs.readFileSync(path.resolve('dist/platform-admin.html'), 'utf8')
          .replace('data-platform-api-base=""', `data-platform-api-base="${platformBaseUrl}"`);
        res.type('html').send(html);
      });
      app.use(express.static(path.resolve('dist'), { fallthrough: true, index: false, etag: false, maxAge: 0 }));
      platformServer = await new Promise((resolve, reject) => {
        const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
        listener.once('error', reject);
      });
      signalReady();
      await new Promise(resolve => { releasePlatformFixture = resolve; });
    });
    await ready;
  });

  test.afterAll(async () => {
    platformServer?.closeAllConnections?.();
    if (platformServer?.listening) await new Promise(resolve => platformServer.close(resolve));
    releasePlatformFixture?.();
    await platformFixturePromise;
    if (harness) await harness.stop();
    for (const [key, value] of Object.entries(savedEnvironment || {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('PA07-T01: superadmin configura A/B, recupera cambios y admin institucional emite/revoca acceso una vez', async ({ context, page }) => {
    test.setTimeout(150_000);
    await page.goto(`${platformBaseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(platformAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(platformAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Instituciones', exact: true })).toBeVisible();

    async function createInstitution(slug, name) {
      await page.getByRole('button', { name: 'Crear institución' }).click();
      await page.getByLabel('Nombre institucional').fill(name);
      await page.getByLabel('Identificador URL (slug)').fill(slug);
      await page.getByLabel('Usuario del primer administrador').fill(`admin.${slug}`);
      await page.getByLabel('Nombre del primer administrador').fill(`Administración ${slug}`);
      await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      const match = new URL(page.url()).hash.match(/^#\/institutions\/([^/]+)\/general$/);
      expect(match, 'la ficha conserva el identificador de tenant').toBeTruthy();
      return match[1];
    }

    const suffix = crypto.randomBytes(4).toString('hex');
    const tenantA = await createInstitution(`pa07-a-${suffix}`, 'PA07 Institución A');
    await page.getByRole('button', { name: 'Emitir enlace' }).click();
    await page.getByLabel('Confirma la contraseña global').fill(platformAccount.password);
    await page.getByRole('button', { name: 'Confirmar y emitir' }).click();
    const activationUrl = await page.locator('#activation-url').textContent();
    expect(activationUrl).toContain('/platform-admin.html#/platform/activate?token=');
    await page.goto(activationUrl);
    await expect(page.getByRole('heading', { name: 'Define la contraseña institucional' })).toBeVisible();
    const initialAdminPassword = 'PA07-Institution-admin-password-2026!';
    await page.getByLabel('Nueva contraseña').fill(initialAdminPassword);
    await page.getByLabel('Confirma la contraseña').fill(initialAdminPassword);
    await page.getByRole('button', { name: 'Activar acceso' }).click();
    await expect(page.getByRole('heading', { name: 'PA07 Institución A', exact: true })).toBeVisible();
    await page.goto(`${platformBaseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA)}/auth`);
    await page.getByRole('tab', { name: 'Autenticación' }).click();
    const policyA = page.locator('#tenant-poc-access');
    await expect(policyA).toBeVisible();
    await policyA.locator('[name="enabled"]').check();
    await policyA.locator('[name="allowInstitutionalHandoff"]').check();
    await policyA.locator('[name="startsAt"]').fill(await page.evaluate(() => {
      const d = new Date(Date.now() - 5 * 60_000);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }));
    await policyA.locator('[name="endsAt"]').fill(await page.evaluate(() => {
      const d = new Date(Date.now() + 48 * 60 * 60_000);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }));
    await policyA.getByRole('button', { name: 'Guardar acceso temporal' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Acceso temporal guardado y leído nuevamente' })).toBeVisible();
    await expect(policyA.locator('[name="enabled"]')).toBeChecked();
    await page.reload();
    await expect(page.locator('#tenant-poc-access')).toBeVisible();
    await expect(page.locator('#tenant-poc-access [name="enabled"]')).toBeChecked();
    await expect(page.locator('#tenant-poc-access [name="allowInstitutionalHandoff"]')).toBeChecked();

    const stalePage = await context.newPage();
    await stalePage.goto(`${platformBaseUrl}/platform-admin.html#/institutions/${encodeURIComponent(tenantA)}/auth`);
    const staleForm = stalePage.locator('#tenant-poc-access');
    await expect(staleForm).toBeVisible();
    const oldVersion = await staleForm.getAttribute('data-version');
    expect(oldVersion).toBeTruthy();

    await page.locator('#tenant-poc-access [name="endsAt"]').fill(await page.evaluate(() => {
      const d = new Date(Date.now() + 60 * 60 * 60_000);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }));
    await page.locator('#tenant-poc-access').getByRole('button', { name: 'Guardar acceso temporal' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Acceso temporal guardado y leído nuevamente' })).toBeVisible();

    await staleForm.locator('[name="endsAt"]').fill(await stalePage.evaluate(() => {
      const d = new Date(Date.now() + 72 * 60 * 60_000);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }));
    await staleForm.getByRole('button', { name: 'Guardar acceso temporal' }).click();
    await expect(stalePage.locator('[data-form-message]')).toContainText('cambió en otra sesión');
    await stalePage.getByRole('button', { name: 'Actualizar' }).click();
    await expect(stalePage.locator('#tenant-poc-access [name="enabled"]')).toBeChecked();
    await stalePage.close();

    await page.getByRole('button', { name: 'Volver al catálogo' }).click();
    const tenantB = await createInstitution(`pa07-b-${suffix}`, 'PA07 Institución B');
    await page.getByRole('tab', { name: 'Autenticación' }).click();
    const policyB = page.locator('#tenant-poc-access');
    await expect(policyB).toBeVisible();
    await expect(policyB.locator('[name="enabled"]')).not.toBeChecked();
    await expect(policyB.locator('[name="allowInstitutionalHandoff"]')).not.toBeChecked();
    await page.reload();
    await expect(page.locator('#tenant-poc-access [name="enabled"]')).not.toBeChecked();

    const adminId = `pa07admin_${suffix}`;
    const teacherId = `pa07teacher_${suffix}`;
    const adminToken = await harness.createSessionToken({ tenantId: tenantA, userId: adminId, email: `admin-${suffix}@${tenantA}.test`, role: 'admin' });
    await harness.createSessionToken({ tenantId: tenantA, userId: teacherId, email: `teacher-${suffix}@${tenantA}.test`, role: 'docente' });
    const tenantPage = await context.newPage();
    await tenantPage.context().addCookies([{ name: 'at', value: adminToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
    await tenantPage.goto(`${harness.webUrl}/#/admin/users`);
    await tenantPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
    const teacherRow = tenantPage.locator('tr').filter({ hasText: `teacher-${suffix}@${tenantA}.test` });
    await expect(teacherRow).toBeVisible();
    await teacherRow.getByRole('button', { name: 'Gestionar', exact: true }).click();
    await expect(tenantPage.getByTestId('pilot-grant-state')).toContainText('aún no tiene una concesión');
    await tenantPage.getByRole('button', { name: 'Emitir código de acceso' }).click();
    const oneTime = tenantPage.getByTestId('pilot-grant-one-time');
    await expect(oneTime).toBeVisible();
    const token = await oneTime.getByLabel('Código de acceso PoC').inputValue();
    expect(token.length).toBeGreaterThan(20);
    await tenantPage.getByRole('contentinfo').getByRole('button', { name: 'Cerrar' }).click();
    await page.reload();
    await tenantPage.reload();
    await tenantPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
    const reloadedTeacherRow = tenantPage.locator('tr').filter({ hasText: `teacher-${suffix}@${tenantA}.test` });
    await reloadedTeacherRow.getByRole('button', { name: 'Gestionar', exact: true }).click();
    await expect(tenantPage.getByTestId('pilot-grant-state')).toContainText('Pendiente');
    expect(await tenantPage.getByTestId('pilot-grant-state').innerText()).not.toContain(token);
    await tenantPage.getByRole('button', { name: 'Revocar concesión' }).click();
    await expect(tenantPage.getByRole('status').filter({ hasText: 'Concesión PoC revocada' })).toBeVisible();
    await tenantPage.reload();
    await tenantPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await tenantPage.locator('tr').filter({ hasText: `teacher-${suffix}@${tenantA}.test` }).getByRole('button', { name: 'Gestionar', exact: true }).click();
    await expect(tenantPage.getByTestId('pilot-grant-state')).toContainText('Revocada');
    await expect(tenantPage.getByTestId('pilot-grant-state')).not.toContainText(token);
    await tenantPage.close();
    expect(tenantB).not.toBe(tenantA);
  });
});
