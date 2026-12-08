import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import {
  OutboxService,
  OutboxWorker,
  getHandler,
  listRegisteredEventTypes,
  executeJob,
  registerBossWorkers
} from '../dist/jobs/index.js';
import { startWorker, stopWorker } from '../dist/worker.js';
import { app as apiApp } from '../dist/server.js';
import { issueTestAccessToken } from './helpers/session-token.js';

async function closeServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
import { idempotencyMiddleware } from '../dist/http/idempotency.js';
import { PgRateLimitStore } from '../dist/http/rate-limit.js';

test('T043 - Jobs, Outbox Transaccional, Worker Resiliente, Idempotencia y Rate Limit Postgres', async t => {
  const testServers = new Set();
  let workerRuntime = null;
  t.after(async () => {
    if (workerRuntime?.server?.listening) await stopWorker(workerRuntime);
    for (const server of testServers) await closeServer(server);
    await closeDbPool();
  });
  t.mock.method(AiRuntime,'dispatch',async()=>({status:'COMPLETED',modelMetadata:{provider:'fixture',model:'fixture'},output:{reply:JSON.stringify({criteriaAlignment:[{criterionId:'c1',status:'MISSING',confidence:99}],extractedClaims:[],detectedMisconceptions:[]})}}));
  const pool = getDbPool();
  const tenantId = `tnt_jobs_${Date.now()}`;
  const now = Date.now();

  // Sembrar tenant base para FKs
  await pool.query(
    `INSERT INTO tenants (
      id, slug, name, domain, data_protection_mode, zero_data_retention, status, branding, regional, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, '{}', '{}', $8, $9)
    ON CONFLICT (id) DO NOTHING;`,
    [tenantId, `slug-jobs-${Date.now()}`, 'Jobs Tenant', `jobs-${Date.now()}.edu`, 'MINORS_STRICT_LEY1581', true, 'ACTIVE', now, now]
  );

  // =========================================================================
  // 1. OutboxService: Atomicidad transaccional
  // =========================================================================
  // A. Si la transacción hace ROLLBACK, el evento no debe existir
  const clientRollback = await pool.connect();
  try {
    await clientRollback.query('BEGIN;');
    await OutboxService.add(clientRollback, {
      id: `evt_abort_${Date.now()}`,
      tenantId,
      eventType: 'evaluate_evidence',
      payload: { message: 'Este mensaje debe abortar' }
    });
    await clientRollback.query('ROLLBACK;');
  } finally {
    clientRollback.release();
  }

  const checkAbort = await pool.query('SELECT * FROM outbox_events WHERE id LIKE $1;', [`evt_abort_%`]);
  assert.equal(checkAbort.rows.length, 0, 'El evento abortado no debe existir en outbox_events');

  // B. Si la transacción hace COMMIT, el evento queda en PENDING
  const okEventId = `evt_ok_${Date.now()}`;
  const clientCommit = await pool.connect();
  try {
    await clientCommit.query('BEGIN;');
    await OutboxService.add(clientCommit, {
      id: okEventId,
      tenantId,
      eventType: 'evaluate_evidence',
      payload: { evidenceId: 'evi_100', score: 5.0 }
    });
    await clientCommit.query('COMMIT;');
  } finally {
    clientCommit.release();
  }

  const checkOk = await pool.query('SELECT * FROM outbox_events WHERE id = $1;', [okEventId]);
  assert.equal(checkOk.rows.length, 1);
  assert.equal(checkOk.rows[0].status, 'PENDING');

  // =========================================================================
  // 2. OutboxWorker: Caída a mitad del lote => Reanudación exacta sin duplicar
  // =========================================================================
  const batchPrefix = `batch_${Date.now()}`;
  for (let i = 1; i <= 4; i++) {
    await OutboxService.add(pool, {
      id: `${batchPrefix}_${i}`,
      tenantId,
      eventType: 'evaluate_evidence',
      payload: { seq: i },
      createdAt: now + i * 10
    });
  }

  const sentJobs = [];
  let shouldCrashOnThird = true;

  const mockBoss = {
    async send(queue, data) {
      if (shouldCrashOnThird && data.seq === 3) {
        throw new Error('Fallo simulado: Worker muere durante el procesamiento del evento 3');
      }
      sentJobs.push({ queue, eventId: data.eventId, seq: data.seq });
      return 'job_id_' + data.eventId;
    }
  };

  const worker = new OutboxWorker(pool, mockBoss, { batchSize: 10, maxRetries: 3, tenantId, eventTypes: ['evaluate_evidence'] });

  // Primera ejecución: Debe procesar los eventos 1 y 2, y fallar en el 3
  let errorThrown = false;
  try {
    await worker.processBatch();
  } catch (err) {
    errorThrown = true;
    assert.ok(err.message.includes('Worker muere durante el procesamiento del evento 3'));
  }
  assert.ok(errorThrown, 'El worker debió propagar la excepción');

  // Comprobamos estado en BD:
  const resEvt1 = await pool.query('SELECT status FROM outbox_events WHERE id = $1;', [`${batchPrefix}_1`]);
  const resEvt2 = await pool.query('SELECT status FROM outbox_events WHERE id = $1;', [`${batchPrefix}_2`]);
  assert.equal(resEvt1.rows[0].status, 'PUBLISHED');
  assert.equal(resEvt2.rows[0].status, 'PUBLISHED');

  // Evento 3 y 4 deben seguir en PENDING
  const resEvt3 = await pool.query('SELECT status, retry_count FROM outbox_events WHERE id = $1;', [`${batchPrefix}_3`]);
  const resEvt4 = await pool.query('SELECT status FROM outbox_events WHERE id = $1;', [`${batchPrefix}_4`]);
  assert.equal(resEvt3.rows[0].status, 'PENDING');
  assert.equal(resEvt3.rows[0].retry_count, 1);
  assert.equal(resEvt4.rows[0].status, 'PENDING');

  // Segunda ejecución: Se reanuda el worker sin fallos
  shouldCrashOnThird = false;
  const secondBatchCount = await worker.processBatch();
  assert.ok(secondBatchCount >= 2, 'Debió procesar los eventos restantes');

  // Verificamos que todos los eventos del lote quedaron PUBLISHED
  const allEvents = await pool.query(
    "SELECT id, status FROM outbox_events WHERE id LIKE $1 ORDER BY id ASC;",
    [`${batchPrefix}_%`]
  );
  assert.equal(allEvents.rows.length, 4);
  assert.ok(allEvents.rows.every((r) => r.status === 'PUBLISHED'));

  // Verificamos que no hubo duplicaciones en el bus para los eventos de este lote
  const batchJobs = sentJobs.filter((j) => j.eventId && j.eventId.startsWith(batchPrefix));
  const uniqueSeqs = new Set(batchJobs.map((j) => j.seq));
  assert.equal(uniqueSeqs.size, 4, 'Cada evento fue enviado al bus una sola vez');

  // An institution-local worker may publish only its institution's allowed event types.
  const scopedPrefix = `scope_${Date.now()}`;
  const scopedEvaluationId = `${scopedPrefix}_evaluation`;
  const scopedNotificationId = `${scopedPrefix}_notification`;
  await OutboxService.add(pool, { id: scopedEvaluationId, tenantId, eventType: 'evaluate_evidence', payload: { scope: scopedPrefix } });
  await OutboxService.add(pool, { id: scopedNotificationId, tenantId, eventType: 'notify', payload: { scope: scopedPrefix } });
  const scopedDispatches = [];
  const scopedWorker = new OutboxWorker(pool, { async send(queue, data) { scopedDispatches.push({ queue, data }); return 'scoped-job'; } },
    { batchSize: 10, tenantId, eventTypes: ['evaluate_evidence'], queuePrefix: 'local_inst_andina_' });
  await scopedWorker.processBatch();
  assert.ok(scopedDispatches.some(entry => entry.data.eventId === scopedEvaluationId
    && entry.queue === 'local_inst_andina_evaluate_evidence'));
  assert.equal(scopedDispatches.some(entry => entry.data.eventId === scopedNotificationId), false);
  assert.equal((await pool.query('SELECT status FROM outbox_events WHERE tenant_id=$1 AND id=$2', [tenantId, scopedEvaluationId])).rows[0].status, 'PUBLISHED');
  assert.equal((await pool.query('SELECT status FROM outbox_events WHERE tenant_id=$1 AND id=$2', [tenantId, scopedNotificationId])).rows[0].status, 'PENDING');
  await pool.query('DELETE FROM outbox_events WHERE tenant_id=$1 AND id=$2', [tenantId, scopedNotificationId]);
  const createdQueues = [], workedQueues = [];
  await registerBossWorkers({ async createQueue(queue) { createdQueues.push(queue); }, async work(queue) { workedQueues.push(queue); } },
    { eventTypes: ['evaluate_evidence'], queuePrefix: 'local_inst_andina_' });
  assert.deepEqual(createdQueues, ['local_inst_andina_evaluate_evidence']);
  assert.deepEqual(workedQueues, ['local_inst_andina_evaluate_evidence']);

  // =========================================================================
  // 3. Manejadores de tipos de trabajo (Handlers) y Rechazo de Inexistentes
  // =========================================================================
  const types = listRegisteredEventTypes();
  assert.ok(types.includes('evaluate_evidence'), 'evaluate_evidence debe estar registrado');

  // Cero handlers ficticios que declaran processed/synced sin ejecutar
  assert.equal(types.includes('lti_sync'), true, 'lti_sync sólo se activa cuando el ámbito del worker lo permite');
  assert.equal(types.includes('notify'), true, 'notify debe persistir mediante NotificationService');
  assert.equal(types.includes('process_document'), false, 'process_document no debe estar registrado si no está implementado');

  // Job inexistente no devuelve éxito
  let nonExistentFailed = false;
  try {
    await executeJob('queue_inexistente_xyz', { some: 'data' });
  } catch (err) {
    nonExistentFailed = true;
    assert.ok(err.message.includes('Job inexistente o sin manejador registrado'));
  }
  assert.ok(nonExistentFailed, 'Job inexistente debe lanzar excepción y no devolver éxito');

  // =========================================================================
  // 4. Finalizar sesión produce evaluación sin POST manual adicional (E30 + D23)
  // =========================================================================
  const studentId = `usr_std_d23_${Date.now()}`;
  const teacherId = `usr_doc_d23_${Date.now()}`;
  const facultyId = `fac_d23_${Date.now()}`;
  const periodId = `prd_d23_${Date.now()}`;
  const subjectId = `sbj_d23_${Date.now()}`;
  const sectionId = `sec_d23_${Date.now()}`;
  const workshopId = `ws_d23_${Date.now()}`;
  const assignmentId = `asg_d23_${Date.now()}`;
  const autoSessionId = `ses_auto_d23_${Date.now()}`;

  // Sembrar entidades académicas
  await pool.query(
    `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
     VALUES ($1, $2, $3, 'Estudiante D23', 'estudiante', 'local', 'ACTIVE', $4),
            ($5, $2, $6, 'Docente D23', 'docente', 'local', 'ACTIVE', $4)
     ON CONFLICT (id) DO NOTHING;`,
    [studentId, tenantId, `${studentId}@jobs.edu`, now, teacherId, `${teacherId}@jobs.edu`]
  );

  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad D23', $3) ON CONFLICT (id) DO NOTHING;`,
    [facultyId, tenantId, `F_${Date.now()}`]
  );

  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT (id) DO NOTHING;`,
    [periodId, tenantId, `P_D23_${Date.now()}`, now - 100000, now + 10000000]
  );

  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, $4, 'Matemáticas D23', 3) ON CONFLICT (id) DO NOTHING;`,
    [subjectId, tenantId, facultyId, `MAT_D23_${Date.now()}`]
  );

  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G1', $4, '[]', $5) ON CONFLICT (id) DO NOTHING;`,
    [sectionId, tenantId, subjectId, periodId, teacherId]
  );

  const workshopConfig = {
    title: 'Taller Asíncrono D23',
    phases: [{ name: 'F1', items:[{id:'q1',question: '¿2+2?', expectedSolution: '4', competencyId: 'c1'}] }],
    rubricCriteria: [{ id: 'c1', name: 'Planteamiento', weight: 100, description: 'Correcto' }]
  };

  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
     VALUES ($1, $2, $3, 'Taller D23', 'PUBLISHED', 1, $4) ON CONFLICT (id) DO NOTHING;`,
    [workshopId, tenantId, subjectId, JSON.stringify(workshopConfig)]
  );

  await pool.query(
    `INSERT INTO workshop_versions (
       id, workshop_id, version_number, created_at, created_by_id, change_note,
       config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
     ) VALUES ($1, $2, 1, $3, $4, 'v1', $5, 'tutor', 'evaluator', $6, 'hash_d23')
     ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
    [`wv_${workshopId}_1`, workshopId, now, teacherId, JSON.stringify(workshopConfig), tenantId]
  );

  await pool.query(
    `INSERT INTO workshop_assignments (
       id, tenant_id, workshop_id, section_id, published_version_number,
       weight, is_graded, eval_mode, min_confidence, due_date, status
     ) VALUES ($1, $2, $3, $4, 1, 20, TRUE, 'Híbrida', 75, $5, 'PUBLISHED')
     ON CONFLICT (id) DO NOTHING;`,
    [assignmentId, tenantId, workshopId, sectionId, now + 1000000]
  );

  const sessionLog = [
    { role: 'assistant', content: '¿2+2?' },
    { role: 'student', content: '4' }
  ];

  await pool.query(
    `INSERT INTO learning_sessions (
       id, tenant_id, student_id, assignment_id, workshop_version_number,
       current_phase_index, current_item_index, attempts_count, hints_count,
       total_attempts, total_hints, status, started_at, last_activity_at, log
     ) VALUES ($1, $2, $3, $4, 1, 0, 0, 1, 0, 1, 0, 'COMPLETED', $5, $5, $6)
     ON CONFLICT (id) DO NOTHING;`,
    [autoSessionId, tenantId, studentId, assignmentId, now, JSON.stringify(sessionLog)]
  );

  // Persist the completed item's evidence; a chat log alone cannot authorize a grade.
  const competencyId='cmp_'+autoSessionId;
  await pool.query('INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,$4)',[competencyId,tenantId,subjectId,'Aritmética']);
  await pool.query(`INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context)
    VALUES($1,$2,$3,$4,$5,$6,'F1','4','Sin ayudas','Sin intervención','Respuesta completada',1,TRUE,$7,$8)`,
    ['ev_'+autoSessionId,tenantId,autoSessionId,studentId,assignmentId,competencyId,now,JSON.stringify({phaseIndex:0,itemIndex:0,workshopVersionNumber:1,hintsUsed:0,attempts:1})]);

  // Servidor API para probar finish
  const apiServer = http.createServer(apiApp);
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  testServers.add(apiServer);
  const apiPort = apiServer.address().port;
  const apiBaseUrl = `http://127.0.0.1:${apiPort}`;

  const studentToken = await issueTestAccessToken(pool, {
    sub: studentId,
    tid: tenantId,
    role: 'estudiante',
    email: `${studentId}@jobs.edu`
  });

  try {
    // 1. El estudiante finaliza su sesión mediante POST /sessions/:id/finish
    const finishRes = await fetch(`${apiBaseUrl}/api/v1/tutor/sessions/${autoSessionId}/finish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${studentToken}`
      }
    });
    const finishData = await finishRes.json();
    assert.equal(finishRes.status, 200, `POST /sessions/:id/finish debe retornar 200: ${JSON.stringify(finishData)}`);
    assert.equal(finishData.status, 'COMPLETED');
    assert.ok(finishData.outboxEventId, 'Debe devolver el id del evento encolado');

    // 2. Verificar que el evento evaluate_evidence quedó en outbox_events en PENDING
    const outboxCheck = await pool.query(
      `SELECT * FROM outbox_events WHERE id = $1 AND tenant_id = $2;`,
      [finishData.outboxEventId, tenantId]
    );
    assert.equal(outboxCheck.rowCount, 1);
    assert.equal(outboxCheck.rows[0].event_type, 'evaluate_evidence');
    assert.equal(outboxCheck.rows[0].status, 'PENDING');

    // 3. Ejecutar el worker sobre el outbox sin ningún POST manual a /evaluator/evaluate
    let dispatchedPayload = null;
    const workerBoss = {
      async send(queue, data) {
        dispatchedPayload = data;
        return await executeJob(queue, data);
      }
    };

    const realWorker = new OutboxWorker(pool, workerBoss, { batchSize: 5, tenantId, eventTypes: ['evaluate_evidence'] });
    const processedCount = await realWorker.processBatch();
    assert.ok(processedCount >= 1, 'Worker debió procesar al menos 1 evento');

    // 4. Verificar que se produjo la evaluación en final_evaluations
    const evalCheck = await pool.query(
      `SELECT * FROM final_evaluations WHERE tenant_id = $1 AND session_id = $2;`,
      [tenantId, autoSessionId]
    );
    assert.equal(evalCheck.rowCount, 1, 'Debe existir evaluación generada automáticamente');
    assert.equal(evalCheck.rows[0].status, 'PENDING_REVIEW', 'Modo Híbrido queda en PENDING_REVIEW para revisión docente');
    assert.equal(evalCheck.rows[0].assignment_id, assignmentId);

    // 5. Idempotencia: re-ejecutar el worker sobre la misma sesión no duplica ni corrompe la evaluación
    await realWorker.processBatch();
    const evalCheckAfterReplay = await pool.query(
      `SELECT COUNT(*)::int as count FROM final_evaluations WHERE tenant_id = $1 AND session_id = $2;`,
      [tenantId, autoSessionId]
    );
    assert.equal(evalCheckAfterReplay.rows[0].count, 1, 'No debe duplicar evaluaciones para la misma sesión');
  } finally {
    await closeServer(apiServer);
  }

  // =========================================================================
  // 5. Readiness Observable: Distingue API vs Worker y Cierre Limpio
  // =========================================================================
  const testApiServer = http.createServer(apiApp);
  await new Promise((resolve) => testApiServer.listen(0, '127.0.0.1', resolve));
  testServers.add(testApiServer);
  const testApiPort = testApiServer.address().port;

  const apiRes = await fetch(`http://127.0.0.1:${testApiPort}/readyz`, { headers: { Connection: 'close' } });
  assert.equal(apiRes.status, 200);
  const apiJson = await apiRes.json();
  assert.equal(apiJson.service, 'Plataforma Pedagógica Adaptativa API');
  assert.equal(apiJson.status, 'READY');
  await closeServer(testApiServer);

  // Worker readyz
  workerRuntime = await startWorker({ pool, port: 0, pollIntervalMs: 10000 });
  if (workerRuntime.server) testServers.add(workerRuntime.server);
  assert.ok(workerRuntime.port > 0);

  const workerRes = await fetch(`http://127.0.0.1:${workerRuntime.port}/readyz`, { headers: { Connection: 'close' } });
  assert.equal(workerRes.status, 200);
  const workerJson = await workerRes.json();
  assert.equal(workerJson.service, 'Plataforma Pedagógica Adaptativa Worker');
  assert.equal(workerJson.status, 'READY');
  assert.equal(workerJson.outbox, 'RUNNING');
  assert.equal(workerJson.db, 'CONNECTED');

  // Cierre limpio drenando recursos
  await stopWorker(workerRuntime);
  assert.equal(workerRuntime.server?.listening, false, 'el cierre del worker apaga su listener HTTP');

  // =========================================================================
  // 6. Middleware de Idempotencia respaldado en PostgreSQL
  // =========================================================================
  const app = express();
  app.use(express.json());
  app.use(idempotencyMiddleware(pool));

  let handlerExecutions = 0;
  app.post('/api/test-mutation', (req, res) => {
    handlerExecutions++;
    res.status(201).json({
      ok: true,
      executionNumber: handlerExecutions,
      item: req.body.item
    });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  testServers.add(server);
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Petición 1: Con Idempotency-Key nueva
    const res1 = await fetch(`${baseUrl}/api/test-mutation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `key-idemp-001-${Date.now()}`,
        'X-Tenant-Id': tenantId
      },
      body: JSON.stringify({ item: 'libro' })
    });
    assert.equal(res1.status, 201);
    assert.equal(res1.headers.get('x-idempotent-replay'), null);
    const data1 = await res1.json();
    assert.equal(data1.executionNumber, 1);
    assert.equal(handlerExecutions, 1);

    // Esperar brevemente para asegurar que la inserción asíncrona en la BD completó
    await new Promise((r) => setTimeout(r, 100));

    // Petición 2: Con la MISMA Idempotency-Key
    const sameKey = `key-idemp-replay-${Date.now()}`;
    await fetch(`${baseUrl}/api/test-mutation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': sameKey,
        'X-Tenant-Id': tenantId
      },
      body: JSON.stringify({ item: 'libro_original' })
    });

    await new Promise((r) => setTimeout(r, 100));

    const res2 = await fetch(`${baseUrl}/api/test-mutation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': sameKey,
        'X-Tenant-Id': tenantId
      },
      body: JSON.stringify({ item: 'libro_modificado' })
    });
    assert.equal(res2.status, 201);
    assert.equal(res2.headers.get('x-idempotent-replay'), 'true');
    const data2 = await res2.json();
    assert.equal(data2.item, 'libro_original');

    // Petición 3: Con OTRA Idempotency-Key
    const res3 = await fetch(`${baseUrl}/api/test-mutation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `key-idemp-002-${Date.now()}`,
        'X-Tenant-Id': tenantId
      },
      body: JSON.stringify({ item: 'cuaderno' })
    });
    assert.equal(res3.status, 201);
    assert.equal(res3.headers.get('x-idempotent-replay'), null);
  } finally {
    await closeServer(server);
  }

  // =========================================================================
  // 7. Rate Limit Almacenado en PostgreSQL (PgRateLimitStore)
  // =========================================================================
  const store = new PgRateLimitStore(pool);
  store.init({ windowMs: 10000 });

  const key = `ip_d23_${Date.now()}`;

  // Primer incremento
  const hit1 = await store.increment(key);
  assert.equal(hit1.totalHits, 1);
  assert.ok(hit1.resetTime instanceof Date);

  // Segundo incremento
  const hit2 = await store.increment(key);
  assert.equal(hit2.totalHits, 2);

  // Decremento
  await store.decrement(key);
  const checkDec = await pool.query('SELECT count FROM rate_limits WHERE key = $1;', [key]);
  assert.equal(Number(checkDec.rows[0].count), 1);

  // Reset de clave
  await store.resetKey(key);
  const checkReset = await pool.query('SELECT * FROM rate_limits WHERE key = $1;', [key]);
  assert.equal(checkReset.rows.length, 0);
});
