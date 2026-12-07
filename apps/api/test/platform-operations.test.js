import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';

function captureCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const separator = pair.indexOf('=');
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(pair.slice(0, separator));
    else jar.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  return jar;
}
function cookieHeader(jar) { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); }

test('AP-11-05 operación agregada, adopción pseudonimizada, estados durables y frontera de permisos', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex'), now = Date.now(), from = now - 7 * 24 * 60 * 60 * 1000, to = now + 1000;
    const tenantA = `ap11op_a_${suffix}`, tenantB = `ap11op_b_${suffix}`;
    const teacherA = `ap11op_teacher_a_${suffix}`, studentA = `ap11op_student_a_${suffix}`;
    const teacherB = `ap11op_teacher_b_${suffix}`, studentB = `ap11op_student_b_${suffix}`;
    const facultyA = `ap11op_fac_a_${suffix}`, facultyB = `ap11op_fac_b_${suffix}`;
    const subjectA = `ap11op_sub_a_${suffix}`, subjectB = `ap11op_sub_b_${suffix}`;
    const draftA = `ap11op_draft_a_${suffix}`, draftB = `ap11op_draft_b_${suffix}`;
    await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,'Operación activa','','ACTIVE',$3,$3),($2,$2,'Operación suspendida','','SUSPENDED',$3,$3)`, [tenantA, tenantB, now]);
    await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
      ($1,$3,$4,'Docente A','docente','local','ACTIVE',$7),($2,$3,$5,'Estudiante A','estudiante','local','ACTIVE',$7),
      ($6,$8,$9,'Docente B','docente','local','ACTIVE',$7),($10,$8,$11,'Estudiante B','estudiante','local','ACTIVE',$7)`,
    [teacherA, studentA, tenantA, `${teacherA}@test.invalid`, `${studentA}@test.invalid`, teacherB, now, tenantB, `${teacherB}@test.invalid`, studentB, `${studentB}@test.invalid`]);
    await ownerPool.query(`INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$3,'Facultad A','FA'),($2,$4,'Facultad B','FB')`, [facultyA, facultyB, tenantA, tenantB]);
    await ownerPool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES
      ($1,$3,$5,'SA','Asignatura A',3),($2,$4,$6,'SB','Asignatura B',3)`, [subjectA, subjectB, tenantA, tenantB, facultyA, facultyB]);
    await ownerPool.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,title,config,version,created_at,updated_at) VALUES
      ($1,$3,$5,$7,'Borrador A','{}',1,$9,$9),($2,$4,$6,$8,'Borrador B','{}',1,$9,$9)`,
    [draftA, draftB, tenantA, tenantB, teacherA, teacherB, subjectA, subjectB, now]);

    const old = from - 2 * 24 * 60 * 60 * 1000;
    await ownerPool.query(`INSERT INTO authoring_operations(id,tenant_id,teacher_id,draft_id,base_revision,scope,request_hash,status,duration_ms,created_at,updated_at,candidate,error_message)
      VALUES('pending_'||$1,$2,$3,$4,1,'WORKSHOP',$5,'PENDING',0,$6,$6,'{"privateCandidate":"CANDIDATE_SECRET"}','PRIVATE_ERROR'),
            ('done1_'||$1,$2,$3,$4,1,'WORKSHOP',$7,'COMPLETED',100,$8,$8,'{}',NULL),
            ('done2_'||$1,$2,$3,$4,1,'WORKSHOP',$9,'COMPLETED',300,$8,$8,'{}',NULL)`,
    [suffix, tenantA, teacherA, draftA, crypto.createHash('sha256').update(`pending${suffix}`).digest('hex'), old,
      crypto.createHash('sha256').update(`done1${suffix}`).digest('hex'), now - 1000,
      crypto.createHash('sha256').update(`done2${suffix}`).digest('hex')]);
    await ownerPool.query(`INSERT INTO workshop_generation_operations(tenant_id,id,draft_id,base_revision,idempotency_key,context_hash,creation_mode,status,request,result,created_at,updated_at)
      VALUES($1,$2,$3,1,'gen-key',$4,'AI','RUNNING','{"privateRequest":"REQUEST_SECRET"}',NULL,$5,$5),
            ($6,$7,$8,1,'gen-key-b',$9,'AI','FAILED','{}','{"privateResult":"RESULT_SECRET"}',$5,$5)`,
    [tenantA, `gen_a_${suffix}`, draftA, crypto.createHash('sha256').update(`genA${suffix}`).digest('hex'), now - 2000,
      tenantB, `gen_b_${suffix}`, draftB, crypto.createHash('sha256').update(`genB${suffix}`).digest('hex')]);

    const fileId = `file_${suffix}`;
    await ownerPool.query(`INSERT INTO files(id,tenant_id,uploaded_by,filename,mime_type,size_bytes,storage_key,created_at)
      VALUES($1,$2,$3,'privado.pdf','application/pdf',12,'private/object-key',$4)`, [fileId, tenantA, teacherA, now]);
    await ownerPool.query(`INSERT INTO document_jobs(id,tenant_id,file_id,status,result,error,created_at,updated_at,completed_at)
      VALUES($1,$2,$3,'PROCESSING','{"privateDocument":"DOC_SECRET"}','PRIVATE_DOC_ERROR',$4,$4,NULL)`, [`doc_${suffix}`, tenantA, fileId, now]);
    await ownerPool.query(`INSERT INTO knowledge_ingestions(tenant_id,id,subject_id,actor_id,request_id,payload_sha256,file_id,source_id,stage,status,error_code,created_at,updated_at,completed_at)
      VALUES($1,$2,$3,$4,'ingest-request',$5,NULL,NULL,'FAILED','FAILED','PRIVATE_INGEST_ERROR',$6,$6,$6)`,
    [tenantB, `ingest_${suffix}`, subjectB, teacherB, crypto.createHash('sha256').update(`payload${suffix}`).digest('hex'), now - 500]);
    await ownerPool.query(`INSERT INTO subject_tutor_turn_operations(tenant_id,user_id,request_id,subject_id,conversation_id,student_message,message_sha256,status,response_json,created_at,updated_at)
      VALUES($1,$2,$3,$4,NULL,'PRIVATE_STUDENT_MESSAGE',$5,'UNKNOWN','{"privateResponse":"TUTOR_SECRET"}',$6,$6)`,
    [tenantA, studentA, `turn_${suffix}`, subjectA, crypto.createHash('sha256').update(`message${suffix}`).digest('hex'), now - 500]);
    await ownerPool.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at,processed_at)
      VALUES($1,$2,'test_paused_queue','{"privatePayload":"OUTBOX_SECRET"}','PENDING',$3,NULL),
            ($4,$5,'test_suspended_tenant','{}','PUBLISHED',$6,$6)`, [`out_pending_${suffix}`, tenantA, old, `out_pub_${suffix}`, tenantB, now - 100]);

    const keyShared = crypto.createHash('sha256').update(`shared student ${suffix}`).digest('hex');
    const keySecond = crypto.createHash('sha256').update(`second student ${suffix}`).digest('hex');
    const keyB = crypto.createHash('sha256').update(`student B ${suffix}`).digest('hex');
    for (const [index, tenantId, key, origin, acceptedAt] of [
      [0, tenantA, keyShared, 'WORKSHOP', now - 400], [1, tenantA, keyShared, 'TUTOR', now - 300],
      [2, tenantA, keySecond, 'REINFORCEMENT', now - 200], [3, tenantB, keyB, 'WORKSHOP', now - 100]
    ]) {
      const interactionId = `inter_${suffix}_${index}`;
      await ownerPool.query(`INSERT INTO "${platformSchemaName}".student_interaction_receipts
        (tenant_id,interaction_id,student_key,origin,resource_id,request_hash,accepted_at,recorded_at,license_period_id,period_resolution,activation_created)
        VALUES($1,$2,$3,$4,$5,$6,$7,$7,NULL,'NO_ACTIVE_PERIOD',false)`,
      [tenantId, interactionId, key, origin, `resource_${index}`, crypto.createHash('sha256').update(interactionId).digest('hex'), acceptedAt]);
    }
    await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,estimated_cost_usd,created_at,simulated)
      VALUES($1,$2,'tutor','fixture','latency-a',1,1,0,20,0,$3,false),($4,$2,'tutor','fixture','latency-b',1,1,0,100,0,$3,false),
            ($5,$2,'tutor','fixture','latency-simulated',1,1,0,9999,0,$3,true)`, [`lat_a_${suffix}`, tenantA, now - 250, `lat_b_${suffix}`, `lat_sim_${suffix}`]);
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const account = { username: `ap11operations_${suffix}`, password: 'AP11-operations-test-password-2026!' };
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43159' });
      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
      const jar = new Map();
      try {
        const base = `http://127.0.0.1:${server.address().port}`, origin = 'http://127.0.0.1:43159';
        const request = async (url, cookies = jar) => {
          const headers = new Headers({ origin }); if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const response = await fetch(`${base}${url}`, { headers }); captureCookies(response.headers, cookies);
          return { response, body: await response.clone().json().catch(() => null) };
        };
        assert.equal((await request(`/api/v1/platform/analytics/operations?from=${from}&to=${to}`, new Map())).response.status, 401);
        const login = await fetch(`${base}/api/v1/platform/auth/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(account) });
        assert.equal(login.status, 200); captureCookies(login.headers, jar);
        const loginBody = await login.clone().json();
        const response = await request(`/api/v1/platform/analytics/operations?from=${from}&to=${to}`);
        assert.equal(response.response.status, 200, JSON.stringify(response.body));
        assert.equal(response.response.headers.get('cache-control'), 'no-store');
        assert.equal(response.body.window.from, from); assert.equal(response.body.window.to, to);
        const a = response.body.tenants.find(row => row.tenantId === tenantA), b = response.body.tenants.find(row => row.tenantId === tenantB);
        assert.equal(a.status, 'ACTIVE'); assert.equal(a.operations.authoring.pending, 1); assert.equal(a.operations.authoring.completedInWindow, 2);
        assert.equal(a.operations.authoring.p50DurationMs, 100); assert.equal(a.operations.authoring.p95DurationMs, 300);
        assert.equal(a.operations.workshopGeneration.pending, 1); assert.equal(a.operations.documentExtraction.pending, 1);
        assert.equal(a.operations.courseKnowledge.failedInWindow, 0); assert.equal(a.operations.tutorTurns.unknownInWindow, 1);
        assert.equal(a.operations.outboxPublication.pendingPublication, 1); assert.equal(a.adoption.activeStudents, 2);
        assert.equal(a.adoption.workshopStudents, 1); assert.equal(a.adoption.tutorStudents, 1);
        assert.equal(a.adoption.reinforcementStudents, 1); assert.equal(a.adoption.interactions, 3);
        assert.equal(a.aiLatency.samples, 2); assert.equal(a.aiLatency.p50Ms, 20); assert.equal(a.aiLatency.p95Ms, 100);
        assert.equal(b.status, 'SUSPENDED'); assert.equal(b.operations.workshopGeneration.failedInWindow, 1);
        assert.equal(b.operations.outboxPublication.pendingPublication, 0);
        assert.equal(response.body.quality.accountActivity, 'NOT_AVAILABLE');
        const encoded = JSON.stringify(response.body);
        for (const secret of [keyShared, keySecond, keyB, 'CANDIDATE_SECRET', 'PRIVATE_ERROR', 'REQUEST_SECRET', 'RESULT_SECRET',
          'DOC_SECRET', 'PRIVATE_DOC_ERROR', 'PRIVATE_INGEST_ERROR', 'PRIVATE_STUDENT_MESSAGE', 'TUTOR_SECRET', 'OUTBOX_SECRET']) assert.ok(!encoded.includes(secret), `DTO no filtra ${secret}`);

        const tenantOnly = await request(`/api/v1/platform/analytics/operations?tenantId=${tenantA}&from=${from}&to=${to}`);
        assert.equal(tenantOnly.body.tenantCount, 1); assert.deepEqual(tenantOnly.body.tenants.map(row => row.tenantId), [tenantA]);
        assert.equal((await request(`/api/v1/platform/analytics/operations?tenantId=missing_${suffix}&from=${from}&to=${to}`)).response.status, 404);
        assert.equal((await request(`/api/v1/platform/analytics/operations?from=${from}&to=${to + 94 * 24 * 60 * 60 * 1000}`)).response.status, 400);

        await assert.rejects(runtimePool.query(`SELECT student_key FROM "${platformSchemaName}".student_interaction_receipts`), error => error.code === '42501');
        await assert.rejects(runtimePool.query(`SELECT status FROM "${schemaName}".authoring_operations`), error => error.code === '42501');
        await assert.rejects(runtimePool.query(`SELECT payload FROM "${schemaName}".outbox_events`), error => error.code === '42501');
        await assert.rejects(runtimePool.query(`SELECT student_message FROM "${schemaName}".subject_tutor_turn_operations`), error => error.code === '42501');
        await assert.rejects(runtimePool.query(`SELECT result FROM "${schemaName}".document_jobs`), error => error.code === '42501');
        await assert.rejects(runtimePool.query('SET ROLE platform_operations_owner'), error => error.code === '42501');
      } finally { await new Promise(resolve => server.close(resolve)); }
    });
  });
});
