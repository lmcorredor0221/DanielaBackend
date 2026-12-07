import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import {
  activateAcademicOfferings,
  assertDisposableCliTarget,
  preflightAcademicOfferings,
  suspendAcademicOfferingWrites
} from '../../../scripts/activate-academic-offerings.mjs';

const TEST_URL=process.env.TEST_DATABASE_URL||'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const actor='ha09c_admin';
const args=(tenantId:string,expectedRevision:number)=>({tenantId,allowTenantId:tenantId,actorId:actor,expectedRevision});
const unique=(prefix:string)=>`${prefix}_${crypto.randomBytes(5).toString('hex')}`;

async function seedTenant(pool:pg.Pool,mode:'PREPARING'|'ACTIVE'='PREPARING',revision=4){
  const tenant=unique('ha09c');
  const admin=`${tenant}_admin`,student=`${tenant}_student`,nextStudent=`${tenant}_next`;
  const faculty=`${tenant}_faculty`,subject=`${tenant}_subject`,period=`${tenant}_period`,offering=`${tenant}_offering`;
  const now=Date.now();
  await pool.query('INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)',[tenant,`${tenant}.fixture.invalid`,now]);
  await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
    ($1,$3,$4,$1,'admin','local','ACTIVE',$5),($2,$3,$6,$2,'estudiante','local','ACTIVE',$5),
    ($7,$3,$8,$7,'estudiante','local','ACTIVE',$5)`,[admin,student,tenant,`${admin}@fixture.invalid`,now,`${student}@fixture.invalid`,nextStudent,`${nextStudent}@fixture.invalid`]);
  await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)',[faculty,tenant]);
  await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,'2027-1',true,$3,$4)`,[period,tenant,now-86400000,now+86400000]);
  await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)',[subject,tenant,faculty]);
  await pool.query('INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,$2,$3,$4)',[tenant,mode,revision,now]);
  await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`,[offering,tenant,subject,period,admin,now]);
  return{tenant,admin,student,nextStudent,subject,period,offering,now};
}

async function insertEnrollment(pool:pg.Pool,f:Awaited<ReturnType<typeof seedTenant>>,id:string,student=f.student){
  await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,previous_section_id,enrolled_at,offering_id,scope_resolution)
    VALUES($1,$2,$3,$4,NULL,'ACTIVE',NULL,$5,$6,'RESOLVED')`,[id,f.tenant,student,f.subject,f.now,f.offering]);
}

test('HA09c-T01: el CLI exige destino local desechable y URLs idénticas',()=>{
  const safe={TEST_DATABASE_URL:TEST_URL,DATABASE_URL:TEST_URL,NODE_ENV:'test'};
  assert.equal(assertDisposableCliTarget(safe),TEST_URL);
  assert.throws(()=>assertDisposableCliTarget({...safe,DATABASE_URL:`${TEST_URL}?sslmode=require`}),{code:'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED'});
  assert.throws(()=>assertDisposableCliTarget({...safe,TEST_DATABASE_URL:'postgres://user:pass@localhost:5432/plataforma_pedagogica',DATABASE_URL:'postgres://user:pass@localhost:5432/plataforma_pedagogica'}),{code:'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED'});
  assert.throws(()=>assertDisposableCliTarget({...safe,NODE_ENV:'production'}),{code:'ACADEMIC_CUTOVER_DISPOSABLE_DB_REQUIRED'});
});

test('HA09c-T02: preflight rechaza tenant fuera de allowlist y revisión stale',async()=>{
  await withTestDb(async pool=>{
    const fixture=await seedTenant(pool);
    await assert.rejects(preflightAcademicOfferings(pool,{...args(fixture.tenant,4),allowTenantId:`${fixture.tenant}_other`}),
      (error:any)=>error?.code==='ACADEMIC_CUTOVER_TENANT_NOT_ALLOWLISTED');
    await assert.rejects(preflightAcademicOfferings(pool,args(fixture.tenant,3)),
      (error:any)=>error?.code==='ACADEMIC_CUTOVER_REVISION_CONFLICT');
  },{testUrl:TEST_URL});
});

