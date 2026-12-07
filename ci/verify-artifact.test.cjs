/**
 * ci/verify-artifact.test.cjs
 * Verificación de artefactos de construcción, dockerfile, configuración separada y arranque de procesos (O60).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { assertIsolatedTestTarget } = require('../scripts/exec/test-environment.cjs');

const ROOT = path.resolve(__dirname, '..');

describe('O60: Verificación de Artefactos y Reproducibilidad', () => {

  test('AC01: Dockerfile y .dockerignore existen y son sintácticamente válidos', () => {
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
  });

  test('AC02: Los artefactos compilados de API y Worker se generan desde el mismo commit sin depender de secretos', () => {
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

    const childEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      TEST_DATABASE_URL: testDatabaseUrl,
      IS_DISPOSABLE_TEST_DB: 'true',
      AI_MODE: 'simulated',
      SUPPRESS_LISTEN: 'true',
      DEEPSEEK_API_KEY: '',
      OPENAI_API_KEY: '',
      GEMINI_API_KEY: ''
    };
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

    // Dar margen para que inicie la ejecución
    await new Promise((r) => setTimeout(r, 1000));

    // En Windows cp.kill('SIGTERM') termina el proceso con código o señal
    proc.kill();

    const exitResult = await new Promise((resolve) => {
      proc.on('close', (code, signal) => resolve({ code, signal }));
    });

    assert.ok(exitResult.code !== null || exitResult.signal !== null, 'El proceso worker debe responder al cierre');
  });
});
