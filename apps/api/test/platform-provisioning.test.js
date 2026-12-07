import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformPool, assertPlatformDbRole } from '../dist/db/platform-pool.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';
import { handleLocalLogin } from '../dist/security/oidc.js';

function captureCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator);
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(name);
    else jar.set(name, pair.slice(separator + 1));
  }
  return jar;
}
function cookieHeader(jar) { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); }
function tokenFrom(url) {
  const parsed = new URL(url);
  return new URLSearchParams(parsed.hash.split('?')[1]).get('token');
}

test('AP-03 provisiona, emite enlace recuperable y activa al primer administrador de forma atómica', async (t) => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const secret = crypto.randomBytes(40).toString('hex');
      const config = loadPlatformConfig({
        NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString, PLATFORM_JWT_SECRET: secret,
        PLATFORM_CONTROL_SCHEMA: platformSchemaName, PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43117', PLATFORM_COOKIE_SECURE: 'false'
      });
      await assertPlatformDbRole(runtimePool, platformSchemaName);
      const account = { username: `ap03_${crypto.randomBytes(4).toString('hex')}`, password: 'Global-local-password-2026!' };
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });

      // El rol institucional puede operar tenant-scoped, pero no llamar capacidades globales.
      const denied = await pool.connect();
      try {
        await denied.query('BEGIN');
        await denied.query('SET LOCAL ROLE app_rw');
        await assert.rejects(
          denied.query(`SELECT ${schemaName}.platform_provision_initial_admin($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [...Array(12).fill('x'), '1', '1']),
          { code: '42501' }
        );
        await denied.query('ROLLBACK');
      } catch (error) { await denied.query('ROLLBACK').catch(() => {}); throw error; }
      finally { denied.release(); }

      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      try {
        const address = server.address();
        const base = `http://127.0.0.1:${address.port}`;
        const origin = 'http://127.0.0.1:43117';
        const jar = new Map();
        async function call(path, options = {}, cookies = jar) {
          const headers = new Headers({ origin, ...(options.headers || {}) });
          if (options.body !== undefined) headers.set('content-type', 'application/json');
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const csrf = cookies.get('platform_csrf');
          if (options.write && csrf) headers.set('x-platform-csrf', csrf);
          const response = await fetch(`${base}${path}`, { method: options.method || 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
          captureCookies(response.headers, cookies);
          return response;
        }

        const noSession = await call('/api/v1/platform/tenants', { method: 'POST', write: true, body: {} }, new Map([['platform_csrf', 'x']]));
        assert.equal(noSession.status, 401);
        const login = await call('/api/v1/platform/auth/login', { method: 'POST', body: account });
        assert.equal(login.status, 200);
        const csrf = jar.get('platform_csrf');
        const tenantForm = {
          idempotencyKey: `ap03-${crypto.randomBytes(12).toString('hex')}`,
          slug: `institucion-${crypto.randomBytes(4).toString('hex')}`,
          name: 'Institución AP03', adminUsername: 'primera.admin', adminName: 'Primera Administradora'
        };
        await pool.query(`CREATE FUNCTION ${schemaName}.ap03_fail_provision_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.action='TENANT_PROVISION_INITIAL_ADMIN' THEN RAISE EXCEPTION 'AP03_PROVISION_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
        await pool.query(`CREATE TRIGGER ap03_fail_provision_audit BEFORE INSERT ON ${platformSchemaName}.audit_events
          FOR EACH ROW EXECUTE FUNCTION ${schemaName}.ap03_fail_provision_audit()`);
        const failedProvision = await call('/api/v1/platform/tenants', { method: 'POST', write: true, body: tenantForm });
        assert.equal(failedProvision.status, 503);
        const rolledBackProvision = await pool.query(`SELECT
          (SELECT count(*)::int FROM ${schemaName}.tenants WHERE slug=$1) tenants,
          (SELECT count(*)::int FROM ${schemaName}.users WHERE email LIKE '%@'||$1||'.invalid') admins,
          (SELECT count(*)::int FROM ${platformSchemaName}.operations WHERE idempotency_key=$2) operations,
          (SELECT count(*)::int FROM ${platformSchemaName}.admin_invitations WHERE tenant_id IN (SELECT id FROM ${schemaName}.tenants WHERE slug=$1)) invitations`,
        [tenantForm.slug, tenantForm.idempotencyKey]);
        assert.deepEqual(rolledBackProvision.rows[0], { tenants: 0, admins: 0, operations: 0, invitations: 0 });
        await pool.query(`DROP TRIGGER ap03_fail_provision_audit ON ${platformSchemaName}.audit_events`);
        await pool.query(`DROP FUNCTION ${schemaName}.ap03_fail_provision_audit()`);
        const concurrent = await Promise.all([
          call('/api/v1/platform/tenants', { method: 'POST', write: true, body: tenantForm }),
          call('/api/v1/platform/tenants', { method: 'POST', write: true, body: tenantForm })
        ]);
        assert.deepEqual(concurrent.map(response => response.status), [201, 201]);
        const createdBody = await concurrent[0].json();
        assert.deepEqual(await concurrent[1].json(), createdBody);
        assert.equal(createdBody.status, 'COMPLETED');
        assert.equal(createdBody.adminLogin, `primera.admin@${tenantForm.slug}.invalid`);
        assert.equal(createdBody.adminLogin.includes('password'), false);
        const retry = await call('/api/v1/platform/tenants', { method: 'POST', write: true, body: tenantForm });
        assert.equal(retry.status, 201);
        assert.deepEqual(await retry.json(), createdBody);
        const conflict = await call('/api/v1/platform/tenants', { method: 'POST', write: true, body: { ...tenantForm, name: 'Nombre distinto' } });
        assert.equal(conflict.status, 409);

        const pending = await pool.query(`SELECT t.status AS tenant_status,u.status AS user_status,u.email,
          count(i.id)::int AS identities FROM ${schemaName}.tenants t
          JOIN ${schemaName}.users u ON u.tenant_id=t.id
          LEFT JOIN ${schemaName}.auth_identities i ON i.tenant_id=u.tenant_id AND i.user_id=u.id
          WHERE t.id=$1 GROUP BY t.status,u.status,u.email`, [createdBody.tenantId]);
        assert.deepEqual(pending.rows[0], { tenant_status: 'PROVISIONING', user_status: 'INVITED', email: createdBody.adminLogin, identities: 0 });
        assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${schemaName}.outbox_events WHERE tenant_id=$1`, [createdBody.tenantId])).rows[0].n, 0,
          'LOCAL_LINK no crea jobs ni correo');

        const wrongPassword = await call(`/api/v1/platform/tenants/${createdBody.tenantId}/initial-admin-link`, {
          method: 'POST', write: true, body: { password: 'Wrong-local-password-2026!' }
        });
        assert.equal(wrongPassword.status, 401);
        const firstLink = await call(`/api/v1/platform/tenants/${createdBody.tenantId}/initial-admin-link`, {
          method: 'POST', write: true, body: { password: account.password }
        });
        assert.equal(firstLink.status, 200);
        assert.equal(firstLink.headers.get('cache-control'), 'no-store');
        const firstToken = tokenFrom((await firstLink.json()).activationUrl);
        const secondLink = await call(`/api/v1/platform/tenants/${createdBody.tenantId}/initial-admin-link`, {
          method: 'POST', write: true, body: { password: account.password }
        });
        assert.equal(secondLink.status, 200);
        const currentToken = tokenFrom((await secondLink.json()).activationUrl);
        assert.notEqual(firstToken, currentToken);
        const oldActivation = await call('/api/v1/platform/activation/initial-admin', {
          method: 'POST', body: { token: firstToken, password: 'Institution-password-2026!' }
        });
        assert.equal(oldActivation.status, 400);

        // El fallo inyectado después de iniciar la activación debe revertir identidad, usuario, tenant e invitación.
        await pool.query(`CREATE FUNCTION ${schemaName}.ap03_fail_identity_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'AP03_INJECTED_FAILURE'; END $$`);
        await pool.query(`CREATE TRIGGER ap03_fail_identity_insert BEFORE INSERT ON ${schemaName}.auth_identities
          FOR EACH ROW EXECUTE FUNCTION ${schemaName}.ap03_fail_identity_insert()`);
        const failedActivation = await call('/api/v1/platform/activation/initial-admin', {
          method: 'POST', body: { token: currentToken, password: 'Institution-password-2026!' }
        });
        assert.equal(failedActivation.status, 503, await failedActivation.clone().text());
        await pool.query(`DROP TRIGGER ap03_fail_identity_insert ON ${schemaName}.auth_identities`);
        await pool.query(`DROP FUNCTION ${schemaName}.ap03_fail_identity_insert()`);
        const afterFailure = await pool.query(`SELECT t.status AS tenant_status,u.status AS user_status,
          i.status AS invite_status,count(ai.id)::int AS identities
          FROM ${schemaName}.tenants t JOIN ${schemaName}.users u ON u.tenant_id=t.id
          JOIN ${platformSchemaName}.admin_invitations i ON i.tenant_id=t.id AND i.user_id=u.id
          LEFT JOIN ${schemaName}.auth_identities ai ON ai.tenant_id=t.id AND ai.user_id=u.id
          WHERE t.id=$1 GROUP BY t.status,u.status,i.status`, [createdBody.tenantId]);
        assert.deepEqual(afterFailure.rows[0], { tenant_status: 'PROVISIONING', user_status: 'INVITED', invite_status: 'PENDING', identities: 0 });

        const activated = await call('/api/v1/platform/activation/initial-admin', {
          method: 'POST', body: { token: currentToken, password: 'Institution-password-2026!' }
        });
        assert.equal(activated.status, 200);
        const activatedBody = await activated.json();
        assert.equal(activatedBody.tenantId, createdBody.tenantId);
        assert.equal(activatedBody.adminLogin, createdBody.adminLogin);
        const replay = await call('/api/v1/platform/activation/initial-admin', {
          method: 'POST', body: { token: currentToken, password: 'Institution-password-2026!' }
        });
        assert.equal(replay.status, 409);
        const institutionLogin = await handleLocalLogin(pool, {
          tenantId: createdBody.tenantId, email: createdBody.adminLogin, password: 'Institution-password-2026!'
        });
        assert.equal(institutionLogin.user.status, 'ACTIVE');
        assert.equal(institutionLogin.user.tenant_id, createdBody.tenantId);
        await t.test('ID02a-T03 login LOCAL reconoce correo histórico y conserva su presentación', async () => {
          const originalEmail = institutionLogin.user.email;
          const legacyStoredEmail = '  ' + originalEmail.toUpperCase() + '  ';
          await pool.query('UPDATE users SET email=$3 WHERE tenant_id=$1 AND id=$2', [createdBody.tenantId, createdBody.adminUserId, legacyStoredEmail]);
          try {
            const legacyLogin = await handleLocalLogin(pool, {
              tenantId: createdBody.tenantId,
              email: ' ' + originalEmail.toUpperCase() + ' ',
              password: 'Institution-password-2026!'
            });
            assert.equal(legacyLogin.user.id, createdBody.adminUserId);
            assert.equal(legacyLogin.user.email, legacyStoredEmail, 'el acceso no reescribe el correo almacenado');
          } finally {
            await pool.query('UPDATE users SET email=$3 WHERE tenant_id=$1 AND id=$2', [createdBody.tenantId, createdBody.adminUserId, originalEmail]);
          }
        });
        const persistedLink = await pool.query(`SELECT token_hash,delivery_channel,status FROM ${platformSchemaName}.admin_invitations
          WHERE tenant_id=$1 AND purpose='INITIAL_ADMIN' AND status='ACCEPTED'`, [createdBody.tenantId]);
        assert.equal(persistedLink.rows[0].token_hash, crypto.createHash('sha256').update(currentToken).digest('hex'));
        assert.equal(persistedLink.rows[0].delivery_channel, 'LOCAL_LINK');
        const privateRecords = await pool.query(`SELECT result::text value FROM ${platformSchemaName}.operations WHERE target_tenant_id=$1
          UNION ALL SELECT metadata::text FROM ${platformSchemaName}.audit_events WHERE target_tenant_id=$1`, [createdBody.tenantId]);
        const privateText = JSON.stringify(privateRecords.rows);
        assert.equal(privateText.includes(currentToken), false, 'no se persiste token local en claro');
        assert.equal(privateText.includes('Institution-password-2026!'), false, 'no se persiste contraseña de institución en auditoría/operación');
        const activationAudit = await pool.query(`SELECT actor_source,actor_tenant_id,actor_user_id,action FROM ${platformSchemaName}.audit_events
          WHERE action='INITIAL_ADMIN_ACTIVATED' AND target_tenant_id=$1`, [createdBody.tenantId]);
        assert.deepEqual(activationAudit.rows[0], {
          actor_source: 'TENANT_USER', actor_tenant_id: createdBody.tenantId,
          actor_user_id: createdBody.adminUserId, action: 'INITIAL_ADMIN_ACTIVATED'
        });

        // La expiración se persiste y una institución suspendida nunca se reactiva mediante un enlace.
        const expiredForm = { ...tenantForm, idempotencyKey: `ap03-${crypto.randomBytes(12).toString('hex')}`, slug: `expirado-${crypto.randomBytes(4).toString('hex')}` };
        const expiredCreate = await call('/api/v1/platform/tenants', { method: 'POST', write: true, body: expiredForm });
        const expiredTenant = await expiredCreate.json();
        const expiredLinkResponse = await call(`/api/v1/platform/tenants/${expiredTenant.tenantId}/initial-admin-link`, { method: 'POST', write: true, body: { password: account.password } });
        const expiredToken = tokenFrom((await expiredLinkResponse.json()).activationUrl);
        await pool.query(`UPDATE ${platformSchemaName}.admin_invitations SET expires_at=$2 WHERE tenant_id=$1 AND status='PENDING'`, [expiredTenant.tenantId, Date.now() - 1]);
        const expired = await call('/api/v1/platform/activation/initial-admin', { method: 'POST', body: { token: expiredToken, password: 'Institution-password-2026!' } });
        assert.equal(expired.status, 410);
        assert.equal((await pool.query(`SELECT status FROM ${platformSchemaName}.admin_invitations WHERE tenant_id=$1 AND purpose='INITIAL_ADMIN' ORDER BY created_at DESC LIMIT 1`, [expiredTenant.tenantId])).rows[0].status, 'EXPIRED');
        const recoveredLinkResponse = await call(`/api/v1/platform/tenants/${expiredTenant.tenantId}/initial-admin-link`, {
          method: 'POST', write: true, body: { password: account.password }
        });
        assert.equal(recoveredLinkResponse.status, 200, 'un enlace expirado puede reemitirse');
        const recoveredToken = tokenFrom((await recoveredLinkResponse.json()).activationUrl);
        assert.notEqual(recoveredToken, expiredToken);
        const recoveredActivation = await call('/api/v1/platform/activation/initial-admin', {
          method: 'POST', body: { token: recoveredToken, password: 'Institution-password-2026!' }
        });
        assert.equal(recoveredActivation.status, 200);

        const suspendedForm = { ...tenantForm, idempotencyKey: `ap03-${crypto.randomBytes(12).toString('hex')}`, slug: `suspendido-${crypto.randomBytes(4).toString('hex')}` };
        const suspendedCreate = await call('/api/v1/platform/tenants', { method: 'POST', write: true, body: suspendedForm });
        const suspendedTenant = await suspendedCreate.json();
        const suspendedLink = await call(`/api/v1/platform/tenants/${suspendedTenant.tenantId}/initial-admin-link`, { method: 'POST', write: true, body: { password: account.password } });
        const suspendedToken = tokenFrom((await suspendedLink.json()).activationUrl);
        await pool.query(`UPDATE ${schemaName}.tenants SET status='SUSPENDED' WHERE id=$1`, [suspendedTenant.tenantId]);
        const suspendedActivation = await call('/api/v1/platform/activation/initial-admin', { method: 'POST', body: { token: suspendedToken, password: 'Institution-password-2026!' } });
        assert.equal(suspendedActivation.status, 409);
        const suspendedState = await pool.query(`SELECT t.status AS tenant_status,u.status AS user_status FROM ${schemaName}.tenants t JOIN ${schemaName}.users u ON u.tenant_id=t.id WHERE t.id=$1`, [suspendedTenant.tenantId]);
        assert.deepEqual(suspendedState.rows[0], { tenant_status: 'SUSPENDED', user_status: 'INVITED' });
        assert.equal(jar.has('platform_at') && jar.has('platform_rt'), true, 'las pruebas de alta no cierran la sesión global');
      } finally {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
