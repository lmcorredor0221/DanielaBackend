'use strict';
/**
 * Runs Playwright specs sequentially in fresh Node processes against one
 * disposable PostgreSQL cluster. Each invocation gets its own global setup,
 * schema, teardown, and application module cache.
 */
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { withCluster } = require('./baseline-environment.cjs');

const ROOT = path.resolve(__dirname, '../..');
const E2E_DIR = path.join(ROOT, 'e2e');
const PLAYWRIGHT_CLI = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
if (!fs.existsSync(PLAYWRIGHT_CLI)) throw new Error('E2E: no se encontró el CLI local de Playwright.');
const SPEC_PATTERN = /\.spec\.(?:js|mjs|cjs|ts)$/i;

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function discoverSpecs(root = E2E_DIR) {
  const found = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && SPEC_PATTERN.test(entry.name)) found.push(path.relative(ROOT, fullPath).split(path.sep).join('/'));
    }
  }
  walk(root);
  return found;
}

function collectTargets(argv, root = ROOT) {
  const e2eRoot = path.join(root, 'e2e');
  const specs = [];
  const playwrightArgs = [];
  for (const arg of argv) {
    if (SPEC_PATTERN.test(arg)) {
      const resolved = path.resolve(root, arg);
      if (!isWithin(e2eRoot, resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`E2E: la especificación debe ser un archivo existente dentro de e2e/: ${arg}`);
      }
      specs.push(path.relative(root, resolved).split(path.sep).join('/'));
    } else {
      playwrightArgs.push(arg);
    }
  }
  return { specs: [...new Set(specs)], playwrightArgs };
}

function runBuild(command, args) {
  console.log(`[e2e-isolated] ${[command, ...args].join(' ')}`);
  const result = cp.spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`E2E: preparación fallida (exit ${result.status ?? 'null'}).`);
}

function runSpec(spec, args, env) {
  console.log(`\n[e2e-isolated] Inicio ${spec} en proceso y esquema nuevos.`);
  const result = cp.spawnSync(process.execPath, [PLAYWRIGHT_CLI, 'test', spec, ...args, '--workers=1'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'inherit',
    timeout: 15 * 60_000
  });
  if (result.error) console.error(`[e2e-isolated] ${spec}: ${result.error.message}`);
  const exitCode = result.status ?? 1;
  console.log(`[e2e-isolated] ${exitCode === 0 ? 'PASS' : 'FAIL'} ${spec} (exit ${exitCode}${result.signal ? `, ${result.signal}` : ''}).`);
  return { spec, exitCode, signal: result.signal || null };
}

async function main(argv = process.argv.slice(2)) {
  const { specs: explicitSpecs, playwrightArgs } = collectTargets(argv);
  const specs = explicitSpecs.length ? explicitSpecs : discoverSpecs();
  if (!specs.length) throw new Error('E2E: no se encontraron archivos *.spec.* dentro de e2e/.');

  // Rebuild both artifacts before tests so E2E never consumes stale frontend/API dist files.
  runBuild(process.execPath, ['scripts/exec/run.cjs', 'build']);
  runBuild(process.execPath, ['scripts/build-web.cjs']);

  const results = await withCluster(async cluster => {
    const outcomes = [];
    for (const spec of specs) outcomes.push(runSpec(spec, playwrightArgs, cluster.env));
    return outcomes;
  });
  const failed = results.filter(item => item.exitCode !== 0);
  console.log(`\n[e2e-isolated] Resumen: ${results.length - failed.length}/${results.length} specs pasaron; cada spec usó proceso y esquema independientes; PostgreSQL desechable cerrado.`);
  if (failed.length) {
    for (const item of failed) console.error(`[e2e-isolated] Falló ${item.spec} (exit ${item.exitCode}).`);
    process.exitCode = 1;
  }
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { isWithin, discoverSpecs, collectTargets };