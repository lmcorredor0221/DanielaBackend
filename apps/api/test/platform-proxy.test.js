import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import net from 'node:net';
import { createPlatformProxy, validateLocalPlatformProxyTarget } from '../dist/http/platform-proxy.js';

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await close(server);
  return port;
}

test('el proxy global solo admite destino HTTP de loopback y de raíz', () => {
  assert.equal(validateLocalPlatformProxyTarget('http://127.0.0.1:3001').port, '3001');
  for (const target of [
    'https://127.0.0.1:3001', 'http://example.test:3001', 'http://user:pass@127.0.0.1:3001',
    'http://127.0.0.1:3001/path', 'http://127.0.0.1:3001?target=other'
  ]) assert.throws(() => validateLocalPlatformProxyTarget(target));
});

test('proxy transmite Origin/CSRF/cookie, preserva Set-Cookie múltiples y rechaza cuerpos grandes', async () => {
  let observed;
  const upstreamApp = express();
  upstreamApp.use(express.json());
  upstreamApp.post('/api/v1/platform/auth/login', (req, res) => {
    observed = { origin: req.get('origin'), csrf: req.get('x-platform-csrf'), cookie: req.get('cookie'), body: req.body };
    res.setHeader('set-cookie', ['platform_at=one; Path=/; HttpOnly', 'platform_rt=two; Path=/; HttpOnly', 'platform_csrf=three; Path=/']);
    return res.status(200).json({ accepted: true });
  });
  const upstream = await listen(upstreamApp);
  const frontendApp = express();
  frontendApp.use(express.json({ limit: '100kb' }));
  frontendApp.use('/api/v1/platform', createPlatformProxy(upstream.origin));
  const frontend = await listen(frontendApp);
  try {
    const response = await fetch(`${frontend.origin}/api/v1/platform/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: frontend.origin,
        cookie: 'platform_csrf=csrf-cookie', 'x-platform-csrf': 'csrf-header', 'x-request-id': 'proxy-test-1' },
      body: JSON.stringify({ username: 'local-admin' })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true });
    assert.equal(observed.origin, frontend.origin);
    assert.equal(observed.csrf, 'csrf-header');
    assert.equal(observed.cookie, 'platform_csrf=csrf-cookie');
    assert.deepEqual(observed.body, { username: 'local-admin' });
    assert.equal(response.headers.getSetCookie().length, 3);

    const oversized = await fetch(`${frontend.origin}/api/v1/platform/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(17 * 1024) })
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).title, 'PAYLOAD_TOO_LARGE');
  } finally {
    await close(frontend.server);
    await close(upstream.server);
  }
});

test('el proxy explica servicio caído y timeout, y recupera conexión cuando vuelve el API', async () => {
  const port = await unusedPort();
  const target = `http://127.0.0.1:${port}`;
  const frontendApp = express();
  frontendApp.use('/api/v1/platform', createPlatformProxy(target, { timeoutMs: 40 }));
  const frontend = await listen(frontendApp);
  let upstream;
  try {
    const unavailable = await fetch(`${frontend.origin}/api/v1/platform/auth/me`);
    assert.equal(unavailable.status, 502);
    assert.equal((await unavailable.json()).title, 'PLATFORM_CONTROL_UNAVAILABLE');

    const slowApp = express();
    slowApp.get('/api/v1/platform/auth/me', (_req, res) => setTimeout(() => res.json({ principal: null }), 120));
    upstream = await new Promise((resolve, reject) => {
      const server = slowApp.listen(port, '127.0.0.1', () => resolve(server));
      server.once('error', reject);
    });
    const timedOut = await fetch(`${frontend.origin}/api/v1/platform/auth/me`);
    assert.equal(timedOut.status, 504);
    assert.equal((await timedOut.json()).title, 'PLATFORM_CONTROL_TIMEOUT');
    await close(upstream);
    upstream = null;

    const recoveredApp = express();
    recoveredApp.get('/api/v1/platform/auth/me', (_req, res) => res.json({ principal: null }));
    upstream = await new Promise((resolve, reject) => {
      const server = recoveredApp.listen(port, '127.0.0.1', () => resolve(server));
      server.once('error', reject);
    });
    const recovered = await fetch(`${frontend.origin}/api/v1/platform/auth/me`);
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { principal: null });
  } finally {
    await close(frontend.server);
    if (upstream) await close(upstream);
  }
});
