#!/usr/bin/env node
/* Compila y prueba con salida mínima (ahorro de tokens) y cero falsos verdes.
   Uso: node scripts/exec/run.cjs build [pkg...] [--only] [--force]
        node scripts/exec/run.cjs test [pkg...|file...] [--json] [--no-skip] [--timeout=ms]
        node scripts/exec/run.cjs check
        node scripts/exec/run.cjs coverage
        node scripts/exec/run.cjs sync-dist
   pkgs: contracts domain agents ai-gateway integrations api */

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '../..');
const CACHE_FILE = path.join(__dirname, '.build-cache.json');
const ORDER = [
  ['contracts', 'packages/contracts'],
  ['domain', 'packages/domain'],
  ['agents', 'packages/agents'],
  ['ai-gateway', 'packages/ai-gateway'],
  ['integrations', 'packages/integrations'],
  ['api', 'apps/api']
];

const TSC = path.join(ROOT, 'node_modules/typescript/bin/tsc');
const rawArgs = process.argv.slice(2);
const cmd = rawArgs.shift();

const only = rawArgs.includes('--only');
const force = rawArgs.includes('--force');
const jsonOutput = rawArgs.includes('--json');
const strictSkip = rawArgs.includes('--no-skip') || rawArgs.includes('--strict-skip');

// Extraer flags y targets
const targets = rawArgs.filter(a => !a.startsWith('--'));
const timeoutArg = rawArgs.find(a => a.startsWith('--timeout='));
const DEFAULT_TIMEOUT_MS = timeoutArg ? Number(timeoutArg.split('=')[1]) : 180000;

function computeDirHash(dir) {
  const absDir = path.resolve(ROOT, dir);
  if (!fs.existsSync(absDir)) return 'empty';
  const hashes = [];
  function scan(curr) {
    const entries = fs.readdirSync(curr, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        scan(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.json') || entry.name.endsWith('.js')) {
        const buf = fs.readFileSync(full);
        hashes.push(path.relative(absDir, full).replace(/\\/g, '/') + ':' + crypto.createHash('sha256').update(buf).digest('hex'));
      }
    }
  }
  scan(absDir);
  hashes.sort();
  return crypto.createHash('sha256').update(hashes.join('|')).digest('hex');
}

function loadBuildCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    }
  } catch {}
  return {};
}

function saveBuildCache(cache) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
  } catch {}
}

function build() {
  let list = ORDER;
  if (targets.length) {
    list = ORDER.filter(([n]) => targets.includes(n));
    if (!only) {
      const min = Math.min(...list.map(o => ORDER.indexOf(o)));
      list = ORDER.slice(min);
    }
  }

  const cache = loadBuildCache();
  let bad = 0;
  let dependencyChanged = false;

  for (const [n, d] of list) {
    const t0 = Date.now();
    const inputs = [computeDirHash(path.join(d, 'src')), process.version];
    for (const file of ['package-lock.json', 'tsconfig.json', `${d}/package.json`, `${d}/tsconfig.json`]) {
      inputs.push(file, fs.existsSync(path.join(ROOT, file)) ? fs.readFileSync(path.join(ROOT, file)) : 'missing');
    }
    const currentHash = crypto.createHash('sha256').update(Buffer.concat(inputs.map(value => Buffer.from(value)))).digest('hex');
    const cached = cache[n];
    const outputDir = path.join(d, 'dist');
    const outputEntry = path.join(ROOT, outputDir, n === 'api' ? 'server.js' : 'index.js');
    const outputHash = fs.existsSync(outputEntry) ? computeDirHash(outputDir) : null;

    // Recompilar solo si cambió el paquete, cambió una dependencia upstream o es --force
    if (!force && !dependencyChanged && cached?.inputHash === currentHash && outputHash && cached.outputHash === outputHash) {
      if (!jsonOutput) {
        console.log(`BUILD skip  ${n} (0.0s - en caché)`);
      }
      continue;
    }

    const r = cp.spawnSync(process.execPath, [TSC, '-p', d], { cwd: ROOT, encoding: 'utf8' });
    const ok = r.status === 0 && fs.existsSync(outputEntry);
    const dur = ((Date.now() - t0) / 1000).toFixed(1);

    if (ok) {
      cache[n] = { inputHash: currentHash, outputHash: computeDirHash(outputDir) };
      dependencyChanged = true; // Notificar a los siguientes dependientes en ORDER
    }

    if (!jsonOutput) {
      console.log(`${ok ? 'BUILD ok   ' : 'BUILD FAIL '} ${n} (${dur}s)`);
      if (!ok) {
        const out = ((r.stdout || '') + (r.stderr || '')).split('\n').filter(Boolean).slice(0, 25).join('\n');
        console.log(out);
      }
    }

    if (!ok) {
      bad++;
      break;
    }
  }

  saveBuildCache(cache);
  return bad;
}

