import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';
import pino from 'pino';
import { app } from '../dist/server.js';
import { closeDbPool } from '../dist/db/pool.js';
import { config } from '../dist/config.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { createSession } from '../dist/security/sessions.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User } from '@plataforma/domain';
import { withAppRuntimeRole } from './helpers/app-role.js';
import {
  logger,
  createLogger,
  defaultLoggerOptions,
  metricsCollector,
  MetricsCollector,
  createHttpLogger,
  redactRequestUrl
} from '../dist/observability/index.js';

after(async () => {
  await closeDbPool();
});

test('T067 - Logger pino redacta apiKey, password, authorization, cookie y secretos', async () => {
  let loggedOutput = '';
  const memoryStream = {
    write: (chunk) => {
      loggedOutput += chunk;
      return true;
    }
  };

  const testLogger = pino(
    {
      ...defaultLoggerOptions,
      level: 'info'
    },
    memoryStream
  );

  const sensitivePayload = {
    apiKey: 'sk-deepseek-live-secret-998877',
    deepseekApiKey: 'sk-super-secret-key-1234',
    password: 'SuperSecretPassword123!',
    authorization: 'Bearer eyJhbGciOi...',
    cookie: 'at=secret_token; rt=refresh_secret',
    req: { headers: { 'x-platform-csrf': 'platform-csrf-sensitive-value' } },
    nested: {
      apiKey: 'sk-nested-key-abcdef',
      password: 'NestedPassword456'
    },
    publicField: 'Texto visible normal'
  };

  testLogger.info(sensitivePayload, 'Mensaje de auditoría con credenciales');

  assert.ok(loggedOutput.length > 0, 'El logger debe emitir salida JSON');
  const parsed = JSON.parse(loggedOutput.trim());

  // Verificaciones de redacción estricta
  assert.equal(parsed.apiKey, '[REDACTED]', 'apiKey debe estar redactado');
  assert.equal(parsed.deepseekApiKey, '[REDACTED]', 'deepseekApiKey debe estar redactado');
  assert.equal(parsed.password, '[REDACTED]', 'password debe estar redactado');
  assert.equal(parsed.authorization, '[REDACTED]', 'authorization debe estar redactado');
  assert.equal(parsed.cookie, '[REDACTED]', 'cookie debe estar redactado');
  assert.equal(parsed.req.headers['x-platform-csrf'], '[REDACTED]', 'el CSRF global debe quedar redactado');
  assert.equal(parsed.nested.apiKey, '[REDACTED]', 'nested.apiKey debe estar redactado');
  assert.equal(parsed.nested.password, '[REDACTED]', 'nested.password debe estar redactado');

  // Campos no sensibles se preservan
  assert.equal(parsed.publicField, 'Texto visible normal');
  assert.equal(parsed.msg, 'Mensaje de auditoría con credenciales');

  // Ninguno de los secretos en texto plano debe estar en la cadena completa del log
  assert.ok(!loggedOutput.includes('sk-deepseek-live-secret-998877'));
  assert.ok(!loggedOutput.includes('SuperSecretPassword123!'));
  assert.ok(!loggedOutput.includes('sk-nested-key-abcdef'));
  assert.ok(!loggedOutput.includes('platform-csrf-sensitive-value'));
});

