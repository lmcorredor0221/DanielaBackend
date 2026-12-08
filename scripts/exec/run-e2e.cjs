#!/usr/bin/env node
'use strict';
/**
 * Run explicitly selected Playwright specs in fresh processes against one
 * owned disposable PostgreSQL cluster. Full discovery is opt-in only.
 */
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { withCluster } = require('./baseline-environment.cjs');
const { validateHybridReplayFiles } = require('../../test/fixtures/authoring/validate.cjs');

const ROOT = path.resolve(__dirname, '../..');
const E2E_DIR = path.join(ROOT, 'e2e');
const RECOVERY_OUTPUT = path.join(ROOT, 'test-results', 'recovery');
const PLAYWRIGHT_CLI = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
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
      else if (entry.isFile() && SPEC_PATTERN.test(entry.name)) {
        found.push(path.relative(ROOT, fullPath).split(path.sep).join('/'));
      }
    }
  }
  walk(root);
  return found;
}

function collectTargets(argv, root = ROOT) {
  const e2eRoot = path.join(root, 'e2e');
  const specs = [];
  const playwrightArgs = [];
  let fullClosure = false;
  let outputBase = path.join(root, 'test-results', 'recovery');

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--full-closure') {
      fullClosure = true;
      continue;
    }
    if (arg === '--output') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('E2E: --output requiere una ruta.');
      outputBase = path.resolve(root, argv[++index]);
      continue;
    }
    if (arg.startsWith('--output=')) {
      const value = arg.slice('--output='.length);
      if (!value) throw new Error('E2E: --output requiere una ruta.');
      outputBase = path.resolve(root, value);
      continue;
    }
    if (arg === '--reporter' || arg.startsWith('--reporter=')) {
      throw new Error('E2E: el reporter incremental es obligatorio y no puede reemplazarse desde la CLI.');
    }
    if (arg === '--workers' || arg.startsWith('--workers=')) {
      const workers = arg === '--workers' ? argv[++index] : arg.slice('--workers='.length);
      if (workers !== '1') throw new Error('E2E: el runner aislado usa exactamente un worker.');
      continue;
    }
    if (SPEC_PATTERN.test(arg)) {
      const resolved = path.resolve(root, arg);
      if (!isWithin(e2eRoot, resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error('E2E: la especificación debe ser un archivo existente dentro de e2e/: ' + arg);
      }
      specs.push(path.relative(root, resolved).split(path.sep).join('/'));
    } else {
      playwrightArgs.push(arg);
    }
  }

  if (fullClosure && specs.length) throw new Error('E2E: usa specs explícitas o --full-closure, no ambos.');
  if (!fullClosure && specs.length === 0) {
    throw new Error('E2E: indica al menos una spec o --full-closure; no se ejecutará el descubrimiento implícito.');
  }
  const recoveryRoot = path.resolve(root, 'test-results', 'recovery');
  if (!isWithin(recoveryRoot, outputBase)) {
    throw new Error('E2E: --output debe permanecer dentro de test-results/recovery/.');
  }
  return { specs: [...new Set(specs)], playwrightArgs, fullClosure, outputBase };
}

function createRunId(now = new Date(), pid = process.pid, random = crypto.randomBytes(4).toString('hex')) {
  return now.toISOString().replace(/[:.]/g, '-') + '-' + pid + '-' + random;
}

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'spec';
}

function createRunLayout(outputBase, runId, specs, root = ROOT) {
  const runRoot = path.resolve(outputBase, runId);
  if (!isWithin(path.resolve(root, 'test-results', 'recovery'), runRoot)) {
    throw new Error('E2E: raíz de ejecución fuera del directorio recovery.');
  }
  const specDirs = {};
  for (const [index, spec] of specs.entries()) {
    const slug = String(index + 1).padStart(2, '0') + '-' + safeSegment(spec.replace(/^e2e\//, '').replace(SPEC_PATTERN, ''));
    specDirs[spec] = path.join(runRoot, slug);
  }
  return { runRoot, specDirs };
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = filePath + '.' + process.pid + '.' + crypto.randomBytes(3).toString('hex') + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temporary, filePath);
}

function gitValue(args, cwd = ROOT) {
  const result = cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) return null;
  return (result.stdout || '').trim() || null;
}

