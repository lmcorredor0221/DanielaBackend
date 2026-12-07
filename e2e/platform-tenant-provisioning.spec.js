import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import pg from 'pg';
import { withPlatformRuntimeRole } from '../apps/api/test/helpers/platform-role.js';
import { loadPlatformConfig } from '../apps/api/dist/config/platform-config.js';
import { assertPlatformDbRole } from '../apps/api/dist/db/platform-pool.js';
import { createPlatformApp } from '../apps/api/dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';
import { handleLocalLogin } from '../apps/api/dist/security/oidc.js';

test.describe('AP-07-01 persistencia multitenant con usuario y contraseña', () => {
  let fixtureDone;
  let fixturePromise;
  let server;
  let baseUrl;
  let globalAccount;
  let controlSchema;
  let platformApp;
  let port;

  async function listen(app, listenPort) {
    return new Promise((resolve, reject) => {
      const listener = app.listen(listenPort, '127.0.0.1', () => resolve(listener));
      listener.once('error', reject);
    });
  }

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    const platformSchemaName = process.env.E2E_PLATFORM_SCHEMA;
    if (!platformSchemaName) throw new Error('E2E_PLATFORM_SCHEMA no fue creado por el setup desechable.');
    controlSchema = platformSchemaName;
    let ready;
    const serverReady = new Promise(resolve => { ready = resolve; });
    fixturePromise = withPlatformRuntimeRole(process.env.TEST_DATABASE_URL, platformSchemaName, async ({ pool, connectionString }) => {
      port = await new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
          const value = probe.address().port;
          probe.close(error => error ? reject(error) : resolve(value));
        });
      });
      baseUrl = `http://127.0.0.1:${port}`;
      globalAccount = { username: 'e2e_platform_admin', password: 'E2E-local-password-safe-2026!' };
      const config = loadPlatformConfig({
        NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_PORT: String(port), PLATFORM_ALLOWED_ORIGINS: baseUrl, PLATFORM_COOKIE_SECURE: 'false'
      });
      await assertPlatformDbRole(pool, platformSchemaName);
      await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'create', ...globalAccount });
      await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'reset-password', ...globalAccount });
      platformApp = createPlatformApp(pool, config);
      platformApp.get('/platform-admin.html', (_req, res) => {
        const html = fs.readFileSync(path.resolve('dist/platform-admin.html'), 'utf8')
          .replace('data-platform-api-base=""', `data-platform-api-base="${baseUrl}"`);
        res.type('html').send(html);
      });
      platformApp.use(express.static(path.resolve('dist'), { fallthrough: true, index: false, etag: false, maxAge: 0 }));
      server = await listen(platformApp, port);
      ready();
      await new Promise(resolve => { fixtureDone = resolve; });
    });
    await serverReady;
  });

  test.afterAll(async () => {
    server?.closeAllConnections?.();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    fixtureDone?.();
    await fixturePromise;
  });

  test('crea dos instituciones desde la consola, activa sus admins y conserva configuración tras reiniciar API', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(`${baseUrl}/platform-admin.html`);
    await page.getByLabel('Usuario', { exact: true }).fill(globalAccount.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(globalAccount.password);
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Catálogo de instituciones' })).toBeVisible();

    const institutions = [];
    for (const [index, suffix] of ['a', 'b'].entries()) {
      if (index > 0) await page.goto(`${baseUrl}/platform-admin.html`);
      const slug = `poc-${suffix}-${crypto.randomBytes(4).toString('hex')}`;
      const record = {
        slug,
        adminUsername: `admin.${suffix}`,
        initialName: `Institución POC ${suffix.toUpperCase()}`,
        savedName: `Institución POC ${suffix.toUpperCase()} Persistida`,
        adminPassword: `Institution-${suffix.toUpperCase()}-password-2026!`,
        branding: { color: suffix === 'a' ? '#3255cc' : '#b54154', tagline: `Preferencia ${suffix.toUpperCase()}` },
        regional: suffix === 'a'
          ? { locale: 'es-CO', timezone: 'America/Bogota' }
          : { locale: 'en-US', timezone: 'UTC' }
      };
      await page.getByRole('button', { name: 'Crear institución' }).click();
      await page.getByLabel('Nombre institucional').fill(record.initialName);
      await page.getByLabel('Identificador URL (slug)').fill(slug);
      await page.getByLabel('Usuario del primer administrador').fill(record.adminUsername);
      await page.getByLabel('Nombre del primer administrador').fill(`Administración ${suffix.toUpperCase()}`);
      await page.getByRole('button', { name: 'Crear institución', exact: true }).last().click();
      record.adminLogin = `${record.adminUsername}@${slug}.invalid`;
      await expect(page.getByText(record.adminLogin, { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: record.initialName })).toBeVisible();

      await page.getByLabel('Nombre institucional', { exact: true }).fill(record.savedName);
      await page.getByLabel('Dominio (opcional)').fill('');
      await page.getByLabel('Color institucional').fill(record.branding.color);
      await page.getByLabel('Frase institucional').fill(record.branding.tagline);
      await page.getByLabel('Idioma', { exact: true }).selectOption(record.regional.locale);
      await page.getByLabel('Zona horaria').selectOption(record.regional.timezone);
      await page.getByRole('button', { name: 'Guardar configuración' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Configuración guardada' })).toBeVisible();

      await page.getByRole('button', { name: 'Emitir enlace' }).click();
      await page.getByLabel('Confirma la contraseña global').fill(globalAccount.password);
      await page.getByRole('button', { name: 'Confirmar y emitir' }).click();
      const activationUrl = await page.locator('#activation-url').textContent();
      expect(activationUrl).toContain('#/platform/activate?token=');
      await page.goto(activationUrl);
      await expect(page.getByRole('heading', { name: 'Define la contraseña institucional' })).toBeVisible();
      await page.getByLabel('Nueva contraseña').fill(record.adminPassword);
      await page.getByLabel('Confirma la contraseña').fill(record.adminPassword);
      await page.getByRole('button', { name: 'Activar acceso' }).click();
      await expect(page.getByRole('heading', { name: record.savedName })).toBeVisible();
      record.tenantId = await page.getByRole('link', { name: 'Ir al inicio de sesión de la institución' })
        .getAttribute('href').then(href => new URLSearchParams(href.split('?')[1]).get('tenantId'));
      expect(record.tenantId).toBeTruthy();
      institutions.push(record);
    }

    // A process restart must not erase the global account, tenant configuration,
    // invitations' activation result, or institutional local-password accounts.
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    server = await listen(platformApp, port);
    await page.goto(`${baseUrl}/platform-admin.html`);
    await expect(page.getByRole('heading', { name: 'Catálogo de instituciones' })).toBeVisible();
    for (const institution of institutions) {
      await expect(page.getByText(institution.savedName, { exact: true })).toBeVisible();
      await page.locator('.tenant-row').filter({ hasText: institution.slug }).getByRole('button', { name: 'Ver institución' }).click();
      await expect(page.getByRole('heading', { name: institution.savedName })).toBeVisible();
      await expect(page.getByLabel('Color institucional')).toHaveValue(institution.branding.color);
      await expect(page.getByLabel('Frase institucional')).toHaveValue(institution.branding.tagline);
      await expect(page.getByLabel('Idioma', { exact: true })).toHaveValue(institution.regional.locale);
      await expect(page.getByLabel('Zona horaria')).toHaveValue(institution.regional.timezone);
      const appSchema = controlSchema === 'platform_control' ? 'public' : controlSchema.slice(0, -'_platform_control'.length);
      const verifyPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${appSchema},public`, max: 2 });
      try {
        const session = await handleLocalLogin(verifyPool, {
          tenantId: institution.tenantId, email: institution.adminLogin, password: institution.adminPassword
        });
        expect(session.user.status).toBe('ACTIVE');
        expect(session.user.tenant_id).toBe(institution.tenantId);
        for (const table of ['subjects', 'class_sections', 'workshops']) {
          const count = await verifyPool.query(`SELECT count(*)::int AS count FROM ${appSchema}.${table} WHERE tenant_id=$1`, [institution.tenantId]);
          expect(count.rows[0].count, `${table} debe iniciar vacío para ${institution.slug}`).toBe(0);
        }
      } finally { await verifyPool.end(); }
      await page.goto(`${baseUrl}/platform-admin.html`);
    }

    // Confirm the platform account remains username/password based, without MFA.
    const globalLogin = await page.evaluate(async credentials => {
      const response = await fetch('/api/v1/platform/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials)
      });
      return { status: response.status, body: await response.json() };
    }, globalAccount);
    expect(globalLogin.status).toBe(200);
    expect(globalLogin.body.principal.role).toBe('platform_admin');
    expect(globalLogin.body).not.toHaveProperty('mfaRequired');
  });
});
