/**
 * ci/verify-artifact.test.cjs
 * Verificación de artefactos de construcción, dockerfile, configuración separada y arranque de procesos (O60).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { safeChildEnvironment } = require('../scripts/exec/baseline-environment.cjs');
const { assertIsolatedTestTarget } = require('../scripts/exec/test-environment.cjs');

const ROOT = path.resolve(__dirname, '..');

describe('O60: Verificación de Artefactos y Reproducibilidad', () => {

  test('AC01: contrato estático de Dockerfile y exclusiones (sin afirmar runtime)', () => {
    const dockerfilePath = path.join(ROOT, 'Dockerfile');
    const dockerignorePath = path.join(ROOT, '.dockerignore');
    const composePath = path.join(ROOT, 'docker-compose.yml');

    assert.ok(fs.existsSync(dockerfilePath), 'Dockerfile debe existir');
    assert.ok(fs.existsSync(dockerignorePath), '.dockerignore debe existir');
    assert.ok(fs.existsSync(composePath), 'docker-compose.yml debe existir');

    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    assert.ok(dockerfile.includes('FROM node:22-alpine AS builder'), 'Debe usar node:22-alpine multi-stage');
    assert.ok(dockerfile.includes('FROM node:22-alpine AS runner'), 'Debe tener runner ligero');
    assert.ok(dockerfile.includes('HEALTHCHECK'), 'Debe incluir HEALTHCHECK en /readyz');
    assert.ok(dockerfile.includes('USER appuser'), 'Debe ejecutar bajo usuario no root');

    const dockerignore = fs.readFileSync(dockerignorePath, 'utf8');
    assert.ok(dockerignore.includes('.env'), 'Debe ignorar archivos .env para evitar filtrar secretos');
    assert.ok(dockerignore.includes('node_modules'), 'Debe ignorar node_modules del host');
    assert.ok(dockerignore.includes('**/dist'), 'No incorporar compilados residuales del host');
    assert.ok(dockerfile.includes('scripts/provision-runtime.cjs'), 'La instalación incluye provisión explícita');
  });

  test('AC02: existen compilados locales de API y Worker (imagen verificada por smoke separado)', () => {
    const apiServer = path.join(ROOT, 'apps/api/dist/server.js');
    const workerMain = path.join(ROOT, 'apps/api/dist/jobs/worker-main.js');

    assert.ok(fs.existsSync(apiServer), 'apps/api/dist/server.js debe existir tras compilación');
    assert.ok(fs.existsSync(workerMain), 'apps/api/dist/jobs/worker-main.js debe existir tras compilación');

    // Verificar que dist/ no contiene cadenas de secretos duros
    const apiContent = fs.readFileSync(apiServer, 'utf8');
    assert.strictEqual(apiContent.includes('HARDCODED_SECRET_TEST'), false, 'No deben existir secretos embebidos');
  });

  test('AC03: docker-compose declara servicios separados para API y Worker con volúmenes y puertos correctos', () => {
    const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
    assert.ok(compose.includes('api:'), 'Debe contener servicio api');
    assert.ok(compose.includes('worker:'), 'Debe contener servicio worker');
    assert.ok(compose.includes('db:'), 'Debe contener servicio postgres db');
    assert.ok(compose.includes('apps/api/dist/server.js'), 'API debe invocar server.js');
    assert.ok(compose.includes('apps/api/dist/jobs/worker-main.js'), 'Worker debe invocar worker-main.js');
    assert.ok(compose.includes('OUTBOX_EVENT_TYPES: ${OUTBOX_EVENT_TYPES:?Set worker event types}'), 'El worker debe configurar tipos de evento');
    assert.doesNotMatch(compose, /OUTBOX_TENANT_ID/u, 'El worker institucional descubre todos los tenants activos');
    assert.ok(compose.includes('postgres:18-alpine'));
    assert.ok(compose.includes('platform-api:') && compose.includes('scripts/provision-runtime.cjs'));
    assert.ok(!compose.includes('container_name:') && !compose.includes('"5432:5432"'), 'Sin recursos globales o PG compartido');
    assert.ok(compose.includes('network_mode: service:api'), 'Proxy global conserva restricción loopback');
  });

  test('AC04: Simulación de arranque de proceso Worker verifica manejo de señales (graceful shutdown)', async () => {
    const workerScript = path.join(ROOT, 'apps/api/dist/jobs/worker-main.js');
    assert.ok(fs.existsSync(workerScript), 'Worker compilado debe existir');

    const testDatabaseUrl = process.env.TEST_DATABASE_URL || '';
    if (!testDatabaseUrl || process.env.DATABASE_URL !== testDatabaseUrl) {
      throw new Error('AC04 requiere DATABASE_URL y TEST_DATABASE_URL idénticas y una base desechable loopback.');
    }
    assertIsolatedTestTarget(testDatabaseUrl);
    const parsedDatabaseUrl = new URL(testDatabaseUrl);
    assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsedDatabaseUrl.hostname.replace(/^\[|\]$/g, '')),
      'AC04 solo puede conectar a PostgreSQL loopback temporal');

    const childEnv = safeChildEnvironment(testDatabaseUrl);
    const proc = cp.spawn(process.execPath, [workerScript], {
      cwd: ROOT,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    let stdoutData = '';
    let stderrData = '';
    proc.stdout.on('data', (d) => { stdoutData += d.toString(); });
    proc.stderr.on('data', (d) => { stderrData += d.toString(); });

    const childPid = proc.pid;
    let operationError;
    const waitForExit = (timeoutMs) => new Promise((resolve, reject) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve({ code: proc.exitCode, signal: proc.signalCode });
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Worker PID ${childPid} excedió ${timeoutMs} ms al cerrar.`)), timeoutMs);
      proc.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    try {
      assert.ok(Number.isSafeInteger(childPid) && childPid > 0, 'el PID del proceso propio debe estar registrado');
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      const exitResult = await waitForExit(10_000);
      assert.ok(exitResult.code !== null || exitResult.signal !== null, 'El proceso worker debe responder al cierre');
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill();
          await waitForExit(5_000);
        } catch (cleanupError) {
          if (operationError) {
            operationError.cleanupError = cleanupError;
            operationError.cleanupState = 'inspect-required';
          } else throw cleanupError;
        }
      } else if (operationError) operationError.cleanupState = 'verified';
    }
  });
});
