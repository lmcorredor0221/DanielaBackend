import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import net from 'node:net';
import { withPlatformRuntimeRole } from '../apps/api/test/helpers/platform-role.js';
import { loadPlatformConfig } from '../apps/api/dist/config/platform-config.js';
import { createPlatformApp } from '../apps/api/dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';

test('AP-10-04 E2E: consola y sesión global funcionan por el proxy de mismo origen', async ({ page }) => {
  test.setTimeout(90_000);
  const platformSchemaName = process.env.E2E_PLATFORM_SCHEMA;
  if (!platformSchemaName) throw new Error('E2E_PLATFORM_SCHEMA no fue creado por el setup desechable.');
  await withPlatformRuntimeRole(process.env.TEST_DATABASE_URL, platformSchemaName, async ({ pool, connectionString }) => {
    const reservePort = () => new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const value = probe.address().port;
        probe.close(error => error ? reject(error) : resolve(value));
      });
    });
    const apiPort = await reservePort();
    let frontendPort = await reservePort();
    while (frontendPort === apiPort) frontendPort = await reservePort();
    const apiBase = `http://127.0.0.1:${apiPort}`;
    const frontendBase = `http://127.0.0.1:${frontendPort}`;
    const account = { username: 'e2e_platform_smoke', password: 'E2E-local-password-safe-2026!' };
    const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
      PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
      PLATFORM_PORT: String(apiPort), PLATFORM_ALLOWED_ORIGINS: frontendBase, PLATFORM_COOKIE_SECURE: 'false' });
    await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'create', ...account });
    await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'reset-password', ...account });
    const apiApp = createPlatformApp(pool, config);
    const apiServer = await new Promise((resolve, reject) => {
      const listener = apiApp.listen(apiPort, '127.0.0.1', () => resolve(listener));
      listener.once('error', reject);
    });
    const previousProxy = process.env.PLATFORM_API_PROXY_TARGET;
    const previousAuthMode = process.env.AUTH_MODE;
    process.env.PLATFORM_API_PROXY_TARGET = apiBase;
    process.env.AUTH_MODE = 'local';
    let institutionalApp;
    try {
      ({ app: institutionalApp } = await import('../apps/api/dist/server.js'));
    } finally {
      if (previousProxy === undefined) delete process.env.PLATFORM_API_PROXY_TARGET;
      else process.env.PLATFORM_API_PROXY_TARGET = previousProxy;
      if (previousAuthMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = previousAuthMode;
    }
    const frontendServer = await new Promise((resolve, reject) => {
      const listener = institutionalApp.listen(frontendPort, '127.0.0.1', () => resolve(listener));
      listener.once('error', reject);
    });
    try {
      const health = await page.request.get(`${apiBase}/healthz`);
      const readiness = await page.request.get(`${apiBase}/readyz`);
      expect(health.status()).toBe(200);
      expect(readiness.status()).toBe(200);
      expect((await readiness.json()).status).toBe('READY');
      const frontend = await page.goto(`${frontendBase}/platform-admin.html`);
      expect(frontend.status()).toBe(200);
      const badOrigin = await page.request.post(`${frontendBase}/api/v1/platform/auth/login`, {
        headers: { Origin: 'https://not-allowed.example' },
        data: { username: account.username, password: account.password }
      });
      expect(badOrigin.status()).toBe(403);
      expect((await badOrigin.json()).title).toBe('ORIGIN_DENIED');
      const missingCsrf = await page.request.post(`${frontendBase}/api/v1/platform/auth/refresh`, {
        headers: { Origin: frontendBase }, data: {}
      });
      expect(missingCsrf.status()).toBe(403);
      expect((await missingCsrf.json()).title).toBe('CSRF_REJECTED');
      const invalidBody = await page.request.post(`${frontendBase}/api/v1/platform/auth/login`, {
        headers: { Origin: frontendBase, 'Content-Type': 'application/json' }, data: '{'
      });
      expect(invalidBody.status()).toBe(400);
      const oversized = await page.request.post(`${frontendBase}/api/v1/platform/auth/login`, {
        headers: { Origin: frontendBase },
        data: { username: account.username, password: 'x'.repeat(17 * 1024) }
      });
      expect(oversized.status()).toBe(413);
      expect((await oversized.json()).title).toBe('PAYLOAD_TOO_LARGE');
      await expect(page.getByRole('heading', { name: 'Administración de plataforma' })).toBeVisible();
      await page.getByLabel('Usuario', { exact: true }).fill(account.username);
      await page.getByLabel('Contraseña', { exact: true }).fill(account.password);
      const loginResponsePromise = page.waitForResponse(response => response.url() === `${frontendBase}/api/v1/platform/auth/login`);
      await page.getByRole('button', { name: 'Iniciar sesión' }).click();
      await expect(page.getByRole('heading', { name: 'Catálogo de instituciones' })).toBeVisible();
      const loginResponse = await loginResponsePromise;
      expect(loginResponse.status()).toBe(200);
      expect((await loginResponse.headersArray()).filter(header => header.name.toLowerCase() === 'set-cookie')).toHaveLength(3);
      const refresh = await page.evaluate(async () => {
        const csrf = document.cookie.split('; ').find(value => value.startsWith('platform_csrf='))?.split('=').slice(1).join('=') || '';
        const response = await fetch('/api/v1/platform/auth/refresh', { method: 'POST', credentials: 'include', headers: { 'X-Platform-CSRF': decodeURIComponent(csrf) } });
        return response.status;
      });
      expect(refresh).toBe(200);
      const logout = await page.evaluate(async () => {
        const csrf = document.cookie.split('; ').find(value => value.startsWith('platform_csrf='))?.split('=').slice(1).join('=') || '';
        const response = await fetch('/api/v1/platform/auth/logout', { method: 'POST', credentials: 'include', headers: { 'X-Platform-CSRF': decodeURIComponent(csrf) } });
        return response.status;
      });
      expect(logout).toBe(204);
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Administración de plataforma' })).toBeVisible();
    } finally {
      for (const server of [frontendServer, apiServer]) {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
      }
    }
  });
});