test('PA04-T02 - redacta secretos PoC en payload, URL y headers preservando el código diagnóstico', async () => {
  const proof = 'proof-ticket-sensitive-987';
  const otp = 'otp-sensitive-824611';
  const email = 'private-user@example.invalid';
  const rawUrl = `/api/v1/auth/email/verify?email=${encodeURIComponent(email)}&code=${otp}&flowId=flow-private-77&next=ok`;
  const safeUrl = redactRequestUrl(rawUrl);
  assert.ok(!safeUrl.includes(email) && !safeUrl.includes(otp) && !safeUrl.includes('flow-private-77'));
  assert.ok(safeUrl.includes('next=ok'));

  let output = '';
  const stream = { write(chunk) { output += chunk; return true; } };
  const testLogger = pino({ ...defaultLoggerOptions, level: 'info' }, stream);
  const httpLog = createHttpLogger(testLogger);
  const server = http.createServer((req, res) => {
    httpLog(req, res);
    res.statusCode = 200;
    res.end('ok');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port: address.port, path: rawUrl, method: 'GET',
        headers: { cookie: `proofTicket=${proof}`, 'x-auth-flow': 'flow-private-77', 'x-auth-nonce': 'nonce-sensitive' }
      }, response => { response.resume(); response.on('end', resolve); });
      request.on('error', reject);
      request.end();
    });
    testLogger.error({ error: { code: 'OTP_INVALID', verificationCode: otp, proofTicket: proof }, accessGrant: 'grant-sensitive' }, 'fixture rejection');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  assert.ok(!output.includes(email));
  assert.ok(!output.includes(otp));
  assert.ok(!output.includes(proof));
  assert.ok(!output.includes('flow-private-77'));
  assert.ok(!output.includes('nonce-sensitive'));
  assert.ok(!output.includes('grant-sensitive'));
  assert.ok(output.includes('OTP_INVALID'), 'error.code debe conservar el diagnóstico');
});

test('T067 - MetricsCollector: cálculo matemático de latencias p50/p95, costos y escalamientos', async () => {
  const collector = new MetricsCollector();

  // Simular 20 llamadas con latencias conocidas de 10ms a 200ms
  for (let i = 1; i <= 20; i++) {
    collector.recordAiCall({
      tenantId: i % 2 === 0 ? 'tenant_alpha' : 'tenant_beta',
      latencyMs: i * 10,
      estimatedCostUsd: 0.001,
      success: i !== 5, // 1 error en la llamada 5
      errorCode: i === 5 ? 'RATE_LIMIT' : undefined,
      isEscalation: i === 10 || i === 20 // 2 escalamientos
    });
  }

  const snapshot = await collector.getSnapshot();

  // Muestras: 10, 20, 30, ..., 200
  // p50 (mediana, índice 10): 110ms
  // p95 (índice 19): 200ms
  assert.equal(snapshot.ai.totalCalls, 20);
  assert.equal(snapshot.ai.latencyMs.samples, 20);
  assert.equal(snapshot.ai.latencyMs.min, 10);
  assert.equal(snapshot.ai.latencyMs.max, 200);
  assert.equal(snapshot.ai.latencyMs.p50, 110);
  assert.equal(snapshot.ai.latencyMs.p95, 200);

  // Errores
  assert.equal(snapshot.ai.errors.total, 1);
  assert.equal(snapshot.ai.errors.rate, 0.05);
  assert.equal(snapshot.ai.errors.byCode['RATE_LIMIT'], 1);

  // Costos por tenant
  assert.equal(snapshot.ai.costByTenant['tenant_alpha'], 0.01);
  assert.equal(snapshot.ai.costByTenant['tenant_beta'], 0.01);
  assert.equal(snapshot.ai.totalCostUsd, 0.02);

  // Tasa de escalamiento: 2 de 20 = 0.10 (10%)
  assert.equal(snapshot.ai.escalationsCount, 2);
  assert.equal(snapshot.ai.escalationRate, 0.1);

  // Sistema
  assert.ok(snapshot.system.uptimeSeconds >= 0);
  assert.ok(snapshot.system.memoryUsageMb.heapUsed > 0);
});

