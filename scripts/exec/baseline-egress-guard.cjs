'use strict';
/** Process-wide egress guard for disposable BL runs. */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const cp = require('node:child_process');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const REPO_ROOT = path.resolve(__dirname, '../..');
const normalizeHost = value => String(value || '').replace(/^\[|\]$/g, '').toLowerCase();
function canonicalPath(value) {
  if (!value) return null;
  try { return fs.realpathSync(path.resolve(String(value))).toLowerCase(); }
  catch { return null; }
}
function exactRepoPath(value, relative) {
  const actual = canonicalPath(value);
  const expected = canonicalPath(path.join(REPO_ROOT, relative));
  return Boolean(actual && expected && actual === expected);
}
function tempArchivePath(value, mustExist) {
  if (!value) return false;
  const resolved = path.resolve(String(value));
  const parent = path.dirname(resolved);
  const tempRoot = canonicalPath(os.tmpdir());
  const canonicalParent = canonicalPath(parent);
  if (!tempRoot || !canonicalParent || canonicalParent === tempRoot || !canonicalParent.startsWith(tempRoot + path.sep.toLowerCase())) return false;
  if (!/^daniela-ap07-04-[a-z0-9]+$/i.test(path.basename(parent)) || path.basename(resolved) !== 'platform-full.dump') return false;
  return !mustExist || fs.existsSync(resolved);
}
function optionValue(args, name) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const index = list.indexOf(name);
  if (index >= 0) return list[index + 1] || '';
  const equals = list.find(value => value.startsWith(`${name}=`));
  return equals ? equals.slice(name.length + 1) : '';
}
function allowedPostgresTool(file, args, options) {
  const toolName = path.basename(String(file)).toLowerCase();
  if (!['pg_dump.exe', 'pg_restore.exe', 'pg_dump', 'pg_restore'].includes(toolName)) return false;
  const pgBin = process.env.BASELINE_PG_BIN;
  if (!pgBin || canonicalPath(file) !== canonicalPath(path.join(pgBin, toolName))) return false;
  const env = options?.env || process.env;
  let database;
  try { database = new URL(env.TEST_DATABASE_URL || ''); }
  catch { return false; }
  const host = normalizeHost(database.hostname);
  const port = database.port || '5432';
  if (!LOOPBACK.has(host) || port === '5432' || env.PGHOST !== database.hostname || String(env.PGPORT || '') !== port
      || decodeURIComponent(env.PGUSER || '') !== decodeURIComponent(database.username || '')) return false;
  const argHost = normalizeHost(optionValue(args, '--host'));
  const argPort = optionValue(args, '--port');
  const dbName = optionValue(args, '--dbname');
  if (argHost !== host || argPort !== port || !dbName) return false;
  if (toolName.startsWith('pg_dump')) {
    return dbName === decodeURIComponent(database.pathname.replace(/^\//, ''))
      && optionValue(args, '--format') === 'custom'
      && tempArchivePath(optionValue(args, '--file'), false);
  }
  const archive = Array.isArray(args) ? args.map(String).at(-1) : '';
  return /^plataforma_test_disposable_ap07_restore_[a-f0-9]{10}$/i.test(dbName)
    && args.includes('--exit-on-error') && tempArchivePath(archive, true);
}
function allowedPrivateTraceAcl(method, file, args, options) {
  if (method !== 'execFileSync' || !childHasGuard(options)) return false;
  const env = options?.env || process.env;
  const systemRoot = env.SystemRoot || env.WINDIR;
  if (!systemRoot) return false;
  const expectedExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (canonicalPath(file) !== canonicalPath(expectedExe)) return false;

  const tempRoot = canonicalPath(os.tmpdir());
  const traceRoot = canonicalPath(env.DANIELA_PRIVATE_TRACE_DIR);
  if (!tempRoot || !traceRoot || !traceRoot.startsWith(tempRoot + path.sep.toLowerCase())) return false;

  const argv = Array.isArray(args) ? args.map(String) : [];
  if (argv.length !== 6 || argv[0] !== '-NoProfile' || argv[1] !== '-NonInteractive'
      || argv[2] !== '-ExecutionPolicy' || argv[3] !== 'Bypass' || argv[4] !== '-EncodedCommand') return false;
  const encoded = argv[5];
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return false;
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le').replace(/\r\n/g, '\n');
  try {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'apps/api/src/observability/private-trace-acl.ts'), 'utf8');
    const match = source.match(/const script = String\.raw`([\s\S]*?)`;\s*\n\s*try\s*\{/);
    return Boolean(match && decoded === match[1].replace(/\r\n/g, '\n'));
  } catch {
    return false;
  }
}
function allowedPrivateTraceAclInspection(method, file, args, options) {
  if (method !== 'execFileSync' || !childHasGuard(options)) return false;
  const env = options?.env || process.env;
  const systemRoot = env.SystemRoot || env.WINDIR;
  if (!systemRoot) return false;
  const expectedExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (canonicalPath(file) !== canonicalPath(expectedExe)) return false;

  const tempRoot = canonicalPath(os.tmpdir());
  const traceRoot = canonicalPath(env.DANIELA_TEST_ACL_ROOT);
  if (!tempRoot || !traceRoot || !traceRoot.startsWith(tempRoot + path.sep.toLowerCase())
      || !/^daniela-math-trace-acl-[a-z0-9-]+$/i.test(path.basename(traceRoot))
      || !fs.existsSync(path.join(traceRoot, 'math-traces.0.jsonl'))) return false;

  const argv = Array.isArray(args) ? args.map(String) : [];
  const expectedReadOnlyCommand = '$root=$env:DANIELA_TEST_ACL_ROOT; $items=@((Get-Acl -LiteralPath $root), (Get-Acl -LiteralPath (Join-Path $root "math-traces.0.jsonl"))); foreach($acl in $items){ $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { "$($_.IdentityReference.Value)|$($_.AccessControlType)|$($_.FileSystemRights)" } }';
  return argv.length === 4 && argv[0] === '-NoProfile' && argv[1] === '-NonInteractive'
    && argv[2] === '-Command' && argv[3] === expectedReadOnlyCommand;
}

function allowedForkTarget(file) {
  return [
    'apps/api/dist/application/documents/document-extractor.worker.js',
    'apps/api/src/application/documents/document-extractor.worker.ts',
    'apps/api/test/helpers/oidc-api-process.js'
  ].some(relative => exactRepoPath(file, relative));
}
function allowedPlaywrightWorker(file) {
  return exactRepoPath(file, 'node_modules/playwright/lib/worker/workerProcessEntry.js');
}
function allowedPlaywrightBrowser(file) {
  const browserRootPath = process.platform === 'win32'
    ? path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright')
    : path.join(os.homedir(), '.cache', 'ms-playwright');
  const browserRoot = canonicalPath(browserRootPath);
  const actual = canonicalPath(file);
  if (!browserRoot || !actual) return false;
  const relative = path.relative(browserRoot, actual).split(path.sep).join('/');
  return process.platform === 'win32'
    ? /^(?:chromium-\d+\/chrome-win(?:32|64)\/(?:chrome|chrome-headless-shell)|chromium_headless_shell-\d+\/chrome-headless-shell-win64\/chrome-headless-shell)\.exe$/i.test(relative)
    : /^(?:chromium-\d+\/(?:chrome-linux|chrome-linux64)\/chrome|chromium_headless_shell-\d+\/chrome-headless-shell-linux64\/chrome-headless-shell)$/i.test(relative);
}
function childHasGuard(options) {
  const environment = options?.env || process.env;
  const configured = String(environment.NODE_OPTIONS || '').replace(/\\/g, '/').toLowerCase();
  const required = __filename.replace(/\\/g, '/').toLowerCase();
  return configured.includes(required);
}
function target(input, options, protocol) {
  let host = '';
  let scheme = protocol;
  let port = '';
  if (typeof input === 'string' || input instanceof URL) {
    const url = new URL(String(input));
    host = url.hostname;
    scheme = url.protocol;
    port = url.port;
  } else if (input && typeof input === 'object') {
    const optionsObject = input;
    host = optionsObject.hostname || optionsObject.host || optionsObject.servername || '';
    scheme = optionsObject.protocol || scheme;
    port = optionsObject.port || '';
    if (optionsObject.socketPath || optionsObject.path && !host) throw new Error('BL-04 egress blocked: non-loopback socket target.');
  }
  if (!host && options && typeof options === 'object') host = options.hostname || options.host || '';
  if (!port && options && typeof options === 'object') port = options.port || '';
  if (!host) host = 'localhost';
  if (['tcp:', 'tls:'].includes(scheme) && String(port) === '5432') {
    throw new Error('BL-04 egress blocked: PostgreSQL service port 5432 is prohibited.');
  }
  if (!LOOPBACK.has(normalizeHost(host))) throw new Error(`BL-04 egress blocked: ${scheme || 'tcp:'}//${host}.`);
}
function assertLoopbackUrl(input) {
  const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input?.url);
  if (!['http:', 'https:'].includes(url.protocol) || !LOOPBACK.has(normalizeHost(url.hostname))) {
    throw new Error('BL-04 egress blocked: non-loopback HTTP request.');
  }
  return url;
}

