'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const {
  assertDisposableTarget, assertLocalTransportTarget, assertCleanupTarget, processExists, hasLoopbackListener, safeChildEnvironment, pgBinaryName, pgClusterConfig, stopAndRemove
} = require('./baseline-environment.cjs');

const SAFE = 'postgres://postgres@127.0.0.1:55431/plataforma_test_disposable';

test('BL-08 PostgreSQL binary names match Windows and Linux installations', () => {
  assert.equal(pgBinaryName('initdb', 'win32'), 'initdb.exe');
  assert.equal(pgBinaryName('pg_ctl', 'win32'), 'pg_ctl.exe');
  assert.equal(pgBinaryName('postgres', 'linux'), 'postgres');
  assert.equal(pgBinaryName('initdb', 'linux'), 'initdb');
  assert.throws(() => pgBinaryName('psql', 'linux'), /no permitido/);
});

test('BL-04 disposable PostgreSQL binds TCP loopback and disables shared Unix socket paths', () => {
  assert.match(pgClusterConfig(55431), /listen_addresses = '127\.0\.0\.1'/);
  assert.match(pgClusterConfig(55431), /unix_socket_directories = ''/);
  assert.throws(() => pgClusterConfig(5432), /reservado/);
});

test('BL-04 database destination guards reject unsafe targets before SQL', () => {
  assert.equal(assertDisposableTarget(SAFE).hostname, '127.0.0.1');
  assert.throws(() => assertDisposableTarget('postgres://u:p@db.example.com:55431/plataforma_test_disposable'), /loopback/);
  assert.throws(() => assertDisposableTarget('postgres://u:p@127.0.0.1:55431/plataforma_pedagogica'), /desechable/);
  assert.throws(() => assertDisposableTarget('postgres://u:p@127.0.0.1:5432/plataforma_test_disposable'), /5432/);
  assert.throws(() => assertDisposableTarget(SAFE, SAFE.replace('55431', '55432')), /idénticas/);
});

test('BL-04 network and SMTP guards reject external targets without opening a socket', () => {
  assertLocalTransportTarget('http:', '127.0.0.1');
  assertLocalTransportTarget('smtp:', 'localhost');
  for (const [protocol, hostname] of [
    ['http:', 'example.com'], ['https:', '8.8.8.8'], ['smtp:', 'mail.example.com'], ['smtps:', '203.0.113.8']
  ]) assert.throws(() => assertLocalTransportTarget(protocol, hostname), /salida externa bloqueada/);
  assert.throws(() => assertLocalTransportTarget('ftp:', 'localhost'), /transporte no permitido/);
  assert.throws(() => net.connect({ host: '127.0.0.1', port: 5432 }), /PostgreSQL service port 5432 is prohibited/,
    'el puerto del servicio PostgreSQL existente no debe poder alcanzarse desde las pruebas');
});

test('BL-04 safe child environment discards parent secrets and forces local simulated services', () => {
  const inherited = {
    SystemRoot: 'C:\\Windows',
    PATH: 'C:\\attacker-bin',
    DEEPSEEK_API_KEY: 'provider-secret',
    OPENAI_API_KEY: 'provider-secret',
    SMTP_HOST: 'mail.example.com',
    SMTP_PASS: 'mail-secret',
    NODE_OPTIONS: '--require=attacker.cjs',
    DATABASE_URL: 'postgres://prod/db'
  };
  const env = safeChildEnvironment(SAFE, inherited);
  assert.equal(env.DATABASE_URL, SAFE);
  assert.equal(Object.hasOwn(env, 'APP_DATABASE_URL'), false,
    'el harness no debe presentar la conexión administrativa desechable como rol runtime de aplicación');
  assert.equal(env.TEST_DATABASE_URL, SAFE);
  assert.equal(env.AI_MODE, 'simulated');
  assert.equal(env.DEEPSEEK_API_KEY, '');
  assert.equal(env.OPENAI_API_KEY, '');
  assert.equal(env.SMTP_HOST, '');
  assert.equal(env.SMTP_PASS, '');
  assert.equal(env.NODE_OPTIONS.includes('attacker'), false);
  assert.equal(env.PATH.includes('attacker-bin'), false);
  assert.ok(env.BASELINE_PG_BIN);
  assert.ok(env.APP_KEK && env.JWT_SECRET && env.SESSION_SECRET);
  assert.equal(Object.hasOwn(env, 'PLATFORM_BOOTSTRAP_PASSWORD'), false);
  assert.equal(Object.hasOwn(env, 'PLATFORM_DATABASE_URL'), false);
});

test('BL-04 cleanup guard refuses paths outside its exact owned temporary root', () => {
  const outside = path.resolve(__dirname, '../..');
  assert.throws(() => assertCleanupTarget(outside, 'unused'), /fuera de la raíz temporal/);
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-guard-'));
  try { assert.throws(() => assertCleanupTarget(foreign, 'unused'), /fuera de la raíz temporal/); }
  finally { fs.rmSync(foreign, { recursive: true, force: true }); }
});

test('BL-04 cleanup is idempotent for an owned temporary root with no live process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daniela-baseline-bl04-'));
  const nonce = 'a'.repeat(32);
  fs.writeFileSync(path.join(root, '.bl04-owner.json'), JSON.stringify({ version: 1, nonce, pid: null, port: 55431 }));
  const first = await stopAndRemove({ root, nonce, bin: 'unused' });
  const second = await stopAndRemove({ root, nonce, bin: 'unused' });
  assert.deepEqual(first, { stopped: true, removed: true });
  assert.deepEqual(second, { stopped: false, removed: false });
  assert.equal(fs.existsSync(root), false);
});

