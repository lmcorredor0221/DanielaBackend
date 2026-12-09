import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { listPrivateMathTraceSummaries, readPrivateMathTracePackage, readPrivateMathTraceReview, writePrivateMathTrace, writePrivateMathTraceReview } from '../src/observability/math-trace-sink.js';
import { MathTraceQueryService } from '../src/application/math-trace-query.js';

function trace(traceId:string,tenantId:string,sessionId:string) {
  return {schemaVersion:1,traceId,operation:'ANSWER_VERIFICATION',terminalStatus:'ERROR',createdAt:fixtureCreatedAt,durationMs:3,
    binding:{tenantId,sessionId,itemId:'item-1',workshopId:'workshop-1',versionNumber:1,attemptNumber:2,
      responseHash:'response-hash',referenceHash:'reference-hash',policyHash:'policy-hash'},
    engineVersion:'math-evaluator-rational-1',events:[{stage:'reference',event:'INVALID',sequence:1,elapsedMs:1}],truncated:false,droppedEvents:0};
}

function pool({sectionOwner='teacher-1',sectionExists=true,sessions=['session-1']}:{sectionOwner?:string;sectionExists?:boolean;sessions?:string[]}={}) {
  const client={release(){},async query(sql:string){
    if(sql==='BEGIN;'||/^BEGIN ISOLATION LEVEL (?:READ COMMITTED|REPEATABLE READ|SERIALIZABLE);$/i.test(sql)||
      sql==='COMMIT;'||sql==='ROLLBACK;'||sql==='SET LOCAL ROLE app_rw;'||sql.includes('set_config')) return {rows:[]};
    if(sql.includes('current_setting')) return {rows:[{value:'test_e2e_math_trace,public'}]};
    if(sql.includes('SELECT teacher_id FROM class_sections')) return {rows:sectionExists?[{teacher_id:sectionOwner}]:[]};
    if(sql.includes('SELECT s.id FROM learning_sessions')) return {rows:sessions.map(id=>({id}))};
    throw new Error(`Unexpected SQL in math trace test: ${sql}`);
  }};
  return {connect:async()=>client} as any;
}

const fixtureCreatedAt=new Date().toISOString();
const reader={tenantId:'tenant-1',userId:'teacher-1',role:'docente'};
const summary=(sessionId:string,tenantId='tenant-1')=>({traceId:'mathtrace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',tenantId,sessionId,
  itemId:'item-1',workshopId:'workshop-1',versionNumber:1,attemptNumber:2,terminalStatus:'ERROR' as const,
  createdAt:fixtureCreatedAt,durationMs:3,eventCount:1,truncated:false});

test('private trace listing filters tenant and assigned-section sessions without payloads',async()=>{
  const service=new MathTraceQueryService(pool(),{list:async()=>[summary('session-1'),summary('session-other'),summary('session-1','tenant-2')],read:async()=>undefined});
  const result=await service.list(reader,'section-1',50);
  assert.deepEqual(result.traces.map(row=>row.sessionId),['session-1']);
  assert.equal('events' in result.traces[0],false);
  assert.equal('replayInput' in result.traces[0],false);
});

test('private trace detail is available only to the assigned teacher and includes replay package',async()=>{
  const t=trace('mathtrace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','tenant-1','session-1');
  const service=new MathTraceQueryService(pool(),{list:async()=>[],read:async()=>({trace:t,replayInput:{studentResponse:'x=2',spec:{kind:'EXPRESSION'}}})});
  const detail=await service.detail(reader,'section-1',t.traceId);
  assert.equal(detail.trace.traceId,t.traceId);
  assert.equal((detail.replayInput as any).studentResponse,'x=2');
  await assert.rejects(()=>new MathTraceQueryService(pool({sectionOwner:'teacher-2'}),{list:async()=>[],read:async()=>({trace:t})})
    .detail(reader,'section-1',t.traceId),(error:any)=>error.status===404);
  await assert.rejects(()=>new MathTraceQueryService(pool(),{list:async()=>[],read:async()=>({trace:trace(t.traceId,'tenant-2','session-1')})})
    .detail(reader,'section-1',t.traceId),(error:any)=>error.status===404);
});

