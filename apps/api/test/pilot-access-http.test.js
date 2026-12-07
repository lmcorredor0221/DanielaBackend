import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as argon2 from '@node-rs/argon2';
import { withTestDb } from './helpers/db.js';

function cookiePair(headers, name) {
  const value = headers['set-cookie']?.find(item => item.startsWith(`${name}=`));
  assert.ok(value, `missing ${name} cookie`);
  return value.split(';', 1)[0];
}

test('PA07-T03: estado de concesión se recupera sin secretos y respeta RBAC/tenant (regresión PA06-T01)', async (t) => {
  const envKeys = [
    'DATABASE_URL', 'TEST_DATABASE_URL', 'DEFAULT_TENANT_ID', 'NODE_ENV', 'AUTH_MODE', 'APP_KEK',
    'AUTH_ACCESS_DISCOVERY_ENABLED', 'AUTH_ACCESS_HMAC_KEYS_JSON', 'AUTH_ACCESS_HMAC_ACTIVE_KEY_ID',
    'AUTH_ACCESS_DELIVERY_KEYRING_JSON', 'AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID', 'AUTH_MAIL_READY',
    'AUTH_MAIL_ENABLED', 'AUTH_MAIL_HOST', 'AUTH_MAIL_PORT', 'AUTH_MAIL_USER', 'AUTH_MAIL_PASSWORD',
    'AUTH_MAIL_FROM', 'AUTH_MAIL_TLS_SERVERNAME', 'AUTH_MAIL_TLS_CA_PEM', 'AUTH_MAIL_CONNECTION_TIMEOUT_MS',
    'AUTH_MAIL_GREETING_TIMEOUT_MS', 'AUTH_MAIL_SOCKET_TIMEOUT_MS',
    'PUBLIC_AUTH_ORIGIN', 'ALLOWED_ORIGINS'
  ];
  const original = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  let poolModule;

  try {
    await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';
      process.env.AUTH_MODE = 'local';
      process.env.APP_KEK = 'PA06 fixture key only; never a production credential';
      process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'true';
      process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ pa06test: crypto.randomBytes(32).toString('hex') });
      process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'pa06test';
      process.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON = JSON.stringify({ pa06delivery: crypto.randomBytes(32).toString('hex') });
      process.env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID = 'pa06delivery';
      process.env.AUTH_MAIL_READY = 'true'; // Readiness fixture only; no worker or SMTP is started in this HTTP test.
      process.env.PUBLIC_AUTH_ORIGIN = 'http://127.0.0.1:3000';
      process.env.ALLOWED_ORIGINS = 'http://127.0.0.1:3000';
      for (const key of envKeys.filter(item => item.startsWith('AUTH_MAIL_'))) delete process.env[key];

      const [{ app }, { config: apiConfig }, dbModule] = await Promise.all([
        import('../dist/server.js'), import('../dist/config.js'), import('../dist/db/pool.js')
      ]);
      poolModule = dbModule;
      apiConfig.NODE_ENV = 'test';
      apiConfig.AUTH_MODE = 'local';

      const request = (await import('supertest')).default;
      const suffix = crypto.randomBytes(6).toString('hex');
      const tenantA = `pa06a_${suffix}`;
      const tenantB = `pa06b_${suffix}`;
      const users = {
        adminA: `pa06admina_${suffix}`, adminB: `pa06adminb_${suffix}`,
        studentA: `pa06studenta_${suffix}`, teacherA: `pa06teachera_${suffix}`
      };
      const emails = {
        adminA: `pa06-admin-a-${suffix}@example.test`, adminB: `pa06-admin-b-${suffix}@example.test`,
        studentA: `pa06-student-a-${suffix}@example.test`, teacherA: `pa06-teacher-a-${suffix}@example.test`
      };
      const password = `PA06-${suffix}-local-only-password`;
      const passwordHash = await argon2.hash(password);
      const now = Date.now();
      const origin = 'http://127.0.0.1:3000';

      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
        VALUES ($1,$1,'PA06 Tenant A','a.pa06.test','ACTIVE',$3::jsonb,'{}',$4,$4),
               ($2,$2,'PA06 Tenant B','b.pa06.test','ACTIVE','{}','{}',$4,$4)`,
      [tenantA, tenantB, JSON.stringify({ color: '#123abc', tagline: 'Tenant A fixture' }), now]);
      await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES ($1,$5,$7,'Admin A','admin','local','ACTIVE',$11),
               ($2,$5,$8,'Student A','estudiante','local','ACTIVE',$11),
               ($3,$5,$9,'Teacher A','docente','local','ACTIVE',$11),
               ($4,$6,$10,'Admin B','admin','local','ACTIVE',$11)`,
      [users.adminA, users.studentA, users.teacherA, users.adminB, tenantA, tenantB,
        emails.adminA, emails.studentA, emails.teacherA, emails.adminB, now]);
      await ownerPool.query(`INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
        VALUES ($1,$5,$7,'LOCAL',$11,$15,$16,$16),
               ($2,$5,$8,'LOCAL',$12,$15,$16,$16),
               ($3,$5,$9,'LOCAL',$13,$15,$16,$16),
               ($4,$6,$10,'LOCAL',$14,$15,$16,$16)`,
      [`pa06ident_admina_${suffix}`, `pa06ident_studenta_${suffix}`, `pa06ident_teachera_${suffix}`,
        `pa06ident_adminb_${suffix}`, tenantA, tenantB, users.adminA, users.studentA, users.teacherA,
        users.adminB, emails.adminA, emails.studentA, emails.teacherA, emails.adminB, passwordHash, now]);

      const poc = {
        enabled: true,
        startsAt: new Date(now - 60_000).toISOString(),
        endsAt: new Date(now + 24 * 60 * 60_000).toISOString(),
        channels: ['EMAIL_OTP', 'EMAIL_LINK'],
        allowInstitutionalHandoff: true
      };
      const pocOtpOnly = { ...poc, channels: ['EMAIL_OTP'] };
      await ownerPool.query(`UPDATE ${`"${platformSchemaName.replace(/"/g, '""')}"`}.tenant_auth_policies
        SET poc_access=CASE tenant_id WHEN $1 THEN $3::jsonb WHEN $2 THEN $4::jsonb END,
          poc_access_version=1,updated_at=$5 WHERE tenant_id=ANY(ARRAY[$1,$2]::varchar[])`,
      [tenantA, tenantB, JSON.stringify(poc), JSON.stringify(pocOtpOnly), now]);

      const login = async (tenantId, email) => {
        const result = await request(app).post('/api/v1/auth/local/login').send({ tenantId, email, password });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body.token;
      };
      const adminToken = await login(tenantA, emails.adminA);
      const studentToken = await login(tenantA, emails.studentA);
      const adminBToken = await login(tenantB, emails.adminB);

      const contextResponse = await request(app).get(`/api/v1/auth/access-context?tenant=${tenantA}`)
        .set('Origin', origin);
      await t.test('PA09-T03: email discovery sin transporte suprime OTP/enlace y conserva handoff', () => {
        assert.equal(contextResponse.status, 200, JSON.stringify(contextResponse.body));
        assert.ok(contextResponse.body.methods.includes('ADMIN_HANDOFF'));
        assert.equal(contextResponse.body.methods.includes('EMAIL_OTP'), false);
        assert.equal(contextResponse.body.methods.includes('EMAIL_LINK'), false);
      });
      assert.equal(contextResponse.status, 200, JSON.stringify(contextResponse.body));
      assert.equal(contextResponse.headers['cache-control'], 'no-store, private, max-age=0');
      assert.equal(contextResponse.headers['referrer-policy'], 'no-referrer');
      assert.equal(contextResponse.body.name, 'PA06 Tenant A');
      assert.equal(contextResponse.body.branding.color, '#123abc');
      assert.ok(contextResponse.body.methods.includes('ADMIN_HANDOFF'));
      assert.deepEqual(Object.keys(contextResponse.body).sort(), ['branding', 'csrfToken', 'methods', 'name', 'tenantId']);
      assert.doesNotMatch(JSON.stringify(contextResponse.body), /email|clientId|secret|members/i);
      const csrfCookie = cookiePair(contextResponse.headers, 'poc-csrf');
      const csrfToken = contextResponse.body.csrfToken;
      assert.equal(csrfCookie.split('=')[1], csrfToken);

      // A separate app models a ready delivery worker without starting SMTP or a worker in this HTTP test.
      // Keep the main app's no-mail capability cached for the tenant-bound fallback regression above.
      process.env.AUTH_MAIL_READY = 'true';
      const express = (await import('express')).default;
      const { createPilotAccessRouter } = await import('../dist/routes/pilot-access.routes.js');
      const emailApp = express();
      emailApp.use(express.json());
      emailApp.use((req, _res, next) => {
        req.cookies = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
          const separator = part.indexOf('=');
          if (separator <= 0) continue;
          const key = part.slice(0, separator).trim();
          const value = part.slice(separator + 1).trim();
          try { req.cookies[key] = decodeURIComponent(value); } catch { req.cookies[key] = value; }
        }
        next();
      });
      emailApp.use('/api/v1/auth', createPilotAccessRouter({
        pool: poolModule.getDbPool(),
        authAccessConfig: (await import('../dist/config/auth-access-config.js')).loadAuthAccessConfig()
      }));
      const emailAgent = request.agent(emailApp);
      const emailContext = await emailAgent.get('/api/v1/auth/email/context').set('Origin', origin);
      assert.equal(emailContext.status, 200, JSON.stringify(emailContext.body));
      assert.deepEqual(Object.keys(emailContext.body), ['csrfToken']);
      assert.match(emailContext.body.csrfToken, /^[A-Za-z0-9_-]{43}$/);
      const emailCookies = emailContext.headers['set-cookie'] || [];
      assert.ok(emailCookies.some(value => value.startsWith('poc-context=')));
      assert.ok(emailCookies.some(value => value.startsWith('poc-nonce=')));
      const clearedTenantCookie = emailCookies.find(value => value.startsWith('poc-tenant='));
      const tenantCookieValue = clearedTenantCookie?.match(/^poc-tenant=([^;]*)/i)?.[1];
      assert.ok(!clearedTenantCookie || (tenantCookieValue === '' && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(clearedTenantCookie)),
        'el bootstrap de correo no selecciona tenant y borra cualquier cookie previa');
      assert.doesNotMatch(JSON.stringify(emailContext.body), /tenant|membership|role|email/i);
      const accessAgent = request.agent(emailApp);
      const enabledContext = await accessAgent.get(`/api/v1/auth/access-context?tenant=${tenantA}`).set('Origin', origin);
      assert.equal(enabledContext.status, 200, JSON.stringify(enabledContext.body));
      assert.ok(enabledContext.body.methods.includes('EMAIL_OTP'));
      assert.ok(enabledContext.body.methods.includes('EMAIL_LINK'),
        'PA14: discovery publica enlace sólo después de activar la preparación de entrega y la política tenant');
      const otpOnlyContext = await request(emailApp).get(`/api/v1/auth/access-context?tenant=${tenantB}`).set('Origin', origin);
      assert.equal(otpOnlyContext.status, 200, JSON.stringify(otpOnlyContext.body));
      assert.ok(otpOnlyContext.body.methods.includes('EMAIL_OTP'));
      assert.equal(otpOnlyContext.body.methods.includes('EMAIL_LINK'), false,
        'un tenant que sólo autorizó OTP no publica EMAIL_LINK');
      const deniedEmailOrigin = await request(emailApp).get('/api/v1/auth/email/context')
        .set('Origin', 'https://attacker.example.test');
      assert.equal(deniedEmailOrigin.status, 403);

      const emailPost = email => emailAgent.post('/api/v1/auth/email/request')
        .set({ Origin: origin, 'x-csrf-token': emailContext.body.csrfToken })
        .send({ email, channel: 'EMAIL_OTP', tenantHint: `missing-${suffix}` });
      const existingEmail = await emailPost(emails.studentA);
      const unknownEmail = await emailPost(`unknown-${suffix}@example.test`);
      const existingLink = await emailAgent.post('/api/v1/auth/email/request')
        .set({ Origin:origin, 'x-csrf-token':emailContext.body.csrfToken })
        .send({ email:emails.studentA, channel:'EMAIL_LINK', tenantHint:tenantA });
      assert.equal(existingEmail.status, 202, JSON.stringify(existingEmail.body));
      assert.equal(unknownEmail.status, 202, JSON.stringify(unknownEmail.body));
      assert.equal(existingLink.status, 202, JSON.stringify(existingLink.body));
      assert.deepEqual(Object.keys(existingEmail.body).sort(), ['accepted', 'flowId']);
      assert.deepEqual(Object.keys(unknownEmail.body).sort(), ['accepted', 'flowId']);
      assert.equal(existingEmail.body.accepted, true);
      assert.equal(unknownEmail.body.accepted, true);
      assert.notEqual(existingEmail.body.flowId, unknownEmail.body.flowId);
      const linkFlow = await ownerPool.query(`SELECT f.channel,d.channel AS delivery_channel,d.status AS delivery_status
        FROM "${`${schemaName}_auth_access`.replace(/"/g, '""')}".email_flows f
        JOIN "${`${schemaName}_auth_access`.replace(/"/g, '""')}".email_deliveries d USING(flow_id)
        WHERE f.flow_id=$1`, [existingLink.body.flowId]);
      assert.deepEqual(linkFlow.rows[0], { channel:'EMAIL_LINK', delivery_channel:'EMAIL_LINK', delivery_status:'PENDING' },
        'el endpoint acepta y encola sólo en el buzón de fixture; no inicia envío externo');
      const linkBody = { flowId:existingLink.body.flowId, token:'x'.repeat(43) };
      const deniedLinkOrigin = await request(emailApp).post('/api/v1/auth/email/verify-link')
        .set('Origin', 'https://attacker.example.test').send(linkBody);
      assert.equal(deniedLinkOrigin.status, 403, 'el POST de verificación exige un Origin permitido');
      const missingLinkContext = await request(emailApp).post('/api/v1/auth/email/verify-link')
        .set('Origin', origin).send(linkBody);
      assert.equal(missingLinkContext.status, 401, 'sin cookie de contexto/nonce no se crea una prueba autenticada');
      const flows = await ownerPool.query(`SELECT flow_id,tenant_hint FROM "${`${schemaName}_auth_access`.replace(/"/g, '""')}".email_flows WHERE flow_id=ANY($1::text[])`,
        [[existingEmail.body.flowId, unknownEmail.body.flowId]]);
      assert.equal(flows.rowCount, 2, 'se crean flujos globales sin buscar la pertenencia antes del OTP');
      assert.deepEqual(flows.rows.map(row => row.tenant_hint), [`missing-${suffix}`, `missing-${suffix}`]);
      const missingCsrf = await request(emailApp).post('/api/v1/auth/email/request').set('Origin', origin)
        .send({ email: emails.studentA, channel: 'EMAIL_OTP' });
      assert.equal(missingCsrf.status, 403);

      const hostileOrigin = await request(app).get(`/api/v1/auth/access-context?tenant=${tenantA}`)
        .set('Origin', 'https://attacker.example.test');
      assert.equal(hostileOrigin.status, 403);
      const adminHeaders = { Authorization: `Bearer ${adminToken}`, Origin: origin };
      const deniedStudent = await request(app).post(`/api/v1/academic/users/${users.studentA}/pilot-access-grants`)
        .set({ Authorization: `Bearer ${studentToken}`, Origin: origin });
      assert.equal(deniedStudent.status, 403);
      const deniedCrossTenant = await request(app).post(`/api/v1/academic/users/${users.adminB}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(deniedCrossTenant.status, 403);
      const deniedOtherTenant = await request(app).post(`/api/v1/academic/users/${users.studentA}/pilot-access-grants`)
        .set({ Authorization: `Bearer ${adminBToken}`, Origin: origin });
      assert.equal(deniedOtherTenant.status, 403);

      const unknownTenant = await request(app).get(`/api/v1/auth/access-context?tenant=missing-${suffix}`)
        .set('Origin', origin);
      const suspendedTenant = await ownerPool.query(`UPDATE tenants SET status='SUSPENDED' WHERE id=$1`, [tenantB]);
      assert.equal(suspendedTenant.rowCount, 1);
      const unavailableTenant = await request(app).get(`/api/v1/auth/access-context?tenant=${tenantB}`)
        .set('Origin', origin);
      assert.equal(unknownTenant.status, 404);
      assert.equal(unavailableTenant.status, 404);
      assert.equal(unknownTenant.body.code, unavailableTenant.body.code, 'tenant inexistente y suspendido comparten respuesta');
      assert.equal(unknownTenant.body.detail, unavailableTenant.body.detail);

      const issued = await request(app).post(`/api/v1/academic/users/${users.studentA}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(issued.status, 201, JSON.stringify(issued.body));
      assert.match(issued.body.token, /^[A-Za-z0-9_-]{43}$/);
      assert.match(issued.body.grant.accessUrl, /^http:\/\/127\.0\.0\.1:3000\/#\/login\?tenant=/);
      assert.doesNotMatch(issued.body.grant.accessUrl, /token=/i);
      assert.equal(issued.headers['cache-control'], 'no-store, private, max-age=0');
      const pendingState = await request(app).get(`/api/v1/academic/users/${users.studentA}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(pendingState.status, 200, JSON.stringify(pendingState.body));
      assert.equal(pendingState.headers['cache-control'], 'no-store, private, max-age=0');
      assert.deepEqual(pendingState.body.grant, {
        invitationId: issued.body.grant.invitationId, status: 'PENDING',
        createdAt: Number((await ownerPool.query('SELECT created_at FROM user_access_invitations WHERE tenant_id=$1 AND id=$2', [tenantA, issued.body.grant.invitationId])).rows[0].created_at),
        expiresAt: issued.body.grant.expiresAt
      });
      assert.doesNotMatch(JSON.stringify(pendingState.body), /token|hash|email|secret/i);
      const crossTenantState = await request(app).get(`/api/v1/academic/users/${users.adminB}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(crossTenantState.status, 200);
      assert.deepEqual(crossTenantState.body, { grant: null }, 'un usuario de otro tenant no revela ni su existencia ni sus concesiones');
      const deniedStudentState = await request(app).get(`/api/v1/academic/users/${users.studentA}/pilot-access-grants`)
        .set({ Authorization: `Bearer ${studentToken}` });
      assert.equal(deniedStudentState.status, 403, 'un estudiante no puede consultar concesiones');
      const revoked = await request(app).delete(`/api/v1/academic/users/${users.studentA}/pilot-access-grants/${issued.body.grant.invitationId}`)
        .set(adminHeaders);
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      const revokedState = await request(app).get(`/api/v1/academic/users/${users.studentA}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(revokedState.body.grant.status, 'REVOKED');

      const redeemBody = (invitationId, token) => ({ tenantId: tenantA, invitationId, email: emails.studentA, token, csrfToken });
      const unknownId = `uai_${crypto.randomBytes(16).toString('hex')}`;
      const invalidGrant = await request(app).post('/api/v1/auth/pilot-grants/redeem')
        .set({ Origin: origin, Cookie: csrfCookie, 'x-csrf-token': csrfToken })
        .send(redeemBody(unknownId, issued.body.token));
      const revokedGrant = await request(app).post('/api/v1/auth/pilot-grants/redeem')
        .set({ Origin: origin, Cookie: csrfCookie, 'x-csrf-token': csrfToken })
        .send(redeemBody(issued.body.grant.invitationId, issued.body.token));
      assert.equal(invalidGrant.status, 401);
      assert.equal(invalidGrant.body.code, revokedGrant.body.code, 'grant desconocido y revocado comparten código');
      assert.equal(invalidGrant.body.detail, revokedGrant.body.detail, 'grant desconocido y revocado comparten detalle');

      const second = await request(app).post(`/api/v1/academic/users/${users.teacherA}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(second.status, 201, JSON.stringify(second.body));
      const invalidCsrf = await request(app).post('/api/v1/auth/pilot-grants/redeem')
        .set({ Origin: origin, Cookie: csrfCookie, 'x-csrf-token': `${csrfToken[0] === 'A' ? 'B' : 'A'}${csrfToken.slice(1)}` })
        .send({ ...redeemBody(second.body.grant.invitationId, second.body.token), email: emails.teacherA });
      assert.equal(invalidCsrf.status, 403);
      const hostileRedeem = await request(app).post('/api/v1/auth/pilot-grants/redeem')
        .set({ Origin: 'https://attacker.example.test', Cookie: csrfCookie, 'x-csrf-token': csrfToken })
        .send({ ...redeemBody(second.body.grant.invitationId, second.body.token), email: emails.teacherA });
      assert.equal(hostileRedeem.status, 403);
      const querySecret = await request(app).post(`/api/v1/auth/pilot-grants/redeem?token=${second.body.token}`)
        .set({ Origin: origin, Cookie: csrfCookie, 'x-csrf-token': csrfToken })
        .send({ ...redeemBody(second.body.grant.invitationId, second.body.token), email: emails.teacherA });
      assert.equal(querySecret.status, 400);
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, second.body.grant.invitationId])).rows[0].status, 'PENDING', 'GET/CSRF/token en query no consume grant');

      const successful = await request(app).post('/api/v1/auth/pilot-grants/redeem')
        .set({ Origin: origin, Cookie: csrfCookie, 'x-csrf-token': csrfToken })
        .send({ ...redeemBody(second.body.grant.invitationId, second.body.token), email: emails.teacherA });
      assert.equal(successful.status, 200, JSON.stringify(successful.body));
      assert.deepEqual(Object.keys(successful.body).sort(), ['absoluteExpiresAt', 'expiresAt', 'success', 'user']);
      assert.equal(JSON.stringify(successful.body).includes(second.body.token), false);
      assert.equal(JSON.stringify(successful.body).includes('refreshToken'), false);
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, second.body.grant.invitationId])).rows[0].status, 'CONSUMED');
      const consumedState = await request(app).get(`/api/v1/academic/users/${users.teacherA}/pilot-access-grants`)
        .set(adminHeaders);
      assert.equal(consumedState.body.grant.status, 'CONSUMED');
      assert.equal(consumedState.body.grant.invitationId, second.body.grant.invitationId);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
        [tenantA, users.teacherA])).rows[0].n, 1);
    });
  } finally {
    if (poolModule?.closeDbPool) await poolModule.closeDbPool();
    for (const key of envKeys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
});

