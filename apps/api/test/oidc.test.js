process.env.NODE_ENV = 'test';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import * as argon2 from '@node-rs/argon2';
import { app } from '../dist/server.js';
import { closeDbPool } from '../dist/db/pool.js';
import { newId } from '../dist/util/ids.js';
import { encrypt } from '../dist/security/crypto.js';
import { createOidcTestIdp } from './helpers/oidc-test-idp.js';
import pg from 'pg';
import { config } from '../dist/config.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

async function startSecondOidcApiProcess() {
  const child = fork(fileURLToPath(new URL('./helpers/oidc-api-process.js', import.meta.url)), [], {
    env: { ...process.env, NODE_ENV: 'test' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const ready = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('segundo proceso API no inició')), 10_000);
    child.once('message', message => {
      if (message?.type !== 'ready') return;
      clearTimeout(timeout);
      resolve(message);
    });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', code => {
      if (code !== 0) { clearTimeout(timeout); reject(new Error(`segundo proceso API salió con ${code}`)); }
    });
  });
  return {
    url: `http://127.0.0.1:${ready.port}`,
    close: () => new Promise(resolve => {
      const forceStop = setTimeout(() => child.kill(), 5_000);
      forceStop.unref();
      child.once('exit', () => { clearTimeout(forceStop); resolve(); });
      child.send({ type: 'shutdown' });
    })
  };
}

