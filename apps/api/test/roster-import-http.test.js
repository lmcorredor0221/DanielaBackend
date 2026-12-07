import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withMtFixture } from './helpers/mt-fixture.js';

const makeKey = tag => `${tag}_${crypto.randomBytes(12).toString('hex')}`;

test('IM02c-T01: apply/cancel/retry transaccionales, idempotentes y aislados por tenant', { timeout: 240000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { apiPool, baseUrl, tenants, tokens, actors, academic, assertTenantContext } = fixture;
    const suffix = crypto.randomBytes(6).toString('hex');
    const offeringId = `im02c_off_${suffix}`;
    const adminHeaders = { 'Content-Type':'application/json', Authorization:`Bearer ${tokens.adminA}` };
    const teacherHeaders = { 'Content-Type':'application/json', Authorization:`Bearer ${tokens.teacherA}` };
    const adminBHeaders = { 'Content-Type':'application/json', Authorization:`Bearer ${tokens.adminB}` };
    const now = Date.now();

    await assertTenantContext(tenants.A, async client => {
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',7,$5,$6,$6)`,
        [offeringId,tenants.A,academic.subjectA,academic.periodA1,actors.adminA.id,now]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED'
        WHERE tenant_id=$1 AND id=$2`,[tenants.A,academic.sectionA,offeringId]);
    });

    const createPreview = async tag => {
      const response = await fetch(`${baseUrl}/api/v1/academic/roster/imports/preview`, {
        method:'POST', headers:adminHeaders,
        body:JSON.stringify({
          requestId:`im02c_${tag}_${suffix}`,
          offeringId,
          expectedOfferingRevision:7,
          csvContent:`email,name,role,subjectCode,sectionId\n${tag}-${suffix}@mt-a.test,${tag} Student,estudiante,${academic.subjectCode},${academic.sectionA}`,
          delimiter:',', defaultRole:'estudiante', groupRoleMappings:{}
        })
      });
      assert.equal(response.status,201,`preview ${tag}`);
      return (await response.json()).job;
    };
    const post = (jobId, action, body, headers=adminHeaders) => fetch(
      `${baseUrl}/api/v1/academic/roster/imports/${jobId}/${action}`,
      { method:'POST', headers, body:JSON.stringify(body) }
    );
    const outboxCount = async jobId => assertTenantContext(tenants.A, async client => Number((await client.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND event_type='roster_import' AND payload->>'jobId'=$2`,
      [tenants.A,jobId])).rows[0].n));

    const applyJob = await createPreview('apply');
    const applyBody = { idempotencyKey:makeKey('apply'), expectedOfferingRevision:7 };
    const apply = await post(applyJob.id,'apply',applyBody);
    assert.equal(apply.status,202);
    const applyData = await apply.json();
    assert.equal(applyData.success,true);
    assert.equal(applyData.job.status,'QUEUED');
    const firstEventCount = await outboxCount(applyJob.id);
    assert.equal(firstEventCount,1);

    const applyReplay = await post(applyJob.id,'apply',applyBody);
    assert.equal(applyReplay.status,202);
    assert.equal(applyReplay.headers.get('idempotency-replayed'),'true');
    assert.deepEqual(await applyReplay.json(),applyData);
    assert.equal(await outboxCount(applyJob.id),firstEventCount,'replay no agrega otro evento al outbox');
    const applyMismatch = await post(applyJob.id,'apply',{...applyBody,expectedOfferingRevision:8});
    assert.equal(applyMismatch.status,409,'la misma clave ligada a otro payload se rechaza');

    const forbiddenTeacher = await post(applyJob.id,'apply',applyBody,teacherHeaders);
    assert.equal(forbiddenTeacher.status,403,'docente no tiene permiso de administrar importaciones');
    const foreignApply = await post(applyJob.id,'apply',applyBody,adminBHeaders);
    assert.equal(foreignApply.status,404,'otro tenant no puede descubrir el job');

    const { RosterImportService } = await import('../dist/application/roster-import.service.js');
    const service = new RosterImportService(apiPool);
    await assert.rejects(
      service.apply(tenants.A,'actor_revoked_or_missing',applyJob.id,7,Date.now(),{idempotencyKey:applyBody.idempotencyKey}),
      error => error.code === 'ACTOR_FORBIDDEN',
      'el actor se valida antes de devolver el recibo idempotente'
    );

    const cancelJob = await createPreview('cancel');
    const cancelApply = await post(cancelJob.id,'apply',{idempotencyKey:makeKey('cancel_apply'),expectedOfferingRevision:7});
    assert.equal(cancelApply.status,202);
    const cancelApplyData = await cancelApply.json();
    const cancelBody = { idempotencyKey:makeKey('cancel'), expectedLeaseGeneration:cancelApplyData.job.leaseGeneration, reason:'WRONG_FILE' };
    const cancel = await post(cancelJob.id,'cancel',cancelBody);
    assert.equal(cancel.status,202);
    const cancelData = await cancel.json();
    assert.equal(cancelData.job.status,'CANCELLED');
    assert.equal(cancelData.job.leaseGeneration,cancelBody.expectedLeaseGeneration+1);
    const cancelReplay = await post(cancelJob.id,'cancel',cancelBody);
    assert.equal(cancelReplay.headers.get('idempotency-replayed'),'true');
    assert.deepEqual(await cancelReplay.json(),cancelData);
    const cancelMismatch = await post(cancelJob.id,'cancel',{...cancelBody,reason:'OTHER'});
    assert.equal(cancelMismatch.status,409);

    const retryJob = await createPreview('retry');
    await assertTenantContext(tenants.A,client=>client.query(
      `UPDATE roster_import_jobs SET status='FAILED',failure_code='WORKER_TRANSIENT_EXHAUSTED',lease_generation=4,updated_at=$3
        WHERE tenant_id=$1 AND id=$2`,[tenants.A,retryJob.id,Date.now()]));
    const retryBody = { idempotencyKey:makeKey('retry'), expectedLeaseGeneration:4 };
    const retry = await post(retryJob.id,'retry',retryBody);
    assert.equal(retry.status,202);
    const retryData = await retry.json();
    assert.equal(retryData.job.status,'QUEUED');
    assert.equal(retryData.job.leaseGeneration,5);
    const retryEvents = await outboxCount(retryJob.id);
    assert.equal(retryEvents,1);
    const retryReplay = await post(retryJob.id,'retry',retryBody);
    assert.equal(retryReplay.headers.get('idempotency-replayed'),'true');
    assert.deepEqual(await retryReplay.json(),retryData);
    assert.equal(await outboxCount(retryJob.id),retryEvents,'retry replay no duplica el evento');
    const retryMismatch = await post(retryJob.id,'retry',{...retryBody,expectedLeaseGeneration:3});
    assert.equal(retryMismatch.status,409,'payload de retry diferente con la misma clave da 409');
    const retryExtra = await post(retryJob.id,'retry',{...retryBody,unexpected:'value'});
    assert.equal(retryExtra.status,400,'el contrato retry rechaza propiedades desconocidas');

    const permanentJob = await createPreview('permanent');
    await assertTenantContext(tenants.A,client=>client.query(
      `UPDATE roster_import_jobs SET status='FAILED',failure_code='WORKER_PERMANENT_FAILURE',updated_at=$3
        WHERE tenant_id=$1 AND id=$2`,[tenants.A,permanentJob.id,Date.now()]));
    const permanentRetry = await post(permanentJob.id,'retry',{idempotencyKey:makeKey('permanent'),expectedLeaseGeneration:0});
    assert.equal(permanentRetry.status,409,'un fallo permanente no se puede reintentar');

    const durable = await assertTenantContext(tenants.A,async client=>{
      const rows=await client.query(`SELECT job_id,action,payload_sha256,response_body::text AS body,status_code
        FROM roster_import_operation_receipts WHERE tenant_id=$1 AND job_id = ANY($2::varchar[]) ORDER BY job_id,action`,
        [tenants.A,[applyJob.id,cancelJob.id,retryJob.id]]);
      const audit=await client.query(`SELECT entity_id,action,metadata::text AS metadata FROM audit_events
        WHERE tenant_id=$1 AND entity='roster_import' AND entity_id = ANY($2::varchar[])`,[tenants.A,[applyJob.id,cancelJob.id,retryJob.id]]);
      return {rows:rows.rows,audit:audit.rows};
    });
    const expectedActions=[`${applyJob.id}:APPLY`,`${cancelJob.id}:APPLY`,`${cancelJob.id}:CANCEL`,`${retryJob.id}:RETRY`].sort();
    const receiptPairs=durable.rows.map(row=>`${row.job_id}:${row.action}`).sort();
    const auditPairs=durable.audit.map(row=>`${row.entity_id}:${row.action.replace('ROSTER_IMPORT_','')}`).sort();
    assert.deepEqual(receiptPairs,expectedActions,'se conserva exactamente un recibo por cada APPLY/CANCEL/RETRY aceptado');
    assert.deepEqual(auditPairs,expectedActions,'la auditoría se registra atómicamente una vez por cada acción aceptada');
    assert.ok(durable.rows.every(row=>!row.body.includes(`${suffix}@mt-a.test`)),'recibos no contienen emails');
    assert.ok(durable.audit.every(row=>!row.metadata.includes(`${suffix}@mt-a.test`)),'auditoría no contiene PII');
    const foreignReceipts=await assertTenantContext(tenants.B,client=>client.query(
      'SELECT count(*)::int AS n FROM roster_import_operation_receipts WHERE tenant_id=$1',[tenants.B]));
    assert.equal(foreignReceipts.rows[0].n,0,'tenant B no observa recibos de tenant A');
  });

  assert.equal(cleanup.deletedFixtureTenants,2);
  assert.equal(cleanup.schemaDropped,true);
  for(const counts of Object.values(cleanup.residuals)) assert.deepEqual(counts,{users:0,periods:0,auth_sessions:0,faculties:0,subjects:0,class_sections:0});
});