test('PA07-T03: registro runtime y OpenAPI describen la lectura segura de concesión', async () => {
  await import('../dist/server.js');
  const { ROUTES } = await import('../dist/routes/route-registry.js');
  const root = process.cwd();
  const openapi = JSON.parse(fs.readFileSync(path.join(root, 'docs/api/openapi.json'), 'utf8'));
  const yaml = fs.readFileSync(path.join(root, 'docs/api/openapi.yaml'), 'utf8');
  const expected = [
    { fullPath: '/api/v1/auth/access-context', method: 'get', permission: 'public' },
    { fullPath: '/api/v1/auth/pilot-grants/redeem', method: 'post', permission: 'public' },
    { fullPath: '/api/v1/academic/users/:id/pilot-access-grants', method: 'get', permission: 'academic:user:manage' },
    { fullPath: '/api/v1/academic/users/:id/pilot-access-grants', method: 'post', permission: 'academic:user:manage' },
    { fullPath: '/api/v1/academic/users/:id/pilot-access-grants/:grantId', method: 'delete', permission: 'academic:user:manage' }
  ];
  for (const item of expected) {
    const route = ROUTES.find(value => value.fullPath === item.fullPath && value.method === item.method);
    assert.equal(route?.permission, item.permission, `${item.method} ${item.fullPath} runtime permission`);
    if (item.fullPath.endsWith('/users/:id/pilot-access-grants') && item.method === 'post') {
      assert.equal(route?.noRequestBody, true, 'POST grant issue explicitly rejects a request body');
    }
    const openapiPath = item.fullPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const operation = openapi.paths[openapiPath]?.[item.method];
    assert.ok(operation, `${item.method.toUpperCase()} ${openapiPath} in OpenAPI JSON`);
    if (item.permission === 'public') assert.deepEqual(operation.security, []);
    else assert.ok(operation.security?.some(value => value.BearerAuth), `${item.method} requires bearer security`);
    assert.ok(yaml.includes(`  ${openapiPath}:`), `${openapiPath} in OpenAPI YAML`);
  }
  assert.equal(openapi.paths['/api/v1/academic/users/{id}/pilot-access-grants'].post.requestBody, undefined,
    'POST issue does not declare a request body');
  const stateOperation=openapi.paths['/api/v1/academic/users/{id}/pilot-access-grants'].get;
  assert.ok(stateOperation,'GET grant state is in OpenAPI');
  assert.match(JSON.stringify(stateOperation.responses['200']),/invitationId.*status.*createdAt.*expiresAt/s);
  assert.doesNotMatch(JSON.stringify(stateOperation.responses['200']),/token_hash|refreshToken|clientId/i);
  assert.match(JSON.stringify(openapi.paths['/api/v1/academic/users/{id}/pilot-access-grants'].post), /token.*una sola vez/i);
  const issueOperation = openapi.paths['/api/v1/academic/users/{id}/pilot-access-grants'].post;
  assert.equal((issueOperation.parameters || []).some(value => /token/i.test(value.name)), false,
    'no bearer appears in URL parameters');
  assert.match(issueOperation.responses['201'].content['application/json'].schema.properties.token.description, /una sola vez/i);
});

