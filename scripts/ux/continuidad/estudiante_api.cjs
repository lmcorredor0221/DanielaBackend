'use strict';
// Execute the affected source tests in a disposable database with no frontend build.
const cp = require('node:child_process');
const path = require('node:path');
const {withCluster} = require('../../exec/baseline-environment.cjs');
const cwd = path.resolve(__dirname, '../../..');
const tests = ['subject-tutor-profiles', 'academic-offering-tutor-conversations'];
withCluster(({env}) => {
  const run = cp.spawnSync(process.execPath, ['scripts/exec/run.cjs','test',...tests.map(t=>'apps/api/test/'+t+'.test.ts')],
    {cwd,env,windowsHide:true,stdio:'inherit',timeout:300000});
  if (run.error) throw run.error;
  return run.status ?? 1;
}).then(code => {
  console.log('PostgreSQL temporal cerrado. Resultado',code);
  process.exitCode=code;
}).catch(error => {console.error(error.message);process.exitCode=1;});
