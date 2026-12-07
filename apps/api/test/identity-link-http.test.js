process.env.NODE_ENV = 'test';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import request from 'supertest';
import * as argon2 from '@node-rs/argon2';
import { app } from '../dist/server.js';
import { closeDbPool } from '../dist/db/pool.js';
import { config } from '../dist/config.js';
import { encrypt } from '../dist/security/crypto.js';
import { UserAccessInvitationService } from '../dist/application/user-access-invitation.service.js';
import { createOidcTestIdp } from './helpers/oidc-test-idp.js';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

test('ID03b-T01 OIDC vincula y autentica la cuenta preaprovisionada con el mismo tenant, ID y rol', async () => {
  const oldConfig = { databaseUrl: config.DATABASE_URL, appDatabaseUrl: config.APP_DATABASE_URL };
  const envKeys = ['DATABASE_URL', 'TEST_DATABASE_URL', 'APP_DATABASE_URL', 'PUBLIC_AUTH_ORIGIN', 'NODE_ENV'];
  const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const origin = 'http://127.0.0.1:3000';
  process.env.PUBLIC_AUTH_ORIGIN = origin;
  process.env.NODE_ENV = 'test';
  const idp = await createOidcTestIdp({ clientId: 'id03b-client', clientSecret: 'test-client-secret' });
  const idpInfo = await idp.listen();
  let disposableUrl;
  let isolated;

  try {
    isolated = await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
      disposableUrl = testUrl;
      const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const tenantId = `id03bt_${suffix}`;
      const otherTenantId = `id03bo_${suffix}`;
      const providerId = `id03bp_${suffix}`;
      const otherProviderId = `id03bq_${suffix}`;
      const adminId = `id03ba_${suffix}`;
      const targetId = `id03bu_${suffix}`;
      const otherTargetId = `id03bv_${suffix}`;
      const localUserId = `id03bl_${suffix}`;
      const now = Date.now();
      const secret = encrypt('test-client-secret');
      const passwordHash = await argon2.hash('local-login-test-password');
      const platform = `"${platformSchemaName.replace(/"/g, '""')}"`;

      for (const [id, slug] of [[tenantId, `id03b-${suffix}`], [otherTenantId, `id03bo-${suffix}`]]) {
        await ownerPool.query(
          `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
           VALUES($1,$2,'ID03b test institution','andina.edu','ACTIVE',$3,$3)`, [id, slug, now]
        );
      }
      await ownerPool.query(
        `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at,
          provider_kind,claims_policy)
         VALUES($1,$3,'ID03b loopback','OIDC',TRUE,TRUE,'id03b-client',$4,$5,'andina.edu','estudiante',$6,$6,1,
          'VALID',$6,'GENERIC_OIDC','{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb),
               ($2,$7,'ID03b other tenant loopback','OIDC',TRUE,TRUE,'id03b-other-client',$4,$5,'andina.edu','estudiante',$6,$6,1,
          'VALID',$6,'GENERIC_OIDC','{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb)`,
        [providerId, otherProviderId, tenantId, secret, idpInfo.url, now, otherTenantId]
      );
      await ownerPool.query(
        `UPDATE ${platform}.tenant_auth_policies SET mode='LOCAL_AND_OIDC',provider_id=$2,version=2,updated_at=$3
          WHERE tenant_id=$1`, [tenantId, providerId, now]
      );
      await ownerPool.query(
        `UPDATE ${platform}.tenant_auth_policies SET mode='LOCAL_AND_OIDC',provider_id=$2,version=2,updated_at=$3
          WHERE tenant_id=$1`, [otherTenantId, otherProviderId, now]
      );
      await ownerPool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$5,'admin@andina.edu','Admin ID03b','admin','local','ACTIVE',$6),
               ($2,$5,'target@andina.edu','Target docente','docente','local','ACTIVE',$6),
               ($3,$5,'other@andina.edu','Other docente','docente','local','ACTIVE',$6),
               ($4,$5,'local@andina.edu','Local student','estudiante','local','ACTIVE',$6)`,
        [adminId, targetId, otherTargetId, localUserId, tenantId, now]
      );
      await ownerPool.query(
        `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
         VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)`,
        [`id03bl_${suffix}`, tenantId, localUserId, 'local@andina.edu', passwordHash, now]
      );
      await ownerPool.query(
        `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,auth_provider_id,issuer_url,created_at,updated_at)
         VALUES($1,$2,$3,'OIDC',$4,$5,$6,$7,$7)`,
        [`id03bx_${suffix}`, tenantId, otherTargetId, `already-linked-${suffix}`, providerId, idpInfo.url, now]
      );

      await withAppRuntimeRole(testUrl, schemaName, async ({ databaseUrl }) => {
        await closeDbPool();
        config.DATABASE_URL = databaseUrl;
        config.APP_DATABASE_URL = databaseUrl;
        process.env.DATABASE_URL = databaseUrl;
        process.env.TEST_DATABASE_URL = databaseUrl;
        process.env.APP_DATABASE_URL = databaseUrl;
        const apiPool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
        try {
          const invites = new UserAccessInvitationService(apiPool);
          const first = await invites.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
          assert.equal(first.status, 'ISSUED');
          const started = await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin).send({
            tenantId, invitationId: first.invitationId, token: first.token
          });
          assert.equal(started.status, 200, JSON.stringify(started.body));
          assert.equal(started.headers['cache-control'], 'no-store, private, max-age=0');
          assert.ok(started.body.authUrl.includes('code_challenge='));
          assert.equal(started.body.token, undefined, 'el inicio no devuelve el bearer');
          const flowCookie = started.headers['set-cookie'].find(value => value.startsWith('oidc_flow=')).split(';')[0];
          const stateData = JSON.parse(decodeURIComponent(flowCookie.replace('oidc_flow=', '')));
          assert.deepEqual(Object.keys(stateData).sort(), ['state', 'tenantId']);
          const nonce = new URL(started.body.authUrl).searchParams.get('nonce');
          idp.setNonce(nonce);
          idp.setClaims({ sub: `target-sub-${suffix}`, iss: idpInfo.url, aud: 'id03b-client', nonce,
            email: 'unrelated@andina.edu', email_verified: true, name: 'Proveedor claims name' });

          const callbacks = await Promise.all([0, 1].map(() => request(app)
            .post('/api/v1/auth/oidc/callback').set('Cookie', flowCookie)
            .send({ state: stateData.state, code: `code-${suffix}` })));
          assert.deepEqual(callbacks.map(result => result.status).sort(), [200, 400],
            'callbacks concurrentes sólo pueden consumir el estado durable una vez');
          const success = callbacks.find(result => result.status === 200);
          assert.equal(success.body.user.id, targetId, 'el destino viene de la invitación, no del email/sub existente');
          assert.equal(success.body.user.role, 'docente', 'la vinculación conserva el rol institucional preexistente');
          assert.ok(success.body.token);
          assert.equal(success.body.identityLink, undefined, 'el indicador interno no altera el contrato JSON de API');
          const linkedIdentity = await ownerPool.query(
            `SELECT user_id FROM auth_identities WHERE tenant_id=$1 AND provider_type='OIDC'
              AND auth_provider_id=$2 AND issuer_url=$3 AND provider_user_id=$4`,
            [tenantId, providerId, idpInfo.url, `target-sub-${suffix}`]
          );
          assert.deepEqual(linkedIdentity.rows, [{ user_id: targetId }]);
          assert.equal((await ownerPool.query('SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2',
            [tenantId, first.invitationId])).rows[0].status, 'CONSUMED');
          assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2',
            [tenantId, targetId])).rows[0].n, 1, 'la carrera sólo emite una sesión');

          const browserInvitation = await invites.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
          const browserStart = await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin).send({
            tenantId, invitationId: browserInvitation.invitationId, token: browserInvitation.token
          });
          assert.equal(browserStart.status, 200);
          const browserCookie = browserStart.headers['set-cookie'].find(value => value.startsWith('oidc_flow=')).split(';')[0];
          const browserState = JSON.parse(decodeURIComponent(browserCookie.replace('oidc_flow=', '')));
          const browserNonce = new URL(browserStart.body.authUrl).searchParams.get('nonce');
          idp.setNonce(browserNonce);
          idp.setClaims({ sub: `browser-return-sub-${suffix}`, iss: idpInfo.url, aud: 'id03b-client', nonce: browserNonce,
            email: 'unrelated@andina.edu', email_verified: true, name: 'Vinculación de navegador' });
          const browserCallback = await request(app).post('/api/v1/auth/oidc/callback')
            .set('Cookie', browserCookie).set('Accept', 'text/html')
            .send({ state: browserState.state, code: `browser-return-${suffix}` });
          assert.equal(browserCallback.status, 303, JSON.stringify(browserCallback.body));
          assert.equal(browserCallback.headers.location, `${origin}/#/login`);
          assert.ok(browserCallback.headers['set-cookie']?.some(value => value.startsWith('at=')),
            'la sesión vinculada queda en cookies antes de volver a Daniela');

          const replayStart = await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin).send({
            tenantId, invitationId: first.invitationId, token: first.token
          });
          assert.equal(replayStart.status, 400, 'la invitación consumida no puede iniciar otro vínculo');
          assert.equal((await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', 'https://attacker.example.test')
            .send({ tenantId, invitationId: first.invitationId, token: first.token })).status, 403);
          assert.equal((await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin)
            .send({ tenantId, invitationId: first.invitationId, token: first.token, providerId })).status, 400,
          'el cliente no puede seleccionar proveedor ni ampliar campos del contrato');

          const crossTenant = await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin).send({
            tenantId: otherTenantId, invitationId: first.invitationId, token: first.token
          });
          assert.equal(crossTenant.status, 400, 'una invitación no se puede trasladar a otro tenant');
          assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM oidc_login_flows WHERE tenant_id=$1 AND link_invitation_id=$2',
            [otherTenantId, first.invitationId])).rows[0].n, 0, 'el tenant ajeno no conserva el flujo');

          const collision = await invites.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
          assert.equal(collision.status, 'ISSUED');
          const collisionStart = await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin).send({
            tenantId, invitationId: collision.invitationId, token: collision.token
          });
          assert.equal(collisionStart.status, 200);
          const collisionCookie = collisionStart.headers['set-cookie'].find(value => value.startsWith('oidc_flow=')).split(';')[0];
          const collisionState = JSON.parse(decodeURIComponent(collisionCookie.replace('oidc_flow=', '')));
          const collisionNonce = new URL(collisionStart.body.authUrl).searchParams.get('nonce');
          idp.setNonce(collisionNonce);
          idp.setClaims({ sub: `already-linked-${suffix}`, iss: idpInfo.url, aud: 'id03b-client', nonce: collisionNonce,
            email: 'target@andina.edu', email_verified: true });
          const collisionCallback = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie', collisionCookie)
            .send({ state: collisionState.state, code: `collision-${suffix}` });
          assert.equal(collisionCallback.status, 409);
          assert.equal(collisionCallback.body.code, 'OIDC_IDENTITY_ALREADY_LINKED');
          assert.equal((await ownerPool.query('SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2',
            [tenantId, collision.invitationId])).rows[0].status, 'PENDING', 'un sub ajeno no consume la invitación');
          assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2',
            [tenantId, targetId])).rows[0].n, 2, 'un sub ocupado no crea una sesión adicional');

          const badDomain = await invites.issue({ tenantId, userId: otherTargetId, actorId: adminId, purpose: 'OIDC_LINK' });
          assert.equal(badDomain.status, 'ISSUED');
          const badDomainStart = await request(app).post('/api/v1/auth/oidc/link/start').set('Origin', origin).send({
            tenantId, invitationId: badDomain.invitationId, token: badDomain.token
          });
          assert.equal(badDomainStart.status, 200);
          const badDomainCookie = badDomainStart.headers['set-cookie'].find(value => value.startsWith('oidc_flow=')).split(';')[0];
          const badDomainState = JSON.parse(decodeURIComponent(badDomainCookie.replace('oidc_flow=', '')));
          const badDomainNonce = new URL(badDomainStart.body.authUrl).searchParams.get('nonce');
          idp.setNonce(badDomainNonce);
          idp.setClaims({ sub: `outside-domain-${suffix}`, iss: idpInfo.url, aud: 'id03b-client', nonce: badDomainNonce,
            email: 'student@outside.example', email_verified: true });
          const badDomainCallback = await request(app).post('/api/v1/auth/oidc/callback').set('Cookie', badDomainCookie)
            .send({ state: badDomainState.state, code: `outside-domain-${suffix}` });
          assert.equal(badDomainCallback.status, 400);
          assert.equal(badDomainCallback.body.code, 'DOMAIN_RESTRICTED');
          assert.equal((await ownerPool.query('SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2',
            [tenantId, badDomain.invitationId])).rows[0].status, 'PENDING');

          const localLogin = await request(app).post('/api/v1/auth/local/login').send({
            tenantId, email: 'local@andina.edu', password: 'local-login-test-password'
          });
          assert.equal(localLogin.status, 200, JSON.stringify(localLogin.body));
          assert.equal(localLogin.body.user.id, localUserId);
          assert.equal(localLogin.body.user.role, 'estudiante');
          assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1', [tenantId])).rows[0].n, 4,
            'el flujo no crea usuarios por email');
        } finally {
          await apiPool.end();
          await closeDbPool();
          config.DATABASE_URL = oldConfig.databaseUrl;
          config.APP_DATABASE_URL = oldConfig.appDatabaseUrl;
          for (const [key, value] of Object.entries(oldEnv)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
          }
        }
      });
    });
    assert.equal(isolated.skipped, false);
  } finally {
    await closeDbPool();
    config.DATABASE_URL = oldConfig.databaseUrl;
    config.APP_DATABASE_URL = oldConfig.appDatabaseUrl;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    idp.server.closeAllConnections?.();
    await idp.close();
    if (disposableUrl && isolated) {
      const probe = new pg.Client({ connectionString: disposableUrl });
      await probe.connect();
      const expectedSchemas = [isolated.schemaName, `${isolated.schemaName}_platform_control`, `${isolated.schemaName}_auth_access`];
      const remaining = await probe.query('SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[])', [expectedSchemas]);
      await probe.end();
      assert.deepEqual(remaining.rows, [], 'el cleanup del fixture elimina sus esquemas efímeros');
    }
  }
});
