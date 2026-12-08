'use strict';

/**
 * BL-04 disposable PostgreSQL lifecycle. Never reads .env and never inherits
 * arbitrary parent environment variables into test processes.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const cp = require('node:child_process');
const { Client } = require('pg');
const { assertDisposableDatabase } = require('./test-environment.cjs');
const { defaultPostgresBin, resolveSafeChildPaths } = require('./baseline-paths.cjs');
const { attemptCleanupSteps, createCleanupAggregate } = require('./cleanup-contract.cjs');

const ROOT = path.resolve(__dirname, '../..');
const TEMP_ROOT = path.resolve(os.tmpdir());
const DATABASE = 'plataforma_test_disposable';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function inside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function assertDisposableTarget(databaseUrl, testDatabaseUrl = databaseUrl) {
  if (databaseUrl !== testDatabaseUrl) throw new Error('BL-04: DATABASE_URL y TEST_DATABASE_URL deben ser idénticas; no se conectó.');
  assertDisposableDatabase(databaseUrl);
  const url = new URL(databaseUrl);
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!LOOPBACK.has(url.hostname.toLowerCase())) throw new Error('BL-04: solo se permite PostgreSQL loopback; no se conectó.');
  if (Number(url.port || 5432) === 5432) throw new Error('BL-04: el puerto 5432 del servicio existente está prohibido.');
  if (dbName !== DATABASE) throw new Error(`BL-04: la base debe llamarse ${DATABASE}; no se conectó.`);
  return url;
}

function assertLocalTransportTarget(protocol, hostname) {
  const normalized = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!['http:', 'https:', 'smtp:', 'smtps:', 'tcp:'].includes(protocol)) {
    throw new Error(`BL-04: transporte no permitido: ${protocol || 'desconocido'}.`);
  }
  if (!LOOPBACK.has(normalized)) throw new Error(`BL-04: salida externa bloqueada para ${protocol}//${hostname || 'sin-host'}.`);
}

function assertCleanupTarget(root, expectedNonce) {
  const resolved = path.resolve(root);
  if (!inside(TEMP_ROOT, resolved) || path.dirname(resolved) !== TEMP_ROOT || !path.basename(resolved).startsWith('daniela-baseline-bl04-')) {
    throw new Error('BL-04: cleanup rechazado; la ruta está fuera de la raíz temporal registrada.');
  }
  if (!fs.existsSync(resolved)) return { exists: false };
  const stat = fs.lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(resolved) !== resolved) {
    throw new Error('BL-04: cleanup rechazado; la raíz temporal no es un directorio propio.');
  }
  const markerFile = path.join(resolved, '.bl04-owner.json');
  if (!fs.existsSync(markerFile)) throw new Error('BL-04: cleanup rechazado; falta el manifiesto de propiedad del clúster.');
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  if (marker.version !== 1 || (expectedNonce !== undefined &&
      (typeof expectedNonce !== 'string' || !/^[a-f0-9]{32}$/i.test(expectedNonce) || marker.nonce !== expectedNonce))) {
    throw new Error('BL-04: cleanup rechazado; no coincide la identidad del clúster registrado.');
  }
  if (!/^[a-f0-9]{32}$/i.test(String(marker.nonce || '')) ||
      !(marker.pid === null || (Number.isSafeInteger(marker.pid) && marker.pid > 0)) ||
      !Number.isInteger(marker.port) || marker.port < 1 || marker.port > 65535 || marker.port === 5432) {
    throw new Error('BL-08: cleanup rechazado; metadatos de identidad del clúster inválidos.');
  }
  const dataDir = path.join(resolved, 'data');
  if (fs.existsSync(dataDir)) {
    const dataStat = fs.lstatSync(dataDir);
    if (!dataStat.isDirectory() || dataStat.isSymbolicLink() || fs.realpathSync(dataDir) !== dataDir || !inside(resolved, dataDir)) {
      throw new Error('BL-04: cleanup rechazado; data directory no pertenece a la raíz registrada.');
    }
  }
  return { exists: true, marker, dataDir, markerFile };
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    // EPERM/unknown process state is deliberately treated as alive so cleanup
    // fails closed rather than deleting a directory it cannot identify.
    return true;
  }
}

function linuxProcessState(stat) {
  // comm can itself contain spaces or parentheses; the state follows the last ')'.
  const match = String(stat).slice(String(stat).lastIndexOf(')') + 1).match(/^\s+([A-Z])\s/);
  return match?.[1] || null;
}

function processHasExited(pid) {
  if (!processExists(pid)) return true;
  if (process.platform !== 'linux') return false;
  try {
    // kill(pid, 0) succeeds for a zombie. It has exited and cannot retain files
    // or sockets; pg_ctl -w may return before the runner's init reaps it.
    return linuxProcessState(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) === 'Z';
  } catch (error) {
    return error?.code === 'ENOENT'; // Unknown/permission-denied stays fail-closed.
  }
}

async function waitForProcessExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!processHasExited(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return true;
}

function hasLoopbackListener(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1500, () => finish(true));
    socket.once('connect', () => finish(true));
    socket.once('error', error => finish(error.code !== 'ECONNREFUSED'));
  });
}

function safeChildEnvironment(databaseUrl, sourceEnv = process.env, guardFile = path.join(__dirname, 'baseline-egress-guard.cjs'), runtime = {}) {
  assertDisposableTarget(databaseUrl, databaseUrl);
  const paths = resolveSafeChildPaths(sourceEnv, runtime);
  const safe = {
    HOME: paths.homeDirectory,
    TEMP: paths.tempDirectory,
    TMP: paths.tempDirectory,
    PATH: paths.path,
    BASELINE_PG_BIN: paths.postgresBin,
    PLAYWRIGHT_BROWSERS_PATH: paths.playwrightBrowsersPath,
    XDG_CACHE_HOME: paths.xdgCacheHome,
    XDG_CONFIG_HOME: paths.xdgConfigHome,
    XDG_DATA_HOME: paths.xdgDataHome,
    NODE_ENV: 'test',
    NODE_OPTIONS: `--require="${guardFile.split(path.sep).join('/')}"`,
    DATABASE_URL: databaseUrl,
    TEST_DATABASE_URL: databaseUrl,
    IS_DISPOSABLE_TEST_DB: 'true',
    AI_MODE: 'simulated',
    ANDINA_AI_MODE: 'simulated',
    SUPPRESS_LISTEN: 'true',
    APP_KEK: crypto.randomBytes(32).toString('base64url'),
    JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
    SESSION_SECRET: crypto.randomBytes(32).toString('base64url'),
    PLATFORM_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
    OPENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    SMTP_PORT: '',
    AUTH_MAIL_HOST: '',
    AUTH_MAIL_USER: '',
    AUTH_MAIL_PASSWORD: '',
    AUTH_MAIL_PORT: '',
    AUTH_MAIL_ENABLED: 'false',
    AUTH_MAIL_READY: 'false',
    AUTH_ACCESS_MAIL_WORKER_ENABLED: 'false',
    AUTH_MODE: 'local',
    ENABLE_DEMO_ENDPOINTS: 'false'
  };
  if (paths.platform === 'win32') {
    safe.SystemRoot = paths.systemRoot;
    safe.WINDIR = paths.systemRoot;
    safe.USERPROFILE = paths.homeDirectory;
    safe.LOCALAPPDATA = paths.localAppData;
    safe.APPDATA = paths.roamingAppData;
  } else {
    safe.TMPDIR = paths.tempDirectory;
  }
  return safe;
}

function run(file, args, options = {}) {
  const result = cp.spawnSync(file, args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout || 90_000,
    stdio: options.stdio || 'pipe',
    env: options.env || process.env,
    maxBuffer: 16 * 1024 * 1024
  });
  if (result.error) throw result.error;
  return { status: result.status, signal: result.signal, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function pgBinaryName(name, platform = process.platform) {
  if (!['initdb', 'pg_ctl', 'postgres'].includes(name)) throw new Error(`BL-04: binario PostgreSQL no permitido: ${name}.`);
  return platform === 'win32' ? `${name}.exe` : name;
}

function pgExecutable(bin, name, platform = process.platform) {
  return path.join(bin, pgBinaryName(name, platform));
}

function pgClusterConfig(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 5432) {
    throw new Error('BL-04: puerto PostgreSQL temporal inválido o reservado.');
  }
  return `\nlisten_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = ''\n`;
}

function getPgBin(sourceEnv = process.env) {
  const bin = path.resolve(sourceEnv.BASELINE_PG_BIN || defaultPostgresBin(process.platform) || '');
  if (!sourceEnv.BASELINE_PG_BIN && !defaultPostgresBin(process.platform)) {
    throw new Error('BL-08: configure BASELINE_PG_BIN para esta plataforma.');
  }
  for (const name of ['initdb', 'pg_ctl', 'postgres']) {
    const executable = pgExecutable(bin, name);
    if (!fs.existsSync(executable)) throw new Error(`BL-04: no se encontró ${path.basename(executable)} en el binario PostgreSQL configurado.`);
  }
  const version = run(pgExecutable(bin, 'postgres'), ['--version'], { timeout: 10_000 });
  if (version.status !== 0 || !/PostgreSQL\) 18\./.test(version.stdout + version.stderr)) {
    throw new Error('BL-04: se requiere PostgreSQL 18; no se alteró ningún servicio existente.');
  }
  return { bin, version: (version.stdout + version.stderr).trim() };
}

async function allocatePort() {
  for (let attempt = 0; attempt < 8; attempt++) {
    const server = net.createServer();
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (port !== 5432) return port;
  }
  throw new Error('BL-04: no se pudo asignar un puerto loopback libre distinto de 5432.');
}

async function verifyDatabase(url) {
  assertDisposableTarget(url, url);
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const result = await client.query("SELECT current_database() AS database, inet_server_addr()::text AS host, inet_server_port() AS port, current_setting('server_encoding') AS encoding");
    const row = result.rows[0];
    if (row.database !== DATABASE || !['127.0.0.1', '127.0.0.1/32', '::ffff:127.0.0.1', '::ffff:127.0.0.1/128'].includes(row.host) || row.port === 5432 || row.encoding !== 'UTF8') {
      throw new Error(`BL-04: PostgreSQL no coincide con la identidad loopback, UTF8 y desechable esperada (${JSON.stringify(row)}).`);
    }
    return row;
  } finally {
    await client.end();
  }
}

async function createCluster(sourceEnv = process.env) {
  const { bin, version } = getPgBin(sourceEnv);
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, 'daniela-baseline-bl04-'));
  const nonce = crypto.randomBytes(16).toString('hex');
  const dataDir = path.join(root, 'data');
  const logFile = path.join(root, 'postgres.log');
  const markerFile = path.join(root, '.bl04-owner.json');
  const port = await allocatePort();
  let started = false;
  const marker = { version: 1, nonce, port, pid: null, database: DATABASE, postgresVersion: version, createdAt: new Date().toISOString() };
  fs.writeFileSync(markerFile, JSON.stringify(marker, null, 2), { flag: 'wx' });
  try {
    const init = run(pgExecutable(bin, 'initdb'), ['-D', dataDir, '-U', 'postgres', '--encoding=UTF8', '--locale=C', '--auth-local=trust', '--auth-host=trust', '--no-instructions'], { timeout: 60_000 });
    if (init.status !== 0) throw new Error(`BL-04: initdb falló (exit ${init.status}): ${(init.stderr || init.stdout).slice(-1200)}`);
    fs.writeFileSync(path.join(dataDir, 'postgresql.conf'), fs.readFileSync(path.join(dataDir, 'postgresql.conf'), 'utf8') + pgClusterConfig(port));
    fs.writeFileSync(path.join(dataDir, 'pg_hba.conf'), 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all ::1/128 reject\n');

    const start = run(pgExecutable(bin, 'pg_ctl'), ['-D', dataDir, '-l', logFile, '-o', `-h 127.0.0.1 -p ${port} -c listen_addresses=127.0.0.1`, '-w', 'start'], { timeout: 30_000, stdio: 'ignore' });
    if (start.status !== 0) throw new Error(`BL-04: pg_ctl start falló (exit ${start.status}): ${(start.stderr || start.stdout).slice(-1200)}`);
    started = true;
    const pidLines = fs.readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/);
    const pid = Number(pidLines[0]);
    const recordedDataDir = path.resolve(pidLines[1] || '');
    const recordedPort = Number(pidLines[3]);
    if (!Number.isSafeInteger(pid) || pid < 1 || recordedDataDir !== dataDir || recordedPort !== port) {
      throw new Error('BL-04: el PID, data directory o puerto de postmaster.pid no coincide con el clúster creado.');
    }
    marker.pid = pid;
    fs.writeFileSync(markerFile, JSON.stringify(marker, null, 2));
    const adminUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
    const admin = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 });
    await admin.connect();
    try { await admin.query(`CREATE DATABASE ${DATABASE}`); }
    finally { await admin.end(); }
    const url = `postgres://postgres@127.0.0.1:${port}/${DATABASE}`;
    const db = await verifyDatabase(url);
    return { root, dataDir, markerFile, nonce, bin, version, port, pid, url, db };
  } catch (error) {
    const pidFile = path.join(dataDir, 'postmaster.pid');
    if (fs.existsSync(pidFile)) {
      const lines = fs.readFileSync(pidFile, 'utf8').split(/\r?\n/);
      if (path.resolve(lines[1] || '') === dataDir && Number(lines[3]) === port && Number(lines[0]) > 0) {
        marker.pid = Number(lines[0]);
        fs.writeFileSync(markerFile, JSON.stringify(marker, null, 2));
      }
    }
    const logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-2400) : '';
    try { await stopAndRemove({ root, dataDir, markerFile, nonce, bin, started }); } catch {}
    throw new Error(`${error.message}${logTail ? `\\nPostgreSQL log:\\n${logTail}` : ''}`);
  }
}

async function stopAndRemove(cluster) {
  const { root, nonce, bin } = cluster;
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/i.test(nonce)) {
    throw new Error('BL-08: cleanup rechazado; nonce del clúster requerido o inválido.');
  }
  const check = assertCleanupTarget(root, nonce);
  if (!check.exists) return { stopped: false, removed: false };
  const dataDir = check.dataDir;
  const pidFile = path.join(dataDir, 'postmaster.pid');
  if (fs.existsSync(pidFile)) {
    const lines = fs.readFileSync(pidFile, 'utf8').split(/\r?\n/);
    const pid = Number(lines[0]);
    const markerPid = Number(check.marker.pid);
    const recordedDataDir = path.resolve(lines[1] || '');
    const recordedPort = Number(lines[3]);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid !== markerPid || recordedDataDir !== dataDir || recordedPort !== Number(check.marker.port)) {
      throw new Error('BL-04: cleanup abortado; postmaster.pid no pertenece al proceso/puerto registrado.');
    }
    if (!processExists(pid)) {
      if (await hasLoopbackListener(recordedPort)) {
        throw new Error('BL-04: cleanup abortado; el PID registrado no existe pero el puerto del clúster sigue activo.');
      }
      // A previous shutdown can complete and remove the process while pg_ctl's
      // status probe times out. The ownership marker, stale PID and closed
      // loopback port together prove this is an orphaned disposable root.
    } else {
      const status = run(pgExecutable(bin, 'pg_ctl'), ['-D', dataDir, 'status'], { timeout: 10_000 });
      if (status.status !== 0) throw new Error('BL-04: cleanup abortado; pg_ctl no confirmó la identidad del clúster registrado.');
      const stop = run(pgExecutable(bin, 'pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { timeout: 30_000, stdio: 'ignore' });
      if (stop.status !== 0) throw new Error(`BL-04: pg_ctl stop falló (exit ${stop.status}); se conserva el directorio para inspección.`);
      if (fs.existsSync(pidFile)) throw new Error('BL-04: postmaster.pid sigue presente; se conserva el directorio.');
      if (!await waitForProcessExit(pid)) throw new Error('BL-08: cleanup abortado; el PID del clúster sigue activo; se conserva el directorio.');
      if (await hasLoopbackListener(recordedPort)) throw new Error('BL-08: cleanup abortado; el puerto del clúster sigue activo; se conserva el directorio.');
    }
  } else {
    const markerPid = check.marker.pid;
    const recordedPort = Number(check.marker.port);
    if (markerPid !== null && !processHasExited(markerPid)) {
      throw new Error('BL-08: cleanup abortado; falta postmaster.pid y el PID registrado sigue activo o es ambiguo.');
    }
    if (await hasLoopbackListener(recordedPort)) {
      throw new Error('BL-08: cleanup abortado; falta postmaster.pid y el puerto registrado sigue activo o es ambiguo.');
    }
  }
  const recheck = assertCleanupTarget(root, nonce);
  if (!recheck.exists) return { stopped: true, removed: false };
  fs.rmSync(root, { recursive: true, force: false });
  return { stopped: true, removed: true };
}

async function cleanupRegisteredRoot(root, options = {}) {
  const resolved = path.resolve(root);
  const ownership = assertCleanupTarget(resolved, options.expectedNonce);
  if (!ownership.exists) {
    return { stopped: false, removed: false, rootAbsent: true, processInventory: 'unavailable-without-owner-manifest' };
  }
  let bin = options.bin;
  const pidFile = path.join(ownership.dataDir, 'postmaster.pid');
  if (!bin && fs.existsSync(pidFile) && ownership.marker.pid !== null && processExists(ownership.marker.pid)) {
    bin = getPgBin().bin;
  }
  return stopAndRemove({ root: resolved, nonce: ownership.marker.nonce, bin });
}

async function runWithCleanup(operation, cleanup) {
  let result;
  let operationError;
  try { result = await operation(); } catch (error) { operationError = error; }
  const cleanupFailures = await attemptCleanupSteps([{ name: 'owned disposable cluster', run: cleanup }]);
  const cleanupError = cleanupFailures.length ? createCleanupAggregate('Cleanup del clúster temporal', cleanupFailures) : null;

  if (operationError) {
    operationError.cleanupState = cleanupError ? 'inspect-required' : 'verified';
    if (cleanupError) operationError.cleanupError = cleanupError;
    throw operationError;
  }
  if (cleanupError) {
    cleanupError.operationError = null;
    cleanupError.operationResult = result;
    throw cleanupError;
  }
  return result;
}

async function withCluster(callback, sourceEnv = process.env) {
  const cluster = await createCluster(sourceEnv);
  return runWithCleanup(
    () => callback({ ...cluster, env: safeChildEnvironment(cluster.url, sourceEnv) }),
    () => stopAndRemove(cluster)
  );
}

function runRunnerTest(cluster) {
  const testFile = path.join(ROOT, 'scripts/exec/runner.test.cjs');
  const node = process.execPath;
  const result = run(node, ['--test', testFile], { env: cluster.env, timeout: 15 * 60_000 });
  return { command: 'node --test scripts/exec/runner.test.cjs', exitCode: result.status, signal: result.signal,
    stdout: result.stdout, stderr: result.stderr };
}

function currentCommit() {
  try { return cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); }
  catch { return null; }
}

async function main() {
  const action = process.argv[2];
  if (action === 'cleanup') {
    const root = process.argv[3];
    if (!root) throw new Error('Uso: node scripts/exec/baseline-environment.cjs cleanup <raíz-temporal-registrada>');
    const result = await cleanupRegisteredRoot(root);
    console.log(JSON.stringify({ cleanup: result, rootId: path.basename(path.resolve(root)) }));
    return;
  }
  if (action !== 'runner') {
    console.error('Uso: node scripts/exec/baseline-environment.cjs runner | cleanup <raíz-temporal-registrada>');
    process.exitCode = 2;
    return;
  }
  let receipt;
  let failure;
  try {
    receipt = await withCluster(async cluster => {
      const test = runRunnerTest(cluster);
      return { test, database: { name: cluster.db.database, host: cluster.db.host, port: cluster.db.port },
        postgresVersion: cluster.version, pid: cluster.pid, cleanup: 'verified via postmaster.pid and pg_ctl' };
    });
  } catch (error) {
    failure = error;
    receipt = error.operationResult || null;
  }
  const evidenceDir = path.join(ROOT, 'docs/release/evidence/2026-12-07/BL-04');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const primaryFailure = failure?.operationError === null ? (failure.cleanupError || failure) : failure;
  const cleanupFailure = failure?.cleanupError || (failure?.cleanupState === 'inspect-required' ? failure : null);
  const safeReceipt = {
    schemaVersion: 1, lot: 'BL-04', executedAt: new Date().toISOString(),
    status: failure ? 'FAIL' : (receipt.test.exitCode === 0 ? 'PASS' : 'FAIL'),
    testedBackendCommit: currentCommit(),
    postgresVersion: receipt?.postgresVersion || null,
    database: receipt?.database || null,
    pid: receipt?.pid || null,
    runner: receipt?.test ? { command: receipt.test.command, exitCode: receipt.test.exitCode, signal: receipt.test.signal,
      stdoutTail: receipt.test.stdout.split(/\r?\n/).filter(Boolean).slice(-45),
      stderrTail: receipt.test.stderr.split(/\r?\n/).filter(Boolean).slice(-45) } : null,
    cleanup: failure?.cleanupState === 'verified' ? 'verified via owned cluster cleanup'
      : failure?.cleanupState === 'inspect-required' ? 'inspect-required'
        : (receipt?.cleanup || 'no cluster cleanup result available'),
    externalEffects: { liveAiCalls: 0, realEmails: 0, persistentDatabaseWrites: 0, remoteWrites: 0 },
    error: primaryFailure ? String(primaryFailure.message)
      .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[DB_URL_REDACTED]') : null,
    operationError: failure?.operationError === null ? null : failure ? String(failure.message).replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[DB_URL_REDACTED]') : null,
    cleanupError: cleanupFailure ? String(cleanupFailure.message).replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[DB_URL_REDACTED]') : null
  };
  fs.writeFileSync(path.join(evidenceDir, 'run.json'), JSON.stringify(safeReceipt, null, 2) + '\n');
  if (safeReceipt.status !== 'PASS') process.exitCode = 1;
  console.log(JSON.stringify(safeReceipt, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { assertDisposableTarget, assertLocalTransportTarget, assertCleanupTarget, processExists, processHasExited, linuxProcessState, waitForProcessExit, hasLoopbackListener, safeChildEnvironment, pgBinaryName, pgExecutable, pgClusterConfig, getPgBin, allocatePort, verifyDatabase, createCluster, stopAndRemove, cleanupRegisteredRoot, runWithCleanup, withCluster };

