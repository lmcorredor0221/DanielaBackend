import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';

function captureCookies(headers, jar) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const index = pair.indexOf('='); const name = pair.slice(0, index);
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(name);
    else jar.set(name, pair.slice(index + 1));
  }
}
function cookieHeader(jar) { return [...jar].map(([key, value]) => `${key}=${value}`).join('; '); }

test('AP-04 catálogo, detalle, configuración versionada y auditoría usan capacidades acotadas', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const account = { username: `ap04_${crypto.randomBytes(5).toString('hex')}`, password: 'Global-local-password-2026!' };
      const port = 43000 + crypto.randomInt(1000);
      const origin = `http://127.0.0.1:${port}`;
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: origin, PLATFORM_COOKIE_SECURE: 'false' });
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });
      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise(resolve => { const listener = app.listen(port, '127.0.0.1', () => resolve(listener)); });
      const jar = new Map();
      async function call(path, { method = 'GET', body, sendCsrf = true, cookies = jar } = {}) {
        const headers = new Headers({ origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) });
        if (cookies.size) headers.set('cookie', cookieHeader(cookies));
        if (sendCsrf && cookies.get('platform_csrf')) headers.set('x-platform-csrf', cookies.get('platform_csrf'));
        const response = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        captureCookies(response.headers, cookies);
        return { response, body: response.status === 204 ? null : await response.json().catch(() => null) };
      }
      try {
        const denied = await call('/api/v1/platform/tenants', { cookies: new Map() });
        assert.equal(denied.response.status, 401);
        const login = await call('/api/v1/platform/auth/login', { method: 'POST', body: account });
        assert.equal(login.response.status, 200);
        const createInput = { idempotencyKey: `ap04-${crypto.randomBytes(10).toString('hex')}`, slug: `ap04-${crypto.randomBytes(4).toString('hex')}`,
          name: 'Institución AP04', adminUsername: 'admin.local', adminName: 'Admin de prueba' };
        const created = await call('/api/v1/platform/tenants', { method: 'POST', body: createInput });
        assert.equal(created.response.status, 201);
        const bypassProvisioning = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 1, status: 'ACTIVE', reason: 'No debe omitir activación' }
        });
        assert.equal(bypassProvisioning.response.status, 409);

        const listed = await call('/api/v1/platform/tenants?limit=20&search=Instituci%C3%B3n%20AP04');
        assert.equal(listed.response.status, 200);
        assert.equal(listed.body.tenants.length, 1);
        const summary = listed.body.tenants[0];
        assert.equal(summary.id, created.body.tenantId);
        assert.equal(summary.initialAdmin.login, `admin.local@${createInput.slug}.invalid`);
        assert.equal(summary.invitationStatus, 'PENDING');
        assert.doesNotMatch(JSON.stringify(summary), /password_hash|token_hash|activationUrl|refreshToken/i);

        const detail = await call(`/api/v1/platform/tenants/${created.body.tenantId}`);
        assert.equal(detail.response.status, 200);
        assert.equal(detail.body.tenant.controlVersion, 1);
        const configBody = { expectedVersion: 1, name: 'Institución AP04 editada', domain: '',
          branding: { color: '#3255cc', tagline: 'Acceso local' }, regional: { locale: 'es-CO', timezone: 'America/Bogota' } };
        const saved = await call(`/api/v1/platform/tenants/${created.body.tenantId}/configuration`, { method: 'PATCH', body: configBody });
        assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
        assert.equal(saved.body.tenant.name, configBody.name);
        assert.equal(saved.body.tenant.controlVersion, 2);
        const stale = await call(`/api/v1/platform/tenants/${created.body.tenantId}/configuration`, { method: 'PATCH', body: configBody });
        assert.equal(stale.response.status, 409);
        const reloaded = await call(`/api/v1/platform/tenants/${created.body.tenantId}`);
        assert.equal(reloaded.body.tenant.name, configBody.name);
        assert.equal(reloaded.body.tenant.branding.color, configBody.branding.color);

        await ownerPool.query(`CREATE FUNCTION "${schemaName}".ap04_fail_configuration_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.action='TENANT_CONFIGURATION_UPDATED' THEN RAISE EXCEPTION 'AP04_CONFIGURATION_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
        await ownerPool.query(`CREATE TRIGGER ap04_fail_configuration_audit BEFORE INSERT ON "${platformSchemaName}".audit_events
          FOR EACH ROW EXECUTE FUNCTION "${schemaName}".ap04_fail_configuration_audit()`);
        try {
          const failedSave = await call(`/api/v1/platform/tenants/${created.body.tenantId}/configuration`, {
            method: 'PATCH', body: { ...configBody, expectedVersion: 2, name: 'No debe persistir' }
          });
          assert.equal(failedSave.response.status, 503);
          const rolledBack = await call(`/api/v1/platform/tenants/${created.body.tenantId}`);
          assert.equal(rolledBack.body.tenant.name, configBody.name);
          assert.equal(rolledBack.body.tenant.controlVersion, 2);
        } finally {
          await ownerPool.query(`DROP TRIGGER IF EXISTS ap04_fail_configuration_audit ON "${platformSchemaName}".audit_events`);
          await ownerPool.query(`DROP FUNCTION IF EXISTS "${schemaName}".ap04_fail_configuration_audit()`);
        }

        const noCsrf = await call(`/api/v1/platform/tenants/${created.body.tenantId}/configuration`, { method: 'PATCH', body: { ...configBody, expectedVersion: 2 }, sendCsrf: false });
        assert.equal(noCsrf.response.status, 403);

        // Fixture state for lifecycle checks; AP-03 separately exercises the real activation token flow.
        await ownerPool.query(`UPDATE "${schemaName}".tenants SET status='ACTIVE' WHERE id=$1`, [created.body.tenantId]);
        await ownerPool.query(`UPDATE "${schemaName}".users SET status='ACTIVE' WHERE tenant_id=$1 AND id=$2`, [created.body.tenantId, created.body.adminUserId]);
        await ownerPool.query(`INSERT INTO "${schemaName}".auth_sessions
          (id,tenant_id,user_id,family_id,refresh_token_hash,expires_at,revoked,created_at,last_used_at)
          VALUES ('ap04_lifecycle_session',$1,$2,'ap04_lifecycle_family',$3,$4,FALSE,$5,$5)`,
        [created.body.tenantId, created.body.adminUserId, crypto.randomBytes(32).toString('hex'), Date.now()+60000, Date.now()]);
        await ownerPool.query(`CREATE FUNCTION "${schemaName}".ap04_fail_lifecycle_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.action='TENANT_SUSPENDED' THEN RAISE EXCEPTION 'AP04_STATUS_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
        await ownerPool.query(`CREATE TRIGGER ap04_fail_lifecycle_audit BEFORE INSERT ON "${platformSchemaName}".audit_events
          FOR EACH ROW EXECUTE FUNCTION "${schemaName}".ap04_fail_lifecycle_audit()`);
        try {
          const failedSuspend = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
            method: 'PATCH', body: { expectedVersion: 2, status: 'SUSPENDED', reason: 'Fallo de auditoría controlado' }
          });
          assert.equal(failedSuspend.response.status, 503);
          const unchanged = await call(`/api/v1/platform/tenants/${created.body.tenantId}`);
          assert.equal(unchanged.body.tenant.status, 'ACTIVE');
          assert.equal(unchanged.body.tenant.controlVersion, 2);
          assert.equal((await ownerPool.query(`SELECT revoked FROM "${schemaName}".auth_sessions WHERE id='ap04_lifecycle_session'`)).rows[0].revoked, false);
        } finally {
          await ownerPool.query(`DROP TRIGGER IF EXISTS ap04_fail_lifecycle_audit ON "${platformSchemaName}".audit_events`);
          await ownerPool.query(`DROP FUNCTION IF EXISTS "${schemaName}".ap04_fail_lifecycle_audit()`);
        }
        const suspended = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 2, status: 'SUSPENDED', reason: 'Pausa operativa de prueba' }
        });
        assert.equal(suspended.response.status, 200, JSON.stringify(suspended.body));
        assert.equal(suspended.body.tenant.status, 'SUSPENDED');
        assert.equal(suspended.body.tenant.controlVersion, 3);
        assert.equal((await ownerPool.query(`SELECT revoked FROM "${schemaName}".auth_sessions WHERE id='ap04_lifecycle_session'`)).rows[0].revoked, true);
        const staleStatus = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 2, status: 'ACTIVE', reason: 'Versión antigua' }
        });
        assert.equal(staleStatus.response.status, 409);
        const reactivated = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 3, status: 'ACTIVE', reason: 'Reanudación autorizada' }
        });
        assert.equal(reactivated.response.status, 200);
        assert.equal(reactivated.body.tenant.status, 'ACTIVE');
        assert.equal((await ownerPool.query(`SELECT revoked FROM "${schemaName}".auth_sessions WHERE id='ap04_lifecycle_session'`)).rows[0].revoked, true);
        const archived = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 4, status: 'ARCHIVED', reason: 'Archivo lógico de prueba' }
        });
        assert.equal(archived.body.tenant.status, 'ARCHIVED');
        const restored = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 5, status: 'RESTORE', reason: 'Restauración explícita de prueba' }
        });
        assert.equal(restored.response.status, 200);
        assert.equal(restored.body.tenant.status, 'ACTIVE');
        const suspendedAgain = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 6, status: 'SUSPENDED', reason: 'Pausa antes de archivo' }
        });
        assert.equal(suspendedAgain.body.tenant.status, 'SUSPENDED');
        const archivedSuspended = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 7, status: 'ARCHIVED', reason: 'Archivo desde pausa' }
        });
        assert.equal(archivedSuspended.body.tenant.status, 'ARCHIVED');
        const restoredSuspended = await call(`/api/v1/platform/tenants/${created.body.tenantId}/status`, {
          method: 'PATCH', body: { expectedVersion: 8, status: 'RESTORE', reason: 'Restaurar conservando suspensión' }
        });
        assert.equal(restoredSuspended.body.tenant.status, 'SUSPENDED');

        const audit = await call(`/api/v1/platform/audit?tenantId=${created.body.tenantId}`);
        assert.equal(audit.response.status, 200);
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_SUSPENDED'));
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_REACTIVATED'));
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_ARCHIVED'));
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_RESTORED'));
        assert.equal(audit.body.events.filter(event => event.action === 'TENANT_RESTORED').length, 2);
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_CONFIGURATION_UPDATED'));
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_PROVISION_INITIAL_ADMIN'));
        assert.doesNotMatch(JSON.stringify(audit.body), /password_hash|token_hash|usernameHash/i);
        assert.ok(audit.body.events.some(event => event.action === 'TENANT_SUSPENDED' && event.reason === 'Pausa operativa de prueba'));
        assert.ok(audit.body.events.every(event => !Object.hasOwn(event, 'metadata')),
          'la API de actividad no devuelve metadata interna de auditoría');
        const configurationEvent = audit.body.events.find(event => event.action === 'TENANT_CONFIGURATION_UPDATED');
        const scopedAudit = await call(`/api/v1/platform/audit?tenantId=${created.body.tenantId}&action=TENANT_CONFIGURATION_UPDATED&from=${configurationEvent.createdAt}&to=${Number(configurationEvent.createdAt)+1}&limit=10`);
        assert.equal(scopedAudit.response.status, 200);
        assert.equal(scopedAudit.body.events.length, 1);
        assert.equal(scopedAudit.body.events[0].id, configurationEvent.id);
        assert.equal(scopedAudit.body.events[0].tenantId, created.body.tenantId);
        assert.equal(scopedAudit.body.events[0].action, 'TENANT_CONFIGURATION_UPDATED');
        const invalidAuditAction = await call('/api/v1/platform/audit?action=UNKNOWN_ACTION');
        assert.equal(invalidAuditAction.response.status, 400);
        const invalidAuditRange = await call('/api/v1/platform/audit?from=1700000000000&to=1600000000000');
        assert.equal(invalidAuditRange.response.status, 400);

        await assert.rejects(runtimePool.query(`SELECT id FROM "${schemaName}".tenants LIMIT 1`));
        await assert.rejects(runtimePool.query(`SELECT id FROM "${platformSchemaName}".audit_events LIMIT 1`));
      } finally {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
