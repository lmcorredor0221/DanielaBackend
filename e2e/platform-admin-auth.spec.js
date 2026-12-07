import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import net from 'node:net';
import { withPlatformRuntimeRole } from '../apps/api/test/helpers/platform-role.js';
import { loadPlatformConfig } from '../apps/api/dist/config/platform-config.js';
import { assertPlatformDbRole } from '../apps/api/dist/db/platform-pool.js';
import { createPlatformApp } from '../apps/api/dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';

test.describe('E2E autenticación global separada', () => {
  let fixtureDone;
  let fixturePromise;
  let server;
  let baseUrl;
  let username;
  let password;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    let signalFixtureReady;
    const fixtureReady = new Promise((resolve) => { signalFixtureReady = resolve; });
    const platformSchemaName = process.env.E2E_PLATFORM_SCHEMA;
    if (!platformSchemaName) throw new Error('E2E_PLATFORM_SCHEMA no fue creado por el global setup desechable.');
    fixturePromise = withPlatformRuntimeRole(process.env.TEST_DATABASE_URL, platformSchemaName, async ({ pool, connectionString }) => {
        const port = await new Promise((resolve, reject) => {
          const probe = net.createServer();
          probe.once('error', reject);
          probe.listen(0, '127.0.0.1', () => {
            const selected = probe.address().port;
            probe.close((error) => error ? reject(error) : resolve(selected));
          });
        });
        baseUrl = `http://127.0.0.1:${port}`;
        username = 'e2e_platform_admin';
        password = 'E2E-local-password-safe-2026!';
        const config = loadPlatformConfig({
          NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
          PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'),
          PLATFORM_CONTROL_SCHEMA: platformSchemaName, PLATFORM_PORT: String(port),
          PLATFORM_ALLOWED_ORIGINS: baseUrl, PLATFORM_COOKIE_SECURE: 'false'
        });
        await assertPlatformDbRole(pool, platformSchemaName);
        await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'create', username, password });
        await bootstrapPlatformAdmin(pool, platformSchemaName, { action: 'reset-password', username, password });
        server = createPlatformApp(pool, config).listen(port, '127.0.0.1', signalFixtureReady);
        await new Promise((resolve, reject) => {
          server.once('listening', resolve);
          server.once('error', reject);
        });
      await new Promise((resolve) => { fixtureDone = resolve; });
    });
    await fixtureReady;
  });

  test.afterAll(async () => {
    server?.closeAllConnections?.();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    fixtureDone?.();
    await fixturePromise;
  });

  test('login, cookies protegidas, /me, renovación CSRF y logout', async ({ page }) => {
    await page.goto(`${baseUrl}/healthz`);
    const initial = await page.evaluate(async () => {
      const response = await fetch('/api/v1/platform/auth/me');
      return response.status;
    });
    expect(initial).toBe(401);

    const login = await page.evaluate(async ({ username, password }) => {
      const response = await fetch('/api/v1/platform/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      return { status: response.status, body: await response.json() };
    }, { username, password });
    expect(login.status).toBe(200);
    expect(login.body.principal.role).toBe('platform_admin');
    expect(login.body).not.toHaveProperty('token');
    expect(login.body).not.toHaveProperty('refreshToken');
    expect(await page.evaluate(() => document.cookie)).toContain('platform_csrf=');
    expect(await page.evaluate(() => document.cookie)).not.toContain('platform_rt=');

    const me = await page.evaluate(async () => {
      const response = await fetch('/api/v1/platform/auth/me');
      return { status: response.status, body: await response.json() };
    });
    expect(me.status).toBe(200);
    expect(me.body.principal.role).toBe('platform_admin');

    const renewed = await page.evaluate(async () => {
      const csrf = document.cookie.split('; ').find((entry) => entry.startsWith('platform_csrf='))?.split('=').slice(1).join('=');
      const response = await fetch('/api/v1/platform/auth/refresh', { method: 'POST', headers: { 'x-platform-csrf': csrf || '' } });
      return { status: response.status, body: await response.json() };
    });
    expect(renewed.status).toBe(200);

    const loggedOut = await page.evaluate(async () => {
      const csrf = document.cookie.split('; ').find((entry) => entry.startsWith('platform_csrf='))?.split('=').slice(1).join('=');
      const response = await fetch('/api/v1/platform/auth/logout', { method: 'POST', headers: { 'x-platform-csrf': csrf || '' } });
      return response.status;
    });
    expect(loggedOut).toBe(204);
    expect(await page.evaluate(async () => (await fetch('/api/v1/platform/auth/me')).status)).toBe(401);
  });
});
