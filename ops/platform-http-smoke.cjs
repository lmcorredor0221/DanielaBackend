'use strict';

// HTTP GET-only smoke utility. It does not load dotenv, send credentials or follow redirects.
const TARGETS = [
  ['platformApi', 'DANIELA_PLATFORM_SMOKE_URL', ['/healthz', '/readyz']],
  ['institutionalApi', 'DANIELA_API_SMOKE_URL', ['/healthz', '/readyz']],
  ['worker', 'DANIELA_WORKER_SMOKE_URL', ['/healthz', '/readyz']],
  ['frontend', 'DANIELA_FRONTEND_SMOKE_URL', ['/platform-admin.html']]
];

function buildSmokeTargets(env = process.env) {
  return TARGETS.flatMap(([name, key, paths]) => env[key] ? [{ name, baseUrl: env[key], paths }] : []);
}

async function runHttpSmoke(targets, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) throw new Error('Configura al menos una URL explícita de smoke; no se infieren hosts.');
  const checks = [];
  for (const target of targets) {
    let base;
    try { base = new URL(target.baseUrl); } catch { throw new Error(`URL inválida para el destino ${target.name}.`); }
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
      throw new Error(`El destino ${target.name} debe usar HTTP(S) sin credenciales en la URL.`);
    }
    for (const path of target.paths) {
      const endpoint = new URL(path, base);
      try {
        const response = await fetchImpl(endpoint, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json,text/html,*/*' } });
        const raw = await response.text();
        let payload;
        try { payload = JSON.parse(raw); } catch { payload = null; }
        const semanticReady = !payload || payload.status === undefined || payload.status === 'READY';
        checks.push({ target: target.name, path, statusCode: response.status, pass: response.ok && semanticReady,
          ...(payload?.status ? { serviceStatus: payload.status } : {}) });
      } catch {
        checks.push({ target: target.name, path, statusCode: null, pass: false, error: 'REQUEST_FAILED_OR_TIMEOUT' });
      }
    }
  }
  return { status: checks.every(check => check.pass) ? 'PASS' : 'FAIL', readOnly: true, checks };
}

async function runCli() {
  const targets = buildSmokeTargets();
  const report = await runHttpSmoke(targets);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status !== 'PASS') process.exitCode = 1;
}

if (require.main === module) {
  runCli().catch(() => {
    process.stderr.write('Smoke falló; configura destinos explícitos y revisa el estado sin compartir secretos.\n');
    process.exitCode = 2;
  });
}

module.exports = { buildSmokeTargets, runHttpSmoke };
