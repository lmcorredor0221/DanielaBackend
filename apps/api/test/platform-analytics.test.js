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
    const name = pair.slice(0, separator);
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(name);
    else jar.set(name, pair.slice(separator + 1));
  }
  return jar;
}
function cookieHeader(jar) { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); }

test('AP-11-03/04b analítica global y comparación por período conservan filtros, privacidad y monedas', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ap11ana_${suffix}`;
    const tenantB = `ap11anb_${suffix}`;
    const now = Date.now();
    const from = now - 3 * 24 * 60 * 60 * 1000;
    const to = now + 24 * 60 * 60 * 1000;
    await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,'Institución analítica A','','ACTIVE',$3,$3),($2,$2,'Institución analítica B','','ACTIVE',$3,$3)`, [tenantA, tenantB, now]);

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const account = { username: `ap11analytics_${suffix}`, password: 'AP11-analytics-test-password-2026!' };
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', ...account });
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43139' });
      const app = createPlatformApp(runtimePool, config);
      const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
      const jar = new Map();
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const origin = 'http://127.0.0.1:43139';
        async function call(path, options = {}, cookies = jar) {
          const headers = new Headers({ origin, ...(options.headers || {}) });
          if (options.body !== undefined) headers.set('content-type', 'application/json');
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const response = await fetch(`${base}${path}`, { method: options.method || 'GET', headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body) });
          captureCookies(response.headers, cookies);
          return { response, body: await response.clone().json().catch(() => null) };
        }
        const noSession = await call('/api/v1/platform/analytics/overview', {}, new Map());
        assert.equal(noSession.response.status, 401);
        const login = await call('/api/v1/platform/auth/login', { method: 'POST', body: account });
        assert.equal(login.response.status, 200, JSON.stringify(login.body));
        const actorId = login.body.principal.id;

        await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,
          latency_ms,estimated_cost_usd,created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count)
          VALUES
          ($1,$2,'tutor','deepseek','deepseek-flash',10,5,2,100,0.010000,$3,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',2),
          ($4,$2,'evaluator','openai','gpt-test',20,10,4,200,0.020000,$5,false,'SEMANTIC_EVALUATION','TUTOR_TURN','ANSWER_EVALUATION','GATEWAY','COMPLETED',1),
          ($6,$7,'tutor','deepseek','deepseek-flash',NULL,NULL,NULL,0,NULL,$8,false,'MYSTERY_TASK','FUTURE_WORKFLOW',NULL,'UNKNOWN','FAILED',1),
          ($9,$7,'tutor','mock','simulated',3,2,0,10,0,$10,true,'SOCRATIC_GUIDANCE','SUBJECT_TUTOR','GUIDANCE','GATEWAY','COMPLETED',1)`, [
          `call_a_authoring_${suffix}`, tenantA, now - 2 * 24 * 60 * 60 * 1000,
          `call_a_eval_${suffix}`, now - 1 * 24 * 60 * 60 * 1000,
          `call_b_unknown_${suffix}`, tenantB, now - 60 * 60 * 1000,
          `call_b_simulated_${suffix}`, now - 30 * 60 * 1000
        ]);

        const overview = await call(`/api/v1/platform/analytics/overview?from=${from}&to=${to}`);
        assert.equal(overview.response.status, 200, JSON.stringify(overview.body));
        assert.equal(overview.body.summary.calls, 3, 'por defecto excluye simulaciones');
        assert.equal(overview.body.summary.inputTokens, 30);
        assert.equal(overview.body.summary.outputTokens, 15);
        assert.equal(overview.body.summary.cachedTokens, 6);
        assert.equal(overview.body.summary.providerAttempts, 4);
        assert.equal(overview.body.summary.callsWithUnknownTokens, 1);
        assert.equal(overview.body.summary.callsWithUnknownCost, 1);
        assert.equal(overview.body.quality.costBasis, 'ESTIMATED_USD');
        assert.equal(overview.body.quality.simulatedIncluded, false);
        assert.deepEqual(new Set(overview.body.groups.map(row => row.feature)), new Set(['AUTHORING','EVALUATION','UNCLASSIFIED']));
        assert.equal(overview.body.groups.find(row => row.feature === 'EVALUATION').classificationBasis, 'STAGE');
        assert.equal(overview.body.groups.find(row => row.feature === 'UNCLASSIFIED').classification, 'UNCLASSIFIED');
        assert.doesNotMatch(JSON.stringify(overview.body), /student_key|password_hash|token_hash|prompt|answer_text/i);

        const tenantOnly = await call(`/api/v1/platform/analytics/usage/summary?from=${from}&to=${to}&tenantId=${tenantA}`);
        assert.equal(tenantOnly.response.status, 200);
        assert.equal(tenantOnly.body.summary.calls, 2);
        assert.ok(tenantOnly.body.groups.every(row => row.tenantId === tenantA));
        const featureFilter = await call(`/api/v1/platform/analytics/usage/summary?from=${from}&to=${to}&feature=AUTHORING`);
        assert.equal(featureFilter.body.summary.calls, 1);
        const providerBreakdown = await call(`/api/v1/platform/analytics/usage/breakdown?from=${from}&to=${to}&groupBy=PROVIDER`);
        assert.equal(providerBreakdown.body.breakdown.reduce((sum, row) => sum + row.calls, 0), 3);
        const timeline = await call(`/api/v1/platform/analytics/usage/timeseries?from=${from}&to=${to}&timezone=America/Bogota`);
        assert.equal(timeline.body.series.reduce((sum, row) => sum + row.calls, 0), 3);
        assert.deepEqual(new Set(timeline.body.series.map(row => row.feature)), new Set(['AUTHORING','EVALUATION','UNCLASSIFIED']),
          'el clasificador SQL usado por filtros/series conserva las mismas dimensiones que el clasificador compartido');
        const featureBreakdown = await call(`/api/v1/platform/analytics/usage/breakdown?from=${from}&to=${to}&groupBy=FEATURE`);
        assert.deepEqual(new Set(featureBreakdown.body.breakdown.map(row => row.key)), new Set(['AUTHORING','EVALUATION','UNCLASSIFIED']));
        const calls = await call(`/api/v1/platform/analytics/usage/calls?from=${from}&to=${to}&limit=2`);
        assert.equal(calls.body.calls.length, 2);
        assert.equal(calls.body.quality.callsWithUnknownCost, 1);
        const simulated = await call(`/api/v1/platform/analytics/usage/summary?from=${from}&to=${to}&includeSimulated=true`);
        assert.equal(simulated.body.summary.calls, 4);
        assert.equal(simulated.body.summary.simulatedCalls, 1);
        const invalidRange = await call(`/api/v1/platform/analytics/usage/summary?from=${to}&to=${from}`);
        assert.equal(invalidRange.response.status, 400);
        const invalidZone = await call(`/api/v1/platform/analytics/usage/summary?from=${from}&to=${to}&timezone=Invalid/Zone`);
        assert.equal(invalidZone.response.status, 400);
        const missingTenant = await call(`/api/v1/platform/analytics/usage/summary?from=${from}&to=${to}&tenantId=missing_${suffix}`);
        assert.equal(missingTenant.response.status, 404);

        const periodId = `period_${suffix}`;
        const studentKey = crypto.createHash('sha256').update(`student_${suffix}`).digest('hex');
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_license_periods
          (tenant_id,id,name,timezone,start_at,end_at,status,version,current_revision,created_by_platform_id,created_at,updated_at)
          VALUES($1,$2,'Período analítico','America/Bogota',$3,$4,'CONFIRMED',1,1,$5,$3,$3)`, [tenantA, periodId, from, to, actorId]);
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_license_period_revisions
          (tenant_id,license_period_id,version,capacity,unit_price,contract_total,currency,tax_basis,effective_at,recorded_at,actor_id,reason,previous_version)
          VALUES($1,$2,1,10,NULL,NULL,NULL,'NOT_APPLICABLE',$3,$3,$4,'Contrato de fixture',NULL)`, [tenantA, periodId, from, actorId]);
        const reversedHash = crypto.createHash('sha256').update(`reversed_${suffix}`).digest('hex');
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_period_cost_entries
          (tenant_id,license_period_id,id,category,amount,currency,service_from,service_to,source_type,source_reference,
           allocation_method,coverage_reference,note,actor_id,recorded_at)
          VALUES($1,$2,$3,'INFRASTRUCTURE',100000,'COP',$4,$5,'DOCUMENT',$6,'DIRECT',NULL,'Costo activo',$7,$8),
                ($1,$2,$9,'SUPPORT',25000,'COP',$4,$5,'DOCUMENT',$10,'SHARED',NULL,'Costo revertido',$7,$8)`,
          [tenantA, periodId, `cost_live_${suffix}`, from, to, `source_live_${suffix}`, actorId, now, `cost_reversed_${suffix}`, `source_reversed_${suffix}`]);
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_period_cost_reversals
          (tenant_id,license_period_id,id,cost_entry_id,actor_id,reason,idempotency_key,request_hash,recorded_at)
          VALUES($1,$2,$3,$4,$5,'Fixture revertido',$6,$7,$8)`, [tenantA, periodId, `reverse_${suffix}`,
          `cost_reversed_${suffix}`, actorId, `reverse_key_${suffix}`, reversedHash, now]);
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".license_activations
          (tenant_id,license_period_id,student_key,first_interaction_id,origin,activated_at,recorded_at,provenance)
          VALUES($1,$2,$3,$4,'WORKSHOP',$5,$5,'LIVE')`, [tenantA, periodId, studentKey, `interaction_${suffix}`, now]);
        const licenses = await call(`/api/v1/platform/analytics/licenses/usage?from=${from}&to=${to}`);
        assert.equal(licenses.response.status, 200, JSON.stringify(licenses.body));
        assert.equal(licenses.body.periods[0].capacity, 10);
        assert.equal(licenses.body.periods[0].used, 1);
        assert.equal(licenses.body.periods[0].available, 9);
        assert.equal(licenses.body.periods[0].utilizationPct, 10);
        assert.deepEqual(licenses.body.periods[0].documentedCosts, [{ currency: 'COP', category: 'INFRASTRUCTURE', amount: 100000 }],
          'los costos revertidos no se suman dos veces ni aparecen como vigentes');
        assert.equal(licenses.body.totals.contracted, 10);
        assert.equal(licenses.body.totals.used, 1);
        assert.equal(licenses.body.periods[0].tenantName, 'Institución analítica A');

        const periodB = `period_b_${suffix}`;
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_license_periods
          (tenant_id,id,name,timezone,start_at,end_at,status,version,current_revision,created_by_platform_id,created_at,updated_at)
          VALUES($1,$2,'Período analítico B','America/Bogota',$3,$4,'CONFIRMED',1,1,$5,$3,$3)`, [tenantB, periodB, from, to, actorId]);
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_license_period_revisions
          (tenant_id,license_period_id,version,capacity,unit_price,contract_total,currency,tax_basis,effective_at,recorded_at,actor_id,reason,previous_version)
          VALUES($1,$2,1,20,NULL,NULL,NULL,'NOT_APPLICABLE',$3,$3,$4,'Contrato de comparación',NULL)`, [tenantB, periodB, from, actorId]);
        const students = Object.fromEntries(['a1','a2','a3','b1','b2'].map(key => [key, crypto.createHash('sha256').update(`${key}_${suffix}`).digest('hex')]));
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".license_activations
          (tenant_id,license_period_id,student_key,first_interaction_id,origin,activated_at,recorded_at,provenance)
          VALUES($1,$2,$3,$4,'WORKSHOP',$7,$7,'LIVE'),($1,$2,$5,$6,'TUTOR',$7,$7,'LIVE')`,
          [tenantB,periodB,students.b1,`b1act_${suffix}`,students.b2,`b2act_${suffix}`,now]);
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".student_interaction_receipts
          (tenant_id,interaction_id,student_key,origin,resource_id,request_hash,accepted_at,recorded_at,license_period_id,period_resolution,activation_created)
          VALUES
          ($1,$2,$3,'WORKSHOP','wa1',$8,$12,$12,$13,'ASSIGNED',true),($1,$4,$3,'TUTOR','ta1',$9,$12,$12,$13,'ASSIGNED',false),
          ($1,$5,$6,'WORKSHOP','wa2',$10,$12,$12,$13,'ASSIGNED',true),($1,$7,$11,'TUTOR','ta2',$14,$12,$12,$13,'ASSIGNED',true),
          ($15,$16,$17,'WORKSHOP','wb1',$18,$12,$12,$19,'ASSIGNED',true),($15,$20,$17,'TUTOR','tb1',$21,$12,$12,$19,'ASSIGNED',false),
          ($15,$22,$23,'TUTOR','tb2',$24,$12,$12,$19,'ASSIGNED',true)`, [tenantA,`ar_a1_${suffix}`,students.a1,`ar_a1t_${suffix}`,`ar_a2_${suffix}`,students.a2,`ar_a3t_${suffix}`,
          crypto.createHash('sha256').update(`req1_${suffix}`).digest('hex'),crypto.createHash('sha256').update(`req2_${suffix}`).digest('hex'),crypto.createHash('sha256').update(`req3_${suffix}`).digest('hex'),students.a3,now,periodId,
          crypto.createHash('sha256').update(`req4_${suffix}`).digest('hex'),tenantB,`br_b1w_${suffix}`,students.b1,crypto.createHash('sha256').update(`req5_${suffix}`).digest('hex'),periodB,
          `br_b1t_${suffix}`,crypto.createHash('sha256').update(`req6_${suffix}`).digest('hex'),`br_b2t_${suffix}`,students.b2,crypto.createHash('sha256').update(`req7_${suffix}`).digest('hex')]);
        await ownerPool.query(`INSERT INTO ai_calls(id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,estimated_cost_usd,
          created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count,license_period_id)
          VALUES($1,$2,'tutor','deepseek','deepseek-flash',300,150,0,40,0.3,$4,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1,$3),
                ($5,$6,'tutor','openai','model-b',999,999,0,40,9.99,$4,false,'AUTHORING_DESIGN','AUTHORING_GENERATION','DESIGN','GATEWAY','COMPLETED',1,$7)`,
          [`cmp_ai_a_${suffix}`,tenantA,periodId,now,`cmp_ai_b_${suffix}`,tenantB,periodB]);
        await ownerPool.query(`INSERT INTO "${platformSchemaName}".tenant_period_cost_entries
          (tenant_id,license_period_id,id,category,amount,currency,service_from,service_to,source_type,source_reference,allocation_method,coverage_reference,note,actor_id,recorded_at)
          VALUES($1,$2,$3,'OTHER',500,'USD',$6,$7,'DOCUMENT',$4,'DIRECT',NULL,'Costo B',$5,$8)`,
          [tenantB,periodB,`cmp_cost_b_${suffix}`,`cmp_source_b_${suffix}`,actorId,from,to,now]);
        const comparison = await call('/api/v1/platform/analytics/institution-comparison', { method: 'POST', body: {
          pairs: [{tenantId:tenantA,periodId},{tenantId:tenantB,periodId:periodB}],mode:'FULL_PERIOD',provider:'deepseek',includeSimulated:false
        }});
        assert.equal(comparison.response.status,200,JSON.stringify(comparison.body));
        assert.equal(comparison.response.headers.get('cache-control'),'no-store');
        assert.equal(comparison.body.pairs.length,2);
        assert.equal(comparison.body.pairs[0].license.capacity,10);
        assert.equal(comparison.body.pairs[0].license.used,1);
        assert.equal(comparison.body.pairs[0].adoption.activeStudents,3);
        assert.equal(comparison.body.pairs[0].adoption.workshopActiveStudents,2);
        assert.equal(comparison.body.pairs[0].adoption.tutorActiveStudents,2);
        assert.equal(comparison.body.pairs[0].adoption.workshopTutorIntersection,1);
        assert.equal(comparison.body.pairs[0].adoption.workshopResources,2);
        assert.equal(comparison.body.pairs[0].ai.calls,1);
        assert.equal(comparison.body.pairs[0].ai.inputTokens,300);
        assert.equal(comparison.body.pairs[0].ai.costPerActiveUsd,0.1);
        assert.equal(comparison.body.pairs[0].documentedCosts[0].amount,100000);
        assert.equal(comparison.body.pairs[1].license.capacity,20);
        assert.equal(comparison.body.pairs[1].license.used,2);
        assert.equal(comparison.body.pairs[1].adoption.activeStudents,2);
        assert.equal(comparison.body.pairs[1].ai.calls,0,'el filtro de proveedor limita IA, no licencias ni adopción');
        assert.equal(comparison.body.totals.contracted,30);
        assert.equal(comparison.body.totals.used,3);
        assert.equal(comparison.body.totals.studentPeriods,5);
        assert.equal(comparison.body.totals.estimatedCostUsd,0.3);
        assert.deepEqual(comparison.body.totals.documentedCosts,[
          {currency:'COP',amount:100000,costPerActive:20000},{currency:'USD',amount:500,costPerActive:100}
        ],'conserva moneda y no mezcla costos documentados con IA estimada');
        assert.equal(comparison.body.pairs[0].coverage.sourceCoverage,'NOT_CERTIFIED');
        assert.doesNotMatch(JSON.stringify(comparison.body),/student_key|[a-f0-9]{64}/i,'no expone identificadores pseudónimos');
        const calendarComparison=await call('/api/v1/platform/analytics/institution-comparison',{method:'POST',body:{
          pairs:[{tenantId:tenantA,periodId},{tenantId:tenantB,periodId:periodB}],mode:'CALENDAR',from:now-24*60*60*1000,to:now+24*60*60*1000,provider:'deepseek'
        }});
        assert.equal(calendarComparison.response.status,200,JSON.stringify(calendarComparison.body));
        assert.equal(calendarComparison.body.pairs[0].window.days,2);
        assert.equal(calendarComparison.body.pairs[0].license.used,1,'el intervalo de IA no altera el uso contractual de todo el período');
        assert.equal(calendarComparison.body.pairs[0].documentedCosts[0].amount,50000,'prorratea por la fracción del período de servicio dentro de la ventana');
        assert.equal(calendarComparison.body.pairs[0].coverage.partialCostEntries,1);
        const earlyComparison=await call('/api/v1/platform/analytics/institution-comparison',{method:'POST',body:{
          pairs:[{tenantId:tenantA,periodId},{tenantId:tenantB,periodId:periodB}],mode:'FIRST_N_DAYS',firstDays:2
        }});
        assert.equal(earlyComparison.response.status,200,JSON.stringify(earlyComparison.body));
        assert.equal(earlyComparison.body.pairs[0].adoption.activeStudents,0);
        assert.equal(earlyComparison.body.pairs[0].ai.calls,0);
        assert.equal(earlyComparison.body.pairs[0].ai.costPerActiveUsd,null,'costo por activo cero se informa como N/D, no infinito');
        const noOverlapComparison=await call('/api/v1/platform/analytics/institution-comparison',{method:'POST',body:{
          pairs:[{tenantId:tenantA,periodId},{tenantId:tenantB,periodId:periodB}],mode:'CALENDAR',from:to+1000,to:to+2*24*60*60*1000
        }});
        assert.equal(noOverlapComparison.response.status,200);
        assert.ok(noOverlapComparison.body.pairs.every(row=>row.window.noOverlap&&row.window.days===0&&row.adoption.activeStudents===0));
        const duplicatePair = await call('/api/v1/platform/analytics/institution-comparison', { method:'POST', body:{
          pairs:[{tenantId:tenantA,periodId},{tenantId:tenantA,periodId}],mode:'FULL_PERIOD'
        }});
        assert.equal(duplicatePair.response.status,400);
        const unavailablePair = await call('/api/v1/platform/analytics/institution-comparison', { method:'POST', body:{
          pairs:[{tenantId:tenantA,periodId},{tenantId:tenantB,periodId:'missing'}],mode:'FULL_PERIOD'
        }});
        assert.equal(unavailablePair.response.status,404);

        const plan = await ownerPool.query(`EXPLAIN (FORMAT JSON) SELECT count(*) FROM "${schemaName}".ai_calls WHERE created_at >= $1 AND created_at < $2`, [from, to]);
        assert.ok(plan.rows[0]['QUERY PLAN'], 'EXPLAIN se ejecuta sobre el fixture desechable');
        assert.equal((await ownerPool.query('SELECT current_database() AS db')).rows[0].db, 'plataforma_test_disposable');
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
