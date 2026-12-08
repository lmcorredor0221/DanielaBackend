import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { withTenant } from '../apps/api/dist/db/tenant-context.js';
import { assertDisposableDatabase } from './exec/test-environment.cjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const CUTOVER_GATES_PATH=path.join(ROOT,'docs/release/origin/ACADEMIC-OFFERING-CUTOVER-GATES.json');
const CUTOVER_GATES_SHA256='5172a38e48ccf4f6a4c55063e73b054cf026a94ec5ed82e455c9d4e3dc2a79e8';
const fail=(status,code,message)=>{throw Object.assign(new Error(message),{status,code});};
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const stable=value=>{
  if(Array.isArray(value))return `[${value.map(stable).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};
const readJson=file=>JSON.parse(fs.readFileSync(file,'utf8'));

export function assertDisposableCliTarget(env=process.env){
  const testUrl=env.TEST_DATABASE_URL,databaseUrl=env.DATABASE_URL;
  if(!testUrl||!databaseUrl||testUrl!==databaseUrl)fail(403,'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED','El comando requiere TEST_DATABASE_URL y DATABASE_URL explícitas e idénticas.');
  if(env.NODE_ENV==='production')fail(403,'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED','El comando de cutover no puede ejecutarse en producción.');
  try { assertDisposableDatabase(testUrl); }
  catch { fail(403,'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED','El destino no supera el guard de base desechable; no se permite ejecutar el cutover.'); }
  const parsed=new URL(testUrl),db=decodeURIComponent(parsed.pathname.replace(/^\//,''));
  const port=Number(parsed.port||5432);
  if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname.toLowerCase())||db!=='plataforma_test_disposable'||
    !Number.isInteger(port)||port<1||port>65535||port===5432)
    fail(403,'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED','El cutover de esta orden sólo se prueba en la base local plataforma_test_disposable.');
  return testUrl;
}

function validateArgs(input){
  const tenantId=String(input.tenantId||'').trim();
  const allowTenantId=String(input.allowTenantId||'').trim();
  const actorId=String(input.actorId||'').trim();
  const expectedRevision=Number(input.expectedRevision);
  if(!tenantId||tenantId!==allowTenantId)fail(403,'ACADEMIC_CUTOVER_TENANT_NOT_ALLOWLISTED','El tenant debe coincidir exactamente con el tenant de la allowlist explícita.');
  if(!actorId)fail(422,'ACADEMIC_CUTOVER_ACTOR_REQUIRED','Indica el identificador del administrador responsable de la operación.');
  if(!Number.isInteger(expectedRevision)||expectedRevision<1)fail(422,'ACADEMIC_CUTOVER_REVISION_REQUIRED','Indica la revisión académica esperada.');
  return{tenantId,actorId,expectedRevision};
}

function loadEvidenceGates(){
  let raw;
  try { raw=fs.readFileSync(CUTOVER_GATES_PATH,'utf8'); }
  catch { fail(409,'ACADEMIC_CUTOVER_GATE_SNAPSHOT_MISSING','Falta la instantánea versionada de gates de habilitación.'); }
  if(sha(raw.replace(/\r\n/g,'\n'))!==CUTOVER_GATES_SHA256)fail(409,'ACADEMIC_CUTOVER_EVIDENCE_INDEX_STALE','La instantánea de gates cambió; reconcilia y fija de nuevo sus hashes antes del cutover.');
  let snapshot;
  try { snapshot=JSON.parse(raw); }
  catch { fail(409,'ACADEMIC_CUTOVER_GATE_SNAPSHOT_INVALID','La instantánea versionada de gates no contiene JSON válido.'); }
  const current=snapshot.currentTask;
  if(snapshot.schemaVersion!==1||current?.id!=='HA09c'||!Array.isArray(snapshot.gateTasks))
    fail(409,'ACADEMIC_CUTOVER_GATE_MISSING','La instantánea no contiene el gate HA09c esperado.');
  const sourceNames=Object.keys(snapshot.sourceSnapshot?.executionSources||{});
  if(!sourceNames.length)fail(409,'ACADEMIC_CUTOVER_EVIDENCE_INDEX_STALE','La instantánea no registra los hashes de las fuentes de ejecución.');
  const passed=[];
  for(const task of snapshot.gateTasks){
    const taskHash=task.taskRowSha256;
    if(task.status!=='PASS'||task.executionStatus!=='PASS'||task.executionRecordSha256!==taskHash||task.receiptStatus!=='PASS'||
      (task.receiptRawTaskSha256&&task.receiptRawTaskSha256!==taskHash&&task.legacyReceipt!==true))
      fail(409,'ACADEMIC_CUTOVER_GATE_INCOMPLETE',`La evidencia PASS/hash de ${task.id} falta o no coincide.`);
    passed.push({id:task.id,sequence:task.sequence,taskRowSha256:taskHash,receipt:task.receipt,legacyReceipt:task.legacyReceipt===true});
  }
  for(const dependency of current.dependsOn||[]){
    const task=snapshot.gateTasks.find(item=>item.id===dependency);
    if(task?.status!=='PASS')fail(409,'ACADEMIC_CUTOVER_GATE_INCOMPLETE',`La dependencia ${dependency} no está PASS.`);
  }
  return{passed,gateSha256:sha(stable(passed)),sourceNames};
}

function currentSourceHashes(){
  const raw=fs.readFileSync(CUTOVER_GATES_PATH,'utf8');
  if(sha(raw.replace(/\r\n/g,'\n'))!==CUTOVER_GATES_SHA256)fail(409,'ACADEMIC_CUTOVER_EVIDENCE_INDEX_STALE','La instantánea de gates cambió; reconcilia y fija de nuevo sus hashes antes del cutover.');
  const task=JSON.parse(raw).currentTask;
  const paths=[...new Set((task.writeSet||[]).map(item=>item.path).filter(file=>fs.existsSync(path.join(ROOT,file))))].sort();
  return Object.fromEntries(paths.map(file=>[file,sha(fs.readFileSync(path.join(ROOT,file)))]));
}

async function readinessSnapshot(client,tenantId,expectedRevision,{lock=false}={}){
  const settings=(await client.query(`SELECT offering_mode,offering_revision,readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1${lock?' FOR UPDATE':''}`,[tenantId])).rows[0];
  if(!settings)fail(404,'ACADEMIC_CUTOVER_SETTINGS_MISSING','El tenant no tiene configuración de ediciones académicas.');
  const revision=Number(settings.offering_revision);
  if(revision!==expectedRevision)fail(409,'ACADEMIC_CUTOVER_REVISION_CONFLICT','La revisión académica cambió. Ejecuta un preflight nuevo.');
  if(!['PREPARING','ACTIVE'].includes(settings.offering_mode))fail(409,'ACADEMIC_CUTOVER_MODE_INVALID','Sólo se habilita desde PREPARING o se suspende/reanuda un tenant ACTIVE.');
  const counts=(await client.query(`SELECT
    (SELECT count(*)::int FROM class_sections cs
      LEFT JOIN subject_offerings so ON so.tenant_id=cs.tenant_id AND so.id=cs.offering_id
      WHERE cs.tenant_id=$1 AND cs.retired_at IS NULL AND (
        cs.scope_resolution='UNRESOLVED' OR
        (cs.scope_resolution='RESOLVED' AND (cs.offering_id IS NULL OR so.id IS NULL OR so.subject_id IS DISTINCT FROM cs.subject_id OR so.period_id IS DISTINCT FROM cs.period_id)) OR
        (cs.scope_resolution IS DISTINCT FROM 'RESOLVED' AND EXISTS(
          SELECT 1 FROM enrollments e WHERE e.tenant_id=cs.tenant_id AND e.section_id=cs.id AND e.status IN ('ACTIVE','PENDING_GROUP')))
      )) AS ambiguous_sections,
    (SELECT count(*)::int FROM enrollments e
      LEFT JOIN subject_offerings so ON so.tenant_id=e.tenant_id AND so.id=e.offering_id
      LEFT JOIN class_sections cs ON cs.tenant_id=e.tenant_id AND cs.id=e.section_id
      WHERE e.tenant_id=$1 AND e.status IN ('ACTIVE','PENDING_GROUP') AND (
        e.offering_id IS NULL OR e.scope_resolution IS DISTINCT FROM 'RESOLVED' OR so.id IS NULL OR
        so.subject_id IS DISTINCT FROM e.subject_id OR (cs.id IS NOT NULL AND
          (cs.offering_id IS DISTINCT FROM e.offering_id OR cs.period_id IS DISTINCT FROM so.period_id OR cs.scope_resolution IS DISTINCT FROM 'RESOLVED'))
      )) AS ambiguous_enrollments,
    (SELECT count(*)::int FROM workshop_assignments wa
      JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id
      JOIN workshops w ON w.tenant_id=wa.tenant_id AND w.id=wa.workshop_id
      LEFT JOIN subject_offerings so ON so.tenant_id=cs.tenant_id AND so.id=cs.offering_id
      WHERE wa.tenant_id=$1 AND wa.status='PUBLISHED' AND (
        cs.scope_resolution IS DISTINCT FROM 'RESOLVED' OR so.id IS NULL OR so.subject_id IS DISTINCT FROM cs.subject_id OR
        so.period_id IS DISTINCT FROM cs.period_id OR w.subject_id IS DISTINCT FROM cs.subject_id OR
        (w.offering_id IS NOT NULL AND w.offering_id IS DISTINCT FROM cs.offering_id)
      )) AS ambiguous_published_assignments,
    (SELECT count(*)::int FROM (
      SELECT e.student_id,e.subject_id,e.offering_id FROM enrollments e WHERE e.tenant_id=$1
      GROUP BY e.student_id,e.subject_id,e.offering_id HAVING count(*)>1
    ) duplicates) AS duplicate_enrollments,
    (SELECT count(*)::int FROM roster_import_jobs r WHERE r.tenant_id=$1 AND r.status='PREVIEW_READY' AND r.ready_rows>0) AS pending_roster_previews`,[tenantId])).rows[0];
  const normalized=Object.fromEntries(Object.entries(counts).map(([key,value])=>[key,Number(value||0)]));
  const ambiguities=Object.entries(normalized).filter(([,value])=>value>0).map(([code,count])=>({code,count}));
  if(ambiguities.length)fail(409,'ACADEMIC_CUTOVER_OPERATIONAL_AMBIGUITY',`El preflight encontró ${ambiguities.map(item=>`${item.code}=${item.count}`).join(', ')}. Resuelve esas filas antes del cutover.`);
  return{tenantId,mode:settings.offering_mode,revision,readinessReceipt:settings.readiness_receipt||null,counts:normalized};
}

function makePlan(args,snapshot,gates,sourceHashes){
  const payload={schemaVersion:1,tenantId:args.tenantId,actorId:args.actorId,expectedRevision:args.expectedRevision,
    mode:snapshot.mode,revision:snapshot.revision,counts:snapshot.counts,readinessReceiptSha256:sha(stable(snapshot.readinessReceipt)),
    gateSha256:gates.gateSha256,passedGates:gates.passed,sourceHashes};
  return{...payload,snapshotSha256:sha(stable({mode:snapshot.mode,revision:snapshot.revision,counts:snapshot.counts,readinessReceipt:snapshot.readinessReceipt})),planHash:sha(stable(payload))};
}

export async function preflightAcademicOfferings(pool,input){
  const args=validateArgs(input),gates=loadEvidenceGates(),sourceHashes=currentSourceHashes();
  return withTenant(pool,args.tenantId,async client=>{
    const snapshot=await readinessSnapshot(client,args.tenantId,args.expectedRevision);
    return{...makePlan(args,snapshot,gates,sourceHashes),generatedAt:new Date().toISOString(),result:'READY_FOR_EXPLICIT_CONFIRMATION'};
  });
}

function readConfirmedPlan(input){
  const plan=input.plan|| (input.planFile?readJson(path.resolve(input.planFile)):null);
  if(!plan||plan.schemaVersion!==1||!/^[0-9a-f]{64}$/.test(String(plan.planHash||'')))fail(422,'ACADEMIC_CUTOVER_PLAN_REQUIRED','Ejecuta preflight y entrega su plan versionado.');
  if(input.confirmHash!==plan.planHash)fail(403,'ACADEMIC_CUTOVER_CONFIRMATION_REQUIRED','La huella de confirmación debe coincidir con el plan preflight.');
  return plan;
}

function assertPlanMatches(plan,args,fresh){
  if(plan.tenantId!==args.tenantId||plan.actorId!==args.actorId||plan.expectedRevision!==args.expectedRevision||plan.planHash!==fresh.planHash)
    fail(409,'ACADEMIC_CUTOVER_PLAN_STALE','El tenant, actor, revisión, datos o hashes cambiaron desde el preflight. Genera un plan nuevo.');
}

export async function activateAcademicOfferings(pool,input){
  const args=validateArgs(input),plan=readConfirmedPlan(input),gates=loadEvidenceGates(),sourceHashes=currentSourceHashes();
  return withTenant(pool,args.tenantId,async client=>{
    const snapshot=await readinessSnapshot(client,args.tenantId,args.expectedRevision,{lock:true});
    const fresh=makePlan(args,snapshot,gates,sourceHashes);
    assertPlanMatches(plan,args,fresh);
    const suspended=snapshot.readinessReceipt?.suspension?.status==='SUSPENDED';
    if(snapshot.mode==='ACTIVE'&&!suspended)fail(409,'ACADEMIC_CUTOVER_ALREADY_ACTIVE','El tenant ya está habilitado y no tiene una suspensión que reanudar.');
    const now=Date.now();
    const priorEvents=Array.isArray(snapshot.readinessReceipt?.events)?snapshot.readinessReceipt.events:[];
    const receipt={schemaVersion:1,status:'READY',tenantId:args.tenantId,actorId:args.actorId,planHash:plan.planHash,
      snapshotSha256:plan.snapshotSha256,gateSha256:plan.gateSha256,sourceHashes:plan.sourceHashes,
      activatedAt:now,suspension:null,events:[...priorEvents,{type:suspended?'RESUMED':'ACTIVATED',actorId:args.actorId,at:now,fromRevision:args.expectedRevision,toRevision:args.expectedRevision+1,planHash:plan.planHash}].slice(-50)};
    const result=await client.query(`UPDATE academic_tenant_settings SET offering_mode='ACTIVE',offering_revision=offering_revision+1,
      readiness_receipt=$3::jsonb,updated_at=$4 WHERE tenant_id=$1 AND offering_revision=$2 AND offering_mode=$5 RETURNING offering_mode,offering_revision`,
      [args.tenantId,args.expectedRevision,JSON.stringify(receipt),now,snapshot.mode]);
    if(!result.rowCount)fail(409,'ACADEMIC_CUTOVER_REVISION_CONFLICT','La configuración cambió durante la activación; no se aplicó el cutover.');
    return{result:suspended?'RESUMED':'ACTIVATED',tenantId:args.tenantId,offeringMode:result.rows[0].offering_mode,
      offeringRevision:Number(result.rows[0].offering_revision),receipt};
  });
}

export async function suspendAcademicOfferingWrites(pool,input){
  const args=validateArgs(input),reason=String(input.reason||'').trim(),plan=readConfirmedPlan(input);
  if(!reason||reason.length>500)fail(422,'ACADEMIC_CUTOVER_SUSPENSION_REASON_REQUIRED','La suspensión requiere un motivo de hasta 500 caracteres.');
  const gates=loadEvidenceGates(),sourceHashes=currentSourceHashes();
  return withTenant(pool,args.tenantId,async client=>{
    const snapshot=await readinessSnapshot(client,args.tenantId,args.expectedRevision,{lock:true});
    const fresh=makePlan(args,snapshot,gates,sourceHashes);
    assertPlanMatches(plan,args,fresh);
    if(snapshot.mode!=='ACTIVE')fail(409,'ACADEMIC_CUTOVER_MODE_INVALID','Sólo puede suspenderse un tenant ACTIVE.');
    if(snapshot.readinessReceipt?.suspension?.status==='SUSPENDED')fail(409,'ACADEMIC_ADMISSIONS_ALREADY_SUSPENDED','Las nuevas matrículas ya están suspendidas.');
    const now=Date.now();
    const priorEvents=Array.isArray(snapshot.readinessReceipt?.events)?snapshot.readinessReceipt.events:[];
    const receipt={...snapshot.readinessReceipt,status:'SUSPENDED',tenantId:args.tenantId,
      suspension:{status:'SUSPENDED',reason,actorId:args.actorId,at:now,priorRevision:args.expectedRevision},
      events:[...priorEvents,{type:'SUSPENDED',reason,actorId:args.actorId,at:now,fromRevision:args.expectedRevision,toRevision:args.expectedRevision+1,planHash:plan.planHash}].slice(-50)};
    const result=await client.query(`UPDATE academic_tenant_settings SET offering_revision=offering_revision+1,
      readiness_receipt=$3::jsonb,updated_at=$4 WHERE tenant_id=$1 AND offering_revision=$2 AND offering_mode='ACTIVE' RETURNING offering_mode,offering_revision`,
      [args.tenantId,args.expectedRevision,JSON.stringify(receipt),now]);
    if(!result.rowCount)fail(409,'ACADEMIC_CUTOVER_REVISION_CONFLICT','La configuración cambió durante la suspensión; no se aplicó el cambio.');
    return{result:'SUSPENDED',tenantId:args.tenantId,offeringMode:result.rows[0].offering_mode,
      offeringRevision:Number(result.rows[0].offering_revision),receipt};
  });
}

function parseArgs(argv){
  const result={};
  for(let i=0;i<argv.length;i++){
    if(!argv[i].startsWith('--'))continue;
    const [key,value]=argv[i].slice(2).split('=',2);
    result[key]=value??(argv[i+1]&&!argv[i+1].startsWith('--')?argv[++i]:true);
  }
  return result;
}

async function main(){
  const command=process.argv[2],args=parseArgs(process.argv.slice(3));
  if(args.help||command==='--help'){
    console.log('Uso: preflight --tenant ID --allow-tenant ID --actor ID --expected-revision N [--output FILE] | activate --tenant ID --allow-tenant ID --actor ID --expected-revision N --plan-file FILE --confirm-hash SHA256 | suspend-writes (mismos flags + --reason TEXTO). Para reanudar, genera un preflight nuevo y ejecuta activate.');
    return;
  }
  if(!['preflight','activate','suspend-writes'].includes(command))fail(422,'ACADEMIC_CUTOVER_COMMAND_INVALID','Comando esperado: preflight, activate o suspend-writes.');
  const input={tenantId:args.tenant,allowTenantId:args['allow-tenant'],actorId:args.actor,expectedRevision:Number(args['expected-revision']),planFile:args['plan-file'],confirmHash:args['confirm-hash'],reason:args.reason};
  const pool=new pg.Pool({connectionString:assertDisposableCliTarget(),max:2});
  try{
    const result=command==='preflight'?await preflightAcademicOfferings(pool,input):
      command==='activate'?await activateAcademicOfferings(pool,input):await suspendAcademicOfferingWrites(pool,input);
    if(command==='preflight'&&args.output)fs.writeFileSync(path.resolve(String(args.output)),JSON.stringify(result,null,2)+'\n');
    process.stdout.write(`${JSON.stringify(result,null,2)}\n`);
  }finally{await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  main().catch(error=>{
    console.error(JSON.stringify({status:error.status||500,code:error.code||'ACADEMIC_CUTOVER_FAILED',message:error.message}));
    process.exitCode=1;
  });
}
