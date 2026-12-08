'use strict';
/** Run the API/domain Node test suite against a disposable PostgreSQL cluster. */
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { withCluster } = require('./baseline-environment.cjs');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGES = new Set(['contracts', 'domain', 'agents', 'ai-gateway', 'integrations', 'api']);
const TEST_FILE = /\.test\.(?:js|cjs|ts)$/i;

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function testFilesInDirectory(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && TEST_FILE.test(entry.name))
    .map(entry => path.join(directory, entry.name));
}

/** Resolve the same explicit targets as run.cjs before allocating PostgreSQL. */
function preflightDisposableRun(args = [], root = ROOT) {
  const required = [
    'scripts/exec/run.cjs',
    'scripts/exec/baseline-environment.cjs',
    'scripts/exec/test-environment.cjs',
    'node_modules/typescript/bin/tsc'
  ];
  const missing = required.filter(file => !fs.existsSync(path.join(root, file)));
  const targets = args.filter(arg => !String(arg).startsWith('--'));
  const resolved = [];
  const errors = missing.map(file => ({ code: 'TOOL_MISSING', file }));

  for (const target of targets) {
    if (PACKAGES.has(target)) {
      const packageRoot = path.join(root, target === 'api' ? 'apps/api' : 'packages', ...(target === 'api' ? [] : [target]));
      if (!fs.existsSync(packageRoot)) errors.push({ code: 'TARGET_MISSING', target });
      else {
        const mainTest = path.join(packageRoot, 'test.js');
        if (fs.existsSync(mainTest)) resolved.push(mainTest);
        const testDirectory = path.join(packageRoot, 'test');
        if (fs.existsSync(testDirectory)) resolved.push(...testFilesInDirectory(testDirectory));
        if (!fs.existsSync(mainTest) && !fs.existsSync(testDirectory)) errors.push({ code: 'TARGET_HAS_NO_TESTS', target });
      }
      continue;
    }
    const absolute = path.resolve(root, target);
    if (!isWithin(root, absolute) || !fs.existsSync(absolute)) {
      errors.push({ code: 'TARGET_MISSING_OR_OUTSIDE_ROOT', target });
      continue;
    }
    const stat = fs.statSync(absolute);
    if (stat.isFile()) resolved.push(absolute);
    else if (stat.isDirectory()) {
      const files = testFilesInDirectory(absolute);
      if (!files.length) errors.push({ code: 'TARGET_HAS_NO_TESTS', target });
      resolved.push(...files);
    } else errors.push({ code: 'TARGET_NOT_FILE_OR_DIRECTORY', target });
  }

  if (targets.length && !resolved.length && !errors.length) errors.push({ code: 'NO_TESTS_RESOLVED' });
  return {
    status: errors.length ? 'BLOCKED' : 'PASS',
    mode: targets.length ? 'explicit-targets' : 'registered-suite',
    targets,
    resolvedFiles: [...new Set(resolved.map(file => path.relative(root, file).split(path.sep).join('/')))],
    errors
  };
}

async function main(args = process.argv.slice(2)) {
  const preflight = preflightDisposableRun(args);
  if (preflight.status !== 'PASS') {
    console.error('[test-disposable] preflight BLOCKED: ' + JSON.stringify(preflight.errors));
    process.exitCode = 2;
    return;
  }
  console.log(`[test-disposable] preflight PASS (${preflight.mode}; ${preflight.resolvedFiles.length || 'all registered'} target(s)); no database created before target validation.`);
  const result = await withCluster(async cluster => {
    const build = cp.spawnSync(process.execPath, ['scripts/exec/run.cjs', 'build'], {
      cwd: ROOT, windowsHide: true, stdio: 'inherit'
    });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`Pruebas detenidas: la compilación falló (exit ${build.status ?? 'null'}).`);

    console.log(`[test-disposable] PostgreSQL efímero listo en puerto ${cluster.port}; proveedores externos y correo real deshabilitados.`);
    const test = cp.spawnSync(process.execPath, ['scripts/exec/run.cjs', 'test', ...args], {
      cwd: ROOT,
      env: cluster.env,
      windowsHide: true,
      stdio: 'inherit',
      timeout: 60 * 60_000
    });
    if (test.error) throw test.error;
    return { exitCode: test.status ?? 1, signal: test.signal || null };
  });
  console.log(`[test-disposable] PostgreSQL efímero cerrado; resultado ${result.exitCode === 0 ? 'PASS' : 'FAIL'} (exit ${result.exitCode}).`);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { ROOT, isWithin, preflightDisposableRun, main };
