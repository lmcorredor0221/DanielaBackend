import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import * as jose from 'jose';
import { app } from '../dist/server.js';
import { registerLtiPlatform, clearLtiPlatforms } from '../dist/routes/lti.routes.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { seedGradingFixture } from './helpers/grading-fixture.js';
import { encrypt } from '../dist/security/crypto.js';
import { assertDisposableDatabase } from './helpers/db.js';

describe('I53: LTI 1.3 y sincronización AGS real', () => {
  let lmsServer;
  let lmsPort;
  let lmsUrl;
  let keyPair;
  let apiServer;
  let apiPort;
  let apiUrl;
  const lmsReceivedScores = [];
  let shouldLmsFail = false;

  let tenantId = 'inst_andina';
  let grading;
  const stamp=Date.now();
  const official=async(revision,score)=>{
    const id=grading.tenant+'_revision_'+revision;
    const pool=getDbPool();
    await pool.query(`INSERT INTO grade_revisions(tenant_id,id,session_id,revision,score,published_score,snapshot,reason,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$5,'{}','Fixture',$6,$7)`,[tenantId,id,grading.tenant+'_session',revision,score,grading.teacher,stamp+revision]);
    await pool.query(`INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at,grade_revision_id,grade_revision) VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,$9) ON CONFLICT(tenant_id,student_id,assignment_id) DO UPDATE SET score=EXCLUDED.score,grade_revision_id=EXCLUDED.grade_revision_id,grade_revision=EXCLUDED.grade_revision`,[grading.tenant+'_grade',tenantId,grading.assignments[0].assignmentId,grading.student,grading.section,score,stamp+revision,id,revision]);return id;
  };
  const clientId = 'client_lti_test';
  const deploymentId = 'deploy_123';

  it('0. Setup de servidores fixtures LMS y API', async () => {
    assertDisposableDatabase(process.env.TEST_DATABASE_URL);

    // 1. Generar par de claves RSA para el mock LMS
    keyPair = await jose.generateKeyPair('RS256');
    const publicJwk = await jose.exportJWK(keyPair.publicKey);
    publicJwk.kid = 'lms-key-1';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';

    // 2. Servidor fixture LMS (simula Moodle/Canvas con JWKS y endpoint AGS)
    lmsServer = http.createServer(async (req, res) => {
      if (req.url === '/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }

      if (req.url?.startsWith('/lineitem/1/scores') && req.method === 'POST') {
        if (shouldLmsFail) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal_lms_error' }));
          return;
        }

        const auth = req.headers.authorization;
        if (!auth || !auth.startsWith('Bearer ')) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          lmsReceivedScores.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ resultUrl: `${lmsUrl}/results/1` }));
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise((resolve) => lmsServer.listen(0, '127.0.0.1', () => resolve(null)));
    lmsPort = lmsServer.address().port;
    lmsUrl = `http://127.0.0.1:${lmsPort}`;

    grading=await seedGradingFixture(getDbPool(),undefined,{workshopCount:1});tenantId=grading.tenant;
    await getDbPool().query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at) VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5)`,[grading.tenant+'_session',tenantId,grading.student,grading.assignments[0].assignmentId,stamp]);
    await getDbPool().query(`INSERT INTO tenant_lti_configs(tenant_id,line_item_url,access_token_enc,student_map,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)`,[tenantId,lmsUrl+'/lineitem/1',encrypt('fixture-only-token'),JSON.stringify({[grading.student]:'lms_student_4481'}),stamp]);
    // Registrar plataforma LMS en el enrutador LTI de la API
    registerLtiPlatform(lmsUrl, {
      issuer: lmsUrl,
      clientId,
      deploymentId,
      authEndpoint: `${lmsUrl}/auth`,
      tokenEndpoint: `${lmsUrl}/token`,
      jwksUrl: `${lmsUrl}/jwks.json`,
      lineItemsUrl: `${lmsUrl}/lineitems`
    });

    // Iniciar servidor API
    apiServer = http.createServer(app);
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve(null)));
    apiPort = apiServer.address().port;
    apiUrl = `http://127.0.0.1:${apiPort}`;
  });

  it('1. LTI 1.3 Launch: token válido firmado por LMS es verificado correctamente', async () => {
    const validLaunchJwt = await new jose.SignJWT({
      iss: lmsUrl,
      aud: clientId,
      sub: 'lms_student_4481',
      nonce: 'nonce_abc_123',
      'https://purl.imsglobal.org/spec/lti/claim/message_type': 'LtiResourceLinkRequest',
      'https://purl.imsglobal.org/spec/lti/claim/version': '1.3.0',
      'https://purl.imsglobal.org/spec/lti/claim/deployment_id': deploymentId,
      'https://purl.imsglobal.org/spec/lti/claim/target_link_uri': `${apiUrl}/#estudiante/session/1`,
      'https://purl.imsglobal.org/spec/lti/claim/roles': [
        'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner'
      ],
      'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint': {
        lineitem: `${lmsUrl}/lineitem/1`
      }
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'lms-key-1' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(keyPair.privateKey);

    const res = await fetch(`${apiUrl}/api/v1/lti/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id_token: validLaunchJwt })
    });

    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.launch.userId, 'lms_student_4481');
    assert.strictEqual(data.launch.lineItemId, `${lmsUrl}/lineitem/1`);
  });

  it('2. LTI 1.3 Launch: emisor no registrado o token adulterado son rechazados', async () => {
    // 2.1 Emisor desconocido
    const unregJwt = await new jose.SignJWT({
      iss: 'http://unknown-lms.edu',
      aud: clientId,
      sub: 'usr_unknown'
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'lms-key-1' })
      .setIssuedAt()
      .sign(keyPair.privateKey);

    const resUnreg = await fetch(`${apiUrl}/api/v1/lti/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id_token: unregJwt })
    });
    assert.strictEqual(resUnreg.status, 404);

    // 2.2 Token firmado con clave incorrecta
    const otherKeyPair = await jose.generateKeyPair('RS256');
    const forgedJwt = await new jose.SignJWT({
      iss: lmsUrl,
      aud: clientId,
      sub: 'usr_forged',
      'https://purl.imsglobal.org/spec/lti/claim/message_type': 'LtiResourceLinkRequest',
      'https://purl.imsglobal.org/spec/lti/claim/version': '1.3.0',
      'https://purl.imsglobal.org/spec/lti/claim/deployment_id': deploymentId
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'lms-key-1' })
      .setIssuedAt()
      .sign(otherKeyPair.privateKey);

    const resForged = await fetch(`${apiUrl}/api/v1/lti/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id_token: forgedJwt })
    });
    assert.strictEqual(resForged.status, 401);
  });

  it('3. LTI AGS Sync: sincronización remota exitosa con acuse en el LMS', async () => {
    const pool = getDbPool();
    const teacherToken = await issueTestAccessToken(pool, {
      sub: grading.teacher,
      tid: tenantId,
      role: 'docente',
      email: 'docente@andina.edu'
    });

    const res = await fetch(`${apiUrl}/api/v1/lti/sync-grade`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherToken}`
      },
      body: JSON.stringify({
        gradeRevisionId: await official(1,4.8)
      })
    });

    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.delivery.httpStatus, 200);

    // Verificar recepción en el fixture LMS
    assert.strictEqual(lmsReceivedScores.length, 1);
    const received = lmsReceivedScores[0];
    assert.strictEqual(received.userId, 'lms_student_4481');
    assert.strictEqual(received.scoreGiven, 4.8);
    assert.strictEqual(received.scoreMaximum, 5.0);
    assert.strictEqual(received.activityProgress, 'Completed');
    assert.strictEqual(received.gradingProgress, 'FullyGraded');
  });

  it('4. LTI AGS Sync: fallo remoto del LMS no reporta éxito y conserva el estado remoto y permite reintento', async () => {
    shouldLmsFail = true;

    const pool = getDbPool();
    const teacherToken = await issueTestAccessToken(pool, {
      sub: grading.teacher,
      tid: tenantId,
      role: 'docente',
      email: 'docente@andina.edu'
    });

    const res = await fetch(`${apiUrl}/api/v1/lti/sync-grade`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${teacherToken}`
      },
      body: JSON.stringify({
        gradeRevisionId: await official(2,3.5)
      })
    });

    const data = await res.json();
    assert.strictEqual(res.status, 500, JSON.stringify(data));
    assert.equal(data.code,'LTI_HTTP_500');assert.equal(data.retryable,true);assert.notEqual(data.success,true);
    assert.ok(data.error.includes('LMS'));
    shouldLmsFail = false;
  });

  it('5. Cierre y limpieza de servidores', async () => {
    clearLtiPlatforms();
    if (lmsServer) lmsServer.close();
    if (apiServer) apiServer.close();
    await closeDbPool();
  });
});
