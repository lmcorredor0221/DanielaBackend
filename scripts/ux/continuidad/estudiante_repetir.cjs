'use strict';
// Repeat the affected specs on the existing build, with a fresh cluster.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const runner = require('../../exec/run-e2e.cjs');
const {withCluster} = require('../../exec/baseline-environment.cjs');

function digest() {
  const hash = crypto.createHash('sha256');
  for (const base of ['dist','apps/api/dist']) {
    for (const name of fs.readdirSync(base,{recursive:true}).sort()) {
      const file=path.join(base,name);
      if (fs.statSync(file).isFile()) hash.update(file).update(fs.readFileSync(file));
    }
  }
  return hash.digest('hex');
}

async function run() {
  const access=process.argv.includes('--access');
  const specs=access?['pilot-email-access','pilot-email-errors','pilot-magic-link','pilot-session-context',
    'pilot-to-sso-transition','institutional-user-access'].map(name=>'e2e/'+name+'.spec.js'):process.argv.includes('--final')
    ? ['student-ui','subject-tutor-profiles','academic-retake','review-ui','ac02-student-privilege-restrictions','ac05-student-anti-spoiler'].map(name=>'e2e/'+name+'.spec.js')
    : ['e2e/student-ui.spec.js'];
  const inputFingerprint=runner.computeInputFingerprint(specs);
  const output=path.resolve('test-results/recovery',access?'ux-complemento':'ux2-estudiante');
  const runId=runner.createRunId();
  const layout=runner.createRunLayout(output,runId,specs);
  fs.mkdirSync(layout.runRoot,{recursive:true});
  const file=path.join(layout.runRoot,'run.json');
  const report={runId,startedAt:new Date().toISOString(),specs,inputFingerprint,
    outputRoot:path.relative(process.cwd(),layout.runRoot).split(path.sep).join('/'),
    before:digest(),completedSpecs:[],cleanupState:'not-started',status:'RUNNING'};
  runner.writeJsonAtomic(file,report);
  try {
    await withCluster(async cluster=>{
      await runner.verifyDisposablePublicSchema(cluster.url);
      report.cleanupState='cluster-active';
      for (const spec of specs) {
        const attempt=runner.runSpec(spec,[],cluster.env,layout.specDirs[spec]);
        report.completedSpecs.push(attempt);
        runner.writeJsonAtomic(file,report);
      }
    });
    report.cleanupState='verified-by-withCluster';
    report.after=digest();
    report.status=report.completedSpecs.length===specs.length && report.completedSpecs.every(r=>r.exitCode===0) && report.before===report.after?'PASS':'FAIL';
    if(report.status!=='PASS')process.exitCode=1;
  }catch(err){
    report.status='FAIL';throw err;
  }finally{
    report.finishedAt=new Date().toISOString();
    runner.writeJsonAtomic(file,report);
  }
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