test('students cannot use the private math trace query service',async()=>{
  const service=new MathTraceQueryService(pool(),{list:async()=>[],read:async()=>undefined});
  await assert.rejects(()=>service.list({...reader,role:'estudiante'},'section-1'),(error:any)=>error.status===403);
});

test('private sink listing returns routing metadata only and filters to requested tenant',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'daniela-math-trace-list-'));
  t.after(async()=>rm(directory,{recursive:true,force:true}));
  const input=(tenantId:string,sessionId:string,traceId:string)=>({
    ...trace(traceId,tenantId,sessionId),
    binding:{...trace(traceId,tenantId,sessionId).binding,userId:'private-user'}
  });
  await writePrivateMathTrace(trace('mathtrace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','tenant-1','session-1') as any,
    {directory,replayInput:input('tenant-1','session-1','mathtrace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')});
  await writePrivateMathTrace(trace('mathtrace_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','tenant-2','session-2') as any,
    {directory,replayInput:input('tenant-2','session-2','mathtrace_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')});
  const rows=await listPrivateMathTraceSummaries('tenant-1',{directory});
  assert.equal(rows.length,1);
  assert.equal(rows[0].traceId,'mathtrace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal('events' in rows[0],false);
  assert.equal('replayInput' in rows[0],false);
});

test('retention removes expired trace and review packages when queried, not only on the next write',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'daniela-math-trace-retention-'));
  t.after(async()=>rm(directory,{recursive:true,force:true}));
  const staleAt=Date.now()-120_000,writeOptions={directory,retentionMs:10**12};
  const expiredTrace={...trace('mathtrace_cccccccccccccccccccccccccccccccc','tenant-1','session-1'),createdAt:new Date(staleAt).toISOString()};
  const retainedTrace={...trace('mathtrace_ffffffffeeeeeeeeeeeeeeeeeeeeeeee','tenant-1','session-2'),createdAt:new Date().toISOString()};
  const replay={studentResponse:'synthetic',spec:{kind:'EXPRESSION'}};
  await writePrivateMathTrace(expiredTrace as any,{...writeOptions,replayInput:replay});
  await writePrivateMathTrace(retainedTrace as any,{...writeOptions,replayInput:replay});
  await writePrivateMathTraceReview({traceId:expiredTrace.traceId,tenantId:'tenant-1',sessionId:'session-1',reviewerId:'teacher-1',status:'REVIEWED',note:null},
    {...writeOptions,now:staleAt});
  await writePrivateMathTraceReview({traceId:retainedTrace.traceId,tenantId:'tenant-1',sessionId:'session-2',reviewerId:'teacher-1',status:'REVIEWED',note:null},
    writeOptions);
  const options={directory,retentionMs:30_000,now:Date.now()};
  assert.equal(await readPrivateMathTracePackage(expiredTrace.traceId,options),undefined);
  assert.equal((await readPrivateMathTracePackage(retainedTrace.traceId,options))?.trace.traceId,retainedTrace.traceId);
  assert.equal(await readPrivateMathTraceReview(expiredTrace.traceId,options),undefined);
  assert.equal((await readPrivateMathTraceReview(retainedTrace.traceId,options))?.status,'REVIEWED');
  const traceRows=(await readFile(path.join(directory,'math-traces.0.jsonl'),'utf8')).trim().split(/\r?\n/).map(row=>JSON.parse(row));
  const reviewRows=(await readFile(path.join(directory,'math-trace-reviews.0.jsonl'),'utf8')).trim().split(/\r?\n/).map(row=>JSON.parse(row));
  assert.deepEqual(traceRows.map(row=>row.trace.traceId),[retainedTrace.traceId]);
  assert.deepEqual(reviewRows.map(row=>row.traceId),[retainedTrace.traceId]);
});

