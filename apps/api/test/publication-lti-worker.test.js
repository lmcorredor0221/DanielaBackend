import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { once } from 'node:events';
import { withTestDb, getTestDatabaseUrl, assertDisposableDatabase } from './helpers/db.js';
import { issueTestAccessToken } from './helpers/session-token.js';

const TEST_URL = getTestDatabaseUrl();
const assertSafeTestUrl = value => {
  assertDisposableDatabase(value);
  const url = new URL(value);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
};

test('CT16: worker LTI envía únicamente la nota oficial y concilia fallos en esquema aislado', { timeout: 180000 }, async () => {
  assertSafeTestUrl(TEST_URL);
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, APP_KEK: process.env.APP_KEK, DATABASE_URL: process.env.DATABASE_URL };
  process.env.NODE_ENV = 'test';
  process.env.APP_KEK = 'ct16-local-fixture-key-not-a-production-secret';
  const originalFetch = globalThis.fetch;
  const allowedOrigins = new Set();
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    assert.ok(allowedOrigins.has(url.origin), `CT16 bloqueó salida de red no local: ${url.origin}`);
    return originalFetch(input, init);
  };
  let server;
  let disposedSchema;
  try {
    await withTestDb(async (pool, { schemaName }) => {
      disposedSchema = schemaName;
      assert.match(schemaName, /^test_[0-9]+_[a-f0-9]+$/);
      const scopedUrl = new URL(TEST_URL);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.toString();
      const [{ LtiSyncService, LtiSyncError }, { createLtiSyncJobHandler, JobExecutionError }, { encrypt }] = await Promise.all([
        import('../src/application/integrations/lti-sync.service.ts'),
        import('../src/jobs/handlers.ts'),
        import('../src/security/crypto.ts')
      ]);
      const suffix = crypto.randomBytes(5).toString('hex');
      const id = value => `${value}_${suffix}`;
      const f = {
        tenant: id('tenant'), rival: id('rival'), admin: id('admin'), teacher: id('teacher'), student: id('student'),
        faculty: id('faculty'), period: id('period'), subject: id('subject'), section: id('section'),
        workshop: id('workshop'), assignment: id('assignment'), session: id('session'), grade: id('grade')
      };
      const now = Date.now();
      await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'CT16 fixture','fixture.invalid','ACTIVE',$2,$2),($3,$3,'CT16 rival','rival.invalid','ACTIVE',$2,$2)`, [f.tenant, now, f.rival]);
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,created_at) VALUES
        ($1,$4,$5,'CT16 admin','admin',$6),($2,$4,$7,'CT16 teacher','docente',$6),($3,$4,$8,'CT16 student','estudiante',$6)`,
      [f.admin, f.teacher, f.student, f.tenant, `${f.admin}@fixture.invalid`, now, `${f.teacher}@fixture.invalid`, `${f.student}@fixture.invalid`]);
      await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,'CT16')`, [f.faculty, f.tenant]);
      await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,TRUE,$3,$4)`, [f.period, f.tenant, now - 1000, now + 86400000]);
      await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,'CT16',3)`, [f.subject, f.tenant, f.faculty]);
      await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'A',$4,'{}',$5)`, [f.section, f.tenant, f.subject, f.period, f.teacher]);
      await pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,'CT16','PUBLISHED',1,'{}')`, [f.workshop, f.tenant, f.subject]);
      await pool.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
        VALUES($1,$2,$3,$4,1,100,TRUE,'Híbrida',75,$5,'PUBLISHED')`, [f.assignment, f.tenant, f.workshop, f.section, now + 86400000]);
      await pool.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at)
        VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5)`, [f.session, f.tenant, f.student, f.assignment, now]);

      const lms = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        lms.requests.push({ url: req.url, authorization: req.headers.authorization, key: req.headers['idempotency-key'], body });
        if (lms.mode === 'TIMEOUT') return;
        const status = lms.mode === 'OK_204' ? 204 : lms.mode === 'OK_201' ? 201 : lms.mode.startsWith('FAIL_') ? Number(lms.mode.slice(5)) : 200;
        res.writeHead(status, status === 204 ? {} : { 'Content-Type': 'application/json' });
        res.end(status === 204 ? undefined : JSON.stringify({ accepted: status === 200 || status === 201, status }));
      });
      lms.requests = [];
      lms.mode = 'OK_200';
      server = lms;
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const baseUrl = `http://127.0.0.1:${server.address().port}/lineitems/fixture`;
      allowedOrigins.add(new URL(baseUrl).origin);

      const service = new LtiSyncService(pool);
      const handle = createLtiSyncJobHandler(service);
      const official = async (revisionId, revision, score, { published = true } = {}) => {
        await pool.query(`INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at)
          VALUES($1,$2,$3,$4,$5,$5,'{}','CT16 fixture',$6,$7)`, [f.tenant, revisionId, f.session, revision, score, f.teacher, now + revision]);
        await pool.query(`INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at,grade_revision_id,grade_revision,base_score,base_revision_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$6,$9)
          ON CONFLICT(tenant_id,student_id,assignment_id) DO UPDATE SET
            score=EXCLUDED.score,is_published=EXCLUDED.is_published,published_at=EXCLUDED.published_at,
            grade_revision_id=EXCLUDED.grade_revision_id,grade_revision=EXCLUDED.grade_revision`,
        [f.grade, f.tenant, f.assignment, f.student, f.section, score, published, now + revision, revisionId, revision]);
        return { tenantId: f.tenant, gradeId: f.grade, gradeRevision: revision, gradeRevisionId: revisionId,
          assignmentId: f.assignment, studentId: f.student, score: Number(score), publishedAt: now + revision };
      };

      const unconfigured = await official(id('rev_unconfigured'), 1, '4.25');
      const notConfigured = await handle(unconfigured);
      assert.equal(notConfigured.status, 'NOT_CONFIGURED');
      assert.equal(lms.requests.length, 0);

      await pool.query(`INSERT INTO tenant_lti_configs(tenant_id,line_item_url,access_token_enc,student_map,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$5)`, [f.tenant, baseUrl, encrypt('fixture-only-token'), JSON.stringify({ [f.student]: 'lms-student-77' }), now]);
      const valid = await official(id('rev_valid'), 2, '4.25');
      const withUntrustedOverrides = { ...valid, lineItemUrl: 'http://127.0.0.1:1/exfiltrate', accessToken: 'attacker-token', studentLmsId: 'attacker-student' };
      const accepted = await handle(withUntrustedOverrides);
      assert.equal(accepted.status, 'ACKNOWLEDGED');
      assert.equal(accepted.httpStatus, 200);
      assert.equal(lms.requests.length, 1);
      assert.equal(lms.requests[0].authorization, 'Bearer fixture-only-token');
      assert.equal(lms.requests[0].body.userId, 'lms-student-77');
      assert.equal(lms.requests[0].body.scoreGiven, 4.25);
      assert.match(lms.requests[0].key, new RegExp(f.tenant));
      assert.equal((await handle(valid)).replayed, true);
      assert.equal(lms.requests.length, 1, 'Un replay no debe realizar una segunda escritura remota.');

      const spoof = { ...valid, gradeRevisionId: id('spoof'), gradeRevision: 3, score: 0 };
      await assert.rejects(handle(spoof), err => err instanceof JobExecutionError && err.retryable === false);
      assert.equal(lms.requests.length, 1);
      const wrongScore = { ...(await official(id('rev_score_mismatch'), 3, '3.50')), score: 4.99 };
      await assert.rejects(handle(wrongScore), err => err instanceof JobExecutionError && err.code === 'LTI_GRADE_MISMATCH');
      const unpublished = await official(id('rev_unpublished'), 4, '3.90', { published: false });
      await assert.rejects(handle(unpublished), err => err instanceof JobExecutionError && err.retryable === false);

      for (const [mode, revision, expectedCode, expectedRetryable] of [
        ['FAIL_401', 5, 'LTI_UNAUTHORIZED', false],
        ['FAIL_429', 6, 'LTI_RATE_LIMITED', true],
        ['FAIL_503', 7, 'LTI_HTTP_503', true],
        ['TIMEOUT', 8, 'LTI_TIMEOUT', true]
      ]) {
        const job = { ...(await official(id(`rev_${revision}`), revision, '4.00')), ...(mode === 'TIMEOUT' ? { timeoutMs: 100 } : {}) };
        lms.mode = mode;
        await assert.rejects(handle(job), err => err instanceof JobExecutionError && err.code === expectedCode && err.retryable === expectedRetryable);
        const failed = (await service.listDeliveries(f.tenant, { assignmentId: f.assignment, studentId: f.student, status: 'FAILED' }))
          .find(row => row.gradeRevisionId === job.gradeRevisionId);
        assert.ok(failed, `No se guardó FAILED para ${mode}`);
        lms.mode = 'OK_204';
        const retried = await service.retryDelivery(f.tenant, failed.id);
        assert.equal(retried.delivery.status, 'ACKNOWLEDGED');
        assert.equal(retried.delivery.httpStatus, 204);
        assert.equal(retried.delivery.attempts, 2);
      }

      const latest = await official(id('rev_latest'), 9, '3.75');
      const direct = await service.syncCurrentPublishedRevision(f.tenant, latest.gradeRevisionId);
      assert.equal(direct.delivery.status, 'ACKNOWLEDGED');
      await assert.rejects(service.syncCurrentPublishedRevision(f.rival, latest.gradeRevisionId), err => err instanceof LtiSyncError && err.code === 'LTI_GRADE_NOT_PUBLISHED');
      assert.equal(lms.requests.every(r => r.url === '/lineitems/fixture/scores'), true);

      const [expressModule, settingsModule, integrationsModule, ltiModule, tokenModule, errorsModule, poolModule] = await Promise.all([
        import('express'), import('../src/routes/settings.routes.ts'), import('../src/routes/integrations.routes.ts'), import('../src/routes/lti.routes.ts'),
        import('../src/security/tokens.ts'), import('../src/http/problem.ts'), import('../src/db/pool.ts')
      ]);
      const express = expressModule.default;
      tokenModule.resetKeyring();
      tokenModule.addKeyToKeyring(await tokenModule.generateKeyEntry(id('ct16_key')));
      const adminToken = await issueTestAccessToken(pool, { sub: f.admin, tid: f.tenant, role: 'admin' }, { sign: tokenModule.signAccessToken });
      const teacherToken = await issueTestAccessToken(pool, { sub: f.teacher, tid: f.tenant, role: 'docente' }, { sign: tokenModule.signAccessToken });
      const app = express();
      app.use(express.json());
      app.use('/api/v1/settings', settingsModule.settingsRouter);
      app.use('/api/v1/integrations', integrationsModule.integrationsRouter);
      app.use('/api/v1/lti', ltiModule.ltiRouter);
      app.use(errorsModule.problemErrorHandler);
      const apiServer = http.createServer(app);
      apiServer.listen(0, '127.0.0.1');
      await once(apiServer, 'listening');
      const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;
      allowedOrigins.add(apiOrigin);
      const apiRequest = async (token, method, path, body) => {
        const response = await fetch(`${apiOrigin}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        return { status: response.status, body: await response.json() };
      };
      try {
        const settings = await apiRequest(adminToken, 'GET', '/api/v1/settings/lti');
        assert.equal(settings.status, 200);
        assert.equal(settings.body.config.accessTokenConfigured, true);
        assert.equal(JSON.stringify(settings.body).includes('fixture-only-token'), false);
        const incomplete = await apiRequest(adminToken, 'POST', '/api/v1/integrations/lti/ags/sync', { score: 5 });
        assert.equal(incomplete.status, 400, 'La ruta ya no debe inventar una publicación por defecto.');
        const routeReplay = await apiRequest(adminToken, 'POST', '/api/v1/integrations/lti/ags/sync', {
          gradeRevisionId: latest.gradeRevisionId, score: 0, studentLmsId: 'attacker'
        });
        assert.equal(routeReplay.status, 200, JSON.stringify(routeReplay.body));
        assert.equal(routeReplay.body.replayed, true);
        const legacyNoGrade = await apiRequest(adminToken, 'POST', '/api/v1/lti/sync-grade', { score: 5, lineItemUrl: baseUrl, accessToken: 'attacker' });
        assert.equal(legacyNoGrade.status, 400, 'La ruta LTI heredada tampoco acepta notas ni destinos fabricados.');
        const legacyReplay = await apiRequest(adminToken, 'POST', '/api/v1/lti/sync-grade', { gradeRevisionId: latest.gradeRevisionId, score: 0 });
        assert.equal(legacyReplay.status, 200, JSON.stringify(legacyReplay.body));
        assert.equal(legacyReplay.body.replayed, true);
        assert.equal(lms.requests.length, 10, 'La ruta HTTP debe reutilizar la entrega ya conciliada.');
        const forbidden = await apiRequest(teacherToken, 'PUT', '/api/v1/settings/lti', { accessToken: 'forbidden' });
        assert.equal(forbidden.status, 403, 'Sólo admin puede configurar credenciales LMS.');
        const insecure = await apiRequest(adminToken, 'PUT', '/api/v1/settings/lti', { lineItemUrl: baseUrl, accessToken: 'fixture-token' });
        assert.equal(insecure.status, 400, 'El endpoint de configuración exige HTTPS.');
        const saved = await apiRequest(adminToken, 'PUT', '/api/v1/settings/lti', {
          lineItemUrl: 'https://lms.fixture.invalid/lineitems/1', accessToken: 'rotated-fixture-token',
          studentMap: { [f.student]: 'lms-student-77' }
        });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.equal(saved.body.accessTokenConfigured, true);
        assert.equal(JSON.stringify(saved.body).includes('rotated-fixture-token'), false);
        const row = (await pool.query('SELECT access_token_enc FROM tenant_lti_configs WHERE tenant_id=$1', [f.tenant])).rows[0];
        assert.ok(row.access_token_enc.startsWith('v1:'));
        assert.equal(row.access_token_enc.includes('rotated-fixture-token'), false);
      } finally {
        apiServer.closeAllConnections();
        await new Promise(resolve => apiServer.close(resolve));
        await poolModule.closeDbPool();
        tokenModule.resetKeyring();
      }
    }, { testUrl: TEST_URL });
  } finally {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    globalThis.fetch = originalFetch;
    if (savedEnv.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv.NODE_ENV;
    if (savedEnv.APP_KEK === undefined) delete process.env.APP_KEK; else process.env.APP_KEK = savedEnv.APP_KEK;
    if (savedEnv.DATABASE_URL === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedEnv.DATABASE_URL;
  }
  const cleanupClient = new pg.Client({ connectionString: TEST_URL });
  await cleanupClient.connect();
  try {
    const result = await cleanupClient.query('SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present', [disposedSchema]);
    assert.equal(result.rows[0].present, false, 'El esquema efímero CT16 debe quedar eliminado.');
  } finally { await cleanupClient.end(); }
});