if (!globalThis.__danielaBaselineEgressGuard) {
  const originalFetch = globalThis.fetch;
  if (originalFetch) globalThis.fetch = (input, init = {}) => {
    assertLoopbackUrl(input instanceof Request ? input.url : input);
    return originalFetch(input, { ...init, redirect: 'manual' });
  };
  for (const [mod, scheme] of [[http, 'http:'], [https, 'https:']]) {
    const request = mod.request.bind(mod);
    const get = mod.get.bind(mod);
    mod.request = (input, options, callback) => {
      target(input, options, scheme);
      return request(input, options, callback);
    };
    mod.get = (input, options, callback) => {
      target(input, options, scheme);
      return get(input, options, callback);
    };
  }
  const socketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const first = args[0];
    let host;
    let port;
    if (typeof first === 'object' && first) {
      if (first.path) throw new Error('BL-04 egress blocked: non-TCP socket target.');
      host = first.host || first.hostname || 'localhost';
      port = first.port;
    } else {
      port = first;
      host = typeof args[1] === 'string' ? args[1] : (args[1]?.host || 'localhost');
      if (args[1] && typeof args[1] === 'object') port = args[1].port || port;
    }
    target({ host, port }, null, 'tcp:');
    return socketConnect.apply(this, args);
  };
  for (const method of ['connect', 'createConnection']) {
    const original = net[method].bind(net);
    net[method] = (...args) => {
      const first = args[0];
      const host = typeof first === 'object' && first ? (first.host || first.hostname || 'localhost')
        : (typeof args[1] === 'string' ? args[1] : 'localhost');
      const port = typeof first === 'object' && first ? first.port : first;
      target({ host, port }, null, 'tcp:');
      return original(...args);
    };
  }
  const tlsConnect = tls.connect.bind(tls);
  tls.connect = (options, ...args) => {
    target(options, null, 'tls:');
    return tlsConnect(options, ...args);
  };
  const allowedNode = canonicalPath(process.execPath);
  const platformEsbuild = process.platform === 'win32' ? 'esbuild.exe' : path.join('bin', 'esbuild');
  const esbuildRelative = path.join('node_modules', '@esbuild', `${process.platform}-${process.arch}`, platformEsbuild);
  const isAllowedExecutable = (method, executable, args, options) => {
    if (!executable) return false;
    const supplied = String(executable).replace(/^["']|["']$/g, '');
    if (!childHasGuard(options)) return false;
    if (method === 'fork') {
      return childHasGuard(options) && (allowedForkTarget(supplied) || allowedPlaywrightWorker(supplied));
    }
    if (allowedPrivateTraceAcl(method, supplied, args, options)
        || allowedPrivateTraceAclInspection(method, supplied, args, options)) return true;
    const actual = canonicalPath(supplied);
    return Boolean(actual && (actual === allowedNode
      || exactRepoPath(supplied, esbuildRelative)
      || allowedPostgresTool(supplied, args, options)
      || (childHasGuard(options) && process.env.NODE_ENV === 'test' && allowedPlaywrightBrowser(supplied))));
  };
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    const original = cp[method].bind(cp);
    cp[method] = (file, ...args) => {
      if (!isAllowedExecutable(method, file, args[0], args[1])) throw new Error(`BL-04 subprocess blocked: ${path.basename(String(file))}.`);
      return original(file, ...args);
    };
  }
  for (const method of ['exec', 'execSync']) {
    cp[method] = () => { throw new Error('BL-04 subprocess blocked: shell execution is disabled.'); };
  }
  globalThis.__danielaBaselineEgressGuard = true;
}
module.exports = { assertLoopbackUrl };

