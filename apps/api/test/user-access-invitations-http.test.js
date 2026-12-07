import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import pg from 'pg';
import { assertDisposableDatabase, withTestDb } from './helpers/db.js';
import { hashAccessToken } from '../dist/security/one-time-access-secret.js';

test('ID02c-T01 - HTTP invitation issue/revoke/redeem: tenant isolation, one-time secret, limits, no session', async () => {
  const envKeys = [
    'DATABASE_URL', 'TEST_DATABASE_URL', 'NODE_ENV', 'AUTH_MODE', 'APP_KEK', 'DEFAULT_TENANT_ID',
    'AUTH_ACCESS_DISCOVERY_ENABLED', 'AUTH_ACCESS_HMAC_KEYS_JSON', 'AUTH_ACCESS_HMAC_ACTIVE_KEY_ID',
    'AUTH_ACCESS_LIMITS_JSON', 'PUBLIC_AUTH_ORIGIN', 'ALLOWED_ORIGINS'
  ];
  const original = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  let poolModule;
  let fixtureDatabaseUrl;
  let fixtureSchemaName;
  try {
    const fixture = await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
      fixtureDatabaseUrl = testUrl;
      fixtureSchemaName = schemaName;
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';
      process.env.AUTH_MODE = 'local';
      process.env.APP_KEK = 'ID02c fixture key, never a credential';
      process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'false';
      process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ id02ctest: crypto.randomBytes(32).toString('hex') });
      process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'id02ctest';
      process.env.AUTH_ACCESS_LIMITS_JSON = JSON.stringify({ verifyPerFlow: 2 });
      process.env.PUBLIC_AUTH_ORIGIN = 'http://127.0.0.1:3000';
      process.env.ALLOWED_ORIGINS = 'http://127.0.0.1:3000';
      delete process.env.DEFAULT_TENANT_ID;

      const [{ app }, { config: apiConfig }, dbModule] = await Promise.all([
        import('../dist/server.js'), import('../dist/config.js'), import('../dist/db/pool.js')
      ]);
      poolModule = dbModule;
      apiConfig.NODE_ENV = 'test';
      apiConfig.AUTH_MODE = 'local';
      const request = (await import('supertest')).default;
      const suffix = crypto.randomBytes(6).toString('hex');
      const tenantA = `id02cha_${suffix}`;
      const tenantB = `id02chb_${suffix}`;
      const users = {
        adminA: `id02cadmina_${suffix}`, adminB: `id02cadminb_${suffix}`,
        active: `id02cactive_${suffix}`, rate: `id02crate_${suffix}`,
        revoked: `id02crevoked_${suffix}`, expired: `id02cexpired_${suffix}`,
        suspended: `id02csuspended_${suffix}`, oidc: `id02coidc_${suffix}`, student: `id02cstudent_${suffix}`
      };
      const emails = Object.fromEntries(Object.entries(users).map(([key, id]) => [key, `${id}@example.test`]));
      const adminPassword = `ID02c-admin-${suffix}-password`;
      const studentPassword = `ID02c-student-${suffix}-password`;
      const activatedPassword = `ID02c-activated-${suffix}-password`;
      const adminHash = await argon2.hash(adminPassword);
      const studentHash = await argon2.hash(studentPassword);
      const now = Date.now();
      const origin = 'http://127.0.0.1:3000';
      const providerB = `id02cprovider_${suffix}`;

      await ownerPool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
         VALUES ($1,$1,'ID02c Tenant A','a.id02c.test','ACTIVE',$3,$3),
                ($2,$2,'ID02c Tenant B','b.id02c.test','ACTIVE',$3,$3)`, [tenantA, tenantB, now]
      );
      await ownerPool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES ($1,$5,$7,'Admin A','admin','local','ACTIVE',$11),
                ($2,$6,$8,'Admin B','admin','local','ACTIVE',$11),
                ($3,$5,$9,'Active target','estudiante','local','ACTIVE',$11),
                ($4,$5,$10,'Rate target','estudiante','local','ACTIVE',$11),
                ($12,$5,$13,'Revoked target','estudiante','local','ACTIVE',$11),
                ($14,$5,$15,'Expired target','estudiante','local','ACTIVE',$11),
                ($16,$5,$17,'Suspended target','estudiante','local','ACTIVE',$11),
                ($18,$6,$19,'OIDC target','estudiante','oidc','ACTIVE',$11),
                ($20,$5,$21,'Student actor','estudiante','local','ACTIVE',$11)`,
        [users.adminA, users.adminB, users.active, users.rate, tenantA, tenantB, emails.adminA, emails.adminB,
          emails.active, emails.rate, now, users.revoked, emails.revoked, users.expired, emails.expired,
          users.suspended, emails.suspended, users.oidc, emails.oidc, users.student, emails.student]
      );
      await ownerPool.query(
        `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
         VALUES ($1,$4,$5,'LOCAL',$8,$9,$11,$11),($2,$6,$7,'LOCAL',$10,$9,$11,$11),($3,$4,$12,'LOCAL',$13,$14,$11,$11)`,
        [`id02cident_admina_${suffix}`, `id02cident_adminb_${suffix}`, `id02cident_student_${suffix}`,
          tenantA, users.adminA, tenantB, users.adminB, emails.adminA, adminHash, emails.adminB, now,
          users.student, emails.student, studentHash]
      );
      await ownerPool.query(
        `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at)
         VALUES ($1,$2,'ID02c OIDC fixture','OIDC',TRUE,FALSE,'id02c-client','v1:fixture-ciphertext',
          'https://id02c.example.test/issuer','example.test','estudiante',$3,$3,1,'VALID',$3)`, [providerB, tenantB, now]
      );
      await ownerPool.query(
        `UPDATE ${`"${platformSchemaName.replace(/"/g, '""')}"`}.tenant_auth_policies
         SET mode='LOCAL_AND_OIDC',provider_id=$2,updated_at=$3 WHERE tenant_id=$1`, [tenantB, providerB, now]
      );

      const login = async (tenantId, email, password) => {
        const response = await request(app).post('/api/v1/auth/local/login').send({ tenantId, email, password });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        return response.body.token;
      };
      const adminAToken = await login(tenantA, emails.adminA, adminPassword);
      const adminBToken = await login(tenantB, emails.adminB, adminPassword);
      const studentToken = await login(tenantA, emails.student, studentPassword);
      const adminAHeaders = { Authorization: `Bearer ${adminAToken}`, Origin: origin };
      const adminBHeaders = { Authorization: `Bearer ${adminBToken}`, Origin: origin };
      const studentHeaders = { Authorization: `Bearer ${studentToken}`, Origin: origin };

      const issue = (userId, purpose, headers = adminAHeaders) => request(app)
        .post(`/api/v1/academic/users/${userId}/access-invitations`).set(headers).send({ purpose });
      const activeIssue = await issue(users.active, 'LOCAL_SETUP');
      assert.equal(activeIssue.status, 201, JSON.stringify(activeIssue.body));
      assert.equal(activeIssue.headers['cache-control'], 'no-store, private, max-age=0');
      assert.equal(activeIssue.headers['referrer-policy'], 'no-referrer');
      assert.match(activeIssue.body.token, /^[A-Za-z0-9_-]{43}$/);
      assert.match(activeIssue.body.invitation.accessUrl, /^http:\/\/127\.0\.0\.1:3000\/#\/login\?tenant=/);
      assert.doesNotMatch(activeIssue.body.invitation.accessUrl, /token=/i);
      assert.match(activeIssue.body.invitation.accessUrl, /[?&]purpose=LOCAL_SETUP(?:&|$)/);
      assert.equal(activeIssue.body.invitation.purpose, 'LOCAL_SETUP');
      const pendingList = await request(app).get('/api/v1/academic/users').set(adminAHeaders);
      assert.equal(pendingList.status, 200);
      const pendingUser = pendingList.body.users.find(user => user.id === users.active);
      assert.deepEqual(pendingUser.accessInvitations, [{
        invitationId: activeIssue.body.invitation.invitationId,
        purpose: 'LOCAL_SETUP',
        expiresAt: activeIssue.body.invitation.expiresAt
      }]);
      assert.doesNotMatch(JSON.stringify(pendingUser.accessInvitations), /token|hash/i);
      const tenantBList = await request(app).get('/api/v1/academic/users').set(adminBHeaders);
      assert.equal(tenantBList.status, 200);
      assert.equal(tenantBList.body.users.some(user => user.id === users.active), false, 'el listado sigue aislado por tenant');
      const firstStored = (await ownerPool.query(
        `SELECT token_hash,status,created_at,expires_at FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, activeIssue.body.invitation.invitationId]
      )).rows[0];
      assert.equal(firstStored.status, 'PENDING');
      assert.equal(firstStored.token_hash, hashAccessToken(activeIssue.body.token, {
        purpose: 'LOCAL_SETUP', contextId: activeIssue.body.invitation.invitationId
      }));
      assert.equal(JSON.stringify(firstStored).includes(activeIssue.body.token), false);
      assert.equal(Number(firstStored.expires_at) - Number(firstStored.created_at), 24 * 60 * 60_000);

      const reissued = await issue(users.active, 'LOCAL_SETUP');
      assert.equal(reissued.status, 201, JSON.stringify(reissued.body));
      assert.notEqual(reissued.body.invitation.invitationId, activeIssue.body.invitation.invitationId);
      assert.notEqual(reissued.body.token, activeIssue.body.token);
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, activeIssue.body.invitation.invitationId])).rows[0].status, 'REVOKED');

      const deniedStudent = await issue(users.rate, 'LOCAL_SETUP', studentHeaders);
      const deniedCrossTenant = await issue(users.active, 'LOCAL_SETUP', adminBHeaders);
      const deniedOtherTenant = await issue(users.oidc, 'LOCAL_SETUP', adminAHeaders);
      const hostileOriginIssue = await issue(users.rate, 'LOCAL_SETUP', {
        Authorization: `Bearer ${adminAToken}`, Origin: 'https://attacker.example.test'
      });
      assert.equal(deniedStudent.status, 403);
      assert.equal(deniedCrossTenant.status, 404);
      assert.equal(deniedOtherTenant.status, 404);
      assert.equal(hostileOriginIssue.status, 403);

      const oidcIssue = await issue(users.oidc, 'OIDC_LINK', adminBHeaders);
      assert.equal(oidcIssue.status, 201, JSON.stringify(oidcIssue.body));
      assert.equal(oidcIssue.body.invitation.purpose, 'OIDC_LINK');
      assert.doesNotMatch(oidcIssue.body.invitation.accessUrl, /token=/i);
      assert.match(oidcIssue.body.invitation.accessUrl, /[?&]purpose=OIDC_LINK(?:&|$)/);
      const localSetupForOidcUser = await issue(users.oidc, 'LOCAL_SETUP', adminBHeaders);
      assert.equal(localSetupForOidcUser.status, 201, JSON.stringify(localSetupForOidcUser.body));
      const dualPendingList = await request(app).get('/api/v1/academic/users').set(adminBHeaders);
      const dualPending = dualPendingList.body.users.find(user => user.id === users.oidc);
      assert.deepEqual(dualPending.accessInvitations.map(invitation => invitation.purpose).sort(), ['LOCAL_SETUP', 'OIDC_LINK'],
        'el listado conserva ambas invitaciones pendientes cuando hay una por propósito');
      assert.equal(dualPending.accessInvitations.length, 2);
      assert.doesNotMatch(JSON.stringify(dualPending), /token_hash|tokenHash/);
      const oidcBinding = (await ownerPool.query(
        `SELECT auth_provider_id,auth_policy_version,auth_provider_config_version
           FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantB, oidcIssue.body.invitation.invitationId]
      )).rows[0];
      assert.deepEqual(oidcBinding, { auth_provider_id: providerB, auth_policy_version: 1, auth_provider_config_version: 1 },
        'la invitación fija el proveedor y las versiones actuales del tenant');

      const redeem = (tenantId, invitationId, token, password = activatedPassword) => request(app)
        .post('/api/v1/auth/access-invitations/redeem').set('Origin', origin)
        .send({ tenantId, invitationId, token, password });
      const invalidPriorToken = await redeem(tenantA, activeIssue.body.invitation.invitationId, activeIssue.body.token);
      assert.equal(invalidPriorToken.status, 401);
      assert.equal(invalidPriorToken.body.code, 'ACCESS_INVITATION_REJECTED');
      assert.equal(invalidPriorToken.headers['cache-control'], 'no-store, private, max-age=0');
      assert.equal(invalidPriorToken.headers['set-cookie'], undefined, 'canje no crea cookies ni sesión');

      const rateIssue = await issue(users.rate, 'LOCAL_SETUP');
      assert.equal(rateIssue.status, 201, JSON.stringify(rateIssue.body));
      const rateBody = { tenantId: tenantA, invitationId: rateIssue.body.invitation.invitationId,
        token: 'x'.repeat(43), password: activatedPassword };
      const missingOrigin = await request(app).post('/api/v1/auth/access-invitations/redeem').send(rateBody);
      assert.equal(missingOrigin.status, 403);
      const querySecret = await request(app).post(`/api/v1/auth/access-invitations/redeem?token=${rateBody.token}`)
        .set('Origin', origin).send(rateBody);
      assert.equal(querySecret.status, 400);
      const rateOne = await request(app).post('/api/v1/auth/access-invitations/redeem').set('Origin', origin).send(rateBody);
      const rateTwo = await request(app).post('/api/v1/auth/access-invitations/redeem').set('Origin', origin).send(rateBody);
      const rateThree = await request(app).post('/api/v1/auth/access-invitations/redeem').set('Origin', origin).send(rateBody);
      assert.equal(rateOne.status, 401);
      assert.equal(rateTwo.status, 401);
      assert.equal(rateThree.status, 429);
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, rateIssue.body.invitation.invitationId])).rows[0].status, 'PENDING');

      const revokedIssue = await issue(users.revoked, 'LOCAL_SETUP');
      assert.equal(revokedIssue.status, 201);
      const revoked = await request(app)
        .post(`/api/v1/academic/users/${users.revoked}/access-invitations/${revokedIssue.body.invitation.invitationId}/revoke`)
        .set(adminAHeaders);
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      assert.equal(revoked.headers['cache-control'], 'no-store, private, max-age=0');
      const revokedRedeem = await redeem(tenantA, revokedIssue.body.invitation.invitationId, revokedIssue.body.token);
      const unknownRedeem = await redeem(tenantA, `uai_${crypto.randomBytes(16).toString('hex')}`, 'y'.repeat(43));
      assert.equal(revokedRedeem.status, 401);
      assert.equal(unknownRedeem.status, revokedRedeem.status);
      assert.equal(unknownRedeem.body.code, revokedRedeem.body.code);
      assert.equal(unknownRedeem.body.detail, revokedRedeem.body.detail);

      const expiredIssue = await issue(users.expired, 'LOCAL_SETUP');
      assert.equal(expiredIssue.status, 201);
      await ownerPool.query(`UPDATE user_access_invitations SET created_at=$3,updated_at=$4,expires_at=$4 WHERE tenant_id=$1 AND id=$2`,
        [tenantA, expiredIssue.body.invitation.invitationId, now - 2 * 24 * 60 * 60_000, now - 1]);
      const expiredRedeem = await redeem(tenantA, expiredIssue.body.invitation.invitationId, expiredIssue.body.token);
      assert.equal(expiredRedeem.status, 401);
      assert.equal(expiredRedeem.body.code, unknownRedeem.body.code);
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, expiredIssue.body.invitation.invitationId])).rows[0].status, 'EXPIRED');

      const sessionBefore = (await ownerPool.query(
        'SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantA, users.active]
      )).rows[0].n;
      assert.equal(sessionBefore, 0);
      const successful = await redeem(tenantA, reissued.body.invitation.invitationId, reissued.body.token);
      assert.equal(successful.status, 200, JSON.stringify(successful.body));
      assert.deepEqual(successful.body, { accepted: true, next: '/login' });
      assert.equal(successful.headers['set-cookie'], undefined, 'canje exitoso no inicia sesión');
      assert.equal(successful.headers['cache-control'], 'no-store, private, max-age=0');
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantA, reissued.body.invitation.invitationId])).rows[0].status, 'CONSUMED');
      assert.equal((await ownerPool.query(
        'SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantA, users.active]
      )).rows[0].n, 0);
      const userList = await request(app).get('/api/v1/academic/users').set(adminAHeaders);
      assert.equal(userList.status, 200);
      assert.equal(userList.body.users.find(user => user.id === users.active).accessState, 'LOCAL_READY');
      const normalLogin = await login(tenantA, emails.active, activatedPassword);
      assert.ok(normalLogin);

      const suspendedIssue = await issue(users.suspended, 'LOCAL_SETUP');
      assert.equal(suspendedIssue.status, 201);
      await ownerPool.query(`UPDATE tenants SET status='SUSPENDED',updated_at=$2 WHERE id=$1`, [tenantA, Date.now()]);
      const suspendedRedeem = await redeem(tenantA, suspendedIssue.body.invitation.invitationId, suspendedIssue.body.token);
      assert.equal(suspendedRedeem.status, 401);
      assert.equal(suspendedRedeem.body.code, unknownRedeem.body.code);
      assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND user_id=$2',
        [tenantA, users.suspended])).rows[0].n, 0, 'tenant suspendido no recibe auth_identity');

      const authSchema = `"${schemaName}_auth_access"`;
      const attemptRows = await ownerPool.query(`SELECT purpose,bucket_hash FROM ${authSchema}.auth_access_attempts WHERE purpose='FLOW_VERIFY'`);
      assert.ok(attemptRows.rowCount >= 6, 'identificadores de invitación tienen contadores HMAC persistidos');
      assert.ok(attemptRows.rows.every(row => /^[a-f0-9]{64}$/.test(row.bucket_hash)));
      assert.equal(JSON.stringify(attemptRows.rows).includes(reissued.body.invitation.invitationId), false);
      const role = await ownerPool.query(`SELECT r.rolbypassrls FROM pg_roles r WHERE r.rolname='app_rw'`);
      assert.equal(role.rows[0]?.rolbypassrls, false);
    });
    assert.equal(fixture.skipped, false);
    assertDisposableDatabase(fixtureDatabaseUrl);
    if (poolModule?.closeDbPool) { await poolModule.closeDbPool(); poolModule = null; }
    const cleanupClient = new pg.Client({ connectionString: fixtureDatabaseUrl });
    try {
      await cleanupClient.connect();
      const namespaces = await cleanupClient.query('SELECT to_regnamespace($1) AS app_schema,to_regnamespace($2) AS auth_schema',
        [fixtureSchemaName, `${fixtureSchemaName}_auth_access`]);
      assert.equal(namespaces.rows[0]?.app_schema, null, 'el helper elimina el schema efímero institucional');
      assert.equal(namespaces.rows[0]?.auth_schema, null, 'el helper elimina el schema de contadores HMAC');
    } finally { await cleanupClient.end(); }
  } finally {
    if (poolModule?.closeDbPool) await poolModule.closeDbPool();
    for (const key of envKeys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
});
