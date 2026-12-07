import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RosterImportPreviewReceiptSchema } from '@plataforma/contracts';
import { withMtFixture } from './helpers/mt-fixture.js';

test('IM01c-T01 preview durable, idempotente, aislado y con purga PII', { timeout: 180000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { apiPool, baseUrl, tenants, tokens, academic, assertTenantContext, schemaName } = fixture;
    const suffix = crypto.randomBytes(6).toString('hex');
    const offeringId = `im01c_off_${suffix}`;
    const requestId = `im01c_req_${suffix}`;
    const adminHeaders = { 'Content-Type':'application/json', Authorization:`Bearer ${tokens.adminA}` };
    const now = Date.now();

    await assertTenantContext(tenants.A, async client => {
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'PREPARING',7,$5,$6,$6)`,
        [offeringId,tenants.A,academic.subjectA,academic.periodA1,fixture.actors.adminA.id,now]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED'
        WHERE tenant_id=$1 AND id=$2`,[tenants.A,academic.sectionA,offeringId]);
    });

    const before = await assertTenantContext(tenants.A, async client => {
      const base = await client.query(`SELECT
        (SELECT count(*)::int FROM users WHERE tenant_id=$1) AS users,
        (SELECT count(*)::int FROM enrollments WHERE tenant_id=$1) AS enrollments,
        (SELECT count(*)::int FROM class_sections WHERE tenant_id=$1) AS sections`,[tenants.A]);
      const license = await apiPool.query(`SELECT count(*)::int AS n FROM "${schemaName}_platform_control".license_activations WHERE tenant_id=$1`,[tenants.A]);
      return { ...base.rows[0], licenses:license.rows[0].n };
    });

    const csvContent = `email,name,role,subjectCode\nstudent-${suffix}@mt-a.test,Good Student,estudiante,${academic.subjectCode}\n=1+1,"=2+2, Dangerous",estudiante,${academic.subjectCode}`;
    const body = { requestId, offeringId, expectedOfferingRevision:7, csvContent, delimiter:',', defaultRole:'estudiante', groupRoleMappings:{} };
    const create = () => fetch(`${baseUrl}/api/v1/academic/roster/imports/preview`,{method:'POST',headers:adminHeaders,body:JSON.stringify(body)});

    const first = await create();
    assert.equal(first.status,201);
    const firstData = await first.json();
    const job = firstData.job;
    assert.equal(job.status,'PREVIEW_READY');
    assert.deepEqual(job.counts,{totalRows:2,readyRows:1,noOpRows:0,conflictRows:1,userCreates:1,enrollments:1,teacherAssignments:0});
    assert.equal(job.rowsAvailable,true);

    const replay = await create();
    assert.equal(replay.status,201);
    assert.equal((await replay.json()).job.id,job.id,'misma key y mismo hash reusa el recibo');
    const changed = await fetch(`${baseUrl}/api/v1/academic/roster/imports/preview`,{method:'POST',headers:adminHeaders,body:JSON.stringify({...body,csvContent:csvContent+'\n'})});
    assert.equal(changed.status,409,'misma key y payload distinto se rechaza');

    const forbiddenRole = await fetch(`${baseUrl}/api/v1/academic/roster/imports/preview`,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokens.teacherA}`},body:JSON.stringify(body)
    });
    assert.equal(forbiddenRole.status,403);

    const firstPage = await fetch(`${baseUrl}/api/v1/academic/roster/imports/${job.id}/rows?limit=1`,{headers:adminHeaders});
    assert.equal(firstPage.status,200);
    const firstRows = await firstPage.json();
    assert.equal(firstRows.rows.length,1);
    assert.equal(firstRows.rows[0].rowNumber,2);
    assert.equal(firstRows.rows[0].actions[0].email,`student-${suffix}@mt-a.test`);
    assert.equal(firstRows.nextCursor,2);
    const secondPage = await fetch(`${baseUrl}/api/v1/academic/roster/imports/${job.id}/rows?cursor=2&limit=1`,{headers:adminHeaders});
    assert.equal(secondPage.status,200);
    const secondRows = await secondPage.json();
    assert.equal(secondRows.rows.length,1);
    assert.equal(secondRows.rows[0].rowNumber,3);
    assert.equal(secondRows.rows[0].outcome,'CONFLICT');
    assert.equal(secondRows.nextCursor,null);

    const exportResponse = await fetch(`${baseUrl}/api/v1/academic/roster/imports/${job.id}/errors`,{headers:adminHeaders});
    assert.equal(exportResponse.status,200);
    const exportCsv = Buffer.from(await exportResponse.arrayBuffer()).toString('utf8');
    assert.ok(exportCsv.startsWith('\uFEFF'));
    assert.match(exportCsv, /'=1\+1/u,'neutraliza fórmula iniciada en el correo');
    assert.match(exportCsv, /"'=2\+2, Dangerous"/u,'escapa delimitadores después de neutralizar fórmula');

    const foreignJob = await fetch(`${baseUrl}/api/v1/academic/roster/imports/${job.id}`,{
      headers:{Authorization:`Bearer ${tokens.adminB}`}
    });
    assert.equal(foreignJob.status,404,'un job de tenant A es opaco para tenant B');
    const foreignRows = await fetch(`${baseUrl}/api/v1/academic/roster/imports/${job.id}/rows`,{
      headers:{Authorization:`Bearer ${tokens.adminB}`}
    });
    assert.equal(foreignRows.status,404);

    const persisted = await assertTenantContext(tenants.A, async client => {
      const raw = await client.query(`SELECT email,person_name,actions,conflicts FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2 ORDER BY row_number`,[tenants.A,job.id]);
      const jobs = await client.query('SELECT request_sha256,csv_sha256,options_sha256,total_rows FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2',[tenants.A,job.id]);
      const academic = await client.query(`SELECT
        (SELECT count(*)::int FROM users WHERE tenant_id=$1) AS users,
        (SELECT count(*)::int FROM enrollments WHERE tenant_id=$1) AS enrollments,
        (SELECT count(*)::int FROM class_sections WHERE tenant_id=$1) AS sections`,[tenants.A]);
      const license = await apiPool.query(`SELECT count(*)::int AS n FROM "${schemaName}_platform_control".license_activations WHERE tenant_id=$1`,[tenants.A]);
      return { rows:raw.rows,jobs:jobs.rows[0],academic:academic.rows[0],licenses:license.rows[0].n };
    });
    assert.equal(persisted.rows.length,2);
    assert.deepEqual(Object.keys(persisted.rows[0].actions[0]).sort(),['role','type'],'action JSON omite email y nombre');
    assert.equal(persisted.jobs.total_rows,2);
    assert.deepEqual(persisted.academic,{users:before.users,enrollments:before.enrollments,sections:before.sections},'crear preview no modifica users, matrículas o secciones');
    assert.equal(persisted.licenses,before.licenses,'crear preview no consume licencias');
    assert.ok(persisted.jobs.request_sha256 && persisted.jobs.csv_sha256 && persisted.jobs.options_sha256);

    const badOffering = await fetch(`${baseUrl}/api/v1/academic/roster/imports/preview`,{
      method:'POST',headers:adminHeaders,body:JSON.stringify({...body,requestId:`${requestId}_stale`,expectedOfferingRevision:8})
    });
    assert.equal(badOffering.status,409,'revisión de offering obsoleta no se persiste');

    await assertTenantContext(tenants.A,client=>client.query(`UPDATE roster_import_jobs SET expires_at=$3,pii_expires_at=$4 WHERE tenant_id=$1 AND id=$2`,
      [tenants.A,job.id,Date.now()-1,Date.now()+24*60*60*1000]));
    const expiredRows = await fetch(`${baseUrl}/api/v1/academic/roster/imports/${job.id}/rows`,{headers:adminHeaders});
    assert.equal(expiredRows.status,410,'preview vence a las 24 horas');
    const stillRetained = await assertTenantContext(tenants.A,client=>client.query('SELECT count(*)::int AS n FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2',[tenants.A,job.id]));
    assert.equal(stillRetained.rows[0].n,2,'la PII permanece hasta el plazo de siete días');

    await assertTenantContext(tenants.A,client=>client.query('UPDATE roster_import_jobs SET pii_expires_at=$3 WHERE tenant_id=$1 AND id=$2',[tenants.A,job.id,Date.now()-1]));
    const purge = await fetch(`${baseUrl}/api/v1/lifecycle/retention/purge-expired`,{method:'POST',headers:adminHeaders});
    assert.equal(purge.status,200);
    const purgeData = await purge.json();
    assert.equal(purgeData.purgedRosterPiiCount,2);
    const retainedReceipt = await assertTenantContext(tenants.A,client=>client.query('SELECT request_sha256,total_rows,status FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2',[tenants.A,job.id]));
    assert.equal(retainedReceipt.rowCount,1,'el recibo agregado permanece después de la purga PII');
    assert.equal(retainedReceipt.rows[0].total_rows,2);
    const piiAfterPurge = await assertTenantContext(tenants.A,client=>client.query('SELECT count(*)::int AS n FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2',[tenants.A,job.id]));
    assert.equal(piiAfterPurge.rows[0].n,0);

    const cleanupJobs = await assertTenantContext(tenants.A,client=>client.query('DELETE FROM roster_import_jobs WHERE tenant_id=$1 RETURNING id',[tenants.A]));
    assert.ok(cleanupJobs.rowCount >= 1,'limpia fixtures importados antes del teardown del tenant');
    const cleanupRows = await assertTenantContext(tenants.A,client=>client.query('SELECT count(*)::int AS n FROM roster_import_rows WHERE tenant_id=$1',[tenants.A]));
    assert.equal(cleanupRows.rows[0].n,0);
  });

  assert.equal(cleanup.deletedFixtureTenants,2);
  assert.equal(cleanup.schemaDropped,true);
  for(const counts of Object.values(cleanup.residuals)) assert.deepEqual(counts,{users:0,periods:0,auth_sessions:0,faculties:0,subjects:0,class_sections:0});
});

test('IM02b-T03: receipt acepta el ciclo de vida del worker y rechaza estados desconocidos', () => {
  const receipt = {
    id:'rimp_contract_123',requestId:'request-1234',status:'PREVIEW_READY',offeringId:'offering_123',offeringRevision:1,
    counts:{totalRows:1,readyRows:1,noOpRows:0,conflictRows:0,userCreates:0,enrollments:0,teacherAssignments:0},
    createdAt:1,expiresAt:2,piiExpiresAt:3,rowsAvailable:true
  };
  for(const status of ['PREVIEW_READY','QUEUED','RUNNING','PARTIAL','COMPLETED','CANCELLED','FAILED','EXPIRED']) {
    assert.equal(RosterImportPreviewReceiptSchema.parse({...receipt,status}).status,status);
  }
  assert.throws(()=>RosterImportPreviewReceiptSchema.parse({...receipt,status:'UNKNOWN'}));
});