test('TT11 L2 - ai_calls concilia métricas sin sumar dos veces el costo de authoring', async () => {
  const collector = new MetricsCollector();
  collector.recordAiCall({ tenantId: 'tenant_l2', latencyMs: 40, estimatedCostUsd: 0.12, success: true });
  collector.recordAiCall({ tenantId: 'tenant_l2', latencyMs: 100, success: false, errorCode: 'PROVIDER_TIMEOUT' });
  collector.recordAuthoringGeneration({
    tenantId: 'tenant_l2', scope: 'FULL', durationMs: 140, costUsd: 0.12, tokens: 26, repaired: true
  });

  const pool = {
    async query(sql) {
      if (sql.includes('GROUP BY tenant_id')) {
        return { rows: [{ tenant_id: 'tenant_l2', total_calls: '1', total_cost_usd: '0.120000' }] };
      }
      return { rows: [{ latency_ms: '40' }] };
    }
  };
  const snapshot = await collector.getSnapshot(pool);

  assert.equal(snapshot.ai.totalCalls, 2, 'ai_calls + fallos no persistidos forman el total de intentos');
  assert.equal(snapshot.ai.totalCostUsd, 0.12, 'el costo de authoring ya está en ai_calls y no se vuelve a sumar');
  assert.equal(snapshot.ai.costByTenant.tenant_l2, 0.12);
  assert.equal(snapshot.ai.latencyMs.samples, 2, 'usa latencias durables y conserva la del fallo en memoria');
  assert.equal(snapshot.ai.latencyMs.avg, 70);
  assert.equal(collector.getAuthoringStats().costUsd, 0.12, 'el panel de autoría conserva su subtotal independiente');
});

test('AP-10-02c - el fallback en memoria de métricas devuelve solo el tenant solicitado', async () => {
  const collector = new MetricsCollector();
  collector.recordAiCall({ tenantId: 'tenant_alpha', latencyMs: 20, estimatedCostUsd: 0.25, success: true });
  collector.recordAiCall({ tenantId: 'tenant_beta', latencyMs: 900, estimatedCostUsd: 8.75, success: false, errorCode: 'BETA_ONLY' });
  const snapshot = await collector.getSnapshot(undefined, 'tenant_alpha');
  assert.deepEqual(snapshot.ai.costByTenant, { tenant_alpha: 0.25 });
  assert.equal(snapshot.ai.totalCostUsd, 0.25);
  assert.equal(snapshot.ai.totalCalls, 1);
  assert.equal(snapshot.ai.errors.total, 0);
  assert.equal(snapshot.ai.latencyMs.max, 20);
  assert.deepEqual(snapshot.ai.errors.byCode, {});
});

