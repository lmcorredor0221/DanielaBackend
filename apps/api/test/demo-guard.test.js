import assert from 'node:assert';
import http from 'node:http';
import { generateKeyPair, exportJWK } from 'jose';
import { assertDisposableDatabase } from './helpers/db.js';

// Guardamos variables de entorno previas
const origEnv = { ...process.env };
let server;

try {
  // Asegurar base de datos desechable antes de modificar entorno
  assertDisposableDatabase(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);

  // 1. Inicializar Keyring y exportarlo para simular clave persistente inyectada en producción (S11)
  // Build the fixture before importing application modules: tokens imports config
  // eagerly, so importing it first freezes the development/demo environment.
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const persistentKeyring = JSON.stringify([{ kid: 'demo-guard-fixture', status: 'active', createdAt: Date.now(),
    publicJwk: await exportJWK(publicKey), privateJwk: await exportJWK(privateKey) }]);

  // 2. Configurar entorno de producción estricto (S11, S13)
  process.env.NODE_ENV = 'production';
  process.env.AUTH_MODE = 'oidc';
  process.env.AI_MODE = 'live';
  process.env.ENABLE_DEMO_ENDPOINTS = 'false';
  process.env.JWT_KEYRING = persistentKeyring;
  process.env.JWT_SECRET = 'c0mpl3x_pr0duct10n_jwt_s3cr3t_99999_xyz';
  process.env.SESSION_SECRET = 'c0mpl3x_pr0duct10n_s3ss10n_s3cr3t_8888_xyz';
  process.env.APP_KEK = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

  const { signAccessToken } = await import('../dist/security/tokens.js');
  const { config } = await import('../dist/config.js');

  const { app } = await import('../dist/server.js');
  const { getDbPool, closeDbPool, setDatabaseDownForTesting } = await import('../dist/db/pool.js');

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  console.log('[demo-guard.test] Servidor iniciado en', baseUrl);

  // 1. Health y Readiness con base de datos activa
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.strictEqual(healthRes.status, 200, 'Health endpoint should return 200 with DB up');
  const healthData = await healthRes.json();
  assert.strictEqual(healthData.status, 'UP');
  assert.strictEqual(healthData.ready, true);
  assert.strictEqual(healthData.db, 'CONNECTED');

  const readyRes = await fetch(`${baseUrl}/readyz`);
  assert.strictEqual(readyRes.status, 200, 'readyz should return 200 with DB up');
  const readyData = await readyRes.json();
  assert.strictEqual(readyData.status, 'READY');
  assert.strictEqual(readyData.runtime, undefined, 'production readiness must not disclose local module fingerprints');

  const livenessRes = await fetch(`${baseUrl}/healthz`);
  assert.strictEqual(livenessRes.status, 200, 'healthz should return 200');

  // 2. Endpoints de demostración y simuladores DEBEN retornar 503 DEMO_ENDPOINT_DISABLED en producción
  const blockedDemoEndpoints = [
    '/api/v1/auth/demo-login',
    '/api/auth/demo-login',
    '/api/v1/auth/login',
    '/api/auth/login',
    '/api/v1/authoring/simulate',
    '/api/authoring/simulate'
  ];

  for (const ep of blockedDemoEndpoints) {
    const res = await fetch(`${baseUrl}${ep}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'docente' })
    });
    assert.strictEqual(res.status, 503, `Endpoint ${ep} should return 503 in production`);
    const data = await res.json();
    assert.strictEqual(data.code, 'DEMO_ENDPOINT_DISABLED', `Expected DEMO_ENDPOINT_DISABLED for ${ep}`);
  }

  // 3. Endpoints productivos de negocio autorizados llegan al caso de uso y NO retornan DEMO_ENDPOINT_DISABLED
  const businessEndpoints = [
    { url: '/api/v1/authoring/workshops', method: 'GET' },
    { url: '/api/v1/tutor/sessions/start', method: 'POST', body: { workshopId: 'dummy' } },
    { url: '/api/v1/evaluator/evaluate', method: 'POST', body: { submissionId: 'dummy' } },
    { url: '/api/v1/student/assignments', method: 'GET' }
  ];

  // Token válido de docente para probar pase a través del pipeline
  const validTeacherToken = await signAccessToken({
    sub: 'usr_docente_prod',
    tid: 'tenant_andina',
    role: 'docente',
    email: 'docente@andina.edu'
  });

  for (const ep of businessEndpoints) {
    // a) Sin token debe llegar a autenticación y responder 401 UNAUTHORIZED (no 503)
    const unauthRes = await fetch(`${baseUrl}${ep.url}`, {
      method: ep.method,
      headers: { 'Content-Type': 'application/json' },
      body: ep.body ? JSON.stringify(ep.body) : undefined
    });
    assert.strictEqual(
      unauthRes.status,
      401,
      `Unauthenticated ${ep.url} should return 401 UNAUTHORIZED, not 503`
    );
    const unauthData = await unauthRes.json();
    assert.notStrictEqual(unauthData.code, 'DEMO_ENDPOINT_DISABLED');

    // b) Con token válido pasa al caso de uso / enrutador y NO devuelve DEMO_ENDPOINT_DISABLED
    const authRes = await fetch(`${baseUrl}${ep.url}`, {
      method: ep.method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validTeacherToken}`
      },
      body: ep.body ? JSON.stringify(ep.body) : undefined
    });
    const authData = await authRes.json();
    assert.notStrictEqual(
      authRes.status,
      503,
      `Authorized ${ep.url} must not return 503 DEMO_ENDPOINT_DISABLED`
    );
    assert.notStrictEqual(
      authData.code,
      'DEMO_ENDPOINT_DISABLED',
      `Authorized ${ep.url} must not have code DEMO_ENDPOINT_DISABLED`
    );
  }

  // 4. Verificación de readiness con BD caída: health NO debe declarar readiness
  setDatabaseDownForTesting(true);

  const healthDbDownRes = await fetch(`${baseUrl}/api/health`);
  assert.strictEqual(healthDbDownRes.status, 503, 'Health endpoint should return 503 when DB is down');
  const healthDbDownData = await healthDbDownRes.json();
  assert.strictEqual(healthDbDownData.status, 'NOT_READY');
  assert.strictEqual(healthDbDownData.ready, false);
  assert.strictEqual(healthDbDownData.db, 'DISCONNECTED');

  const readyDbDownRes = await fetch(`${baseUrl}/readyz`);
  assert.strictEqual(readyDbDownRes.status, 503, 'readyz should return 503 when DB is down');
  const readyDbDownData = await readyDbDownRes.json();
  assert.strictEqual(readyDbDownData.status, 'NOT_READY');
  assert.strictEqual(readyDbDownData.db, 'DISCONNECTED');

  // Liveness (/healthz) sigue respondiendo porque el proceso está vivo
  const liveDbDownRes = await fetch(`${baseUrl}/healthz`);
  assert.strictEqual(liveDbDownRes.status, 200, 'Liveness healthz returns 200 even if DB is down');

  setDatabaseDownForTesting(false);
  await new Promise((resolve) => server.close(resolve));
  console.log('[demo-guard.test] PASS: todos los criterios de S13 verificados rigurosamente');
} finally {
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  try {
    const { closeDbPool, setDatabaseDownForTesting } = await import('../dist/db/pool.js');
    setDatabaseDownForTesting(false);
    await closeDbPool();
  } catch {}
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
}