function gitWorkspaceDigest(cwd, trackedPaths) {
  const changed = cp.spawnSync('git', ['diff', '--binary', 'HEAD', '--', ...trackedPaths], {
    cwd, encoding: 'buffer', windowsHide: true, maxBuffer: 64 * 1024 * 1024
  });
  if (changed.status !== 0) throw new Error('E2E: no se pudo calcular el delta local para la huella.');
  const hash = crypto.createHash('sha256').update(changed.stdout || Buffer.alloc(0));
  const untracked = cp.spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...trackedPaths], {
    cwd, encoding: 'buffer', windowsHide: true, maxBuffer: 8 * 1024 * 1024
  });
  if (untracked.status !== 0) throw new Error('E2E: no se pudieron enumerar fuentes locales para la huella.');
  for (const rawPath of (untracked.stdout || Buffer.alloc(0)).toString('utf8').split('\0').filter(Boolean).sort()) {
    const absolute = path.resolve(cwd, rawPath);
    if (!isWithin(cwd, absolute) || !fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
    hash.update(rawPath).update('\0').update(fs.readFileSync(absolute));
  }
  return hash.digest('hex');
}

function computeInputFingerprint(specs, root = ROOT, git = {}) {
  // Keep git access injectable for unit tests running under BL-04's strict
  // subprocess guard. Production callers use the real repository commands.
  const readGitValue = git.gitValue || gitValue;
  const digestGitWorkspace = git.gitWorkspaceDigest || gitWorkspaceDigest;
  const files = [
    'scripts/exec/run-e2e.cjs',
    'scripts/exec/run-e2e.test.cjs',
    'scripts/exec/e2e-reporter.cjs',
    'playwright.config.js',
    'package-lock.json',
    ...specs
  ];
  if (specs.includes('e2e/hybrid-science-evaluation.spec.js')) {
    files.push('test/fixtures/authoring/validate.cjs');
    const customHybridDir = process.env.HYBRID_EVIDENCE_DIR;
    if (customHybridDir) {
      const customRoot = path.resolve(root, customHybridDir);
      if (isWithin(root, customRoot)) {
        for (const name of ['manifest.json', 'corpus.json', 'eh03a.json', 'draft-snapshot.json']) {
          const relative = path.relative(root, path.join(customRoot, name)).split(path.sep).join('/');
          if (fs.existsSync(path.join(root, relative))) files.push(relative);
        }
      }
    } else {
      files.push(
        'test/fixtures/authoring/manifest.json',
        'test/fixtures/authoring/hybrid-corpus.json',
        'test/fixtures/authoring/hybrid-replay.json'
      );
    }
  }
  const fileHashes = {};
  for (const relative of [...new Set(files)].sort()) {
    const absolute = path.resolve(root, relative);
    if (!isWithin(root, absolute) || !fs.existsSync(absolute)) {
      throw new Error('E2E: falta entrada de huella: ' + relative);
    }
    fileHashes[relative] = crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
  }
  let frontendCommit = null;
  const submodule = path.join(root, 'mockup');
  if (fs.existsSync(path.join(submodule, '.git'))) frontendCommit = readGitValue(['rev-parse', 'HEAD'], submodule);
  const identity = {
    backendHead: readGitValue(['rev-parse', 'HEAD'], root),
    backendTree: readGitValue(['rev-parse', 'HEAD^{tree}'], root),
    backendWorktreeDigest: digestGitWorkspace(root, ['apps', 'packages', 'scripts', 'db', 'e2e', 'Dockerfile', '.dockerignore', '.github/workflows', '.nvmrc', 'package.json', 'package-lock.json', 'playwright.config.js']),
    frontendCommit,
    frontendWorktreeDigest: frontendCommit ? digestGitWorkspace(submodule, ['.']) : null,
    node: process.version,
    platform: process.platform,
    baselinePgBin: process.env.BASELINE_PG_BIN ? path.basename(process.env.BASELINE_PG_BIN) : null,
    playwright: require(path.join(root, 'node_modules', '@playwright', 'test', 'package.json')).version,
    fileHashes
  };
  return {
    algorithm: 'sha256',
    value: crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    identity
  };
}

