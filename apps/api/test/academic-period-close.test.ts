import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withMtFixture } from './helpers/mt-fixture.js';

const hash=(value:string)=>crypto.createHash('sha256').update(value).digest('hex');
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

test('HA10a-T01: cierre serializa aceptaciones, protege tenant, aplica CAS y audita reapertura', {timeout:180000}, async()=>{
  const {cleanup}=await withMtFixture(async fixture=>{
    const {apiPool,baseUrl,tenants,tokens,actors,academic,assertTenantContext}=fixture;
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const offeringA=`ha10a_oa_${suffix}`,offeringB=`ha10a_ob_${suffix}`;
    await assertTenantContext(tenants.A,async client=>{
      await client.query(`UPDATE academic_periods SET lifecycle_status='ACTIVE' WHERE tenant_id=$1 AND id=ANY($2::varchar[])`,
        [tenants.A,[academic.periodA1,academic.periodA2]]);
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
        VALUES($1,'ACTIVE',1,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='ACTIVE',
          offering_revision=academic_tenant_settings.offering_revision+1,updated_at=EXCLUDED.updated_at`,[tenants.A,now]);
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6)`,
        [offeringA,tenants.A,academic.subjectA,academic.periodA1,actors.adminA.id,now,offeringB,academic.periodA2]);
    });
    const {AcademicOfferingAccessService}=await import('../dist/application/academic/subject-offering-access.service.js');
    const service=new AcademicOfferingAccessService(apiPool);
    const sameRequest=(actorId:string,offeringId:string,content:string)=>({tenantId:tenants.A,actorId,operationKind:'TUTOR_TURN' as const,
      canonicalOperationKey:'same-request',offeringId,requestHash:hash(content),snapshotHash:hash(`snapshot:${content}`)});
    const studentReceipt=await service.acceptOperation(sameRequest(actors.studentA.id,offeringB,'student-request'));
    const secondActorReceipt=await service.acceptOperation(sameRequest(actors.teacherA.id,offeringB,'second-actor-request'));
    assert.equal(studentReceipt.replayed,false);
    assert.equal(secondActorReceipt.replayed,false,'the same operation key is independently scoped to each actor');

    await assert.rejects(service.acceptOperation({...sameRequest(actors.adminB.id,offeringA,'cross-tenant'),tenantId:tenants.B}),
      (error:any)=>error.status===404,'tenant B cannot accept an operation against tenant A offering');
    const forbidden=await fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
      method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.teacherA}`},
      body:JSON.stringify({status:'CLOSED',expectedRevision:1,reason:'Cierre de prueba controlada'})});
    assert.equal(forbidden.status,403,'only an institutional administrator may close a period');

    const raceInput={tenantId:tenants.A,actorId:actors.studentA.id,operationKind:'TUTOR_TURN' as const,
      canonicalOperationKey:'accepted-before-close',offeringId:offeringA,requestHash:hash('immutable-request'),snapshotHash:hash('immutable-snapshot')};
    const client=await apiPool.connect();
    let committed=false;
    try{
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenants.A]);
      const accepted=await service.acceptOperationInTransaction(client,raceInput);
      assert.equal(accepted.replayed,false);
      const closeResponse=fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
        method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.adminA}`},
        body:JSON.stringify({status:'CLOSED',expectedRevision:1,reason:'Cierre de fin de período'})});
      const waited=await Promise.race([closeResponse.then(()=>false),wait(75).then(()=>true)]);
      assert.equal(waited,true,'period close waits for the in-flight acceptance boundary');
      await client.query('COMMIT');
      committed=true;
      const response=await closeResponse;
      assert.equal(response.status,200);
      assert.equal((await response.json()).period.lifecycleStatus,'CLOSED');
    }finally{
      if(!committed)await client.query('ROLLBACK').catch(()=>undefined);
      client.release();
    }

    const replay=await service.acceptOperation(raceInput);
    assert.equal(replay.replayed,true,'an operation accepted before cutoff can replay after it');
    assert.equal(replay.acceptedAt>0,true);
    await assert.rejects(service.acceptOperation({...raceInput,canonicalOperationKey:'new-after-close'}),
      (error:any)=>error.code==='ACADEMIC_PERIOD_CLOSED','new operation after cutoff is rejected');
    await assert.rejects(service.acceptOperation({...raceInput,offeringId:offeringB}),
      (error:any)=>error.code==='ACADEMIC_OPERATION_ACCEPTANCE_CONFLICT','reusing an actor key for another offering conflicts');
    await assert.rejects(service.acceptOperation({...raceInput,requestHash:hash('changed'),snapshotHash:hash('changed-snapshot')}),
      (error:any)=>error.code==='ACADEMIC_OPERATION_ACCEPTANCE_CONFLICT','same key with changed request/snapshot conflicts');
    const tenantBReceiptCount=await fixture.assertTenantContext(tenants.B,async db=>
      Number((await db.query('SELECT count(*)::int AS count FROM academic_operation_acceptances')).rows[0].count));
    assert.equal(tenantBReceiptCount,0,'forced tenant RLS hides receipts from a different tenant');

    const stale=await fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
      method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.adminA}`},
      body:JSON.stringify({status:'CLOSED',expectedRevision:1,reason:'Repetición con revisión antigua'})});
    assert.equal(stale.status,409,'compare-and-swap rejects stale period revision');
    const reopened=await fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
      method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.adminA}`},
      body:JSON.stringify({status:'ACTIVE',expectedRevision:2,reason:'Reapertura autorizada para corregir'})});
    assert.equal(reopened.status,200);
    const state=await assertTenantContext(tenants.A,async db=>({
      period:(await db.query('SELECT lifecycle_status,lifecycle_revision FROM academic_periods WHERE tenant_id=$1 AND id=$2',[tenants.A,academic.periodA1])).rows[0],
      offering:(await db.query('SELECT status,period_close_previous_status FROM subject_offerings WHERE tenant_id=$1 AND id=$2',[tenants.A,offeringA])).rows[0],
      audit:(await db.query(`SELECT action,metadata FROM audit_events WHERE tenant_id=$1 AND entity='academic_period' AND entity_id=$2 ORDER BY timestamp`,[tenants.A,academic.periodA1])).rows
    }));
    assert.equal(state.period.lifecycle_status,'ACTIVE');
    assert.equal(Number(state.period.lifecycle_revision),3);
    assert.equal(state.offering.status,'ACTIVE','reopening restores only the status closed by period transition');
    assert.equal(state.offering.period_close_previous_status,null);
    assert.deepEqual(state.audit.map((row:any)=>row.action),['CERRAR_PERIODO_ACADEMICO','REABRIR_PERIODO_ACADEMICO']);
    assert.match(JSON.stringify(state.audit[0].metadata),/Cierre de fin de período/);

    const closeAgain=await fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
      method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.adminA}`},
      body:JSON.stringify({status:'CLOSED',expectedRevision:3,reason:'Cierre antes del archivo'})});
    assert.equal(closeAgain.status,200);
    const archived=await fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
      method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.adminA}`},
      body:JSON.stringify({status:'ARCHIVED',expectedRevision:4,reason:'Archivo definitivo del período'})});
    assert.equal(archived.status,200);
    const terminalReopen=await fetch(`${baseUrl}/api/v1/academic/periods/${academic.periodA1}/lifecycle`,{
      method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.adminA}`},
      body:JSON.stringify({status:'ACTIVE',expectedRevision:5,reason:'Intento de reabrir archivo'})});
    assert.equal(terminalReopen.status,409,'archived period is terminal');
  });
  assert.equal(cleanup?.schemaDropped,true,'fixture schema and tenant rows are removed');
});