function resolveTestFiles(requestedTargets) {
  const discovered = [];

  if (requestedTargets.length > 0) {
    for (const target of requestedTargets) {
      // 1. ¿Es una ruta de archivo directa?
      const directPath = path.resolve(ROOT, target);
      if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
        discovered.push(path.relative(ROOT, directPath).replace(/\\/g, '/'));
        continue;
      }

      // 2. ¿Es un paquete registrado en ORDER?
      const pkgMatch = ORDER.find(([n]) => n === target);
      if (pkgMatch) {
        const [, d] = pkgMatch;
        const mainTest = path.join(d, 'test.js');
        if (fs.existsSync(path.join(ROOT, mainTest))) discovered.push(mainTest.replace(/\\/g, '/'));
        const td = path.join(ROOT, d, 'test');
        if (fs.existsSync(td)) {
          fs.readdirSync(td).filter(f => f.endsWith('.test.js') || f.endsWith('.test.ts')).sort().forEach(f => {
            discovered.push(path.join(d, 'test', f).replace(/\\/g, '/'));
          });
        }
        continue;
      }

      // 3. ¿Es un subdirectorio o glob de pruebas?
      const subDir = path.resolve(ROOT, target);
      if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
        fs.readdirSync(subDir).filter(f => f.endsWith('.test.js') || f.endsWith('.test.cjs') || f.endsWith('.test.ts')).sort().forEach(f => {
          discovered.push(path.join(target, f).replace(/\\/g, '/'));
        });
      }
    }
  } else {
    // Si no se pasaron targets, descubrir todas las pruebas registradas en ORDER
    for (const [, d] of ORDER) {
      const mainTest = path.join(d, 'test.js');
      if (fs.existsSync(path.join(ROOT, mainTest))) discovered.push(mainTest.replace(/\\/g, '/'));
      const td = path.join(ROOT, d, 'test');
      if (fs.existsSync(td)) {
        fs.readdirSync(td).filter(f => f.endsWith('.test.js') || f.endsWith('.test.ts')).sort().forEach(f => {
          discovered.push(path.join(d, 'test', f).replace(/\\/g, '/'));
        });
      }
    }
  }

  return [...new Set(discovered)];
}

