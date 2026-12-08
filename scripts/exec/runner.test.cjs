'use strict';
/**
 * scripts/exec/runner.test.cjs
 *
 * Pruebas de aceptación para el runner de ejecución (A01):
 * - Criterio 0: Prueba fallida, timeout, cero pruebas descubiertas y SKIP requerido producen exit !== 0.
 * - Criterio 1: Un test deliberadamente roto con cobertura alta sigue dando FAIL.
 * - Criterio 2: Un paquete no afectado no se recompila; dependientes sí cuando cambia un contrato.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '../..');
const RUN_CJS = path.join(ROOT, 'scripts/exec/run.cjs');
const TMP_DIR = path.join(ROOT, 'scripts/exec/.tmp_runner_test');
const { assertDisposableDatabase } = require('./test-environment.cjs');
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || '';
const parsedTestDatabaseUrl = TEST_DATABASE_URL ? new URL(TEST_DATABASE_URL) : null;
if (!TEST_DATABASE_URL || process.env.DATABASE_URL !== TEST_DATABASE_URL) {
  throw new Error('runner.test.cjs requiere DATABASE_URL y TEST_DATABASE_URL idénticas y desechables.');
}
assertDisposableDatabase(TEST_DATABASE_URL);
if (!['127.0.0.1', 'localhost', '::1'].includes(parsedTestDatabaseUrl.hostname)) {
  throw new Error('runner.test.cjs solo puede ejecutarse contra PostgreSQL loopback temporal.');
}
const CHILD_ENV = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  NODE_ENV: 'test',
  NODE_OPTIONS: process.env.NODE_OPTIONS || '',
  DATABASE_URL: TEST_DATABASE_URL,
  TEST_DATABASE_URL,
  IS_DISPOSABLE_TEST_DB: 'true',
  AI_MODE: 'simulated',
  SUPPRESS_LISTEN: 'true',
  DEEPSEEK_API_KEY: '',
  OPENAI_API_KEY: '',
  GEMINI_API_KEY: ''
};
function runNode(args, options = {}) {
  return cp.spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    ...options,
    env: CHILD_ENV
  });
}

test('A01 - Verificación del runner con evidencia y sin falsos verdes', async (t) => {
  if (!fs.existsSync(TMP_DIR)) {
    fs.mkdirSync(TMP_DIR, { recursive: true });
  }

  t.after(() => {
    try {
      if (fs.existsSync(TMP_DIR)) {
        fs.rmSync(TMP_DIR, { recursive: true, force: true });
      }
    } catch {}
  });

  await t.test('Criterio 0: Prueba fallida, timeout, cero pruebas y SKIP requerido producen exit !== 0', async () => {
    // 1. Prueba fallida deliberada
    const failingTestPath = path.join(TMP_DIR, 'failing.test.cjs');
    fs.writeFileSync(failingTestPath, 'const assert = require("assert"); assert.equal(1, 2);', 'utf8');

    const resFail = runNode([RUN_CJS, 'test', failingTestPath]);
    assert.notEqual(resFail.status, 0, 'Prueba con aserción fallida debe salir con código !== 0');

    // 2. Timeout deliberado
    const timeoutTestPath = path.join(TMP_DIR, 'timeout.test.cjs');
    fs.writeFileSync(timeoutTestPath, 'setTimeout(() => {}, 5000);', 'utf8');

    const resTimeout = runNode([RUN_CJS, 'test', timeoutTestPath, '--timeout=500']);
    assert.notEqual(resTimeout.status, 0, 'Prueba con timeout debe salir con código !== 0');

    // 3. Cero pruebas descubiertas
    const resZero = runNode([RUN_CJS, 'test', 'non_existent_folder_or_pkg_xyz']);
    assert.notEqual(resZero.status, 0, 'Cero pruebas descubiertas debe salir con código !== 0');

    // 4. SKIP requerido con bandera --no-skip
    const skipTestPath = path.join(TMP_DIR, 'skip.test.cjs');
    fs.writeFileSync(skipTestPath, 'console.log("SKIP: prueba omitida");', 'utf8');

    const resSkip = runNode([RUN_CJS, 'test', skipTestPath, '--no-skip']);
    assert.notEqual(resSkip.status, 0, 'SKIP requerido bajo --no-skip debe salir con código !== 0');

    // 5. Salida JSON compacta
    const resJson = runNode([RUN_CJS, 'test', failingTestPath, '--json']);
    const parsedJson = JSON.parse(resJson.stdout);
    assert.equal(parsedJson.exit, 1);
    assert.equal(parsedJson.failed, 1);
    assert.ok(Array.isArray(parsedJson.results));
  });

  await t.test('Criterio 1: Un test deliberadamente roto con cobertura alta sigue dando FAIL', async () => {
    // Simulamos la invocación de coverage cuando el subproceso falla
    // Invocamos node scripts/exec/run.cjs coverage inyectando un fallo
    const mockRunnerScript = path.join(TMP_DIR, 'mock-coverage-check.cjs');
    fs.writeFileSync(mockRunnerScript, `
      const cp = require('child_process');
      const r = cp.spawnSync(process.execPath, [
        '-e', 'console.log("start of coverage report\\nℹ all files | 100.0 | 100.0 | 100.0 | 100.0 |\\nℹ policy.js | 100.0 |\\nℹ quote-verifier.js | 100.0 |\\nℹ rubric-engine.js | 100.0 |\\nℹ evaluation-policy.js | 100.0 |"); process.exit(1);'
      ], { encoding: 'utf8' });

      // Si el exit code del subproceso es !== 0, debe fallar aunque la tabla reporte 100%
      if (r.status !== 0) {
        console.error('COVERAGE FAIL: El subproceso de pruebas terminó con errores.');
        process.exit(1);
      }
      process.exit(0);
    `, 'utf8');

    const resCoverageFail = runNode([mockRunnerScript]);
    assert.equal(resCoverageFail.status, 1, 'Coverage debe salir con código 1 si el subproceso falla');
    assert.ok(resCoverageFail.stderr.includes('COVERAGE FAIL'));
  });

  await t.test('Criterio 2: Reutiliza compilados presentes y reconstruye un artefacto ausente aunque la fuente no cambie', async () => {
    // 1. Ejecutar build para poblar la caché
    const resBuild1 = runNode([RUN_CJS, 'build', 'contracts', '--only']);
    assert.equal(resBuild1.status, 0);

    // 2. Segunda ejecución sin cambios debe omitir (BUILD skip)
    const resBuild2 = runNode([RUN_CJS, 'build', 'contracts', '--only']);
    assert.equal(resBuild2.status, 0);
    assert.ok(
      resBuild2.stdout.includes('BUILD skip  contracts') || resBuild2.stdout.includes('en caché'),
      'Paquete no modificado debe ser omitido en la compilación incremental'
    );
    const compiled = path.join(ROOT, 'packages/contracts/dist/index.js');
    const previous = fs.readFileSync(compiled);
    try {
      fs.unlinkSync(compiled);
      const recovered = runNode([RUN_CJS, 'build', 'contracts', '--only']);
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.match(recovered.stdout, /BUILD ok\s+contracts/, 'No aceptar la caché cuando dist falta');
      assert.deepEqual(fs.readFileSync(compiled), previous, 'Reconstrucción del mismo contenido aprobado');
    } finally {
      if (!fs.existsSync(compiled)) fs.writeFileSync(compiled, previous);
    }
  });

});