test('concurrent trace writes and reads preserve session and tenant bindings',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'daniela-math-trace-concurrency-'));
  t.after(async()=>rm(directory,{recursive:true,force:true}));
  const entries=Array.from({length:32},(_,index)=>{
    const tenantId=index<16?'tenant-a':'tenant-b';
    const sessionId='session-'+index;
    const traceId='mathtrace_'+index.toString(16).padStart(32,'0');
    return {tenantId,sessionId,traceId};
  });
  await Promise.all([
    Promise.all(entries.map(async entry=>{
      const row=trace(entry.traceId,entry.tenantId,entry.sessionId);
      await writePrivateMathTrace(row as any,{directory,replayInput:{studentResponse:entry.traceId,tenantId:entry.tenantId,sessionId:entry.sessionId}});
    })),
    Promise.all(['tenant-a','tenant-b'].map(tenantId=>listPrivateMathTraceSummaries(tenantId,{directory})))
  ]);
  const [tenantA,tenantB]=await Promise.all([
    listPrivateMathTraceSummaries('tenant-a',{directory}),
    listPrivateMathTraceSummaries('tenant-b',{directory})
  ]);
  assert.equal(tenantA.length,16);
  assert.equal(tenantB.length,16);
  assert.ok(tenantA.every(row=>row.tenantId==='tenant-a'&&row.sessionId.startsWith('session-')));
  assert.ok(tenantB.every(row=>row.tenantId==='tenant-b'&&row.sessionId.startsWith('session-')));
  assert.equal(new Set([...tenantA,...tenantB].map(row=>row.traceId)).size,32);
  const packages=await Promise.all(entries.map(entry=>readPrivateMathTracePackage(entry.traceId,{directory})));
  assert.ok(packages.every((value,index)=>value?.trace.binding.tenantId===entries[index].tenantId
    &&value.trace.binding.sessionId===entries[index].sessionId
    &&(value.replayInput as any).tenantId===entries[index].tenantId));
});

test('persisted trace and replay input are readable from a fresh Node process',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'daniela-math-trace-process-restart-'));
  t.after(async()=>rm(directory,{recursive:true,force:true}));
  const traceId='mathtrace_99999999999999999999999999999999';
  const replayInput={studentResponse:'(x+1)/(x-2)',tenantId:'tenant-restart',sessionId:'session-restart'};
  await writePrivateMathTrace(trace(traceId,'tenant-restart','session-restart') as any,{directory,replayInput});
  const moduleUrl=pathToFileURL(path.resolve(process.cwd(),'apps/api/dist/observability/math-trace-sink.js')).href;
  const childSource=[
    'const sink=await import('+JSON.stringify(moduleUrl)+');',
    'const pkg=await sink.readPrivateMathTracePackage('+JSON.stringify(traceId)+',{directory:'+JSON.stringify(directory)+'});',
    'process.stdout.write(JSON.stringify({traceId:pkg?.trace.traceId,replayInput:pkg?.replayInput}));'
  ].join('\n');
  const output=execFileSync(process.execPath,['--input-type=module','-e',childSource],{encoding:'utf8',windowsHide:true});
  assert.deepEqual(JSON.parse(output),{traceId,replayInput});
});

