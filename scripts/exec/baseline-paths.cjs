'use strict';

const os = require('node:os');
const path = require('node:path');

function pathApiFor(platform) {
  if (platform === 'win32') return path.win32;
  if (platform === 'linux' || platform === 'darwin') return path.posix;
  throw new Error('BL-08: plataforma no soportada por las rutas aisladas.');
}

function defaultPostgresBin(platform) {
  if (platform === 'win32') return 'C:\\Program Files\\PostgreSQL\\18\\bin';
  if (platform === 'linux') return '/usr/lib/postgresql/18/bin';
  return null;
}

function requireAbsolute(api, value, label) {
  if (typeof value !== 'string' || !api.isAbsolute(value)) {
    throw new Error(`BL-08: ${label} debe ser una ruta absoluta.`);
  }
  return api.normalize(value);
}

function resolveSafeChildPaths(sourceEnv = process.env, runtime = {}) {
  const platform = runtime.platform || process.platform;
  const api = pathApiFor(platform);
  const defaultHome = platform === 'win32'
    ? (sourceEnv.USERPROFILE || (sourceEnv.HOMEDRIVE && sourceEnv.HOMEPATH
      ? sourceEnv.HOMEDRIVE + sourceEnv.HOMEPATH : null))
    : sourceEnv.HOME;
  const homeDirectory = requireAbsolute(api,
    runtime.homeDirectory || defaultHome || os.homedir(), 'HOME');
  const nodeExecutable = requireAbsolute(api, runtime.nodeExecutable || process.execPath, 'Node');
  const postgresPath = sourceEnv.BASELINE_PG_BIN || defaultPostgresBin(platform);
  if (!postgresPath) throw new Error('BL-08: configure BASELINE_PG_BIN para esta plataforma.');
  const postgresBin = requireAbsolute(api, postgresPath, 'BASELINE_PG_BIN');
  const tempDirectory = requireAbsolute(api, runtime.tempDirectory || os.tmpdir(), 'TEMP');

  let systemRoot = null;
  let localAppData = null;
  let roamingAppData = null;
  if (platform === 'win32') {
    systemRoot = requireAbsolute(api, sourceEnv.SystemRoot || sourceEnv.WINDIR || 'C:\\Windows', 'SystemRoot');
    localAppData = api.join(homeDirectory, 'AppData', 'Local');
    roamingAppData = api.join(homeDirectory, 'AppData', 'Roaming');
  }

  const xdgCacheHome = api.join(homeDirectory, '.cache');
  const xdgConfigHome = api.join(homeDirectory, '.config');
  const xdgDataHome = api.join(homeDirectory, '.local', 'share');
  const playwrightBrowsersPath = platform === 'win32'
    ? api.join(localAppData, 'ms-playwright')
    : platform === 'darwin'
      ? api.join(homeDirectory, 'Library', 'Caches', 'ms-playwright')
      : api.join(xdgCacheHome, 'ms-playwright');

  const pathEntries = [api.dirname(nodeExecutable), postgresBin];
  if (platform === 'win32') pathEntries.push(api.join(systemRoot, 'System32'));
  else pathEntries.push('/usr/bin', '/bin');
  const seen = new Set();
  const normalizedPathEntries = pathEntries.map(entry => requireAbsolute(api, entry, 'PATH'))
    .filter(entry => {
      const key = platform === 'win32' ? entry.toLowerCase() : entry;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  return {
    platform,
    homeDirectory,
    nodeBin: api.dirname(nodeExecutable),
    postgresBin,
    tempDirectory,
    systemRoot,
    localAppData,
    roamingAppData,
    xdgCacheHome,
    xdgConfigHome,
    xdgDataHome,
    playwrightBrowsersPath,
    pathEntries: normalizedPathEntries,
    path: normalizedPathEntries.join(platform === 'win32' ? ';' : ':')
  };
}

function isAllowedPlaywrightBrowserPath(file, browserRoot, platform) {
  let api;
  try { api = pathApiFor(platform); } catch { return false; }
  if (!api.isAbsolute(file) || !api.isAbsolute(browserRoot)) return false;
  const relative = api.relative(api.normalize(browserRoot), api.normalize(file)).replace(/\\/g, '/');
  if (platform === 'win32') {
    return /^(?:chromium-\d+\/chrome-win(?:32|64)\/(?:chrome|chrome-headless-shell)|chromium_headless_shell-\d+\/chrome-headless-shell-win64\/chrome-headless-shell)\.exe$/i.test(relative);
  }
  if (platform === 'darwin') {
    return /^(?:chromium-\d+\/chrome-mac\/Chromium\.app\/Contents\/MacOS\/Chromium|chromium_headless_shell-\d+\/chrome-headless-shell-mac-(?:arm64|x64)\/chrome-headless-shell)$/i.test(relative);
  }
  return /^(?:chromium-\d+\/(?:chrome-linux|chrome-linux64)\/chrome|chromium_headless_shell-\d+\/chrome-headless-shell-linux64\/chrome-headless-shell)$/i.test(relative);
}

module.exports = { pathApiFor, defaultPostgresBin, resolveSafeChildPaths, isAllowedPlaywrightBrowserPath };