function familyForSpec(spec) {
  if (spec === 'e2e/hybrid-science-evaluation.spec.js') return 'HYBRID';
  return path.basename(spec).replace(SPEC_PATTERN, '').toUpperCase();
}

function assertRequiredDatabaseSchemas(schemas, required = ['public']) {
  const available = new Set(Array.isArray(schemas) ? schemas : []);
  const missing = required.filter(name => !available.has(name));
  if (missing.length) {
    throw new Error('E2E preflight: falta(n) schema(s) requerido(s) en la base desechable propia: ' + missing.join(', ') +
      '. search_path no demuestra que esos schemas existan.');
  }
  return { status: 'PASS', required, available: [...available].sort() };
}

function preflightSelectedSpecs(specs, fingerprint, root = ROOT, options = {}) {
  const cliPath = options.cliPath || path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');
  const requiredPaths = ['e2e', 'scripts/exec/run.cjs', 'scripts/build-web.cjs', 'package-lock.json'];
  const commonIssues = [];
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) commonIssues.push({ code: 'ROOT_MISSING' });
  for (const relative of requiredPaths) {
    if (!fs.existsSync(path.join(root, relative))) commonIssues.push({ code: 'BUILD_INPUT_MISSING', path: relative });
  }
  if (!fs.existsSync(cliPath) || !fs.statSync(cliPath).isFile()) commonIssues.push({ code: 'PLAYWRIGHT_CLI_MISSING' });
  let chromiumPath = options.chromiumPath || null;
  if (!chromiumPath) {
    try { chromiumPath = require(path.join(root, 'node_modules', '@playwright', 'test')).chromium.executablePath(); }
    catch { commonIssues.push({ code: 'CHROMIUM_PATH_UNAVAILABLE' }); }
  }
  if (!chromiumPath || !fs.existsSync(chromiumPath)) commonIssues.push({ code: 'CHROMIUM_BINARY_MISSING' });
  if (!fingerprint || fingerprint.algorithm !== 'sha256' || !/^[a-f0-9]{64}$/i.test(fingerprint.value || '')) {
    commonIssues.push({ code: 'BUILD_FINGERPRINT_INVALID' });
  }

  const grouped = new Map();
  for (const spec of specs) {
    const family = familyForSpec(spec);
    if (!grouped.has(family)) grouped.set(family, []);
    grouped.get(family).push(spec);
  }
  const families = [];
  for (const [family, familySpecs] of grouped) {
    const issues = commonIssues.map(issue => ({ ...issue }));
    for (const spec of familySpecs) {
      const absolute = path.resolve(root, spec);
      if (!isWithin(path.join(root, 'e2e'), absolute) || !fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
        issues.push({ code: 'SPEC_MISSING_OR_OUTSIDE_ROOT', spec });
      }
    }
    let fixture = { status: 'NOT_REQUIRED' };
    if (family === 'HYBRID') {
      const customDir = process.env.HYBRID_EVIDENCE_DIR;
      let fixtureDir = path.join(root, 'test/fixtures/authoring');
      let corpusFile = 'hybrid-corpus.json';
      let replayFile = 'hybrid-replay.json';
      if (customDir) {
        fixtureDir = path.resolve(root, customDir);
        corpusFile = 'corpus.json';
        replayFile = 'eh03a.json';
        if (!isWithin(root, fixtureDir)) {
          fixture = { status: 'BLOCKED', issues: [{ code: 'HYBRID_FIXTURE_OUTSIDE_ROOT' }], summary: null };
        }
      }
      if (fixture.status !== 'BLOCKED') {
        fixture = validateHybridReplayFiles(fixtureDir, { corpusFile, replayFile, manifestFile: 'manifest.json' });
      }
      for (const issue of fixture.issues || []) issues.push({ code: 'HYBRID_FIXTURE_' + issue.code, ids: issue.ids, fixture: issue.fixture });
    }
    families.push({
      family,
      specs: familySpecs,
      status: issues.length ? 'BLOCKED' : 'PASS',
      checks: {
        root: fs.existsSync(root),
        playwrightCli: !commonIssues.some(issue => issue.code === 'PLAYWRIGHT_CLI_MISSING'),
        chromium: !commonIssues.some(issue => ['CHROMIUM_PATH_UNAVAILABLE', 'CHROMIUM_BINARY_MISSING'].includes(issue.code)),
        buildFingerprint: fingerprint?.value || null,
        databaseTarget: 'OWNED_DISPOSABLE_LOOPBACK; verified by withCluster before SQL',
        requiredDatabaseSchemas: ['public'],
        fixture
      },
      issues
    });
  }
  const blockedFamilies = families.filter(family => family.status !== 'PASS').map(family => family.family);
  const runnableSpecs = families.filter(family => family.status === 'PASS').flatMap(family => family.specs);
  const hasRunnable = runnableSpecs.length > 0;
  return {
    status: blockedFamilies.length ? (hasRunnable ? 'PARTIAL' : 'BLOCKED') : 'PASS',
    families,
    blockedFamilies,
    runnableSpecs
  };
}

