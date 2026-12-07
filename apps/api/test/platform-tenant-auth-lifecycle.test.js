import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import request from 'supertest';
import { withTestDb } from './helpers/db.js';

test('AP-05-03 bloquea emisión y rotación de sesiones cuando el tenant no está ACTIVE', async () => {
  const originalEnv = {
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    defaultTenantId: process.env.DEFAULT_TENANT_ID,
    nodeEnv: process.env.NODE_ENV
  };
  let apiPool;

  try {
    await withTestDb(async (fixturePool, { schemaName, platformSchemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';

      const [{ app }, { config }, poolModule, sessions] = await Promise.all([
        import('../dist/server.js'),
        import('../dist/config.js'),
        import('../dist/db/pool.js'),
        import('../dist/security/sessions.js')
      ]);
      apiPool = poolModule;
      config.NODE_ENV = 'test';
      config.AUTH_MODE = 'local';
      config.ENABLE_DEMO_ENDPOINTS = 'true';

      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantId = `ap05_auth_${suffix}`;
      process.env.DEFAULT_TENANT_ID = tenantId;
      const userId = `ap05_user_${suffix}`;
      const email = `admin-${suffix}@example.test`;
      const password = `AP05-03-test-${suffix}-secure`;
      const now = Date.now();
      await fixturePool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
         VALUES($1,$1,'AP05 auth tenant','','ACTIVE','{}','{}',$2,$2);`,
        [tenantId, now]
      );
      await fixturePool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$2,$3,'AP05 test admin','admin','local','ACTIVE',$4);`,
        [userId, tenantId, email, now]
      );
      await fixturePool.query(
        `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
         VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6);`,
        [`ap05_identity_${suffix}`, tenantId, userId, email, await argon2.hash(password), now]
      );
      const oidcProviderId = `ap05_provider_${suffix}`;
      await fixturePool.query(`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at)
        VALUES($1,$2,'Proveedor OIDC de prueba','OIDC',TRUE,FALSE,'ap05-client','test-ciphertext',
          'http://127.0.0.1:4444','','docente',$3,$3,1,'VALID',$3)`, [oidcProviderId, tenantId, now]);
      await fixturePool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies
        SET mode='LOCAL_AND_OIDC',provider_id=$2,version=2 WHERE tenant_id=$1`, [tenantId, oidcProviderId]);

      const login = async () => request(app).post('/api/v1/auth/local/login').send({ email, password, tenantId });

      // La suspensión que obtiene primero el lock debe serializarse antes de crear una sesión.
      const blocker = await fixturePool.connect();
      await blocker.query('BEGIN');
      await blocker.query('UPDATE tenants SET status=\'SUSPENDED\' WHERE id=$1;', [tenantId]);
      const racingLogin = login();
      let observedLockWait = false;
      const lockDeadline = Date.now() + 10_000;
      try {
        while (Date.now() < lockDeadline) {
          const waiting = await fixturePool.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname=current_database() AND wait_event_type='Lock'
               AND query ILIKE '%SELECT status FROM tenants WHERE id = $1 FOR SHARE%';`
          );
          if (waiting.rows[0].n > 0) { observedLockWait = true; break; }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      } finally {
        await blocker.query('COMMIT');
        blocker.release();
      }
      assert.equal(observedLockWait, true, 'el login debe esperar el lock de suspensión antes de validar el estado');
      const raceDenied = await racingLogin;
      assert.equal(raceDenied.status, 403);
      assert.equal(raceDenied.body.code, 'TENANT_NOT_ACTIVE');
      assert.equal((await fixturePool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1;', [tenantId])).rows[0].n, 0);
      await fixturePool.query(`UPDATE tenants SET status='ACTIVE' WHERE id=$1;`, [tenantId]);

      const activeLogin = await login();
      assert.equal(activeLogin.status, 200, JSON.stringify(activeLogin.body));
      const originalRefresh = activeLogin.body.refreshToken;
      const originalSession = (await fixturePool.query(
        'SELECT id,refresh_token_hash,revoked FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1;',
        [tenantId, userId]
      )).rows[0];

      // Simula suspensión sin revocación para comprobar específicamente el gate de login/refresh.
      await fixturePool.query(`UPDATE tenants SET status='SUSPENDED' WHERE id=$1;`, [tenantId]);

      const blockedLocal = await login();
      assert.equal(blockedLocal.status, 403, 'login local debe explicar el bloqueo por tenant');
      assert.equal(blockedLocal.body.code, 'TENANT_NOT_ACTIVE');
      assert.equal(blockedLocal.headers['set-cookie'], undefined);

      const beforeRefresh = await fixturePool.query(
        'SELECT id,refresh_token_hash,revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2;',
        [tenantId, originalSession.id]
      );
      const blockedRefresh = await request(app).post('/api/v1/auth/refresh').send({ tenantId, refreshToken: originalRefresh });
      assert.equal(blockedRefresh.status, 401);
      assert.equal(blockedRefresh.body.code, 'TENANT_NOT_ACTIVE');
      assert.ok((blockedRefresh.headers['set-cookie'] || []).some(cookie => /rt=/.test(cookie) && /Expires=Thu, 01 Jan 1970/.test(cookie)));
      const afterRefresh = await fixturePool.query(
        'SELECT id,refresh_token_hash,revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2;',
        [tenantId, originalSession.id]
      );
      assert.deepEqual(afterRefresh.rows[0], beforeRefresh.rows[0], 'el bloqueo no consume ni revoca el refresh token');
      assert.equal(await fixturePool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2;', [tenantId, userId]).then(r => r.rows[0].n), 1);

      config.AUTH_MODE = 'demo';
      const demoLogin = await request(app).post('/api/v1/auth/demo-login').send({ role: 'admin', tenantId });
      assert.equal(demoLogin.status, 403);
      assert.equal(demoLogin.body.code, 'TENANT_NOT_ACTIVE');
      assert.equal(demoLogin.headers['set-cookie'], undefined);
      config.AUTH_MODE = 'local';

      // Los claims enviados por el navegador ya no son una ruta de autenticación,
      // aunque el tenant esté pausado; el bloqueo real con un flujo OIDC firmado
      // se verifica en oidc.test.js.
      const state = `ap05_state_${suffix}`;
      const stateData = {
        state, nonce: `nonce_${suffix}`, verifier: `verifier_${suffix}`, tenantId,
        providerId: oidcProviderId, authPolicyVersion: 2,
        tenantSlug: tenantId, issuerUrl: 'http://idp.example.test', clientId: 'ap05-client',
        redirectUri: 'http://localhost/callback', expiresAt: Date.now() + 60_000
      };
      const callback = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', `oidc_flow=${encodeURIComponent(JSON.stringify(stateData))}`)
        .send({ state, code: 'ap05-code', mockClaims: { sub: `sub_${suffix}`, email: `jit-${suffix}@example.test`, name: 'AP05 JIT', nonce: stateData.nonce } });
      assert.equal(callback.status, 400);
      assert.equal(callback.body.code, 'MOCK_CLAIMS_DISABLED');
      assert.equal((callback.headers['set-cookie'] || []).some(cookie => /(?:^|;\s*)(?:at|rt)=/.test(cookie)), false);
      assert.equal((await fixturePool.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND email=$2;', [tenantId, `jit-${suffix}@example.test`])).rows[0].n, 0);

      for (const inactiveStatus of ['ARCHIVED', 'PILOT', 'PROVISIONING']) {
        await fixturePool.query('UPDATE tenants SET status=$2 WHERE id=$1;', [tenantId, inactiveStatus]);
        config.AUTH_MODE = 'local';
        const statusLocal = await login();
        assert.equal(statusLocal.status, 403, `${inactiveStatus}: local login`);
        assert.equal(statusLocal.body.code, 'TENANT_NOT_ACTIVE');

        const statusRefresh = await request(app).post('/api/v1/auth/refresh').send({ tenantId, refreshToken: originalRefresh });
        assert.equal(statusRefresh.status, 401, `${inactiveStatus}: refresh`);
        assert.equal(statusRefresh.body.code, 'TENANT_NOT_ACTIVE');

        config.AUTH_MODE = 'demo';
        const statusDemo = await request(app).post('/api/v1/auth/demo-login').send({ role: 'admin', tenantId });
        assert.equal(statusDemo.status, 403, `${inactiveStatus}: demo login`);
        assert.equal(statusDemo.body.code, 'TENANT_NOT_ACTIVE');

        const statusState = `ap05_state_${inactiveStatus.toLowerCase()}_${suffix}`;
        const statusData = { ...stateData, state: statusState };
        const statusCallback = await request(app)
          .post('/api/v1/auth/oidc/callback')
          .set('Cookie', `oidc_flow=${encodeURIComponent(JSON.stringify(statusData))}`)
          .send({ state: statusState, code: 'ap05-code', mockClaims: { sub: `sub_${inactiveStatus}_${suffix}`, email: `jit-${inactiveStatus}-${suffix}@example.test`, name: 'AP05 JIT', nonce: statusData.nonce } });
        assert.equal(statusCallback.status, 400, `${inactiveStatus}: los claims de navegador deben rechazarse`);
        assert.equal(statusCallback.body.code, 'MOCK_CLAIMS_DISABLED');
        assert.equal((await fixturePool.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND email=$2;', [tenantId, `jit-${inactiveStatus}-${suffix}@example.test`])).rows[0].n, 0);
      }

      await fixturePool.query(`UPDATE tenants SET status='ACTIVE' WHERE id=$1;`, [tenantId]);
      config.AUTH_MODE = 'local';
      const resumedRefresh = await request(app).post('/api/v1/auth/refresh').send({ tenantId, refreshToken: originalRefresh });
      assert.equal(resumedRefresh.status, 200, JSON.stringify(resumedRefresh.body));
      assert.ok(resumedRefresh.body.refreshToken);
      assert.notEqual(resumedRefresh.body.refreshToken, originalRefresh);
      assert.equal((await fixturePool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND id=$2;', [tenantId, originalSession.id])).rows[0].revoked, true);
      assert.equal((await fixturePool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND revoked=FALSE;', [tenantId, userId])).rows[0].n, 1);

      // Un payload de navegador no puede sustituir el callback OIDC firmado,
      // incluso cuando la institución está activa.
      const activeState = `ap05_state_active_${suffix}`;
      const activeStateData = { ...stateData, state: activeState };
      const activeCallback = await request(app)
        .post('/api/v1/auth/oidc/callback')
        .set('Cookie', `oidc_flow=${encodeURIComponent(JSON.stringify(activeStateData))}`)
        .send({ state: activeState, code: 'ap05-code-active', mockClaims: { sub: `sub_active_${suffix}`, email: `jit-active-${suffix}@example.test`, name: 'AP05 JIT', nonce: activeStateData.nonce } });
      assert.equal(activeCallback.status, 400);
      assert.equal(activeCallback.body.code, 'MOCK_CLAIMS_DISABLED');
      assert.equal((activeCallback.headers['set-cookie'] || []).some(cookie => /(?:^|;\s*)(?:at|rt)=/.test(cookie)), false);

      config.AUTH_MODE = 'demo';
      const activeDemo = await request(app).post('/api/v1/auth/demo-login').send({ role: 'admin', tenantId });
      assert.equal(activeDemo.status, 200, JSON.stringify(activeDemo.body));
      assert.equal(activeDemo.body.tenantId, tenantId);
    });
  } finally {
    if (apiPool) await apiPool.closeDbPool();
    for (const [key, value] of [
      ['DATABASE_URL', originalEnv.databaseUrl],
      ['TEST_DATABASE_URL', originalEnv.testDatabaseUrl],
      ['DEFAULT_TENANT_ID', originalEnv.defaultTenantId],
      ['NODE_ENV', originalEnv.nodeEnv]
    ]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