test('technical review requires REVIEWED before CLOSED, retains history and never writes academic tables',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'daniela-math-trace-review-'));
  try{
    const t1=trace('mathtrace_dddddddddddddddddddddddddddddddd','tenant-1','session-1');
    await writePrivateMathTrace(t1 as any,{directory,replayInput:{studentResponse:'synthetic'}});
    const servicePool=pool();
    const statements:string[]=[];
    const originalConnect=servicePool.connect;
    servicePool.connect=async()=>{const client=await originalConnect();const query=client.query;client.query=async(sql:string,...args:any[])=>{statements.push(sql);return query(sql,...args)};return client};
    const service=new MathTraceQueryService(servicePool,{
      list:async()=>[{...summary('session-1'),traceId:t1.traceId}],
      read:async()=>({trace:t1,replayInput:{studentResponse:'synthetic'}}),
      readReview:traceId=>readPrivateMathTraceReview(traceId,{directory}),
      review:input=>writePrivateMathTraceReview(input,{directory})
    });
    await assert.rejects(()=>service.review(reader,'section-1',t1.traceId,{status:'CLOSED'}),(error:any)=>error.status===409);
    const reviewed=await service.review(reader,'section-1',t1.traceId,{status:'REVIEWED',note:'Confirmado como fallo técnico sintético'});
    assert.equal(reviewed.review.status,'REVIEWED');
    assert.equal(reviewed.review.reviewerId,reader.userId);
    const closed=await service.review(reader,'section-1',t1.traceId,{status:'CLOSED',note:'Cierre técnico; sin cambio académico'});
    assert.equal(closed.review.status,'CLOSED');
    assert.equal((await service.detail(reader,'section-1',t1.traceId)).review?.status,'CLOSED');
    assert.equal((await service.list(reader,'section-1')).traces[0].reviewStatus,'CLOSED');
    await assert.rejects(()=>service.review(reader,'section-1',t1.traceId,{status:'REVIEWED'}),(error:any)=>error.status===409);
    const rows=(await readFile(path.join(directory,'math-trace-reviews.0.jsonl'),'utf8')).trim().split(/\r?\n/).map(row=>JSON.parse(row));
    assert.deepEqual(rows.map(row=>row.status),['REVIEWED','CLOSED'],'El registro técnico conserva transiciones append-only.');
    assert.ok(statements.every(sql=>/^(BEGIN(?: ISOLATION LEVEL (?:READ COMMITTED|REPEATABLE READ|SERIALIZABLE))?;|COMMIT;|ROLLBACK;|SET LOCAL ROLE app_rw;|SELECT)/i.test(sql.trim())));
    assert.ok(statements.includes('BEGIN ISOLATION LEVEL READ COMMITTED;'),'El contexto de tenant conserva READ COMMITTED por defecto.');
    assert.equal(statements.some(sql=>/INSERT|UPDATE|DELETE/i.test(sql)),false,'La revisión técnica no altera notas ni resultados académicos.');
  }finally{await rm(directory,{recursive:true,force:true})}
});

test('Windows private trace ACL excludes inherited local tool groups',async t=>{
  if(process.platform!=='win32'){t.skip('La ACL NTFS solo aplica en Windows.');return}
  const directory=await mkdtemp(path.join(os.tmpdir(),'daniela-math-trace-acl-'));
  try{
    const t1=trace('mathtrace_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee','tenant-1','session-1');
    await writePrivateMathTrace(t1 as any,{directory,replayInput:{studentResponse:'synthetic'}});
    const powershellPath=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const output=execFileSync(powershellPath,['-NoProfile','-NonInteractive','-Command',
      '$root=$env:DANIELA_TEST_ACL_ROOT; $items=@((Get-Acl -LiteralPath $root), (Get-Acl -LiteralPath (Join-Path $root \"math-traces.0.jsonl\"))); foreach($acl in $items){ $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { \"$($_.IdentityReference.Value)|$($_.AccessControlType)|$($_.FileSystemRights)\" } }'],
      {encoding:'utf8',windowsHide:true,env:{...process.env,DANIELA_TEST_ACL_ROOT:directory,PSModulePath:[path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','Modules'),'C:\\Program Files\\WindowsPowerShell\\Modules'].join(path.delimiter)}});
    const rows=output.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(rows.length,6);
    assert.ok(rows.every(row=>row.endsWith('|Allow|FullControl')));
    assert.ok(rows.some(row=>row.includes('S-1-5-32-544')));
    assert.ok(rows.some(row=>row.includes('S-1-5-18')));
    assert.ok(rows.every(row=>!row.includes('CodexSandboxUsers')));
  }finally{await rm(directory,{recursive:true,force:true})}
});