test('BL-04 cleanup removes only an owned orphan with a missing PID and closed loopback port', async () => {
  let port;
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => { port = listener.address().port; resolve(); });
  });
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));

  let pid = 100_000;
  while (processExists(pid) && pid < 200_000) pid++;
  assert.equal(processExists(pid), false, 'the test fixture must use a nonexistent PID');
  assert.equal(await hasLoopbackListener(port), false, 'the recorded loopback port must be closed');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daniela-baseline-bl04-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const nonce = 'b'.repeat(32);
  fs.writeFileSync(path.join(root, '.bl04-owner.json'), JSON.stringify({ version: 1, nonce, pid, port }));
  fs.writeFileSync(path.join(dataDir, 'postmaster.pid'), `${pid}\n${dataDir}\n0\n${port}\n127.0.0.1\n\nready\n`);

  const result = await stopAndRemove({ root, nonce, bin: 'unused' });
  assert.deepEqual(result, { stopped: true, removed: true });
  assert.equal(fs.existsSync(root), false);
});

test('BL-04 preload blocks HTTP, HTTPS, SMTP sockets, shell processes and external redirects', async () => {
  const preload = path.join(__dirname, 'baseline-egress-guard.cjs');
  const childSource = `
    const http=require('node:http'),https=require('node:https'),net=require('node:net'),cp=require('node:child_process');
    const blocked=[];
    for(const action of [
      ()=>fetch('https://example.com'),
      ()=>http.get('http://example.com'),
      ()=>https.get('https://8.8.8.8'),
      ()=>net.connect(25,'mail.example.com'),
      ()=>cp.execSync('whoami')
    ]){ try { action(); } catch(e) { blocked.push(e.message); } }
    setTimeout(()=>{ if(blocked.length!==5)process.exit(2); console.log(JSON.stringify(blocked)); },25);
  `;
  const blocked = spawnSync(process.execPath, ['-e', childSource], {
    encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), NODE_OPTIONS: `--require="${preload.split(path.sep).join('/')}"` },
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).length, 5);

  const redirectProbe = `
    const http=require('node:http');
    const s=http.createServer((_req,res)=>{res.writeHead(302,{Location:'https://example.com'});res.end()});
    s.listen(0,'127.0.0.1',async()=>{try{const r=await fetch('http://127.0.0.1:'+s.address().port);if(r.status!==302||!r.url.includes('127.0.0.1'))process.exitCode=3}catch{process.exitCode=4}finally{s.close()}});
  `;
  const redirected = spawnSync(process.execPath, ['-e', redirectProbe], {
    encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), NODE_OPTIONS: `--require="${preload.split(path.sep).join('/')}"` },
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(redirected.status, 0, redirected.stderr);
});

test('BL-06 guard allows only exact checkout tools and local backup destinations', () => {
  const cp = require('node:child_process');
  const esbuild = path.join(__dirname, '../../node_modules/@esbuild', `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'esbuild.exe' : path.join('bin', 'esbuild'));
  assert.equal(fs.existsSync(esbuild), true, 'BL-05 installed the platform esbuild binary');
  const version = cp.spawnSync(esbuild, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  assert.equal(version.status, 0, version.stderr);
  assert.throws(() => cp.spawnSync(process.execPath, ['--version'], { env: { PATH: process.env.PATH } }),
    /BL-04 subprocess blocked/);
  assert.throws(() => cp.spawnSync(path.join(os.tmpdir(), process.platform === 'win32' ? 'node.exe' : 'node'), ['--version']),
    /BL-04 subprocess blocked/);
  assert.throws(() => cp.spawnSync(path.join(os.tmpdir(), process.platform === 'win32' ? 'esbuild.exe' : 'esbuild'), ['--version']),
    /BL-04 subprocess blocked/);
  const pgDump = path.join(process.env.BASELINE_PG_BIN || 'C:\\Program Files\\PostgreSQL\\18\\bin',
    process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump');
  assert.throws(() => cp.execFileSync(pgDump, ['--format=custom', '--file', path.join(os.tmpdir(), 'external.dump'),
    '--dbname', 'plataforma_test_disposable', '--host', 'example.com', '--port', '5432', '--username', 'postgres'],
  { env: { ...process.env, PGHOST: 'example.com', PGPORT: '5432', PGUSER: 'postgres' } }), /BL-04 subprocess blocked/);
  assert.throws(() => cp.fork(path.join(os.tmpdir(), 'unapproved-worker.js'), [], { env: process.env }),
    /BL-04 subprocess blocked/, 'la excepción del worker Playwright no debe permitir forks arbitrarios');
  assert.throws(() => cp.execSync('whoami'), /BL-04 subprocess blocked/);
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    assert.throws(() => cp.execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'whoami']),
      /BL-04 subprocess blocked: powershell\.exe/,
      'la excepción de inspección ACL no debe permitir comandos PowerShell arbitrarios');
  }
});

test('BL-04 Playwright shared fixture aborts non-loopback browser requests', () => {
  const fixture = fs.readFileSync(path.join(__dirname, '../../e2e/fixtures/test.js'), 'utf8');
  assert.match(fixture, /context\.route\('\*\*\/\*'/);
  assert.match(fixture, /LOOPBACK_HOSTS\.has\(hostname\)/);
  assert.match(fixture, /route\.abort\('blockedbyclient'\)/);
});