test('S10 - OIDC: Flujo completo HTTP, PKCE, validación estricta de claims y contención de producción', async (t) => {
  const adminPool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 5 });
  const now = Date.now();
  const tenantId = 'inst_oidc_s10';
  const slug = 'oidc-s10';
  const fixtureSub = `oidc_s10_${Date.now()}`;
  const existingEmail = `preexisting-${Date.now()}@andina.edu`;
  const legacyStoredEmail = '  ' + existingEmail.toUpperCase() + '  ';
  const encryptedClientSecret = encrypt('test-client-secret');

  const mockIdp = await createOidcTestIdp();
  const idpInfo = await mockIdp.listen();

  try {
    // 0. Limpiar tabla de rate limits para pruebas aisladas
    await adminPool.query('DELETE FROM rate_limits;');
    // Recuperar de una ejecución interrumpida: este tenant/ID es exclusivo de S10.
    await adminPool.query('DELETE FROM auth_sessions WHERE tenant_id=$1;', [tenantId]);
    await adminPool.query('DELETE FROM oidc_login_flows WHERE tenant_id=$1;', [tenantId]);
    await adminPool.query('DELETE FROM auth_identities WHERE tenant_id=$1;', [tenantId]);
    await adminPool.query('DELETE FROM users WHERE tenant_id=$1;', [tenantId]);
    await adminPool.query("UPDATE platform_control.tenant_auth_policies SET mode='LOCAL',provider_id=NULL WHERE tenant_id=$1;", [tenantId]);
    await adminPool.query('DELETE FROM auth_providers WHERE tenant_id=$1;', [tenantId]);

    // 1. Sembrar tenant y auth_provider apuntando al IdP HTTP local
    await adminPool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ($1, 'Tenant OIDC S10', $2, 'andina.edu', 'ACTIVE', $3, $3)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId, slug, now]);

    await adminPool.query(`
      INSERT INTO auth_providers (
        id, tenant_id, name, type, enabled, connected, client_id, client_secret_encrypted, issuer_url,
        domain_restriction, default_role, created_at, updated_at, config_version, validation_status, validated_at
      ) VALUES (
        'prv_s10', $1, 'IdP Institucional Real', 'oidc', true, true, 'client-123', $4,
        $2, 'andina.edu', 'docente', $3, $3, 1, 'VALID', $3
      ) ON CONFLICT (tenant_id, id) DO UPDATE SET enabled=TRUE,connected=TRUE,client_id=EXCLUDED.client_id,
        client_secret_encrypted=EXCLUDED.client_secret_encrypted,issuer_url=EXCLUDED.issuer_url,
        domain_restriction=EXCLUDED.domain_restriction,default_role=EXCLUDED.default_role,
        validation_status='VALID',validated_at=EXCLUDED.validated_at;
    `, [
      tenantId,
      idpInfo.url,
      now,
      encryptedClientSecret
    ]);
    await adminPool.query(`UPDATE platform_control.tenant_auth_policies
      SET mode='LOCAL_AND_OIDC',provider_id='prv_s10',version=2 WHERE tenant_id=$1;`, [tenantId]);
    await adminPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
      VALUES('oidc_existing_user_s10',$1,$2,'Cuenta preexistente','estudiante','local','ACTIVE',$3)`, [tenantId, legacyStoredEmail, now]);

    const schemaName = (await adminPool.query('SELECT current_schema() AS schema')).rows[0].schema;
    const originalConfig = { databaseUrl: config.DATABASE_URL, appDatabaseUrl: config.APP_DATABASE_URL };
    const originalEnv = Object.fromEntries(['DATABASE_URL', 'TEST_DATABASE_URL', 'APP_DATABASE_URL'].map(key => [key, process.env[key]]));
    await withAppRuntimeRole(config.DATABASE_URL, schemaName, async ({ databaseUrl }) => {
    config.DATABASE_URL = databaseUrl;
    config.APP_DATABASE_URL = databaseUrl;
    process.env.DATABASE_URL = databaseUrl;
    process.env.TEST_DATABASE_URL = databaseUrl;
    process.env.APP_DATABASE_URL = databaseUrl;
    try {
    await t.test('Criterio 0: Flujo completo por HTTP emite sesión real con PKCE e ID token verificado', async () => {
      // 1. Iniciar flujo OIDC (/oidc/start)
      const startRes = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      assert.equal(startRes.status, 200);
      assert.ok(startRes.body.authUrl.includes('client_id=client-123'));
      assert.ok(startRes.body.authUrl.includes('code_challenge='));

      const cookieHeader = startRes.headers['set-cookie'];
      assert.ok(cookieHeader, 'Debe emitir cookie oidc_flow');
      const flowCookieStr = cookieHeader.find(c => c.startsWith('oidc_flow='));
      assert.ok(flowCookieStr, 'Debe incluir oidc_flow cookie');
      const cookiePair = flowCookieStr.split(';')[0];

      const rawData = decodeURIComponent(cookiePair.replace('oidc_flow=', ''));
      const stateData = JSON.parse(rawData);
      assert.deepEqual(Object.keys(stateData).sort(), ['state','tenantId'], 'el navegador no recibe nonce, PKCE ni metadata interna');

      // Configurar el IdP con el nonce esperado y el issuer correcto
      const expectedNonce = new URL(startRes.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(expectedNonce);
      mockIdp.setClaims({ sub:fixtureSub, iss:idpInfo.url, aud:'client-123', nonce:expectedNonce, email:'docente.verificado@andina.edu', email_verified:true, name:'Docente OIDC Real', role:'admin', groups:['administrators'] });

      // 2. Ejecutar callback por HTTP intercambiando código real con el mock IdP
      const callbackRes = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', cookiePair)
        .send({
          state: stateData.state,
          code: 'valid_auth_code_123'
        });

      assert.equal(callbackRes.status, 200, 'Callback OIDC debe completar el flujo firmado.');
      assert.equal(callbackRes.body.success, true);
      assert.equal(callbackRes.body.user.email, 'docente.verificado@andina.edu');
      assert.equal(callbackRes.body.user.role, 'docente');
      assert.ok(callbackRes.body.token, 'Debe emitir JWT access token');
      assert.ok(callbackRes.body.refreshToken, 'Debe emitir refresh token');

      // Comprobar cookies de autenticación
      const authCookies = callbackRes.headers['set-cookie'];
      assert.ok(authCookies.some(c => c.includes('at=') || c.includes('__Host-at=')));

      // Verificar que el IdP recibió las solicitudes HTTP reales
      assert.ok(mockIdp.getRequestCount() > 0, 'IdP debió haber recibido llamadas HTTP de intercambio');
    });

    await t.test('El issuer conserva exactamente la barra final configurada', async () => {
      const issuerWithSlash = `${idpInfo.url}/`;
      mockIdp.setDiscoveryIssuer(issuerWithSlash);
      await adminPool.query(`UPDATE auth_providers SET issuer_url=$2,config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId, issuerWithSlash]);
      try {
        const start = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
        assert.equal(start.status, 200);
        const cookie = start.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
        const state = JSON.parse(decodeURIComponent(cookie.replace('oidc_flow=', '')));
        const nonce = new URL(start.body.authUrl).searchParams.get('nonce');
        mockIdp.setNonce(nonce);
        mockIdp.setClaims({ sub:`${fixtureSub}_slash`, iss:issuerWithSlash, aud:'client-123', nonce, email:`slash-${Date.now()}@andina.edu`, email_verified:true });
        const callback = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',cookie)
          .send({ state:state.state, code:'code_issuer_slash' });
        assert.equal(callback.status, 200, 'issuer con barra final debe validar como identificador OIDC exacto');
      } finally {
        mockIdp.setDiscoveryIssuer(undefined);
        await adminPool.query(`UPDATE auth_providers SET issuer_url=$2,config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId, idpInfo.url]);
      }
    });

    await t.test('Una institución suspendida durante el flujo firmado no emite identidad ni sesión', async () => {
      const start = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      assert.equal(start.status, 200);
      const cookie = start.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const state = JSON.parse(decodeURIComponent(cookie.replace('oidc_flow=', '')));
      const nonce = new URL(start.body.authUrl).searchParams.get('nonce');
      const suspendedSub = `${fixtureSub}_suspended`;
      const suspendedEmail = `suspended-${Date.now()}@andina.edu`;
      mockIdp.setNonce(nonce);
      mockIdp.setClaims({ sub:suspendedSub, iss:idpInfo.url, aud:'client-123', nonce, email:suspendedEmail, email_verified:true });
      await adminPool.query(`UPDATE tenants SET status='SUSPENDED' WHERE id=$1`, [tenantId]);
      try {
        const callback = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',cookie)
          .send({ state:state.state, code:'code_suspended_tenant' });
        assert.equal(callback.status, 403);
        assert.equal(callback.body.code, 'TENANT_NOT_ACTIVE');
        assert.equal(callback.headers['set-cookie']?.some(value => /(?:^|;\s*)(?:at|rt)=/.test(value)), false);
        assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND email=$2', [tenantId,suspendedEmail])).rows[0].n, 0);
        assert.equal((await adminPool.query("SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND provider_user_id=$2", [tenantId,suspendedSub])).rows[0].n, 0);
        assert.equal((await adminPool.query("SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id IN (SELECT id FROM users WHERE tenant_id=$1 AND email=$2)", [tenantId,suspendedEmail])).rows[0].n, 0);
      } finally {
        await adminPool.query(`UPDATE tenants SET status='ACTIVE' WHERE id=$1`, [tenantId]);
      }
    });

    await t.test('Criterio 0 (controles): Rechazo de state falsos, nonce alterado, issuer discrepante y replay', async (controlTest) => {
      // 1. State falso o ausente
      const badStateRes = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .send({ state: 'fake_state', code: 'code123' });
      assert.equal(badStateRes.status, 400);
      assert.equal(badStateRes.body.code, 'INVALID_STATE');

      // 2. Replay attack: Reutilizar cookie oidc_flow tras haber sido consumida
      const startRes = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie = startRes.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData = JSON.parse(decodeURIComponent(flowCookie.replace('oidc_flow=', '')));
      assert.equal(new URL(startRes.body.authUrl).origin, idpInfo.url, 'el flujo debe usar el proveedor fixture recién creado');
      const replayNonce = new URL(startRes.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(replayNonce);
      mockIdp.setClaims({ sub:fixtureSub, iss:idpInfo.url, aud:'client-123', nonce:replayNonce, email:'docente.verificado@andina.edu', email_verified:true });

      // Primer uso exitoso
      const firstRes = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', flowCookie)
        .send({ state: stateData.state, code: 'code_first' });
      assert.equal(firstRes.status, 200, 'primer callback del flujo debe autenticarse');

      // Segundo uso con la misma cookie (cookie invalidada en el servidor)
      const replayRes = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', flowCookie)
        .send({ state: stateData.state, code: 'code_replay' });
      assert.equal(replayRes.status, 400);
      assert.equal(replayRes.body.code, 'INVALID_STATE', 'el state persistente rechaza replay incluso si se reenvía la cookie');

      const concurrentStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const concurrentCookie = concurrentStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const concurrentState = JSON.parse(decodeURIComponent(concurrentCookie.replace('oidc_flow=', '')));
      const concurrentNonce = new URL(concurrentStart.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(concurrentNonce);
      mockIdp.setClaims({ sub:fixtureSub, iss:idpInfo.url, aud:'client-123', nonce:concurrentNonce, email:'docente.verificado@andina.edu', email_verified:true });
      const secondApi = await startSecondOidcApiProcess();
      try {
        const [localCallback, remoteResponse] = await Promise.all([
          request(app).post('/api/v1/auth/oidc/callback').set('Cookie',concurrentCookie).send({ state:concurrentState.state, code:'code_concurrent_a' }),
          fetch(`${secondApi.url}/api/v1/auth/oidc/callback`, {
            method:'POST', headers:{ cookie:concurrentCookie, 'content-type':'application/json' },
            body:JSON.stringify({ state:concurrentState.state, code:'code_concurrent_b' })
          })
        ]);
        const remoteBody = await remoteResponse.json();
        assert.deepEqual([localCallback.status,remoteResponse.status].sort(), [200,400], 'dos procesos API comparten el claim atómico durable en DB');
        const deniedCode = localCallback.status === 400 ? localCallback.body.code : remoteBody.code;
        assert.equal(deniedCode, 'INVALID_STATE');
      } finally {
        await secondApi.close();
      }

      const tenantTamperStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const tenantTamperCookie = tenantTamperStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const tenantTamperData = JSON.parse(decodeURIComponent(tenantTamperCookie.replace('oidc_flow=', '')));
      const tamperedCookie = `oidc_flow=${encodeURIComponent(JSON.stringify({ ...tenantTamperData, tenantId:'another_tenant' }))}`;
      const tenantTamper = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',tamperedCookie)
        .send({ state:tenantTamperData.state, code:'code_tenant_tamper' });
      assert.equal(tenantTamper.status, 400);
      assert.equal(tenantTamper.body.code, 'INVALID_STATE', 'state no se puede trasladar a otro tenant manipulando la cookie');

      // 3. Nonce alterado en ID Token emitido por el IdP
      const startRes2 = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie2 = startRes2.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData2 = JSON.parse(decodeURIComponent(flowCookie2.replace('oidc_flow=', '')));

      mockIdp.setNonce(new URL(startRes2.body.authUrl).searchParams.get('nonce'));
      mockIdp.setClaims({ sub:fixtureSub, iss:idpInfo.url, aud:'client-123', nonce:'nonce_alterado_malicioso', email:'docente.verificado@andina.edu', email_verified:true });
      const badNonceRes = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', flowCookie2)
        .send({ state: stateData2.state, code: 'code_bad_nonce' });

      assert.equal(badNonceRes.status, 400);
      assert.equal(badNonceRes.body.code, 'ID_TOKEN_INVALID');

      // 4. Issuer discrepante en ID Token emitido
      const startRes3 = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie3 = startRes3.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData3 = JSON.parse(decodeURIComponent(flowCookie3.replace('oidc_flow=', '')));

      const issuerNonce = new URL(startRes3.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(issuerNonce);
      mockIdp.setClaims({ sub:fixtureSub, iss:'https://fake-rogue-issuer.com', aud:'client-123', nonce:issuerNonce, email:'docente.verificado@andina.edu', email_verified:true });
      const badIssuerRes = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', flowCookie3)
        .send({ state: stateData3.state, code: 'code_bad_iss' });

      assert.equal(badIssuerRes.status, 400);
      assert.equal(badIssuerRes.body.code, 'ID_TOKEN_INVALID');

      const startRes4 = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie4 = startRes4.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData4 = JSON.parse(decodeURIComponent(flowCookie4.replace('oidc_flow=', '')));
      const signatureNonce = new URL(startRes4.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(signatureNonce);
      mockIdp.setClaims({ sub:`${fixtureSub}_bad_signature`, iss:idpInfo.url, aud:'client-123', nonce:signatureNonce, email:'firma.invalida@andina.edu', email_verified:true });
      mockIdp.setInvalidSignature(true);
      const badSignatureRes = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',flowCookie4)
        .send({ state:stateData4.state, code:'code_bad_signature' });
      assert.equal(badSignatureRes.status, 400, 'firma JWT inválida debe rechazarse sin revelar detalles del token');
      assert.equal(badSignatureRes.body.code, 'ID_TOKEN_INVALID', 'un JWT con firma alterada no autentica ni crea usuario');
      mockIdp.setInvalidSignature(false);

      const startRes5 = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie5 = startRes5.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData5 = JSON.parse(decodeURIComponent(flowCookie5.replace('oidc_flow=', '')));
      const audNonce = new URL(startRes5.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(audNonce);
      mockIdp.setClaims({ sub:`${fixtureSub}_bad_aud`, iss:idpInfo.url, aud:'another-client', nonce:audNonce, email:'aud.invalida@andina.edu', email_verified:true });
      const badAudienceRes = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',flowCookie5)
        .send({ state:stateData5.state, code:'code_bad_audience' });
      assert.equal(badAudienceRes.status, 400);
      assert.equal(badAudienceRes.body.code, 'ID_TOKEN_INVALID');

      // ID02a-T02: correo legado normalizado solicita vínculo explícito sin alterar datos ni crear duplicados.
      const startRes6 = await request(app).get('/api/v1/auth/oidc/start?tenant=' + slug).timeout({ deadline: 15000 });
      assert.equal(startRes6.status, 200, 'ID02a-T02 el inicio OIDC debe seguir disponible en el fixture');
      const flowCookie6 = startRes6.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData6 = JSON.parse(decodeURIComponent(flowCookie6.replace('oidc_flow=', '')));
      const linkNonce = new URL(startRes6.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(linkNonce);
      mockIdp.setClaims({ sub:fixtureSub + '_existing_email', iss:idpInfo.url, aud:'client-123', nonce:linkNonce, email:existingEmail, email_verified:true });
      const existingEmailLogin = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',flowCookie6)
        .send({ state:stateData6.state, code:'code_existing_email' });
      assert.equal(existingEmailLogin.status, 400, 'ID02a-T02 no crea sesión al encontrar una cuenta existente');
      assert.equal(existingEmailLogin.body.code, 'OIDC_ACCOUNT_LINK_REQUIRED', 'ID02a-T02 exige vinculación explícita');
      const existingIdentity = await adminPool.query(
        "SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND provider_type='OIDC' AND provider_user_id=$2",
        [tenantId, fixtureSub + '_existing_email']
      );
      assert.equal(existingIdentity.rows[0].n, 0, 'ID02a-T02 no vincula identidad por coincidencia de correo');
      const preserved = await adminPool.query('SELECT email FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, 'oidc_existing_user_s10']);
      assert.equal(preserved.rows[0].email, legacyStoredEmail, 'ID02a-T02 no reescribe el correo histórico de presentación');
      const userCount = await adminPool.query(
        'SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND lower(btrim(email))=$2',
        [tenantId, existingEmail.toLowerCase()]
      );
      assert.equal(userCount.rows[0].n, 1, 'ID02a-T02 no crea una cuenta duplicada mediante JIT');

      const startRes7 = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie7 = startRes7.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData7 = JSON.parse(decodeURIComponent(flowCookie7.replace('oidc_flow=', '')));
      const unverifiedNonce = new URL(startRes7.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(unverifiedNonce);
      mockIdp.setClaims({ sub:`${fixtureSub}_unverified`, iss:idpInfo.url, aud:'client-123', nonce:unverifiedNonce,
        email:`unverified-${Date.now()}@andina.edu`, email_verified:false });
      const unverifiedEmail = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',flowCookie7)
        .send({ state:stateData7.state, code:'code_unverified_email' });
      assert.equal(unverifiedEmail.status, 400);
      assert.equal(unverifiedEmail.body.code, 'VERIFIED_EMAIL_REQUIRED');

      await controlTest.test('ID04-T02: claims de rol no elevan permisos y un default JIT admin corrupto no aprovisiona', async () => {
        await adminPool.query(`UPDATE auth_providers SET default_role='admin',config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId]);
        const invalidDefaultStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
        assert.equal(invalidDefaultStart.status, 200);
        const invalidDefaultCookie = invalidDefaultStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
        const invalidDefaultState = JSON.parse(decodeURIComponent(invalidDefaultCookie.replace('oidc_flow=', '')));
        const invalidDefaultNonce = new URL(invalidDefaultStart.body.authUrl).searchParams.get('nonce');
        const invalidDefaultSubject = `${fixtureSub}_admin_default`;
        const invalidDefaultEmail = `invalid-default-${Date.now()}@andina.edu`;
        mockIdp.setNonce(invalidDefaultNonce);
        mockIdp.setClaims({ sub:invalidDefaultSubject, iss:idpInfo.url, aud:'client-123', nonce:invalidDefaultNonce,
          email:invalidDefaultEmail, email_verified:true, role:'admin', groups:['admins'] });
        try {
          const rejected = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',invalidDefaultCookie)
            .send({ state:invalidDefaultState.state, code:'code_invalid_jit_role' });
          assert.equal(rejected.status, 400);
          assert.equal(rejected.body.code, 'OIDC_DEFAULT_ROLE_INVALID');
          assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND email=$2', [tenantId, invalidDefaultEmail])).rows[0].n, 0);
          assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND provider_user_id=$2', [tenantId, invalidDefaultSubject])).rows[0].n, 0);
          assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id IN (SELECT id FROM users WHERE tenant_id=$1 AND email=$2)', [tenantId, invalidDefaultEmail])).rows[0].n, 0);
        } finally {
          await adminPool.query(`UPDATE auth_providers SET default_role='docente',config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId]);
        }
      });


      const startRes8 = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const flowCookie8 = startRes8.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const stateData8 = JSON.parse(decodeURIComponent(flowCookie8.replace('oidc_flow=', '')));
      const versionNonce = new URL(startRes8.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(versionNonce);
      mockIdp.setClaims({ sub:`${fixtureSub}_stale_provider`, iss:idpInfo.url, aud:'client-123', nonce:versionNonce,
        email:`stale-${Date.now()}@andina.edu`, email_verified:true });
      mockIdp.setBeforeTokenResponse(async () => {
        await adminPool.query(`UPDATE auth_providers SET claims_policy='{"providerKind":"GENERIC_OIDC","jitMode":"DISABLED"}'::jsonb,
          config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId]);
      });
      const staleProvider = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',flowCookie8)
        .send({ state:stateData8.state, code:'code_stale_provider' });
      assert.equal(staleProvider.status, 409);
      assert.equal(staleProvider.body.code, 'AUTH_PROVIDER_CHANGED');
      await adminPool.query(`UPDATE auth_providers SET claims_policy='{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb,
        config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId]);
    });
    await t.test('ID01c-T01: Entra y Workspace validan pertenencia y autentican por identidad estable sin JIT por correo', async () => {
      const entraDirectory = '11111111-2222-4333-8444-555555555555';
      const entraObject = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const googleSubject = `google-stable-${Date.now()}`;
      const linkedEntraUser = `oidc_entra_${Date.now()}`;
      const linkedGoogleUser = `oidc_google_${Date.now()}`;
      const linkedEntraEmail = `entra-linked-${Date.now()}@andina.edu`;
      const linkedGoogleEmail = `google-linked-${Date.now()}@andina.edu`;
      await adminPool.query(`UPDATE auth_providers SET provider_kind='ENTRA',
        claims_policy=$2::jsonb,config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`,
        [tenantId, JSON.stringify({ providerKind:'ENTRA', allowedDirectoryIds:[entraDirectory], jitMode:'DISABLED' })]);
      await adminPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$3,$2,'Cuenta Entra vinculada','docente','local','ACTIVE',$4)`,
        [linkedEntraUser, linkedEntraEmail, tenantId, Date.now()]);
      await adminPool.query(`INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,auth_provider_id,issuer_url,created_at,updated_at)
        VALUES($1,$2,$3,'OIDC',$4,'prv_s10',$5,$6,$6)`,
        [`oidc_idt_entra_${Date.now()}`, tenantId, linkedEntraUser, `entra:${entraDirectory}:${entraObject}`, idpInfo.url, Date.now()]);
      const entraStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      assert.equal(entraStart.status, 200, JSON.stringify(entraStart.body));
      const entraCookie = entraStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const entraState = JSON.parse(decodeURIComponent(entraCookie.replace('oidc_flow=', '')));
      const entraNonce = new URL(entraStart.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(entraNonce);
      mockIdp.setClaims({ sub:`mutable-sub-${Date.now()}`, iss:idpInfo.url, aud:'client-123', nonce:entraNonce,
        tid:entraDirectory, oid:entraObject, email:linkedEntraEmail, email_verified:false });
      const entraLogin = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',entraCookie)
        .send({ state:entraState.state, code:'code_entra_linked' });
      assert.equal(entraLogin.status, 200, JSON.stringify(entraLogin.body));
      assert.equal(entraLogin.body.user.id, linkedEntraUser, 'tid+oid resuelven el vínculo incluso con sub/correo mutable');
      assert.equal(entraLogin.body.user.role, 'docente', 'la política del IdP no cambia el rol institucional existente');

      const deniedEntraStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const deniedEntraCookie = deniedEntraStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const deniedEntraState = JSON.parse(decodeURIComponent(deniedEntraCookie.replace('oidc_flow=', '')));
      const deniedEntraNonce = new URL(deniedEntraStart.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(deniedEntraNonce);
      mockIdp.setClaims({ sub:`denied-entra-${Date.now()}`, iss:idpInfo.url, aud:'client-123', nonce:deniedEntraNonce,
        tid:'99999999-8888-4777-8666-555555555555', oid:'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        email:`denied-entra-${Date.now()}@andina.edu`, email_verified:true });
      const deniedEntra = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',deniedEntraCookie)
        .send({ state:deniedEntraState.state, code:'code_entra_denied_directory' });
      assert.equal(deniedEntra.status, 400);
      assert.equal(deniedEntra.body.code, 'ENTRA_DIRECTORY_NOT_ALLOWED');

      await adminPool.query(`UPDATE auth_providers SET provider_kind='GOOGLE_WORKSPACE',
        claims_policy=$2::jsonb,config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`,
        [tenantId, JSON.stringify({ providerKind:'GOOGLE_WORKSPACE', allowedHostedDomains:['andina.edu'], jitMode:'DISABLED' })]);
      await adminPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$3,$2,'Cuenta Google vinculada','estudiante','local','ACTIVE',$4)`,
        [linkedGoogleUser, linkedGoogleEmail, tenantId, Date.now()]);
      await adminPool.query(`INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,auth_provider_id,issuer_url,created_at,updated_at)
        VALUES($1,$2,$3,'OIDC',$4,'prv_s10',$5,$6,$6)`,
        [`oidc_idt_google_${Date.now()}`, tenantId, linkedGoogleUser, googleSubject, idpInfo.url, Date.now()]);
      const googleStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const googleCookie = googleStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const googleState = JSON.parse(decodeURIComponent(googleCookie.replace('oidc_flow=', '')));
      const googleNonce = new URL(googleStart.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(googleNonce);
      mockIdp.setClaims({ sub:googleSubject, iss:idpInfo.url, aud:'client-123', nonce:googleNonce,
        hd:'andina.edu', email:linkedGoogleEmail, email_verified:false });
      const googleLogin = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',googleCookie)
        .send({ state:googleState.state, code:'code_google_linked' });
      assert.equal(googleLogin.status, 200, JSON.stringify(googleLogin.body));
      assert.equal(googleLogin.body.user.id, linkedGoogleUser, 'sub + hd permitido autentican la identidad previamente vinculada');

      const deniedGoogleStart = await request(app).get(`/api/v1/auth/oidc/start?tenant=${slug}`);
      const deniedGoogleCookie = deniedGoogleStart.headers['set-cookie'].find(c => c.startsWith('oidc_flow=')).split(';')[0];
      const deniedGoogleState = JSON.parse(decodeURIComponent(deniedGoogleCookie.replace('oidc_flow=', '')));
      const deniedGoogleNonce = new URL(deniedGoogleStart.body.authUrl).searchParams.get('nonce');
      mockIdp.setNonce(deniedGoogleNonce);
      mockIdp.setClaims({ sub:`denied-google-${Date.now()}`, iss:idpInfo.url, aud:'client-123', nonce:deniedGoogleNonce,
        hd:'outside.example', email:`denied-google-${Date.now()}@andina.edu`, email_verified:true });
      const deniedGoogle = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie',deniedGoogleCookie)
        .send({ state:deniedGoogleState.state, code:'code_google_denied_domain' });
      assert.equal(deniedGoogle.status, 400);
      assert.equal(deniedGoogle.body.code, 'GOOGLE_DOMAIN_NOT_ALLOWED');

      await adminPool.query(`UPDATE auth_providers SET provider_kind='GENERIC_OIDC',
        claims_policy='{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb,
        config_version=config_version+1 WHERE tenant_id=$1 AND id='prv_s10'`, [tenantId]);
    });

    await t.test('Criterio 1: Reproducción de vulnerabilidad del 16/11 rechazada bajo NODE_ENV=production', async () => {
      // Limpiar rate limits antes de la prueba de ataque
      await adminPool.query('DELETE FROM rate_limits;');

      const originalNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      try {
        // Usar IP diferenciada para evitar alcanzar el rate-limit de autenticación de producción
        const prodClientIp = '127.0.0.99';

        // Intento de ataque documentado en la auditoría del 16/11:
        // Enviar mockClaims y stateData en el cuerpo de la petición sin pasar por el IdP
        const exploitRes = await request(app)
          .post('/api/v1/auth/oidc/callback')
          .set('X-Forwarded-For', prodClientIp)
          .send({
            code: 'fake_code',
            state: 'fake_state',
            stateData: {
              state: 'fake_state',
              tenantId: 'inst_oidc_s10',
              expiresAt: Date.now() + 60000
            },
            mockClaims: {
              sub: 'fake_admin_attacker',
              email: 'admin@andina.edu',
              name: 'Attacker Admin',
              role: 'admin'
            }
          });

        // DEBE ser tajantemente rechazado con 400
        assert.equal(exploitRes.status, 400, 'Ataque con mockClaims en production debe ser rechazado con 400');
        assert.equal(exploitRes.body.token, undefined, 'No debe emitir token');

        assert.equal(exploitRes.body.code, 'MOCK_CLAIMS_DISABLED');
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
      }
    });
    } finally {
      await closeDbPool();
      config.DATABASE_URL = originalConfig.databaseUrl;
      config.APP_DATABASE_URL = originalConfig.appDatabaseUrl;
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    });

  } finally {
    mockIdp.server.closeAllConnections?.();
    await mockIdp.close();
    try {
      await adminPool.query('DELETE FROM auth_sessions WHERE tenant_id = $1;', [tenantId]);
      await adminPool.query('DELETE FROM oidc_login_flows WHERE tenant_id = $1;', [tenantId]);
      await adminPool.query('DELETE FROM auth_identities WHERE tenant_id = $1;', [tenantId]);
      await adminPool.query('DELETE FROM users WHERE tenant_id = $1;', [tenantId]);
      await adminPool.query("UPDATE platform_control.tenant_auth_policies SET mode='LOCAL',provider_id=NULL WHERE tenant_id=$1;", [tenantId]);
      await adminPool.query('DELETE FROM auth_providers WHERE tenant_id = $1;', [tenantId]);
      await adminPool.query('DELETE FROM platform_control.tenant_auth_policies WHERE tenant_id=$1;', [tenantId]);
      await adminPool.query('DELETE FROM tenants WHERE id = $1;', [tenantId]);
    } catch {}
    await closeDbPool();
    await adminPool.end();
  }
});
