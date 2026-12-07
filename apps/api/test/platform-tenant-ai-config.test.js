import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';
import { decrypt } from '../dist/security/crypto.js';
import { createTenantAiCredentialCodec } from '../dist/security/tenant-ai-credential-codec.js';
import { config as apiConfig } from '../dist/config.js';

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

test('IA03b3-T04 capability global persiste credenciales cifradas con columnas legacy retiradas', async () => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantA = `ap09a_${suffix}`;
      const tenantB = `ap09b_${suffix}`;
      const now = Date.now();
      await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'Tenant AP09 A','','ACTIVE',$3,$3),($2,$2,'Tenant AP09 B','','ACTIVE',$3,$3)`, [tenantA, tenantB, now]);

      const appKek = apiConfig.APP_KEK;
      const secret = crypto.randomBytes(40).toString('hex');
      const platformConfig = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43118', APP_KEK: appKek, TENANT_AI_WRITE_FORMAT: 'v1' });
      const account = { username: `ap09ai_${suffix}`, password: 'AP09-local-admin-password-2026!' };
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });
      const app = createPlatformApp(runtimePool, platformConfig);
      const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const origin = 'http://127.0.0.1:43118';
        const jar = new Map();
        async function call(path, options = {}, cookies = jar) {
          const headers = new Headers({ origin, ...(options.headers || {}) });
          if (options.body !== undefined) headers.set('content-type', 'application/json');
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const csrf = cookies.get('platform_csrf');
          if (options.write && csrf) headers.set('x-platform-csrf', csrf);
          const response = await fetch(`${base}${path}`, { method: options.method || 'GET', headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body) });
          captureCookies(response.headers, cookies);
          return response;
        }

        const pathA = `/api/v1/platform/tenants/${tenantA}/ai-config`;
        const pathB = `/api/v1/platform/tenants/${tenantB}/ai-config`;
        assert.equal((await call(pathA, {}, new Map())).status, 401, 'el GET requiere sesión global');
        const login = await call('/api/v1/platform/auth/login', { method: 'POST', body: account });
        assert.equal(login.status, 200);
        const preflight = await fetch(`${base}/api/v1/platform/tenants/${tenantA}/ai-config`, { method: 'OPTIONS', headers: {
          origin, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'content-type,x-platform-csrf'
        } });
        assert.equal(preflight.status, 204);
        assert.match(preflight.headers.get('access-control-allow-methods') || '', /PATCH/);
        assert.equal((await call(pathA, { method: 'PATCH', write: true, body: { expectedVersion: 0, temperature: 0.4 } }, new Map())).status, 403,
          'el PATCH requiere origen, cookie y token CSRF');

        const emptyA = await (await call(pathA)).json();
        const emptyB = await (await call(pathB)).json();
        assert.equal(emptyA.configured, false);
        assert.equal(emptyA.version, 0);
        assert.equal(emptyB.configured, false);
        const rawSecret = `fixture-secret-${suffix}`;
        const created = await call(pathA, { method: 'PATCH', write: true, body: {
          expectedVersion: 0, activeProvider: 'deepseek', credentials: { deepseek: { action: 'replace', secret: rawSecret } },
          quotas: { monthlyTokenLimit: 2_000_000 }, temperature: 0.4
        } });
        assert.equal(created.status, 200, await created.clone().text());
        const saved = await created.json();
        assert.equal(saved.version, 1);
        assert.equal(saved.configured, true);
        assert.equal(saved.providers.deepseek.credentialConfigured, true);
        assert.equal(JSON.stringify(saved).includes(rawSecret), false, 'ningún GET/PATCH devuelve la clave');
        const legacyColumns = await pool.query(`SELECT column_name FROM information_schema.columns
          WHERE table_schema=$1 AND table_name='tenant_ai_configs'
            AND column_name IN ('deepseek_api_key','openai_api_key','gemini_api_key')`, [schemaName]);
        assert.equal(legacyColumns.rowCount, 0, 'la capacidad opera sobre el esquema cifrado final');
        const stored = (await pool.query('SELECT deepseek_api_key_enc,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0];
        assert.ok(stored.deepseek_api_key_enc);
        assert.equal(stored.config_version, 1);
        assert.equal(decrypt(stored.deepseek_api_key_enc), rawSecret,
          'el API institucional descifra con la APP_KEK compartida usada por el proceso de plataforma');

        const preserved = await call(pathA, { method: 'PATCH', write: true, body: {
          expectedVersion: 1, credentials: { deepseek: { action: 'preserve' } }, temperature: 0.5
        } });
        assert.equal(preserved.status, 200);
        const savedAgain = await preserved.json();
        assert.equal(savedAgain.version, 2);
        assert.ok(savedAgain.updatedAt > saved.updatedAt, 'la revisión usada por snapshots crece también');
        assert.equal((await pool.query('SELECT deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0].deepseek_api_key_enc,
          stored.deepseek_api_key_enc, 'preserve no cambia ciphertext');

        const stale = await call(pathA, { method: 'PATCH', write: true, body: { expectedVersion: 1, temperature: 1.1 } });
        assert.equal(stale.status, 409);
        assert.equal((await call(pathA)).status, 200, 'el GET posterior sigue disponible');
        const afterStale = await (await call(pathA)).json();
        assert.equal(afterStale.version, 2);
        assert.equal(afterStale.temperature, 0.5, 'el conflicto no sobrescribe el valor vigente');
        const clearActive = await call(pathA, { method: 'PATCH', write: true, body: {
          expectedVersion: 2, credentials: { deepseek: { action: 'clear' } }
        } });
        assert.equal(clearActive.status, 422, 'no permite inutilizar la credencial del proveedor activo sin cambiarlo');
        const invalidQuota = await call(pathA, { method: 'PATCH', write: true, body: {
          expectedVersion: 2, quotas: { monthlyTokenLimit: 100, purposeQuotaLimits: {
            TUTOR_OPEN: { monthlyTokenLimit: 30, monthlyBudgetUsd: 1, dailyTokensPerUser: 10 },
            WORKSHOP_EVALUATION: { monthlyTokenLimit: 30, monthlyBudgetUsd: 1, dailyTokensPerUser: 10 },
            AUTHORING: { monthlyTokenLimit: 30, monthlyBudgetUsd: 1, dailyTokensPerUser: 10 },
            TEACHER_TESTING: { monthlyTokenLimit: 30, monthlyBudgetUsd: 1, dailyTokensPerUser: 10 },
            OTHER: { monthlyTokenLimit: 30, monthlyBudgetUsd: 1, dailyTokensPerUser: 10 }
          } }
        } });
        assert.equal(invalidQuota.status, 422, 'la asignación completa no puede exceder el límite global');
        assert.equal((await (await call(pathA)).json()).version, 2, 'una asignación inválida no crea nueva revisión');

        const isolatedB = await (await call(pathB)).json();
        assert.equal(isolatedB.version, 0);
        assert.equal(isolatedB.configured, false);
        assert.equal((await call(`/api/v1/platform/tenants/missing_${suffix}/ai-config`)).status, 404);

        const keyringJson = JSON.stringify({ 'fixture-k1': crypto.randomBytes(32).toString('hex') });
        const platformConfigV2 = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
          PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
          PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43118', APP_KEK: appKek,
          TENANT_AI_KEYRING_JSON: keyringJson, TENANT_AI_ACTIVE_KEY_ID: 'fixture-k1', TENANT_AI_WRITE_FORMAT: 'aiv2' });
        const appV2 = createPlatformApp(runtimePool, platformConfigV2);
        const serverV2 = await new Promise(resolve => {
          const listener = appV2.listen(0, '127.0.0.1', () => resolve(listener));
        });
        try {
        const baseV2 = `http://127.0.0.1:${serverV2.address().port}`;
        const jarV2 = new Map();
        async function callV2(path, options = {}, cookies = jarV2) {
          const headers = new Headers({ origin, ...(options.headers || {}) });
          if (options.body !== undefined) headers.set('content-type', 'application/json');
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const csrf = cookies.get('platform_csrf');
          if (options.write && csrf) headers.set('x-platform-csrf', csrf);
          const response = await fetch(`${baseV2}${path}`, { method: options.method || 'GET', headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body) });
          captureCookies(response.headers, cookies);
          return response;
        }
        assert.equal((await callV2('/api/v1/platform/auth/login', { method: 'POST', body: account })).status, 200);

        const secretB = `fixture-secret-B-${suffix}`;
        const openaiSecretB = `fixture-openai-B-${suffix}`;
        const geminiSecretB = `fixture-gemini-B-${suffix}`;
        const configuredB = await callV2(pathB, { method: 'PATCH', write: true, body: {
          expectedVersion: 0, activeProvider: 'deepseek', credentials: {
            deepseek: { action: 'replace', secret: secretB },
            openai: { action: 'replace', secret: openaiSecretB },
            gemini: { action: 'replace', secret: geminiSecretB }
          }, temperature: 0.6
        } });
        assert.equal(configuredB.status, 200, await configuredB.clone().text());
        const savedB = await configuredB.json();
        assert.equal(savedB.version, 1);
        assert.equal(JSON.stringify(savedB).includes(secretB), false, 'la respuesta de B tampoco revela su credencial');
        const storedB = (await pool.query('SELECT deepseek_api_key_enc,openai_api_key_enc,gemini_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantB])).rows[0];
        assert.ok(storedB.deepseek_api_key_enc.startsWith('aiv2:'));
        assert.ok(storedB.openai_api_key_enc.startsWith('aiv2:'));
        assert.ok(storedB.gemini_api_key_enc.startsWith('aiv2:'));
        const codec = createTenantAiCredentialCodec({ keyring: platformConfigV2.tenantAiKeyring, legacyAppKek: appKek });
        assert.equal(codec.decrypt(storedB.deepseek_api_key_enc, { tenantId: tenantB, provider: 'deepseek', field: 'deepseek_api_key_enc' }), secretB);
        assert.equal(codec.decrypt(storedB.openai_api_key_enc, { tenantId: tenantB, provider: 'openai', field: 'openai_api_key_enc' }), openaiSecretB);
        assert.equal(codec.decrypt(storedB.gemini_api_key_enc, { tenantId: tenantB, provider: 'gemini', field: 'gemini_api_key_enc' }), geminiSecretB);
        assert.throws(() => codec.decrypt(storedB.deepseek_api_key_enc, { tenantId: tenantA, provider: 'deepseek', field: 'deepseek_api_key_enc' }), /No fue posible descifrar/,
          'el ciphertext contextual no se puede mover entre tenants');
        assert.throws(() => codec.decrypt(storedB.deepseek_api_key_enc, { tenantId: tenantB, provider: 'openai', field: 'openai_api_key_enc' }), /No fue posible descifrar/,
          'el ciphertext contextual no se puede mover entre proveedor/columna');
        const afterTenantB = await (await call(pathA)).json();
        assert.equal(afterTenantB.version, 2, 'guardar la clave de B no modifica la versión de A');
        assert.equal((await pool.query('SELECT deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0].deepseek_api_key_enc,
          stored.deepseek_api_key_enc, 'guardar B no altera el ciphertext de A');
        } finally {
          await new Promise(resolve => serverV2.close(resolve));
        }

        await pool.query(`CREATE FUNCTION "${schemaName}".ap09_ai_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.action='TENANT_AI_CONFIGURATION_UPDATED' THEN RAISE EXCEPTION 'AP09_AI_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
        await pool.query(`CREATE TRIGGER ap09_ai_audit_fail BEFORE INSERT ON "${platformSchemaName}".audit_events
          FOR EACH ROW EXECUTE FUNCTION "${schemaName}".ap09_ai_audit_fail()`);
        try {
          const unconfirmed = await call(pathA, { method: 'PATCH', write: true, body: { expectedVersion: 2, temperature: 0.8 } });
          assert.equal(unconfirmed.status, 503, 'una caída durante la auditoría no se anuncia como guardado');
          const afterRollback = (await pool.query('SELECT temperature,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0];
          assert.equal(afterRollback.temperature, '0.50');
          assert.equal(afterRollback.config_version, 2);
        } finally {
          await pool.query(`DROP TRIGGER IF EXISTS ap09_ai_audit_fail ON "${platformSchemaName}".audit_events`);
          await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}".ap09_ai_audit_fail()`);
        }
      } finally {
        await new Promise(resolve => server.close(resolve));
        await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id IN ($1,$2)', [tenantA, tenantB]);
        await pool.query(`DELETE FROM "${platformSchemaName}".audit_events WHERE target_tenant_id IN ($1,$2)`, [tenantA, tenantB]);
        await pool.query('DELETE FROM tenants WHERE id IN ($1,$2)', [tenantA, tenantB]);
      }
    });
  });
});
