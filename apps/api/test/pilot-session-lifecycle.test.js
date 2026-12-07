import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { withTestDb } from './helpers/db.js';

test('PA03-T01: sesión piloto acotada, tenant-bound, revocable y sin extensión al renovar', async () => {
  const originalEnv = Object.fromEntries(['DATABASE_URL', 'TEST_DATABASE_URL', 'DEFAULT_TENANT_ID', 'NODE_ENV']
    .map(key => [key, process.env[key]]));
  let poolModule;

  try {
    await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';

      const [{ app }, { config }, importedPool, sessions, tokens] = await Promise.all([
        import('../dist/server.js'), import('../dist/config.js'), import('../dist/db/pool.js'),
        import('../dist/security/sessions.js'), import('../dist/security/tokens.js')
      ]);
      poolModule = importedPool;
      config.NODE_ENV = 'test';
      config.AUTH_MODE = 'local';

      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantA = `pa03a_${suffix}`;
      const tenantB = `pa03b_${suffix}`;
      const tenantC = `pa03c_${suffix}`;
      const userA = `pa03ua_${suffix}`;
      const userB = `pa03ub_${suffix}`;
      const userC = `pa03uc_${suffix}`;
      const now = Date.now();
      const startsAt = new Date(now - 60_000).toISOString();
      const endsAt = new Date(now + 90 * 60_000).toISOString();
      const policy = { enabled: true, startsAt, endsAt, channels: ['EMAIL_OTP'], allowInstitutionalHandoff: false };

      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
        VALUES($1,$1,'PA03 tenant A','','ACTIVE','{}','{}',$4,$4),
              ($2,$2,'PA03 tenant B','','ACTIVE','{}','{}',$4,$4),
              ($3,$3,'PA03 tenant C','','ACTIVE','{}','{}',$4,$4)`, [tenantA, tenantB, tenantC, now]);
      await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,'PA03 docente A','docente','local','ACTIVE',$7),
              ($4,$5,$6,'PA03 estudiante B','estudiante','local','ACTIVE',$7),
              ($8,$9,$10,'PA03 docente C','docente','local','ACTIVE',$7)`,
        [userA, tenantA, `pa03-a-${suffix}@example.test`, userB, tenantB, `pa03-b-${suffix}@example.test`, now,
          userC, tenantC, `pa03-c-${suffix}@example.test`]);
      await ownerPool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies
        SET poc_access=$2::jsonb,poc_access_version=2 WHERE tenant_id=ANY($1::text[])`,
        [[tenantA, tenantB, tenantC], JSON.stringify(policy)]);
      process.env.DEFAULT_TENANT_ID = tenantA;

      async function createPilot(tenantId, userId, offsetMs = 45 * 60_000, pocPolicyVersion = 2, proofChannel = 'EMAIL_OTP') {
        return sessions.createSession(ownerPool, {
          tenantId, userId, authMethod: 'POC_ACCESS', authPolicyVersion: 1,
          proofChannel, pocPolicyVersion, absoluteExpiresAt: Date.now() + offsetMs
        });
      }
      const pilotA = await createPilot(tenantA, userA);
      const pilotB = await createPilot(tenantB, userB);
      const pilotC = await createPilot(tenantC, userC);
      const pilotBGuard = await createPilot(tenantB, userB);
      const pilotBChannel = await createPilot(tenantB, userB);
      const pilotBRevision = await createPilot(tenantB, userB);
      const tokenA = await tokens.signAccessToken({ sub: userA, tid: tenantA, role: 'docente', sid: pilotA.session.id, email: `pa03-a-${suffix}@example.test` });
      const tokenB = await tokens.signAccessToken({ sub: userB, tid: tenantB, role: 'estudiante', sid: pilotB.session.id, email: `pa03-b-${suffix}@example.test` });
      const tokenC = await tokens.signAccessToken({ sub: userC, tid: tenantC, role: 'docente', sid: pilotC.session.id, email: `pa03-c-${suffix}@example.test` });
      const tokenBChannel = await tokens.signAccessToken({ sub: userB, tid: tenantB, role: 'estudiante', sid: pilotBChannel.session.id });
      const tokenBRevision = await tokens.signAccessToken({ sub: userB, tid: tenantB, role: 'estudiante', sid: pilotBRevision.session.id });

      await assert.rejects(sessions.createSession(ownerPool, {
        tenantId: tenantA, userId: userA, authMethod: 'POC_ACCESS', proofChannel: 'EMAIL_OTP',
        pocPolicyVersion: 2, absoluteExpiresAt: Date.now() + 9 * 60 * 60_000
      }), error => error.code === 'INVALID_POC_SESSION_PROVENANCE');

      const me = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${tokenA}`);
      assert.equal(me.status, 200, JSON.stringify(me.body));
      assert.equal(me.body.tenantId, tenantA);

      const renewed = await request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${pilotA.rawRefreshToken}; th=${tenantA}`).send({});
      assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
      assert.notEqual(renewed.body.refreshToken, pilotA.rawRefreshToken);
      assert.ok(renewed.headers['set-cookie'].some(cookie => cookie.startsWith(`th=${tenantA};`) && /httponly/i.test(cookie)));
      const family = (await ownerPool.query('SELECT family_id FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantA, pilotA.session.id])).rows[0].family_id;
      const rotated = (await ownerPool.query(`SELECT expires_at,absolute_expires_at,proof_channel,poc_policy_version
        FROM auth_sessions WHERE tenant_id=$1 AND family_id=$2 AND revoked=FALSE`, [tenantA, family])).rows[0];
      assert.equal(Number(rotated.absolute_expires_at), Number(pilotA.session.absolute_expires_at));
      assert.equal(Number(rotated.expires_at), Number(pilotA.session.absolute_expires_at));
      assert.equal(rotated.proof_channel, 'EMAIL_OTP');
      assert.equal(Number(rotated.poc_policy_version), 2);

      const refreshBWithoutAccessJwt = await request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${pilotB.rawRefreshToken}; th=${tenantB}`).send({});
      assert.equal(refreshBWithoutAccessJwt.status, 200, JSON.stringify(refreshBWithoutAccessJwt.body));
      assert.notEqual(refreshBWithoutAccessJwt.body.refreshToken, pilotB.rawRefreshToken,
        'el hint enruta el refresh institucional sin exigir un access JWT vigente');

      const crossTenant = await request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${pilotBGuard.rawRefreshToken}; th=${tenantA}`).send({});
      assert.equal(crossTenant.status, 401);
      assert.equal((await ownerPool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantB, pilotBGuard.session.id])).rows[0].revoked, false,
        'un hint contradictorio no consume ni revela la sesión del otro tenant');

      const noHint = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: pilotBGuard.rawRefreshToken });
      assert.equal(noHint.status, 401, 'POC_ACCESS nunca se resuelve por DEFAULT_TENANT_ID');
      assert.equal((await ownerPool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantB, pilotBGuard.session.id])).rows[0].revoked, false);
      const logoutWithoutHint = await request(app).post('/api/v1/auth/logout').send({ refreshToken: pilotBGuard.rawRefreshToken });
      assert.equal(logoutWithoutHint.status, 200);
      assert.equal((await ownerPool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantB, pilotBGuard.session.id])).rows[0].revoked, false,
        'logout legacy sin hint no revoca una sesión POC de otro tenant');

      const channelChanged = { ...policy, channels: ['EMAIL_LINK'] };
      await ownerPool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies SET poc_access=$2::jsonb WHERE tenant_id=$1`,
        [tenantB, JSON.stringify(channelChanged)]);
      const channelRequest = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${tokenBChannel}`);
      assert.equal(channelRequest.status, 401, 'cambio del canal admitido bloquea el JWT aún vigente');
      const channelRefresh = await request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${pilotBChannel.rawRefreshToken}; th=${tenantB}`).send({});
      assert.equal(channelRefresh.status, 401);
      assert.equal((await ownerPool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantB, pilotBChannel.session.id])).rows[0].revoked, true);

      const inactiveBlocker = await ownerPool.connect();
      await inactiveBlocker.query('BEGIN');
      await inactiveBlocker.query("UPDATE users SET status='INACTIVE' WHERE tenant_id=$1 AND id=$2", [tenantA, userA]);
      const refreshDuringDeactivation = request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${renewed.body.refreshToken}; th=${tenantA}`).send({}).then(response => response);
      let observedUserLockWait = false;
      let latestActivity = [];
      const lockDeadline = Date.now() + 8_000;
      try {
        while (Date.now() < lockDeadline) {
          const waiting = await ownerPool.query(`SELECT state,wait_event_type,wait_event,left(query,240) AS query
            FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
              AND state<>'idle' AND query NOT ILIKE '%pg_stat_activity%'`);
          latestActivity = waiting.rows;
          if (waiting.rows.some(row => row.wait_event_type === 'Lock' && row.query.toUpperCase().includes('FOR SHARE'))) {
            observedUserLockWait = true; break;
          }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      } finally {
        await inactiveBlocker.query('COMMIT');
        inactiveBlocker.release();
      }
      assert.equal(observedUserLockWait, true, `la renovación serializa con la desactivación del usuario; actividad=${JSON.stringify(latestActivity)}`);
      const inactiveRefresh = await refreshDuringDeactivation;
      assert.equal(inactiveRefresh.status, 401);
      assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND family_id=$2 AND revoked=FALSE', [tenantA, family])).rows[0].n, 0,
        'tras confirmarse la desactivación no queda una sesión sucesora utilizable');
      const inactiveRequest = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${renewed.body.token}`);
      assert.equal(inactiveRequest.status, 401);

      await ownerPool.query("UPDATE tenants SET status='SUSPENDED' WHERE id=$1", [tenantC]);
      const suspendedRequest = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${tokenC}`);
      assert.equal(suspendedRequest.status, 401);
      const suspendedRefresh = await request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${pilotC.rawRefreshToken}; th=${tenantC}`).send({});
      assert.equal(suspendedRefresh.status, 401);
      assert.equal((await ownerPool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantC, pilotC.session.id])).rows[0].revoked, false,
        'la suspensión bloquea el uso sin consumir el refresh durante la pausa');

      await ownerPool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies SET poc_access=$2::jsonb,poc_access_version=3 WHERE tenant_id=$1`,
        [tenantB, JSON.stringify(policy)]);
      const staleRequest = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${tokenBRevision}`);
      assert.equal(staleRequest.status, 401, 'revisión de PoC antigua no autoriza aunque el JWT no haya expirado');
      const staleRefresh = await request(app).post('/api/v1/auth/refresh')
        .set('Cookie', `rt=${pilotBRevision.rawRefreshToken}; th=${tenantB}`).send({});
      assert.equal(staleRefresh.status, 401);
      assert.equal((await ownerPool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantB, pilotBRevision.session.id])).rows[0].revoked, true);
      assert.equal(tokenA.length > 0 && tokenB.length > 0 && tokenC.length > 0 && tokenBRevision.length > 0, true);
    });
  } finally {
    if (poolModule) await poolModule.closeDbPool();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
