'use strict';
/** Run the API/domain Node test suite against a disposable PostgreSQL cluster. */
const cp = require('node:child_process');
const { withCluster } = require('./baseline-environment.cjs');

async function main(args = process.argv.slice(2)) {
  const result = await withCluster(async cluster => {
    const build = cp.spawnSync(process.execPath, ['scripts/exec/run.cjs', 'build'], {
      cwd: process.cwd(), windowsHide: true, stdio: 'inherit'
    });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`Pruebas detenidas: la compilación falló (exit ${build.status ?? 'null'}).`);

    console.log(`[test-disposable] PostgreSQL efímero listo en puerto ${cluster.port}; proveedores externos y correo real deshabilitados.`);
    const test = cp.spawnSync(process.execPath, ['scripts/exec/run.cjs', 'test', ...args], {
      cwd: process.cwd(),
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
module.exports = { main };