test('IM02c-T02: contratos de operación strict y revisión versionada', async () => {
  const {
    RosterImportApplyRequestSchema,
    RosterImportCancelRequestSchema,
    RosterImportRetryRequestSchema,
    RosterImportPreviewReceiptSchema,
    RosterImportOperationResponseSchema
  } = await import('@plataforma/contracts');
  assert.ok(RosterImportApplyRequestSchema.safeParse({idempotencyKey:makeKey('apply'),expectedOfferingRevision:1}).success);
  assert.ok(!RosterImportApplyRequestSchema.safeParse({idempotencyKey:'short',expectedOfferingRevision:1}).success);
  assert.ok(RosterImportCancelRequestSchema.safeParse({idempotencyKey:makeKey('cancel'),expectedLeaseGeneration:0,reason:'USER_REQUESTED'}).success);
  assert.ok(RosterImportRetryRequestSchema.safeParse({idempotencyKey:makeKey('retry'),expectedLeaseGeneration:0}).success);
  assert.ok(!RosterImportRetryRequestSchema.safeParse({idempotencyKey:makeKey('retry'),expectedLeaseGeneration:0,rowIds:['row-1']}).success);
  assert.equal(RosterImportPreviewReceiptSchema.parse({
    id:'job_123',requestId:'request_123',status:'PREVIEW_READY',offeringId:'offering_1',offeringRevision:1,
    counts:{totalRows:0,readyRows:0,noOpRows:0,conflictRows:0,userCreates:0,enrollments:0,teacherAssignments:0},
    createdAt:1,expiresAt:2,piiExpiresAt:3,rowsAvailable:true
  }).leaseGeneration,0);
  assert.ok(RosterImportOperationResponseSchema.safeParse({success:true,job:{id:'job_1',status:'QUEUED',leaseGeneration:0,
    nextRowNumber:2,totalRows:1,failureCode:null,retryable:false}}).success);
});
