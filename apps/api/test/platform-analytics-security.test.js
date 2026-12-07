import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';

function captureCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const separator = pair.indexOf('=');
    jar.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  return jar;
}
function cookieHeader(jar) { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); }

test('AP-11-03 identidad global, tenant isolation y capability SQL no habilitan lectura cruda', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ap11saa_${suffix}`;
    const tenantB = `ap11sab_${suffix}`;
    const now = Date.now();
    await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,'A privada','','ACTIVE',$3,$3),($2,$2,'B privada','','ACTIVE',$3,$3)`, [tenantA, tenantB, now]);
    await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,
      latency_ms,estimated_cost_usd,created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count)
      VALUES($1,$2,'tutor','deepseek','deepseek-flash',5,3,0,10,0.001,$3,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1),
            ($4,$5,'tutor','openai','model-b',7,4,0,12,0.002,$3,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1)`,
      [`security_a_${suffix}`, tenantA, now, `security_b_${suffix}`, tenantB]);

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const account = { username: `ap11security_${suffix}`, password: 'AP11-analytics-security-2026!' };
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43149' });
      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
      const jar = new Map();
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const origin = 'http://127.0.0.1:43149';
        async function call(path, cookies = jar, options = {}) {
          const headers = new Headers({ origin });
          if (options.body !== undefined) headers.set('content-type', 'application/json');
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const response = await fetch(`${base}${path}`, { method: options.method || 'GET', headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body) });
          captureCookies(response.headers, cookies);
          return { response, body: await response.json().catch(() => null) };
        }
        assert.equal((await call('/api/v1/platform/analytics/usage/summary', new Map())).response.status, 401);
        assert.equal((await call('/api/v1/platform/analytics/institution-comparison', new Map(), { method: 'POST', body: {} })).response.status, 401,
          'la comparación exige sesión global');
        const login = await fetch(`${base}/api/v1/platform/auth/login`, { method: 'POST', headers: {
          origin, 'content-type': 'application/json' }, body: JSON.stringify(account) });
        assert.equal(login.status, 200);
        captureCookies(login.headers, jar);
        const loginBody = await login.clone().json();
        const unauthorizedInstitutionalCookie = new Map([['access_token', 'not-a-platform-session']]);
        assert.equal((await call('/api/v1/platform/analytics/usage/summary', unauthorizedInstitutionalCookie)).response.status, 401);

        const global = await call(`/api/v1/platform/analytics/usage/summary?from=${now - 1000}&to=${now + 1000}`);
        assert.equal(global.response.status, 200, JSON.stringify(global.body));
        assert.equal(global.body.summary.calls, 2);
        const aOnly = await call(`/api/v1/platform/analytics/usage/summary?tenantId=${tenantA}&from=${now - 1000}&to=${now + 1000}`);
        assert.equal(aOnly.body.summary.calls, 1);
        assert.ok(aOnly.body.groups.every(row => row.tenantId === tenantA));

        await assert.rejects(runtimePool.query(`SELECT id,tenant_id FROM "${schemaName}".ai_calls`), error => error.code === '42501');
        await assert.rejects(runtimePool.query(`SELECT tenant_id,id FROM "${platformSchemaName}".tenant_license_periods`), error => error.code === '42501');
        await assert.rejects(runtimePool.query(`SELECT student_key FROM "${platformSchemaName}".student_interaction_receipts`), error => error.code === '42501');
        await assert.rejects(runtimePool.query('SET ROLE platform_analytics_owner'), error => error.code === '42501');

        await ownerPool.query(`UPDATE "${platformSchemaName}".principals SET status='INACTIVE' WHERE id=$1`, [loginBody.principal.id]);
        const inactive = await call(`/api/v1/platform/analytics/usage/summary?from=${now - 1000}&to=${now + 1000}`);
        assert.equal(inactive.response.status, 401, 'sesión de administrador inactivo es denegada');
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
