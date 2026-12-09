#!/usr/bin/env node
'use strict';
// Explicit Docker-only installation/restart/restore check. No host PostgreSQL connections.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const assert = require('node:assert/strict');
const ROOT = path.resolve(__dirname, '../..');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function argumentsFor(argv) {
  const args = {};
  for (let n = 0; n < argv.length; n += 2) {
    if (!['--image-id', '--receipt'].includes(argv[n]) || !argv[n + 1]) throw new Error('Use --image-id sha256:... --receipt <path>');
    args[argv[n]] = argv[n + 1];
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(args['--image-id'] || '') || !args['--receipt']) throw new Error('Exact image ID and receipt required');
  return args;
}
async function main(argv = process.argv.slice(2)) {
  const args = argumentsFor(argv);
  const nonce = crypto.randomBytes(8).toString('hex');
  const project = `daniela-recovery-${nonce}`;
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'daniela-artifact-'));
  const envFile = path.join(privateRoot, 'runtime.env');
  const secret = () => crypto.randomBytes(32).toString('hex');
  const passwords = [secret(), secret(), secret(), secret()];
  const roleNames = ['postgres', 'daniela_app', 'daniela_platform', 'daniela_broker'];
  const dbUrl = (i, host = 'db') => `postgresql://${roleNames[i]}:${passwords[i]}@${host}:5432/daniela`;
  const env = {
    POSTGRES_USER: 'postgres', POSTGRES_DB: 'daniela', POSTGRES_PASSWORD: passwords[0],
    // Explicit session gate for the newly created empty database. Migration 0130 still
    // verifies encrypted data and SQL consumers; no existing installation is targeted.
    MIGRATION_DATABASE_URL: dbUrl(0) + '?options=' + encodeURIComponent('-c app.mt_ai_plaintext_drop_enabled=true'),
    APP_DATABASE_URL: dbUrl(1), PLATFORM_DATABASE_URL: dbUrl(2), PG_BOSS_DATABASE_URL: dbUrl(3),
    JWT_SECRET: secret(), SESSION_SECRET: secret(), PLATFORM_JWT_SECRET: secret(), APP_KEK: secret(),
    AUTH_ACCESS_HMAC_KEYS_JSON: JSON.stringify({artifact:secret()}), AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: 'artifact', PUBLIC_AUTH_ORIGIN:'https://localhost',
    DANIELA_IMAGE: args['--image-id'], DANIELA_HTTP_PORT: '0', DANIELA_NETWORK_INTERNAL: 'true',
    // Exercise the transversal tenant dispatcher with an internal-only event.
    // Notifications and LMS sync can have external effects, so the artifact
    // smoke must not trigger email or contact an institution's LMS.
    OUTBOX_EVENT_TYPES: 'authoring_generation'
  };
  const secrets = Object.values(env).filter(value => value.length >= 32);
  const sanitize = value => secrets.reduce((s, v) => s.split(v).join('[REDACTED]'), String(value))
    .replace(/postgres(?:ql)?:\/\/\S+/g, '[DB_URL_REDACTED]');
  const receipt = { schemaVersion: 1, project, startedAt: new Date().toISOString(), imageId: args['--image-id'],
    backend: cp.execFileSync('git', ['rev-parse', 'HEAD'], {cwd:ROOT, encoding:'utf8'}).trim(),
    frontend: cp.execFileSync('git', ['-C', 'mockup', 'rev-parse', 'HEAD'], {cwd:ROOT, encoding:'utf8'}).trim(),
    checks: [], externalEffects: {liveAiCalls:0, realEmails:0, sharedPostgresConnections:0}, status: 'RUNNING', cleanup: 'PENDING' };
  const save = () => {
    fs.mkdirSync(path.dirname(path.resolve(args['--receipt'])), {recursive:true});
    fs.writeFileSync(args['--receipt'], JSON.stringify(receipt, null, 2) + '\n');
  };
  const docker = (a, input) => {
    const result = cp.spawnSync('docker', a, {cwd:ROOT, input, timeout:180000, maxBuffer:128*1024*1024, windowsHide:true});
    if (result.error || result.status !== 0) throw new Error(sanitize(`docker ${a[0]} failed: ${result.error?.message || result.stderr?.toString() || result.stdout?.toString()}`));
    return result.stdout;
  };
  const compose = (...a) => docker(['compose', '-p', project, '-f', path.join(ROOT, 'docker-compose.yml'), '--env-file', envFile, ...a]).toString().trim();
  const container = service => compose('ps', '-q', service);
  const inspect = id => JSON.parse(docker(['inspect', id]).toString())[0];
  const sql = (query, target) => docker(['exec', '-i', target || container('db'), 'psql', '-X', '-U', 'postgres', '-d', 'daniela', '-v', 'ON_ERROR_STOP=1', '-At'], query).toString().trim();
  const checkpoint = (name, detail = {}) => { receipt.checks.push({name, status:'PASS', ...detail}); save(); console.log(`[artifact] PASS ${name}`); };
  const wait = async (name, fn, timeout = 120000) => {
    const end = Date.now() + timeout; let last;
    while (Date.now() < end) { try { if (await fn()) return; } catch(error) { last = error; } await pause(1000); }
    throw new Error(`${name} timed out${last ? ': ' + last.message : ''}`);
  };
  const restoreName = `${project}-restore`;
  const restoredVolume = `${project}-restored-blobs`;
  let restoreCreated = false, volumeCreated = false, composeStarted = false;
  try {
    fs.writeFileSync(envFile, Object.entries(env).map(([k,v]) => `${k}=${v}`).join('\n') + '\n', {mode:0o600});
    docker(['image', 'inspect', args['--image-id']]);
    const config = JSON.parse(compose('config', '--format', 'json'));
    assert.equal(config.networks.default.internal, true);
    assert.equal(config.services.db.ports, undefined);
    assert.equal(config.services.worker.environment.MIGRATION_DATABASE_URL, undefined);
    assert.equal(config.services.api.environment.PLATFORM_DATABASE_URL, undefined);
    checkpoint('isolated-topology-and-role-environments');
    // Pull before starting the internal network; runtime has no external route.
    docker(['pull', 'postgres:18-alpine']);
    composeStarted = true;
    compose('up', '-d', '--wait', '--wait-timeout', '150', 'api', 'platform-api');
    const api = container('api'), platform = container('platform-api');
    for (const id of [api, platform]) assert.equal(inspect(id).Image, args['--image-id']);
    assert.equal(Math.floor(Number(sql('SHOW server_version_num')) / 10000),18);
    receipt.postgres={version:sql('SHOW server_version'),imageId:inspect(container('db')).Image};
    const network = inspect(api).NetworkSettings.Networks;
    for (const n of Object.keys(network)) assert.equal(JSON.parse(docker(['network','inspect',n]).toString())[0].Internal,true);
    checkpoint('api-and-platform-ready-with-production-role-guards');
    const files = JSON.parse(docker(['exec', api, 'node', '-e', `
      const fs=require('fs'),c=require('crypto');
      const names=['apps/api/dist/server.js','apps/api/dist/platform-server.js','apps/api/dist/jobs/worker-main.js','dist/index.html','package-lock.json','scripts/migrate-db.cjs','scripts/provision-runtime.cjs'];
      if(fs.existsSync('/app/.env')||fs.existsSync('/app/e2e')||fs.existsSync('/app/apps/api/test'))throw Error('Private/test files in runtime');
      console.log(JSON.stringify(Object.fromEntries(names.map(n=>[n,c.createHash('sha256').update(fs.readFileSync(n)).digest('hex')]))));
    `]).toString());
    checkpoint('image-filesystem', {files});
    sql(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES('artifact_tenant','artifact-tenant','Artifact only','artifact.invalid',1,1);
      INSERT INTO outbox_events(id,tenant_id,event_type,payload,created_at)
      VALUES('artifact_event','artifact_tenant','authoring_generation','{"operationId":"artifact_missing_operation"}',1);`);
    compose('up', '-d', '--no-deps', 'worker');
    await wait('worker durable effect', () => sql("SELECT count(*) FROM outbox_events WHERE id='artifact_event' AND status='PUBLISHED'") === '1' && sql("SELECT count(*) FROM pgboss.job WHERE name='authoring_generation' AND state='completed'") === '1');
    const worker = container('worker'); assert.equal(inspect(worker).Image, args['--image-id']);
    const logs = compose('logs', '--no-color', '--no-log-prefix', 'worker');
    const attestation = logs.split(/\r?\n/).map(line => {try {return JSON.parse(line);}catch{return null;}}).find(x=>x?.event==='runtime_attestation');
    assert.ok(attestation?.modules?.length); receipt.workerAttestation=attestation;
    assert.equal(sql("SELECT count(*) FROM notification_deliveries WHERE channel='email'"), '0');
    checkpoint('real-worker-discovers-tenant-and-completes-internal-job-without-external-effects');
    docker(['exec',api,'node','-e',"require('fs').writeFileSync('/app/storage/blobs/artifact-smoke.txt','durable synthetic blob')"]);
    const blob = docker(['exec',api,'cat','/app/storage/blobs/artifact-smoke.txt']);
    // The platform process shares the API network namespace. Never restart both
    // concurrently: Docker cannot attach to the namespace while its owner exits.
    compose('stop', 'platform-api');
    compose('restart', 'api');
    await wait('API restart',()=>inspect(api).State.Health.Status==='healthy');
    compose('start', 'platform-api');
    await wait('platform restart',()=>inspect(platform).State.Health.Status==='healthy');
    compose('restart', 'worker');
    await wait('worker restart',()=>compose('logs','--no-color','--no-log-prefix','worker').split('Worker listo para procesar eventos.').length>=3);
    assert.equal(sql("SELECT count(*) FROM outbox_events WHERE id='artifact_event' AND status='PUBLISHED'"),'1');
    assert.equal(sql("SELECT count(*) FROM pgboss.job WHERE name='authoring_generation' AND state='completed'"),'1');
    assert.equal(sha(docker(['exec',api,'cat','/app/storage/blobs/artifact-smoke.txt'])),sha(blob));
    checkpoint('restart-preserves-job-effect-and-storage');
    compose('stop','worker');
    // A second PostgreSQL container is a genuinely new cluster, not another database in the first.
    const db = container('db');
    const roles = docker(['exec',db,'pg_dumpall','-U','postgres','--roles-only']).toString().replace(/^CREATE ROLE postgres;\r?\n/m,'');
    const archive = docker(['exec',db,'pg_dump','-U','postgres','-d','daniela','-Fc']);
    const sourceMigrations = sql('SELECT count(*) FROM schema_migrations');
    const pgEnvFile = path.join(privateRoot,'restore.env');
    fs.writeFileSync(pgEnvFile,`POSTGRES_PASSWORD=${passwords[0]}\nPOSTGRES_DB=daniela\n`,{mode:0o600});
    docker(['run','-d','--name',restoreName,'--label',`daniela.recovery=${nonce}`,'--network',`${project}_default`,'--env-file',pgEnvFile,'postgres:18-alpine']); restoreCreated=true;
    // The entrypoint briefly starts a socket-only server before POSTGRES_DB exists.
    // Wait for the final TCP listener, after initialization and database creation.
    await wait('fresh cluster',()=>docker(['exec',restoreName,'pg_isready','-h','127.0.0.1','-U','postgres','-d','daniela']).toString().includes('accepting connections'));
    docker(['exec','-i',restoreName,'psql','-X','-U','postgres','-d','daniela','-v','ON_ERROR_STOP=1'],roles);
    docker(['exec','-i',restoreName,'pg_restore','-U','postgres','-d','daniela','--exit-on-error'],archive);
    assert.equal(sql('SELECT count(*) FROM schema_migrations',restoreName),sourceMigrations);
    assert.equal(sql("SELECT count(*) FROM outbox_events WHERE id='artifact_event' AND status='PUBLISHED'",restoreName),'1');
    assert.equal(sql("SELECT count(*) FROM pgboss.job WHERE name='authoring_generation' AND state='completed'",restoreName),'1');
    const restoreEnvFile=path.join(privateRoot,'restore-runtime.env');
    fs.writeFileSync(restoreEnvFile,`APP_DATABASE_URL=${dbUrl(1,restoreName)}\nPLATFORM_DATABASE_URL=${dbUrl(2,restoreName)}\n`,{mode:0o600});
    docker(['run','--rm','--network',`${project}_default`,'--env-file',restoreEnvFile,args['--image-id'],'node','--input-type=module','-e',`
      import pg from 'pg'; import {assertInstitutionalRuntimeRole} from './apps/api/dist/db/runtime-role.js';
      import {assertPlatformDbRole} from './apps/api/dist/db/platform-pool.js';
      for(const [url,check] of [[process.env.APP_DATABASE_URL,assertInstitutionalRuntimeRole],[process.env.PLATFORM_DATABASE_URL,p=>assertPlatformDbRole(p,'platform_control')]]){
        const pool=new pg.Pool({connectionString:url});try{await check(pool);}finally{await pool.end();}
      }
    `]);
    docker(['volume','create','--label',`daniela.recovery=${nonce}`,restoredVolume]); volumeCreated=true;
    docker(['run','--rm','-i','--network','none','-v',`${restoredVolume}:/app/storage/blobs`,args['--image-id'],'node','-e',"const fs=require('fs');fs.writeFileSync('/app/storage/blobs/artifact-smoke.txt',fs.readFileSync(0))"],blob);
    const restoredBlob=docker(['run','--rm','--network','none','-v',`${restoredVolume}:/app/storage/blobs`,args['--image-id'],'cat','/app/storage/blobs/artifact-smoke.txt']);
    assert.equal(sha(restoredBlob),sha(blob));
    checkpoint('restore-to-fresh-cluster-roles-data-and-blob',{archiveSha256:sha(archive),blobSha256:sha(blob),migrationCount:Number(sourceMigrations)});
    receipt.status='PASS';
  } catch(error) {
    receipt.status='FAIL'; receipt.error=sanitize(error.message);
    if(composeStarted) { try {receipt.diagnostics=sanitize(compose('logs','--no-color','--tail','60'));}catch{} }
    process.exitCode=1;
  } finally {
    const failures=[];
    const clean=(name,fn)=>{try{fn();}catch(error){failures.push({name,error:sanitize(error.message)});}};
    if(restoreCreated) clean('restore-container',()=>{assert.equal(inspect(restoreName).Config.Labels['daniela.recovery'],nonce);docker(['rm','-f','-v',restoreName]);});
    if(volumeCreated) clean('restored-volume',()=>{assert.equal(JSON.parse(docker(['volume','inspect',restoredVolume]).toString())[0].Labels['daniela.recovery'],nonce);docker(['volume','rm',restoredVolume]);});
    if(composeStarted) clean('compose-project',()=>compose('down','--volumes','--remove-orphans','--timeout','20'));
    clean('private-secrets',()=>{assert.equal(path.dirname(privateRoot),os.tmpdir());assert.ok(path.basename(privateRoot).startsWith('daniela-artifact-'));fs.rmSync(privateRoot,{recursive:true});});
    receipt.cleanup=failures.length?'INSPECT_REQUIRED':'VERIFIED'; receipt.cleanupErrors=failures;
    if(failures.length){receipt.status='FAIL';process.exitCode=1;}
    receipt.finishedAt=new Date().toISOString();save();console.log(`[artifact] ${receipt.status}; cleanup ${receipt.cleanup}`);
  }
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={argumentsFor};
