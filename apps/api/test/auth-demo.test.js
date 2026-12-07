import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../dist/server.js';
import { config } from '../dist/config.js';
import { setDatabaseDownForTesting, closeDbPool } from '../dist/db/pool.js';

const originalConfig = {
  authMode: config.AUTH_MODE,
  demoEnabled: config.ENABLE_DEMO_ENDPOINTS,
  nodeEnv: config.NODE_ENV
};

function setAuthMode(authMode, demoEnabled = 'false') {
  config.AUTH_MODE = authMode;
  config.ENABLE_DEMO_ENDPOINTS = demoEnabled;
  config.NODE_ENV = 'test';
}

after(async () => {
  setDatabaseDownForTesting(false);
  config.AUTH_MODE = originalConfig.authMode;
  config.ENABLE_DEMO_ENDPOINTS = originalConfig.demoEnabled;
  config.NODE_ENV = originalConfig.nodeEnv;
  await closeDbPool();
});

test('T038 - demo-login rechaza un rol inválido sin crear sesión', async () => {
  setAuthMode('demo', 'true');
  const res = await request(app)
    .post('/api/v1/auth/demo-login')
    .send({ role: 'superhacker', tenantId: 'inst_andina' });

  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'BAD_REQUEST');
  assert.match(res.body.detail, /Rol inválido/);
  assert.equal(res.body.token, undefined);
  assert.equal(res.headers['set-cookie'], undefined);
});

test('config.json local publica el tenant del proceso y evita la configuración estática de demo', async () => {
  setAuthMode('local', 'false');
  const originalTenantId = process.env.DEFAULT_TENANT_ID;
  const originalInteractiveTimeout = process.env.AI_INTERACTIVE_HTTP_TIMEOUT_MS;
  delete process.env.AI_INTERACTIVE_HTTP_TIMEOUT_MS;
  process.env.DEFAULT_TENANT_ID = 'inst_andina';
  try {
    const res = await request(app).get('/config.json');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { authMode: 'local', tenantId: 'inst_andina', timeoutProfiles: { aiInteractiveMs: 120000, aiMinimumMs: 45000 } });
    assert.equal(res.headers['cache-control'], 'no-store');
  } finally {
    if (originalTenantId === undefined) delete process.env.DEFAULT_TENANT_ID;
    else process.env.DEFAULT_TENANT_ID = originalTenantId;
    if (originalInteractiveTimeout === undefined) delete process.env.AI_INTERACTIVE_HTTP_TIMEOUT_MS;
    else process.env.AI_INTERACTIVE_HTTP_TIMEOUT_MS = originalInteractiveTimeout;
  }
});

test('demo-login y /auth/login no fabrican identidad ni sesión cuando la BD falla', async () => {
  setAuthMode('demo', 'true');
  setDatabaseDownForTesting(true);
  try {
    for (const path of ['/api/v1/auth/demo-login', '/api/v1/auth/login']) {
      const res = await request(app)
        .post(path)
        .send({ role: 'docente', tenantId: 'inst_andina' });

      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'AUTH_UNAVAILABLE');
      assert.equal(res.body.token, undefined);
      assert.equal(res.body.refreshToken, undefined);
      assert.equal(res.headers['set-cookie'], undefined);
    }
  } finally {
    setDatabaseDownForTesting(false);
  }
});

test('modo local deshabilita login visual por rol y autentica con identidad local configurada', async () => {
  setAuthMode('local', 'false');
  for (const path of ['/api/v1/auth/demo-login', '/api/v1/auth/login']) {
    const demo = await request(app).post(path).send({ role: 'admin', tenantId: 'inst_andina' });
    assert.equal(demo.status, 404);
    assert.equal(demo.body.code, 'NOT_FOUND');
  }

  setDatabaseDownForTesting(true);
  try {
    const local = await request(app)
      .post('/api/v1/auth/local/login')
      .send({ email: 'admin@andina.edu', password: 'wrong-password', tenantId: 'inst_andina' });
    assert.equal(local.status, 503);
    assert.equal(local.body.code, 'AUTH_UNAVAILABLE');
    assert.equal(local.body.token, undefined);
    assert.equal(local.headers['set-cookie'], undefined);
  } finally {
    setDatabaseDownForTesting(false);
  }
});
