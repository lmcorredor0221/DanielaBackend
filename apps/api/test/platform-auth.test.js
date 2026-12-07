import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformPool, assertPlatformDbRole } from '../dist/db/platform-pool.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';
import { PlatformAuthService, hashPlatformUsername } from '../dist/security/platform-auth.service.js';

test('AP-02 config exige pool y secreto propios y no acepta modos implícitos', () => {
  const secret = 'separate-platform-test-key-' + 'a'.repeat(32);
  assert.throws(() => loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_JWT_SECRET: secret }), /PLATFORM_DATABASE_URL/);
  assert.throws(() => loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: 'postgres://x:y@127.0.0.1:5432/test_db', PLATFORM_JWT_SECRET: secret, JWT_SECRET: secret }), /independiente/);
  assert.throws(() => loadPlatformConfig({ NODE_ENV: 'production', PLATFORM_DATABASE_URL: 'postgres://x:y@127.0.0.1:5432/test_db', PLATFORM_JWT_SECRET: 'change-me-' + 'a'.repeat(32), PLATFORM_ALLOWED_ORIGINS: 'https://admin.example.org' }), /prueba o ejemplo/);
  assert.throws(() => loadPlatformConfig({ NODE_ENV: 'preview', PLATFORM_DATABASE_URL: 'postgres://x:y@127.0.0.1:5432/test_db', PLATFORM_JWT_SECRET: secret }), /NODE_ENV/);
});

function readCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attributes] = line.split(';').map((part) => part.trim());
    const split = pair.indexOf('=');
    const name = pair.slice(0, split);
    if (attributes.some((value) => /^max-age=0$/i.test(value))) jar.delete(name);
    else jar.set(name, pair.slice(split + 1));
  }
  return jar;
}

function cookieHeader(jar) { return [...jar].map(([key, value]) => `${key}=${value}`).join('; '); }