async function verifyDisposablePublicSchema(clusterUrl) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: clusterUrl, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await client.query("SELECT current_database() AS database, inet_server_port() AS port, EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='public') AS has_public");
    const row = result.rows[0];
    if (!row || !/(test|disposable|isolated)/i.test(row.database || '') || Number(row.port) === 5432 || !row.has_public) {
      throw new Error('E2E preflight: la DB propia debe ser desechable, usar puerto efímero y contener public; search_path no sustituye esta comprobación.');
    }
    return { status: 'PASS', database: row.database, port: Number(row.port), schemaCheck: assertRequiredDatabaseSchemas(row.has_public ? ['public'] : []) };
  } finally {
    await client.end();
  }
}

function writeFamilyPreflights(runRoot, preflight) {
  for (const family of preflight.families) {
    writeJsonAtomic(path.join(runRoot, 'preflight', family.family + '.json'), {
      schemaVersion: 1,
      family: family.family,
      status: family.status,
      specs: family.specs,
      checks: family.checks,
      issues: family.issues,
      createdAt: new Date().toISOString()
    });
  }
}

function safeError(error) {
  if (!error) return null;
  return String(error.message || error)
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .replace(/\b(?:sk|ds|rk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\b(api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, 3000);
}

function readReporterSummary(filePath) {
  if (!fs.existsSync(filePath)) return { events: 0, started: 0, completed: 0, runFinished: false, tests: 0 };
  const content = fs.readFileSync(filePath, 'utf8');
  const rawLines = content.split(/\r?\n/);
  const hasTrailingNewline = /(?:\r?\n)$/.test(content);
  const lines = rawLines.filter(Boolean);
  let started = 0;
  let completed = 0;
  let finished;
  let malformedTail = false;
  for (let index = 0; index < lines.length; index += 1) {
    let event;
    try {
      event = JSON.parse(lines[index]);
    } catch (error) {
      if (index === lines.length - 1 && !hasTrailingNewline) { malformedTail = true; break; }
      throw error;
    }
    if (event.type === 'case_started') started += 1;
    if (event.type === 'case_finished') completed += 1;
    if (event.type === 'run_finished') finished = event;
  }
  return {
    events: lines.length,
    started,
    completed,
    malformedTail,
    runFinished: Boolean(finished),
    tests: finished ? finished.expectedTests : 0,
    status: finished ? finished.status : null,
    failed: finished ? finished.failedTests : null
  };
}

function runBuild(command, args) {
  console.log('[e2e-isolated] ' + [command, ...args].join(' '));
  const result = cp.spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('E2E: preparación fallida (exit ' + (result.status ?? 'null') + ').');
}

function runSpec(spec, args, env, specOutputDir, spawnSync = cp.spawnSync) {
  if (fs.existsSync(specOutputDir)) throw new Error('E2E: output ya existe; se conserva y no se sobrescribe: ' + specOutputDir);
  const artifactDir = path.join(specOutputDir, 'artifacts');
  const reportPath = path.join(specOutputDir, 'cases.jsonl');
  fs.mkdirSync(specOutputDir, { recursive: true });
  const childEnv = {
    ...env,
    DANIELA_E2E_RUN_ID: path.basename(path.dirname(specOutputDir)),
    DANIELA_E2E_SPEC: spec,
    DANIELA_E2E_OUTPUT_DIR: specOutputDir,
    DANIELA_E2E_CASE_LOG: reportPath
  };
  console.log('\n[e2e-isolated] Inicio ' + spec + '; evidencia ' + path.relative(ROOT, specOutputDir).split(path.sep).join('/') + '.');
  const result = spawnSync(process.execPath, [
    PLAYWRIGHT_CLI, 'test', spec, ...args, '--workers=1', '--output=' + artifactDir
  ], {
    cwd: ROOT,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'inherit',
    timeout: 15 * 60_000
  });
  if (result.error) console.error('[e2e-isolated] ' + spec + ': ' + safeError(result.error));
  const reporter = readReporterSummary(reportPath);
  const exitCode = result.status ?? 1;
  const validSelection = reporter.runFinished && reporter.tests > 0;
  const effectiveExit = validSelection ? exitCode : 1;
  console.log('[e2e-isolated] ' + (effectiveExit === 0 ? 'PASS' : 'FAIL') + ' ' + spec +
    ' (' + reporter.completed + '/' + reporter.tests + ' casos terminales; exit ' + effectiveExit +
    (result.signal ? ', ' + result.signal : '') + ').');
  return {
    spec,
    exitCode: effectiveExit,
    signal: result.signal || null,
    childPid: Number.isSafeInteger(result.pid) ? result.pid : null,
    timedOut: result.error?.code === 'ETIMEDOUT',
    reporterPath: path.relative(ROOT, reportPath).split(path.sep).join('/'),
    outputDir: path.relative(ROOT, specOutputDir).split(path.sep).join('/'),
    ...reporter
  };
}

async function main(argv = process.argv.slice(2)) {
  const selection = collectTargets(argv);
  const specs = selection.fullClosure ? discoverSpecs() : selection.specs;
  if (!specs.length) throw new Error('E2E: selección vacía; no se ejecutará ninguna spec.');
  const fingerprint = computeInputFingerprint(specs);
  const runId = createRunId();
  const layout = createRunLayout(selection.outputBase, runId, specs);
  fs.mkdirSync(selection.outputBase, { recursive: true });
  fs.mkdirSync(layout.runRoot, { recursive: false });
  const preflight = preflightSelectedSpecs(specs, fingerprint);
  const startedAt = new Date().toISOString();
  const selectionReceipt = {
    schemaVersion: 1,
    runId,
    mode: selection.fullClosure ? 'full-closure-explicit' : 'explicit-specs',
    startedAt,
    specs,
    playwrightArgs: selection.playwrightArgs,
    outputRoot: path.relative(ROOT, layout.runRoot).split(path.sep).join('/'),
    inputFingerprint: fingerprint
  };
  writeJsonAtomic(path.join(layout.runRoot, 'selection.json'), selectionReceipt);
  writeFamilyPreflights(layout.runRoot, preflight);
  const runReceiptPath = path.join(layout.runRoot, 'run.json');
  const runReceipt = {
    schemaVersion: 1,
    ...selectionReceipt,
    status: 'RUNNING',
    completedSpecs: [],
    blockedFamilies: preflight.blockedFamilies,
    error: null,
    operationError: null,
    cleanupError: null,
    cleanupFailures: null,
    cleanupState: 'not-started'
  };
  writeJsonAtomic(runReceiptPath, runReceipt);

  if (preflight.status === 'BLOCKED') {
    runReceipt.status = 'BLOCKED';
    runReceipt.finishedAt = new Date().toISOString();
    runReceipt.error = 'E2E preflight bloqueó únicamente las familias con entradas no válidas.';
    runReceipt.operationError = runReceipt.error;
    writeJsonAtomic(runReceiptPath, runReceipt);
    console.error('[e2e-isolated] BLOCKED en preflight; no se ejecutaron build, Chromium ni PostgreSQL.');
    for (const family of preflight.families.filter(item => item.status !== 'PASS')) {
      console.error('[e2e-isolated] ' + family.family + ': ' + family.issues.map(issue => issue.code).join(', '));
    }
    process.exitCode = 2;
    return;
  }

  try {
    runBuild(process.execPath, ['scripts/exec/run.cjs', 'build']);
    runBuild(process.execPath, ['scripts/build-web.cjs']);
    const outcomes = await withCluster(async cluster => {
      runReceipt.cleanupState = 'cluster-active';
      writeJsonAtomic(runReceiptPath, runReceipt);
      let databasePreflight;
      try {
        databasePreflight = await verifyDisposablePublicSchema(cluster.url);
      } catch (error) {
        for (const family of preflight.families) {
          family.status = 'BLOCKED';
          family.issues.push({ code: 'DATABASE_SCHEMA_PREFLIGHT_FAILED', message: safeError(error) });
          family.checks.database = { status: 'BLOCKED' };
        }
        writeFamilyPreflights(layout.runRoot, preflight);
        throw error;
      }
      for (const family of preflight.families) {
        family.checks.database = databasePreflight;
      }
      writeFamilyPreflights(layout.runRoot, preflight);
      const results = [];
      for (const spec of preflight.runnableSpecs) {
        const outcome = runSpec(spec, selection.playwrightArgs, cluster.env, layout.specDirs[spec]);
        results.push(outcome);
        runReceipt.completedSpecs = results;
        runReceipt.cleanupState = 'cluster-active';
        writeJsonAtomic(runReceiptPath, runReceipt);
      }
      return results;
    });
    const failed = outcomes.filter(item => item.exitCode !== 0);
    runReceipt.status = failed.length ? 'FAIL' : (preflight.status === 'PARTIAL' ? 'PARTIAL' : 'PASS');
    runReceipt.finishedAt = new Date().toISOString();
    runReceipt.cleanupState = 'verified-by-withCluster';
    writeJsonAtomic(runReceiptPath, runReceipt);
    if (failed.length) {
      for (const item of failed) console.error('[e2e-isolated] Falló ' + item.spec + ' (exit ' + item.exitCode + ').');
      process.exitCode = 1;
    } else if (runReceipt.status === 'PARTIAL') {
      console.warn('[e2e-isolated] PARTIAL; se ejecutaron las familias aptas y se conservaron los bloqueos independientes.');
      process.exitCode = 2;
    }
  } catch (error) {
    runReceipt.status = 'FAIL';
    runReceipt.finishedAt = new Date().toISOString();
    runReceipt.operationError = error.operationError === null ? null : safeError(error.operationError || error);
    runReceipt.cleanupError = error.cleanupError ? safeError(error.cleanupError)
      : (error.cleanupState === 'inspect-required' ? safeError(error) : null);
    runReceipt.cleanupFailures = error.cleanupError?.cleanupFailures || error.cleanupFailures || null;
    runReceipt.error = runReceipt.operationError || runReceipt.cleanupError || safeError(error);
    runReceipt.cleanupState = error.cleanupState === 'verified' ? 'verified-by-withCluster'
      : (error.cleanupState === 'inspect-required' ? 'inspect-required'
        : (runReceipt.cleanupState === 'cluster-active' ? 'inspect-required' : 'no-cluster-or-inspect-required'));
    writeJsonAtomic(runReceiptPath, runReceipt);
    throw error;
  }
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = {
  isWithin, discoverSpecs, collectTargets, createRunId, safeSegment,
  createRunLayout, writeJsonAtomic, computeInputFingerprint, safeError, readReporterSummary, runSpec,
  familyForSpec, assertRequiredDatabaseSchemas, preflightSelectedSpecs, verifyDisposablePublicSchema
};