async function test() {
  const { assertIsolatedTestTarget, applyMigrations, seedBaselineTestTenant } = require('./test-environment.cjs');
  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  if (!testDatabaseUrl) {
    console.error('FAIL: TEST_DATABASE_URL must explicitly point to a disposable database; no SQL was executed.');
    return 1;
  }
  try { assertIsolatedTestTarget(testDatabaseUrl); }
  catch (error) { console.error(error.message); return 1; }
  try {
    if (jsonOutput) {
      // Keep stdout machine-readable when migration helpers emit progress logs.
      const originalLog = console.log;
      console.log = (...args) => console.error(...args);
      try { await applyMigrations(testDatabaseUrl); }
      finally { console.log = originalLog; }
    } else {
      await applyMigrations(testDatabaseUrl);
    }
    await seedBaselineTestTenant(testDatabaseUrl);
  } catch (error) {
    console.error(`FAIL: No se pudieron preparar las migraciones en la base desechable: ${error.message}`);
    return 1;
  }
  // Use the same allowlist as the disposable-cluster harness. Test children
  // must never inherit local provider credentials, SMTP settings, or DB aliases.
  const { safeChildEnvironment } = require('./baseline-environment.cjs');
  const env = safeChildEnvironment(testDatabaseUrl, process.env);

  const files = resolveTestFiles(targets);

  // CERO PRUEBAS DESCUBIERTAS: Falla con código 1 si se especificaron targets y no se encontró nada
  if (files.length === 0) {
    if (jsonOutput) {
      console.log(JSON.stringify({ error: 'Cero pruebas descubiertas para los objetivos solicitados', files: [], exit: 1 }));
    } else {
      console.error('FAIL: Cero pruebas descubiertas para los objetivos solicitados.');
    }
    return 1;
  }

  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let timedOutCount = 0;
  const results = [];

  for (const f of files) {
    const t0 = Date.now();
    let r;
    let timedOut = false;

    try {
      const testSource = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const importsTypeScript = f.endsWith('.test.ts') || /\.tsx?['"]/.test(testSource);
      const testArgs = importsTypeScript ? ['--import', 'tsx', f] : [f];
      r = cp.spawnSync(process.execPath, testArgs, {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        timeout: DEFAULT_TIMEOUT_MS
      });
      if (r.error && r.error.code === 'ETIMEDOUT') {
        timedOut = true;
      }
    } catch {
      timedOut = true;
    }

    const dur = ((Date.now() - t0) / 1000).toFixed(1);
    const out = (r?.stdout || '') + (r?.stderr || '');
    const isSkip = /^SKIP/m.test(out);
    const isOk = !timedOut && r && r.status === 0;

    let verdict = 'PASS';
    if (timedOut) {
      verdict = 'TIMEOUT';
      timedOutCount++;
      failedCount++;
    } else if (!isOk) {
      verdict = 'FAIL';
      failedCount++;
    } else if (isSkip) {
      verdict = 'SKIP';
      skippedCount++;
      if (strictSkip) {
        failedCount++;
      } else {
        passedCount++;
      }
    } else {
      verdict = 'PASS';
      passedCount++;
    }

    const result = {
      file: f,
      verdict,
      exit: r?.status ?? 1,
      durationSec: Number(dur),
      timedOut,
      skipped: isSkip
    };
    if (verdict === 'FAIL' || verdict === 'TIMEOUT') {
      // Keep JSON-mode failures self-diagnosing so a second test run is not
      // needed just to recover the assertion or connection error.
      const outputLines = out.split('\n').filter(Boolean);
      const diagnosticIndex = outputLines.findLastIndex(line =>
        /^not ok\b|AssertionError|TEST RUNTIME ERROR|^Error:/.test(line)
      );
      result.outputTail = diagnosticIndex >= 0
        ? outputLines.slice(diagnosticIndex, diagnosticIndex + 80)
        : outputLines.slice(-25);
    }
    results.push(result);

    if (!jsonOutput) {
      const tag = verdict.padEnd(9);
      console.log(`${tag} ${f} (${dur}s)`);
      if (verdict === 'FAIL' || verdict === 'TIMEOUT') {
        const errLines = out.split('\n').filter(Boolean).slice(-20).join('\n');
        if (errLines) console.log(errLines);
      }
    }
  }

  const bad = failedCount > 0 ? 1 : 0;

  if (jsonOutput) {
    console.log(JSON.stringify({
      total: files.length,
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
      timedOut: timedOutCount,
      exit: bad,
      results
    }, null, 2));
  }

  return bad;
}

function syncDist() {
  let n = 0;
  const excluded = new Set(['js/data/seed.js']);
  (function cp2(src, dst) {
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, e.name), d = path.join(dst, e.name);
      const relativePath = path.relative(path.join(ROOT, 'mockup'), s).split(path.sep).join('/');
      if (excluded.has(relativePath)) continue;
      if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); cp2(s, d); }
      else if (!fs.existsSync(d) || !fs.readFileSync(s).equals(fs.readFileSync(d))) { fs.copyFileSync(s, d); n++; }
    }
  })(path.join(ROOT, 'mockup'), path.join(ROOT, 'dist'));
  const staleSeed = path.resolve(ROOT, 'dist', 'js', 'data', 'seed.js');
  const distRoot = path.resolve(ROOT, 'dist') + path.sep;
  if (staleSeed.startsWith(distRoot) && fs.existsSync(staleSeed) && fs.statSync(staleSeed).isFile()) fs.unlinkSync(staleSeed);
  console.log(`sync-dist: ${n} archivo(s) copiados; seed excluido de dist`);
}

