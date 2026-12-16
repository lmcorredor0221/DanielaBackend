// Run from the backend checkout after npm run build. Each child owns a new disposable cluster.
// node scripts/exec/r7-compare.cjs --smoke   or   node scripts/exec/r7-compare.cjs --sustained
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {spawnSync,execFileSync}=require('node:child_process');
const {withCluster}=require('./baseline-environment.cjs');
const root=path.resolve(__dirname,'../..');
// Pass --r8 after the profile to compare against the locally consolidated R7.
const compareR8=process.argv[3]==='--r8';
const base=compareR8?'80dd3db9660226cdf6ee1c3b3917438b72b1b493':'281746374e2bacae2f567de62ff076cc5a097a20';
const ts=require('typescript');
const {pathToFileURL}=require('node:url');
const {createHash}=require('node:crypto');
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:12*1024*1024});
const hash=s=>createHash('sha256').update(s).digest('hex');
const profile=process.argv[2];
assert.ok(['--smoke','--sustained','--recovery','--worker'].includes(profile));
assert.equal(process.cwd().toLowerCase(),root.toLowerCase());
const rel='test-results/fixtures/daniela-r7';
// Use the same compiler on both revisions. Do not switch checkouts or overwrite dist.
const sources=git('diff','--name-only',base,'--','apps/api/src','packages').trim().split(/\r?\n/).filter(n=>n.includes('/src/')&&n.endsWith('.ts'));
assert.ok(sources.length>0);
if(compareR8){
  for(const file of ['draft-service','relation-review']){
    const source='apps/api/src/application/authoring/'+file+'.ts';
    if(!sources.includes(source))sources.push(source);
  }
}
function load(candidate){
 const modules={};
 for(const name of sources){
  if(!candidate&&name.endsWith('/relation-review.ts'))continue;
  const code=candidate?fs.readFileSync(name,'utf8'):git('show',base+':'+name);
  const url=pathToFileURL(path.resolve(name.replace('/src/','/dist/').replace(/\.ts$/,'.js'))).href;
  assert.ok(fs.existsSync(new URL(url)),name);
  modules[url]=ts.transpileModule(code,{fileName:name,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,esModuleInterop:true}}).outputText;
 }
 return modules;
}
async function run(){
 const versions={base:load(false),candidate:load(true)};
 const batch=Date.now();
 const recovery=profile==='--recovery';
 for(const rep of profile==='--sustained'?[1,2,3]:[0]){
  for(const key of recovery?['candidate']:compareR8&&rep===2?['candidate','base']:['base','candidate']){
   const modules=versions[key];
   await withCluster(async cluster=>{
    const setup=spawnSync(process.execPath,['-e',`
      const {assertIsolatedTestTarget,applyMigrations,seedBaselineTestTenant}=require('./scripts/exec/test-environment.cjs');
      const url=process.env.TEST_DATABASE_URL;
      assertIsolatedTestTarget(url);
      applyMigrations(url).then(()=>seedBaselineTestTenant(url)).catch(e=>{console.error(e.message);process.exitCode=1});
    `],{cwd:root,windowsHide:true,timeout:150000,env:cluster.env,stdio:'inherit'});
    assert.equal(setup.status,0,'Test database setup failed');
    if(recovery){
     const recoveryFile=rel+'/recovery-'+batch+'.json';
     for(const step of ['write','rollback','resume']){
      const variant=step==='rollback'?'base':'candidate';
      const env={...cluster.env,R7_RECOVERY_REPORT:recoveryFile,R7_RECOVERY_STEP:step};
      const result=spawnSync(process.execPath,['--import','./scripts/exec/r7-in-memory.mjs','scripts/exec/r7-concurrency.test.js'],{
       cwd:root,windowsHide:true,timeout:180000,input:JSON.stringify(versions[variant]),env,stdio:['pipe','inherit','inherit']
      });
      if(result.error)throw result.error;
      assert.equal(result.status,0,'Recovery phase failed: '+step);
      console.log('R7_RECOVERY',step,variant,hash(JSON.stringify(versions[variant])));
     }
     assert.deepEqual(JSON.parse(fs.readFileSync(recoveryFile,'utf8')).stages.map(s=>s.step),['write','rollback','resume']);
     console.log('R7_RECOVERY_RESULT',recoveryFile);
     return;
    }
    const file=rel+'/pair-'+batch+'-'+rep+'-'+key+'.json';
    const env={...cluster.env,R7_LOAD_REPORT:file,R7_ISOLATED_WORKER:profile==='--worker'?'yes':'no'};
    const result=spawnSync(process.execPath,['--import','./scripts/exec/r7-in-memory.mjs',rep?`scripts/exec/r7-round-${rep}.test.js`:'scripts/exec/r7-concurrency.test.js'],{
      cwd:root,windowsHide:true,timeout:1800000,input:JSON.stringify(modules),env,stdio:['pipe','inherit','inherit']
    });
    if(result.error)throw result.error;
    assert.ok(fs.existsSync(file),'Missing load report');
    const report=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(report.rep,rep);
    assert.ok(report.duration>=report.ramp+report.plateau-100);
    const meta={file,base,key,rep,sha256:hash(JSON.stringify(modules)),status:result.status,sources,profile};
    fs.writeFileSync(file+'.meta',JSON.stringify(meta));
    console.log('R7_PAIR',JSON.stringify(meta));
    if(result.status!==0)process.exitCode=1;
   });
  }
 }
}
run().catch(error=>{console.error(error.message);process.exitCode=1});