test('AP-02: bootstrap local, login, sesiones aisladas, CSRF, replay, logout y rate limit', async () => {
  const testUrl = process.env.TEST_DATABASE_URL || 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
  await withTestDb(async (ownerPool, { platformSchemaName }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const env = {
        NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: 'ap02-test-only-secret-' + 'x'.repeat(40),
        PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
        PLATFORM_COOKIE_SECURE: 'false', PLATFORM_PORT: '3001'
      };
      const config = loadPlatformConfig(env);
      assert.equal(await assertPlatformDbRole(runtimePool, platformSchemaName), undefined);
      await assert.rejects(assertPlatformDbRole(ownerPool, platformSchemaName), /privilegio mínimo/);
      await assert.rejects(runtimePool.query('SELECT id FROM public.users LIMIT 1'), (error) => error.code === '42501');
      await assert.rejects(runtimePool.query('SELECT id FROM public.tenants LIMIT 1'), (error) => error.code === '42501');
      await assert.rejects(runtimePool.query('SELECT key FROM public.rate_limits LIMIT 1'), (error) => error.code === '42501');

      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      const origin = 'http://127.0.0.1:3000';
      const jar = new Map();
      const call = async (path, options = {}, cookies = jar) => fetch(`${base}${path}`, {
        ...options,
        headers: { origin, ...(options.body ? { 'content-type': 'application/json' } : {}), ...(cookieHeader(cookies) ? { cookie: cookieHeader(cookies) } : {}), ...(options.headers || {}) }
      });

      try {
        const created = await bootstrapPlatformAdmin(runtimePool, platformSchemaName, {
          action: 'create', username: 'plataforma.ap02', password: 'Acceso-local-seguro-2026!'
        });
        assert.equal(created.status, 'CREATED');
        const repeated = await bootstrapPlatformAdmin(runtimePool, platformSchemaName, {
          action: 'create', username: 'plataforma.ap02', password: 'No-cambia-al-repetir-2026!'
        });
        assert.equal(repeated.status, 'ALREADY_EXISTS');
        assert.equal(repeated.principalId, created.principalId);

        const invalid = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'no.existe', password: 'incorrecta' }) });
        readCookies(invalid.headers);
        assert.equal(invalid.status, 401);
        const badAudit = await ownerPool.query(`SELECT actor_id,actor_username_hash,actor_source FROM "${platformSchemaName}".audit_events WHERE action='LOGIN_DENIED' ORDER BY created_at DESC LIMIT 1`);
        assert.equal(badAudit.rows[0].actor_id, null);
        assert.equal(badAudit.rows[0].actor_username_hash, hashPlatformUsername('no.existe'));
        assert.equal(badAudit.rows[0].actor_source, 'ANONYMOUS_LOGIN');

        const wrongOrigin = await fetch(`${base}/api/v1/platform/auth/login`, { method: 'POST', headers: { origin: 'https://attacker.invalid', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'plataforma.ap02', password: 'Acceso-local-seguro-2026!' }) });
        assert.equal(wrongOrigin.status, 403);

        const wrongPassword = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'plataforma.ap02', password: 'incorrecta' }) });
        assert.equal(wrongPassword.status, 401);
        const login = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'plataforma.ap02', password: 'Acceso-local-seguro-2026!' }) });
        readCookies(login.headers, jar);
        assert.equal(login.status, 200);
        const loginBody = await login.json();
        assert.equal(loginBody.principal.role, 'platform_admin');
        assert.equal(loginBody.principal.username, 'plataforma.ap02');
        assert.equal('token' in loginBody, false);
        assert.equal('refreshToken' in loginBody, false);
        assert.ok(jar.has('platform_at') && jar.has('platform_rt') && jar.has('platform_csrf'), JSON.stringify(login.headers.getSetCookie()));
        assert.match(login.headers.getSetCookie().find((value) => value.startsWith('platform_at=')), /httponly/i);
        assert.match(login.headers.getSetCookie().find((value) => value.startsWith('platform_rt=')), /httponly/i);

        const me = await call('/api/v1/platform/auth/me');
        assert.equal(me.status, 200);
        assert.equal((await me.json()).principal.id, created.principalId);

        const oldJar = new Map(jar);
        const oldRefresh = oldJar.get('platform_rt');
        const oldCsrf = oldJar.get('platform_csrf');
        const noCsrf = await call('/api/v1/platform/auth/refresh', { method: 'POST' });
        assert.equal(noCsrf.status, 403);
        const refresh = await call('/api/v1/platform/auth/refresh', { method: 'POST', headers: { 'x-platform-csrf': oldCsrf } });
        readCookies(refresh.headers, jar);
        assert.equal(refresh.status, 200);
        const refreshBody = await refresh.json();
        assert.notEqual(jar.get('platform_rt'), oldRefresh);
        const replay = await call('/api/v1/platform/auth/refresh', { method: 'POST', headers: { 'x-platform-csrf': oldCsrf } }, oldJar);
        assert.equal(replay.status, 401);
        const afterReplay = await call('/api/v1/platform/auth/me');
        assert.equal(afterReplay.status, 401, 'replay revoca también la sesión sucesora de la familia');

        const secondLogin = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'plataforma.ap02', password: 'Acceso-local-seguro-2026!' }) });
        readCookies(secondLogin.headers, jar);
        assert.equal(secondLogin.status, 200);
        const secondBody = await secondLogin.json();
        const wrongAudience = await new SignJWT({ role: 'admin', sid: 'fake', cv: 1, token_use: 'platform_access' })
          .setProtectedHeader({ alg: 'HS256' }).setIssuer('agente-tt').setAudience('plataforma-pedagogica')
          .setSubject(created.principalId).setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(config.jwtSecret));
        const crossToken = await fetch(`${base}/api/v1/platform/auth/me`, { headers: { origin, cookie: `platform_at=${wrongAudience}` } });
        assert.equal(crossToken.status, 401);

        const tenantAccessToken = await new SignJWT({ role: 'docente', sid: 'tenant-session', token_use: 'tenant_access' })
          .setProtectedHeader({ alg: 'HS256' }).setIssuer('agente-tt').setAudience('plataforma-pedagogica')
          .setSubject('tenant-user').setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(config.jwtSecret));
        const tenantTokenAtPlatform = await fetch(`${base}/api/v1/platform/auth/me`, {
          headers: { origin, cookie: `platform_at=${tenantAccessToken}` }
        });
        assert.equal(tenantTokenAtPlatform.status, 401, 'un JWT de tenant no acredita identidad del plano de plataforma');

        const reset = await bootstrapPlatformAdmin(runtimePool, platformSchemaName, {
          action: 'reset-password', username: 'plataforma.ap02', password: 'Nueva-clave-local-segura-2026!'
        });
        assert.equal(reset.status, 'PASSWORD_RESET');
        const revokedByReset = await call('/api/v1/platform/auth/me');
        assert.equal(revokedByReset.status, 401);
        const oldCredential = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'plataforma.ap02', password: 'Acceso-local-seguro-2026!' }) });
        assert.equal(oldCredential.status, 401);
        const newCredential = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'plataforma.ap02', password: 'Nueva-clave-local-segura-2026!' }) });
        readCookies(newCredential.headers, jar);
        assert.equal(newCredential.status, 200);

        const csrf = jar.get('platform_csrf');
        const logout = await call('/api/v1/platform/auth/logout', { method: 'POST', headers: { 'x-platform-csrf': csrf } });
        readCookies(logout.headers, jar);
        assert.equal(logout.status, 204);
        const afterLogout = await call('/api/v1/platform/auth/me');
        assert.equal(afterLogout.status, 401);

        for (let index = 0; index < 5; index++) {
          const failed = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'limit.ap02', password: 'incorrecta' }) });
          assert.equal(failed.status, 401);
        }
        const limited = await call('/api/v1/platform/auth/login', { method: 'POST', body: JSON.stringify({ username: 'limit.ap02', password: 'incorrecta' }) });
        assert.equal(limited.status, 429);

        const throttle = new PlatformAuthService(runtimePool, {
          schema: platformSchemaName, jwtSecret: config.jwtSecret,
          accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs
        });
        for (let index = 0; index < 20; index++) assert.equal(await throttle.consumeLoginAttempt(`ip_${index}`, '198.51.100.24'), false);
        assert.equal(await throttle.consumeLoginAttempt('ip_over', '198.51.100.24'), true);

        const operatorAudit = await ownerPool.query(`SELECT count(*)::int AS count FROM "${platformSchemaName}".audit_events WHERE actor_source='LOCAL_OPERATOR_CLI' AND action IN ('LOCAL_OPERATOR_BOOTSTRAP','LOCAL_OPERATOR_PASSWORD_RESET')`);
        assert.equal(operatorAudit.rows[0].count, 2);
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