test('PA13-T04: la regeneración OpenAPI conserva respuestas PoC precisas sin revelar secretos', () => {
  const root = process.cwd();
  const openapi = JSON.parse(fs.readFileSync(path.join(root, 'docs/api/openapi.json'), 'utf8'));
  const yaml = fs.readFileSync(path.join(root, 'docs/api/openapi.yaml'), 'utf8');
  const pathKey = '/api/v1/academic/users/{id}/pilot-access-grants';
  const get = openapi.paths[pathKey]?.get;
  const post = openapi.paths[pathKey]?.post;

  assert.ok(get && post, 'ambas operaciones permanecen en el catálogo regenerado');
  const getResponse = get.responses['200'].content['application/json'].schema;
  const grantSchema = getResponse.properties.grant.oneOf.find(value => value.type === 'object');
  assert.deepEqual(grantSchema.required, ['invitationId', 'status', 'createdAt', 'expiresAt']);
  assert.equal(Object.hasOwn(getResponse.properties, 'token'), false);
  assert.doesNotMatch(JSON.stringify(getResponse), /token_hash|refreshToken|clientId/i);

  const postResponse = post.responses['201'].content['application/json'].schema;
  assert.match(postResponse.properties.token.description, /una sola vez/i);
  assert.equal(post.requestBody, undefined, 'la emisión no recibe token en request body');
  assert.ok(yaml.includes('Se muestra una sola vez; debe entregarse al usuario fuera de logs.'));
});
