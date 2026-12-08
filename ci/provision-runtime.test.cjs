'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const pg=require('pg');
const {configuration,provision}=require('../scripts/provision-runtime.cjs');
const {argumentsFor}=require('../scripts/exec/run-artifact-smoke.cjs');
const {assertIsolatedTestTarget}=require('../scripts/exec/test-environment.cjs');
test('provision refuses missing confirmation, mixed databases and reused identities',()=>{
  assert.throws(()=>configuration({}),/confirmation/);
  const make=i=>`postgresql://role_${i}:${'a'.repeat(32)}@127.0.0.1:43210/disposable`;
  const env={RUNTIME_PROVISION_CONFIRM:'provision-runtime-roles',MIGRATION_DATABASE_URL:make(0),APP_DATABASE_URL:make(1),PLATFORM_DATABASE_URL:make(2),PG_BOSS_DATABASE_URL:make(3)};
  assert.equal(configuration(env).roles.length,4);
  assert.throws(()=>configuration({...env,APP_DATABASE_URL:make(0)}),/must differ/);
  assert.throws(()=>configuration({...env,APP_DATABASE_URL:make(1).replace('disposable','another')}),/same explicit database/);
  assert.throws(()=>argumentsFor(['--image-id','latest','--receipt','x.json']),/Exact image/);
  assert.throws(()=>argumentsFor(['--image-id',`sha256:${'a'.repeat(64)}`]),/receipt/);
});
test('fresh runtime provisioning uses existing guards and is idempotent without widening roles',async()=>{
  const source=process.env.TEST_DATABASE_URL;assertIsolatedTestTarget(source);
  const {runMigrations}=require('../scripts/migrate-db.cjs');await runMigrations(source);
  const suffix=crypto.randomBytes(5).toString('hex');
  const roleUrl=kind=>{const u=new URL(source);u.username=`artifact_${kind}_${suffix}`;u.password=crypto.randomBytes(32).toString('hex');return u.href;};
  const env={RUNTIME_PROVISION_CONFIRM:'provision-runtime-roles',MIGRATION_DATABASE_URL:source,APP_DATABASE_URL:roleUrl('app'),PLATFORM_DATABASE_URL:roleUrl('platform'),PG_BOSS_DATABASE_URL:roleUrl('broker'),PG_BOSS_SCHEMA:`broker_${suffix}`};
  const result=await provision(env);assert.equal(result.status,'PASS');assert.equal((await provision(env)).status,'PASS');
  const client=new pg.Client({connectionString:env.PG_BOSS_DATABASE_URL});await client.connect();
  try {
    assert.equal((await client.query("SELECT has_schema_privilege(current_user,'public','CREATE') AS allowed")).rows[0].allowed,false);
    await assert.rejects(client.query('SELECT * FROM users'),/permission denied/);
  }finally{await client.end();}
});