test('AP-10-02c - /internal/metrics aplica tenant scope, RBAC y no expone costos de otra institución', async () => {
  const rootPool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 3 });
  const suffix = crypto.randomBytes(5).toString('hex');
  const now = Date.now();
  const tenantA = `ap10_metrics_a_${suffix}`;
  const tenantB = `ap10_metrics_b_${suffix}`;
  const tenantIds = [tenantA, tenantB];
  let server;
  const originalConfig = { databaseUrl: config.DATABASE_URL, appDatabaseUrl: config.APP_DATABASE_URL };
  const originalEnv = Object.fromEntries(['DATABASE_URL', 'TEST_DATABASE_URL', 'APP_DATABASE_URL'].map(key => [key, process.env[key]]));

  async function makeUser(tenantId, role) {
    const id = `usr_metrics_${role}_${tenantId}`;
    const email = `${id}@example.invalid`;
    await new PgUserRepository(rootPool).save(new User(id, tenantId, email, `Metrics ${role}`, role, 'local', 'ACTIVE', now));
    const session = await createSession(rootPool, { tenantId, userId: id, authMethod: 'LOCAL', authPolicyVersion: 1 });
    const token = await signAccessToken({ sub: id, tid: tenantId, role, sid: session.session.id, email });
    return token;
  }

  try {
    for (const [id, suffixLabel] of [[tenantA, 'a'], [tenantB, 'b']]) {
      await rootPool.query(
        `INSERT INTO tenants (id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at)
         VALUES ($1,$2,$3,'','MINORS_STRICT_LEY1581',TRUE,'ACTIVE','{}','{}',$4,$4)`,
        [id, `metrics-${suffixLabel}-${suffix}`, `Metrics tenant ${suffixLabel.toUpperCase()}`, now]
      );
    }
    const adminTokenA = await makeUser(tenantA, 'admin');
    const adminTokenB = await makeUser(tenantB, 'admin');
    const studentToken = await makeUser(tenantA, 'estudiante');
    const teacherToken = await makeUser(tenantA, 'docente');

    for (const [tenantId, callId, cost] of [[tenantA, `call_a_${suffix}`, 0.012345], [tenantB, `call_b_${suffix}`, 9.876543]]) {
      await withTenant(rootPool, tenantId, client => client.query(
        `INSERT INTO ai_calls (id,tenant_id,agent_type,provider,model,latency_ms,estimated_cost_usd,created_at)
         VALUES ($1,$2,'metrics_test','fixture','fixture-model',120,$3,$4)`,
        [callId, tenantId, cost, now]
      ));
    }

    const schemaName = (await rootPool.query('SELECT current_schema() AS schema')).rows[0].schema;
    await withAppRuntimeRole(config.DATABASE_URL, schemaName, async ({ databaseUrl }) => {
      config.DATABASE_URL = databaseUrl;
      config.APP_DATABASE_URL = databaseUrl;
      process.env.DATABASE_URL = databaseUrl;
      process.env.TEST_DATABASE_URL = databaseUrl;
      process.env.APP_DATABASE_URL = databaseUrl;
      try {
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        assert.equal((await fetch(`${baseUrl}/internal/metrics`)).status, 401, 'anónimo debe responder 401');
        assert.equal((await fetch(`${baseUrl}/internal/metrics`, { headers: { Authorization: `Bearer ${studentToken}` } })).status, 403);
        assert.equal((await fetch(`${baseUrl}/internal/metrics`, { headers: { Authorization: `Bearer ${teacherToken}` } })).status, 403);

        const correlationId = `corr_metrics_${suffix}`;
        const responseA = await fetch(`${baseUrl}/internal/metrics`, {
          headers: { Authorization: `Bearer ${adminTokenA}`, 'x-correlation-id': correlationId }
        });
        assert.equal(responseA.status, 200, 'admin institucional debe leer su snapshot');
        assert.equal(responseA.headers.get('x-correlation-id'), correlationId);
        const snapshotA = await responseA.json();
        assert.deepEqual(snapshotA.ai.costByTenant, { [tenantA]: 0.012345 });
        assert.equal(snapshotA.ai.totalCostUsd, 0.012345);
        assert.equal(snapshotA.ai.totalCalls, 1);
        assert.ok(snapshotA.system && typeof snapshotA.system.uptimeSeconds === 'number');

        const responseB = await fetch(`${baseUrl}/api/v1/internal/metrics`, {
          headers: { Authorization: `Bearer ${adminTokenB}` }
        });
        assert.equal(responseB.status, 200, 'el alias versionado también debe responder');
        const snapshotB = await responseB.json();
        assert.deepEqual(snapshotB.ai.costByTenant, { [tenantB]: 9.876543 });
        assert.equal(snapshotB.ai.totalCostUsd, 9.876543);
        assert.equal(snapshotB.ai.totalCalls, 1);
      } finally {
        if (server?.listening) await new Promise(resolve => server.close(resolve));
        await closeDbPool();
        config.DATABASE_URL = originalConfig.databaseUrl;
        config.APP_DATABASE_URL = originalConfig.appDatabaseUrl;
        for (const [key, value] of Object.entries(originalEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    });
  } finally {
    await rootPool.query('DELETE FROM tenants WHERE id = ANY($1::text[])', [tenantIds]).catch(() => {});
    await rootPool.end();
    config.DATABASE_URL = originalConfig.databaseUrl;
    config.APP_DATABASE_URL = originalConfig.appDatabaseUrl;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