function coverage() {
  const testFiles = [
    'packages/domain/test.js',
    'packages/domain/test/evaluation-policy.test.js',
    'packages/domain/test/math-rubric.test.js',
    'packages/domain/test/quote-verifier.test.js',
    'packages/agents/test.js',
    'packages/agents/test/corpus.test.js',
    'packages/agents/test/evaluation-service.test.js',
    'packages/agents/test/evaluator-agent.test.js',
    'packages/agents/test/normalizer.test.js'
  ];

  const includes = [
    '--test-coverage-include=**/policy.js',
    '--test-coverage-include=**/quote-verifier.js',
    '--test-coverage-include=**/rubric-engine.js',
    '--test-coverage-include=**/evaluation-policy.js',
    '--test-coverage-include=**/math-evaluator.js',
    '--test-coverage-include=**/learning-profile.entity.js',
    '--test-coverage-include=**/evaluator.agent.js',
    '--test-coverage-include=**/evaluation-service.js',
    '--test-coverage-include=**/prompt-compiler.js',
    '--test-coverage-include=**/insight.agent.js',
    '--test-coverage-include=**/questionnaire.js',
    '--test-coverage-include=**/evaluator-normalizer.js'
  ];

  const env = {
    ...process.env,
    NODE_ENV: 'test',
    SUPPRESS_LISTEN: 'true',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    AI_MODE: 'simulated',
    DATABASE_URL: testDatabaseUrl,
    TEST_DATABASE_URL: testDatabaseUrl,
    IS_DISPOSABLE_TEST_DB: 'true'
  };

  const r = cp.spawnSync(process.execPath, [
    '--test',
    '--experimental-test-coverage',
    ...includes,
    ...testFiles
  ], { cwd: ROOT, env, encoding: 'utf8' });

  // REGLA FUNDAMENTAL DE COBERTURA: Si el subproceso de pruebas falla, coverage DEBE fallar inmediatamente
  if (r.status !== 0) {
    console.error('COVERAGE FAIL: El subproceso de pruebas terminó con errores (exit code !== 0).');
    const errTail = ((r.stdout || '') + (r.stderr || '')).split('\n').filter(Boolean).slice(-25).join('\n');
    console.error(errTail);
    return 1;
  }

  const stdout = r.stdout || '';
  const lines = stdout.split('\n');
  const idx = lines.findIndex(l => l.includes('start of coverage report'));
  const reportLines = idx !== -1 ? lines.slice(idx) : [];

  function parseRow(line) {
    const parts = line.split('|').map(s => s.trim());
    if (parts.length >= 5) {
      const file = parts[0].replace(/^ℹ\s*/, '').trim();
      const linePct = parseFloat(parts[1]);
      if (!isNaN(linePct)) return { file, linePct };
    }
    return null;
  }

  const stats = {};
  for (const line of reportLines) {
    const row = parseRow(line);
    if (row) stats[row.file] = row.linePct;
  }

  const critical = [
    ['policy', stats['policy.js'] ?? 0],
    ['quote-verifier', stats['quote-verifier.js'] ?? 0],
    ['rubric-engine', stats['rubric-engine.js'] ?? 0],
    ['evaluation-policy', stats['evaluation-policy.js'] ?? 0]
  ];
  const globalPct = stats['all files'] ?? 0;

  const critFails = critical.filter(([, pct]) => pct < 95);
  const globalFail = globalPct < 80;
  const ok = !globalFail && critFails.length === 0;

  console.log(`COVERAGE ${ok ? 'ok' : 'FAIL'} | Global: ${globalPct.toFixed(1)}% (req ≥80%)`);
  for (const [name, pct] of critical) {
    console.log(`- ${name}: ${pct.toFixed(1)}% (req ≥95%)`);
  }

  return ok ? 0 : 1;
}

if (cmd === 'build') process.exit(build() ? 1 : 0);
else if (cmd === 'test') test().then(code => process.exit(code ? 1 : 0));
else if (cmd === 'check') {
  const buildCode = build();
  if (buildCode) process.exit(1);
  test().then(code => process.exit(code ? 1 : 0));
}
else if (cmd === 'coverage') process.exit(coverage());
else if (cmd === 'sync-dist') syncDist();
else console.log('cmds: build [pkg..] [--only] [--force] | test [pkg..|file..] [--json] [--no-skip] | check | coverage | sync-dist');
