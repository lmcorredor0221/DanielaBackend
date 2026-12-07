import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';
import { PgPlatformAnalyticsRepository } from '../dist/infrastructure/pg/platform-analytics.repo.js';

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

test('AP-11-06b exporta hasta 10k con cursor compuesto, instantánea estable, CSV seguro y auditoría', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `exporta_${suffix}`;
    const tenantB = `exportb_${suffix}`;
    const now = Date.now();
    const from = now - 24 * 60 * 60 * 1000;
    const to = now + 1;
    await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,$3,'','ACTIVE',$4,$4),($2,$2,'Institución, B','','ACTIVE',$4,$4)`,
      [tenantA, tenantB, '=HYPERLINK("https://evil.invalid","Click")', now]);
    await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,user_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,
      latency_ms,estimated_cost_usd,created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count)
      SELECT 'dup_' || ((g-1)/2)::text,CASE WHEN g%2=1 THEN $1 ELSE $2 END,'student-secret','tutor','=1+1','@SUM(A1)',
        10,5,1,25,0.01,$3,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1
      FROM generate_series(1,501) AS g`, [tenantA, tenantB, now - 1000]);
    await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,
      estimated_cost_usd,created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count)
      VALUES($1,$2,'tutor','deepseek','simulated',1,1,0,5,0,$3,true,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1)`,
      [`sim_${suffix}`, tenantA, now - 500]);
    await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,
      estimated_cost_usd,created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count)
      SELECT 'limit_' || g::text,$1,'tutor',CASE WHEN g<=10000 THEN 'exact-limit-provider' ELSE 'limit-provider' END,'test-model',1,1,0,5,0,$2,false,
        'MYSTERY_TASK','FUTURE_WORKFLOW',NULL,'GATEWAY','COMPLETED',1
      FROM generate_series(1,20001) AS g`, [tenantA, now - 250]);

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const account = { username: `ap11export_${suffix}`, password: 'AP11-export-test-password-2026!' };
      const { principalId } = await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43139' });
      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
      const jar = new Map();
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const origin = 'http://127.0.0.1:43139';
        async function call(path, cookies = jar) {
          const headers = new Headers({ origin });
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const response = await fetch(`${base}${path}`, { headers });
          captureCookies(response.headers, cookies);
          return response;
        }
        assert.equal((await call('/api/v1/platform/analytics/usage/export?from=1&to=2',new Map())).status,401);
        const login = await fetch(`${base}/api/v1/platform/auth/login`, { method:'POST', headers:{origin,'content-type':'application/json'},
          body:JSON.stringify(account) });
        assert.equal(login.status,200);
        captureCookies(login.headers,jar);

        const query = `/api/v1/platform/analytics/usage/export?from=${from}&to=${to}&feature=AUTHORING&timezone=America%2FBogota`;
        const response = await call(query);
        assert.equal(response.status,200);
        assert.match(response.headers.get('content-type')||'',/text\/csv/i);
        assert.match(response.headers.get('content-disposition')||'',/^attachment; filename="daniela-consumo-ia-/);
        assert.equal(response.headers.get('cache-control'),'no-store');
        assert.equal(response.headers.get('x-content-type-options'),'nosniff');
        assert.equal(response.headers.get('x-export-rows'),'501');
        const csv=await response.text();
        const physicalLines=csv.replace(/^\uFEFF/,'').trimEnd().split('\r\n');
        assert.equal(physicalLines.length,502,'501 filas exportadas aunque id se repita entre tenants y coincida created_at');
        assert.match(csv,/'=HYPERLINK\(""https:\/\/evil\.invalid"",""Click""\)/);
        assert.match(csv,/'=1\+1/);
        assert.match(csv,/'@SUM\(A1\)/);
        assert.match(csv,/"Institución, B"/);
        assert.doesNotMatch(csv,/student-secret|user_id|prompt|response|api.?key|aexp_/i);

        const tenantOnly=await call(`/api/v1/platform/analytics/usage/export?from=${from}&to=${to}&tenantId=${tenantA}&feature=AUTHORING`);
        assert.equal(tenantOnly.status,200);
        assert.equal(tenantOnly.headers.get('x-export-rows'),'251');
        await tenantOnly.arrayBuffer();

        const exactLimit=await call(`/api/v1/platform/analytics/usage/export?from=${from}&to=${to}&provider=exact-limit-provider`);
        assert.equal(exactLimit.status,200,'el máximo de 10.000 llamadas debe poder descargarse');
        assert.equal(exactLimit.headers.get('x-export-rows'),'10000');
        assert.equal((await exactLimit.text()).replace(/^\uFEFF/,'').trimEnd().split('\r\n').length,10001);

        const oversized=await call(`/api/v1/platform/analytics/usage/export?from=${from}&to=${to}&provider=limit-provider`);
        assert.equal(oversized.status,413);
        const problem=await oversized.json();
        assert.equal(problem.maxRows,10000);
        assert.equal(problem.count,10001);
        assert.doesNotMatch(oversized.headers.get('content-type')||'',/text\/csv/i);

        const audit=await ownerPool.query(`SELECT actor_id,action,target_tenant_id,entity,outcome,reason,correlation_id,metadata
          FROM "${platformSchemaName}".audit_events WHERE actor_id=$1 AND action='PLATFORM_ANALYTICS_EXPORT' ORDER BY created_at`,[principalId]);
        assert.equal(audit.rows.length,4,'se auditan tres descargas completas y el rechazo por límite');
        assert.ok(audit.rows.every(row=>row.entity==='ai_usage_export'&&(row.outcome==='SUCCESS'||row.outcome==='FAILED')));
        const globalAudit=audit.rows.find(row=>row.outcome==='SUCCESS'&&row.target_tenant_id===null&&row.metadata.rows===501);
        const exactLimitAudit=audit.rows.find(row=>row.outcome==='SUCCESS'&&row.metadata.rows===10000);
        const tenantAudit=audit.rows.find(row=>row.outcome==='SUCCESS'&&row.target_tenant_id===tenantA);
        const limitAudit=audit.rows.find(row=>row.outcome==='FAILED'&&row.reason==='PLATFORM_EXPORT_TOO_LARGE');
        assert.equal(globalAudit.metadata.rows,501);
        assert.equal(globalAudit.metadata.cursor,'created_at,tenant_id,id');
        assert.equal(exactLimitAudit.metadata.rows,10000);
        assert.equal(tenantAudit.metadata.rows,251);
        assert.equal(limitAudit.metadata.matchedRows,10001);
        assert.doesNotMatch(JSON.stringify(audit.rows),/student-secret|api.?key|HYPERLINK/i);

        const repository=new PgPlatformAnalyticsRepository(runtimePool,platformSchemaName);
        let cancellationChecks=0;
        await assert.rejects(repository.exportCalls(principalId,{from,to,timezone:'America/Bogota',feature:'AUTHORING',includeSimulated:false},
          ()=>++cancellationChecks>=2),error=>error.code==='PLATFORM_EXPORT_CANCELLED');
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