test('HA09c-T03: ambigüedad operativa detiene preflight sin cambiar configuración',async()=>{
  await withTestDb(async pool=>{
    const fixture=await seedTenant(pool,'PREPARING',4);
    await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,previous_section_id,enrolled_at,offering_id,scope_resolution)
      VALUES($1,$2,$3,$4,NULL,'ACTIVE',NULL,$5,NULL,'LEGACY_TEMPLATE')`,[`${fixture.tenant}_legacy`,fixture.tenant,fixture.student,fixture.subject,fixture.now]);
    await assert.rejects(preflightAcademicOfferings(pool,args(fixture.tenant,4)),
      (error:any)=>error?.code==='ACADEMIC_CUTOVER_OPERATIONAL_AMBIGUITY'&&/ambiguous_enrollments=1/.test(error.message));
    const state=(await pool.query('SELECT offering_mode,offering_revision FROM academic_tenant_settings WHERE tenant_id=$1',[fixture.tenant])).rows[0];
    assert.deepEqual(state,{offering_mode:'PREPARING',offering_revision:4});
  },{testUrl:TEST_URL});
});

test('HA09c-T04: activación valida hashes/evidencia y aplica CAS con recibo durable',async()=>{
  await withTestDb(async pool=>{
    const fixture=await seedTenant(pool,'PREPARING',4);
    const plan=await preflightAcademicOfferings(pool,args(fixture.tenant,4));
    const activated=await activateAcademicOfferings(pool,{...args(fixture.tenant,4),plan,confirmHash:plan.planHash});
    assert.equal(activated.result,'ACTIVATED');
    assert.equal(activated.offeringMode,'ACTIVE');
    assert.equal(activated.offeringRevision,5);
    const persisted=(await pool.query('SELECT offering_mode,offering_revision,readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1',[fixture.tenant])).rows[0];
    assert.equal(persisted.offering_mode,'ACTIVE');
    assert.equal(Number(persisted.offering_revision),5);
    assert.equal(persisted.readiness_receipt.status,'READY');
    assert.equal(persisted.readiness_receipt.gateSha256,plan.gateSha256);
    assert.equal(persisted.readiness_receipt.events[0].type,'ACTIVATED');
    await assert.rejects(activateAcademicOfferings(pool,{...args(fixture.tenant,4),plan,confirmHash:plan.planHash}),
      (error:any)=>error?.code==='ACADEMIC_CUTOVER_REVISION_CONFLICT');
  },{testUrl:TEST_URL});
});

test('HA09c-T05: suspensión bloquea INSERT/UPDATE SQL sin bajar ACTIVE ni borrar lecturas/recibos',async()=>{
  await withTestDb(async pool=>{
    const fixture=await seedTenant(pool,'ACTIVE',5);
    await insertEnrollment(pool,fixture,`${fixture.tenant}_existing`);
    const originalPlan=await preflightAcademicOfferings(pool,args(fixture.tenant,5));
    const suspended=await suspendAcademicOfferingWrites(pool,{...args(fixture.tenant,5),plan:originalPlan,confirmHash:originalPlan.planHash,reason:'Prueba de rollback controlado'});
    assert.equal(suspended.result,'SUSPENDED');
    assert.equal(suspended.offeringMode,'ACTIVE');
    assert.equal(suspended.offeringRevision,6);
    const existing=(await pool.query('SELECT id,offering_id FROM enrollments WHERE tenant_id=$1',[fixture.tenant])).rows;
    assert.deepEqual(existing,[{id:`${fixture.tenant}_existing`,offering_id:fixture.offering}]);
    assert.equal(suspended.receipt.status,'SUSPENDED');
    assert.equal(suspended.receipt.events.at(-1).type,'SUSPENDED');
    await assert.rejects(insertEnrollment(pool,fixture,`${fixture.tenant}_new`,fixture.nextStudent),
      (error:any)=>error?.constraint==='enrollments_cutover_suspended_ha09c');
    await assert.rejects(pool.query('UPDATE enrollments SET section_id=NULL WHERE tenant_id=$1 AND id=$2',[fixture.tenant,`${fixture.tenant}_existing`]),
      (error:any)=>error?.constraint==='enrollments_cutover_suspended_ha09c');
    const after=(await pool.query('SELECT offering_mode,offering_revision,readiness_receipt FROM academic_tenant_settings WHERE tenant_id=$1',[fixture.tenant])).rows[0];
    assert.equal(after.offering_mode,'ACTIVE');
    assert.equal(Number(after.offering_revision),6);
    assert.equal(after.readiness_receipt.status,'SUSPENDED');
    assert.equal(Number((await pool.query('SELECT count(*)::int AS n FROM enrollments WHERE tenant_id=$1',[fixture.tenant])).rows[0].n),1);
    await assert.rejects(activateAcademicOfferings(pool,{...args(fixture.tenant,5),plan:originalPlan,confirmHash:originalPlan.planHash}),
      (error:any)=>error?.code==='ACADEMIC_CUTOVER_REVISION_CONFLICT');
  },{testUrl:TEST_URL});
});

test('HA09c-T06: una revisión fresca reanuda matrículas y mantiene recibo de suspensión en historial',async()=>{
  await withTestDb(async pool=>{
    const fixture=await seedTenant(pool,'ACTIVE',5);
    await insertEnrollment(pool,fixture,`${fixture.tenant}_existing`);
    const first=await preflightAcademicOfferings(pool,args(fixture.tenant,5));
    await suspendAcademicOfferingWrites(pool,{...args(fixture.tenant,5),plan:first,confirmHash:first.planHash,reason:'Simulación controlada'});
    const fresh=await preflightAcademicOfferings(pool,args(fixture.tenant,6));
    const resumed=await activateAcademicOfferings(pool,{...args(fixture.tenant,6),plan:fresh,confirmHash:fresh.planHash});
    assert.equal(resumed.result,'RESUMED');
    assert.equal(resumed.offeringMode,'ACTIVE');
    assert.equal(resumed.offeringRevision,7);
    assert.equal(resumed.receipt.suspension,null);
    assert.deepEqual(resumed.receipt.events.map((event:any)=>event.type),['SUSPENDED','RESUMED']);
    await insertEnrollment(pool,fixture,`${fixture.tenant}_after_resume`,fixture.nextStudent);
    assert.equal(Number((await pool.query('SELECT count(*)::int AS n FROM enrollments WHERE tenant_id=$1',[fixture.tenant])).rows[0].n),2);
  },{testUrl:TEST_URL});
});
