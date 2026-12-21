// Resume the timed-out file against the still-built frontend, before rebuilding.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const runner = require('../exec/run-e2e.cjs');
const {withCluster} = require('../exec/baseline-environment.cjs');
const base=path.resolve('test-results/recovery');
const spec='e2e/authoring-ui.spec.js';
function events(file){
  return fs.readFileSync(file,'utf8').trim().split(/\r?\n/).map(row=>JSON.parse(row));
}
function digest(){
  const hash=crypto.createHash('sha256');
  for(const f of fs.readdirSync('dist',{recursive:true}).sort()){
    const full=path.join('dist',f);
    if(fs.statSync(full).isFile())hash.update(f).update(fs.readFileSync(full));
  }
  return hash.digest('hex');
}
async function resume(){
  const list=fs.readdirSync(path.join(base,'ux-previo2'));
  assert.equal(list.length,1);
  const previous=events(path.join(base,'ux-previo2',list[0],'12-authoring-ui','cases.jsonl'));
  const passed=previous.filter(e=>e.type==='case_finished'&&e.status==='passed');
  const count=previous[0].expectedTests;
  assert(passed.length>0 && passed.length<count && !previous.some(e=>e.type==='run_finished'));
  const inverse=passed.map(r=>r.titlePath.at(-1).replace(/[^a-z0-9 ]/gi,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'$').join('|');
  const runId=runner.createRunId();
  const layout=runner.createRunLayout(path.join(base,'ux-resto'),runId,[spec]);
  const out=layout.specDirs[spec];
  const front=digest();
  const outcome=await withCluster(async cluster=>{
    await runner.verifyDisposablePublicSchema(cluster.url);
    return runner.runSpec(spec,['--grep-invert',inverse],cluster.env,out);
  });
  const finished=events(path.join(out,'cases.jsonl')).filter(e=>e.type==='case_finished');
  const unique=new Set([...finished,...passed].map(r=>r.titlePath.at(-1))).size;
  const complete=unique===count && finished.length+passed.length===count && outcome.exitCode===0 && digest()===front;
  const receipt={runId,basedOn:list[0],count,dist:front,previous:passed.length,finished:finished.length,unique,complete,cleanupState:'verified-by-withCluster',outcome};
  runner.writeJsonAtomic(path.join(layout.runRoot,'run.json'),receipt);
  console.log('Unique',unique,'of',count,'verified',complete);
  assert(complete);
}
resume().catch(error=>{console.error(error.message);process.exitCode=1;});
