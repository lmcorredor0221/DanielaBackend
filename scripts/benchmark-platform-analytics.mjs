import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { withTestDb } from '../apps/api/test/helpers/db.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';

const SAMPLE_COUNT = Number(process.env.ANALYTICS_BENCH_SAMPLES || 10);
const DAY_MS = 24 * 60 * 60 * 1000;

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)].toFixed(2));
}

async function measure(pool, label, query, values) {
  await pool.query(query, values);
  const samples = [];
  for (let index = 0; index < SAMPLE_COUNT; index += 1) {
    const startedAt = performance.now();
    await pool.query(query, values);
    samples.push(performance.now() - startedAt);
  }
  return { label, samples: SAMPLE_COUNT, p50Ms: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95) };
}

async function explain(pool, label, query, values) {
  const result = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, values);
  const plan = result.rows[0]['QUERY PLAN'][0];
  return {
    label,
    planningMs: Number(plan['Planning Time'].toFixed(2)),
    executionMs: Number(plan['Execution Time'].toFixed(2)),
    rootNode: plan.Plan['Node Type'],
    sharedHitBlocks: plan.Plan['Shared Hit Blocks'] ?? 0,
    sharedReadBlocks: plan.Plan['Shared Read Blocks'] ?? 0
  };
}

await withTestDb(async (pool, { platformSchemaName }) => {
  const suffix = `ap11bench_${Date.now()}`;
  const now = Date.now();
  const from = now - 30 * DAY_MS;
  const to = now + 1;
  const tenantPrefix = `${suffix}_tenant_`;
  await pool.query(`
    INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    SELECT $1 || g,$1 || g,'Analítica fixture ' || g,'','ACTIVE',$2,$2
    FROM generate_series(1,50) AS g`, [tenantPrefix, now]);
  await pool.query(`
    INSERT INTO ai_calls
      (id,tenant_id,agent_type,provider,model,input_tokens,output_tokens,cached_tokens,latency_ms,estimated_cost_usd,
       created_at,simulated,task_type,workflow_type,usage_stage,usage_source,call_status,attempt_count)
    SELECT 'call_' || g, $1 || (((g-1) % 50) + 1), 'tutor',
      CASE WHEN g % 2 = 0 THEN 'deepseek' ELSE 'openai' END,
      CASE WHEN g % 2 = 0 THEN 'deepseek-flash' ELSE 'gpt-test' END,
      100 + g % 1000, 50 + g % 500, g % 20, 25 + g % 200, (g % 100)::numeric / 100000,
      $2 - (g % 2592000000), false,
      CASE WHEN g % 5 = 0 THEN 'SEMANTIC_EVALUATION' ELSE 'AUTHORING_DESIGN' END,
      CASE WHEN g % 5 = 0 THEN 'TUTOR_TURN' ELSE 'AUTHORING_GENERATION' END,
      CASE WHEN g % 5 = 0 THEN 'ANSWER_EVALUATION' ELSE 'DESIGN' END,
      'GATEWAY','COMPLETED',1
    FROM generate_series(1,100000) AS g`, [tenantPrefix, now]);
  await pool.query('ANALYZE ai_calls');
  const account = await bootstrapPlatformAdmin(pool, platformSchemaName, {
    action: 'create', username: `${suffix}_admin`, password: randomBytes(32).toString('base64url')
  });
  const control = `"${platformSchemaName}"`;
  const classifier = `${control}.platform_analytics_feature(a.workflow_type,a.task_type,a.usage_stage)`;
  const filters = [from, to];
  const metrics = [];
  metrics.push(await measure(pool, 'window-count',
    'SELECT count(*) FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2', filters));
  metrics.push(await measure(pool, 'classified-feature',
    `SELECT count(*) FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 AND ${classifier}='AUTHORING'`, filters));
  metrics.push(await measure(pool, 'feature-grouping',
    `SELECT ${classifier},count(*) FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 GROUP BY 1`, filters));

  const rpc = `SELECT ${control}.platform_analytics_read($1,$2,'TENANT',NULL,$3,$4,'UTC',NULL,NULL,NULL,false,100)`;
  for (const [label, view] of [['rpc-summary','SUMMARY'],['rpc-timeseries','TIMESERIES'],['rpc-calls-100','CALLS']]) {
    metrics.push(await measure(pool,label,rpc,[account.principalId,view,from,to]));
  }
  const filterOr = `($3::text IS NULL OR ${classifier}=$3)`;
  const filterCase = `CASE WHEN $3::text IS NULL THEN TRUE ELSE ${classifier}=$3 END`;
  const groupedPredicateQuery = predicate => `SELECT count(*) FROM (
    SELECT a.tenant_id,a.provider,a.model,${classifier} AS feature,count(*)
    FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false AND ${predicate}
    GROUP BY a.tenant_id,a.provider,a.model,${classifier} LIMIT 5000) q`;
  metrics.push(await measure(pool,'group-filter-or-null',groupedPredicateQuery(filterOr),[from,to,null]));
  metrics.push(await measure(pool,'group-filter-case-null',groupedPredicateQuery(filterCase),[from,to,null]));
  const stages = [
    ['summary-scalar', `SELECT count(*),sum(a.input_tokens),sum(a.output_tokens),sum(a.attempt_count)
      FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false`],
    ['summary-groups', `SELECT count(*) FROM (
      SELECT a.tenant_id,t.name,a.provider,a.model,${classifier} AS feature,a.workflow_type,a.task_type,a.usage_stage,
        a.call_status,a.usage_source,a.simulated,count(*)
      FROM ai_calls a JOIN tenants t ON t.id=a.tenant_id
      WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false
      GROUP BY a.tenant_id,t.name,a.provider,a.model,${classifier},a.workflow_type,a.task_type,a.usage_stage,a.call_status,a.usage_source,a.simulated
      LIMIT 5000) q`],
    ['summary-groups-join-after', `WITH grouped AS MATERIALIZED (
      SELECT a.tenant_id,a.provider,a.model,${classifier} AS feature,a.workflow_type,a.task_type,a.usage_stage,
        a.call_status,a.usage_source,a.simulated,count(*)::bigint AS calls
      FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false
      GROUP BY a.tenant_id,a.provider,a.model,${classifier},a.workflow_type,a.task_type,a.usage_stage,a.call_status,a.usage_source,a.simulated
      ORDER BY count(*) DESC,a.tenant_id,a.provider,a.model LIMIT 5000)
      SELECT count(*) FROM (SELECT g.tenant_id,t.name,g.provider,g.model,g.feature,g.calls
        FROM grouped g JOIN tenants t ON t.id=g.tenant_id) q`],
    ['summary-json-group-after', `WITH grouped AS MATERIALIZED (
      SELECT a.tenant_id,a.provider,a.model,${classifier} AS feature,a.workflow_type,a.task_type,a.usage_stage,
        a.call_status,a.usage_source,a.simulated,count(*)::bigint AS calls,
        CASE WHEN count(a.input_tokens)=0 THEN NULL ELSE sum(a.input_tokens)::bigint END AS input_tokens,
        count(a.input_tokens)::bigint AS known_input_calls,
        CASE WHEN count(a.output_tokens)=0 THEN NULL ELSE sum(a.output_tokens)::bigint END AS output_tokens,
        count(a.output_tokens)::bigint AS known_output_calls,
        CASE WHEN count(a.estimated_cost_usd)=0 THEN NULL ELSE sum(a.estimated_cost_usd)::numeric END AS estimated_cost_usd,
        count(a.estimated_cost_usd)::bigint AS known_cost_calls
      FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false
      GROUP BY a.tenant_id,a.provider,a.model,${classifier},a.workflow_type,a.task_type,a.usage_stage,a.call_status,a.usage_source,a.simulated
      ORDER BY count(*) DESC,a.tenant_id,a.provider,a.model LIMIT 5000)
      SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.calls DESC,q.tenant_id,q.provider,q.model),'[]'::jsonb)
      FROM (SELECT g.tenant_id,t.name AS tenant_name,g.provider,g.model,g.feature,g.workflow_type,g.task_type,g.usage_stage,
        g.call_status,g.usage_source,g.simulated,g.calls,g.input_tokens,g.known_input_calls,g.output_tokens,
        g.known_output_calls,g.estimated_cost_usd,g.known_cost_calls
        FROM grouped g JOIN tenants t ON t.id=g.tenant_id) q`],
    ['timeseries-groups', `SELECT count(*) FROM (
      SELECT to_char(date_trunc('day',to_timestamp(a.created_at::double precision/1000) AT TIME ZONE 'UTC'),'YYYY-MM-DD') AS day,
        ${classifier} AS feature,count(*)
      FROM ai_calls a WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false
      GROUP BY 1,2 LIMIT 5000) q`],
    ['calls-sort-limit', `SELECT a.created_at,a.id FROM ai_calls a
      WHERE a.created_at >= $1 AND a.created_at < $2 AND a.simulated=false
      ORDER BY a.created_at DESC,a.id DESC LIMIT 100`]
  ];
  const profiles = [];
  for (const [label, query] of stages) profiles.push(await explain(pool,label,query,filters));
  profiles.push(await explain(pool,'rpc-summary',rpc,[account.principalId,'SUMMARY',from,to]));
  const capabilityClient = await pool.connect();
  try {
    await capabilityClient.query('SET ROLE platform_analytics_owner');
    profiles.push(await explain(capabilityClient,'summary-scalar-capability',stages[0][1],filters));
    profiles.push(await explain(capabilityClient,'summary-json-group-after-capability',stages.find(([label]) => label === 'summary-json-group-after')[1],filters));
    profiles.push(await explain(capabilityClient,'timeseries-capability',stages.find(([label]) => label === 'timeseries-groups')[1],filters));
  } finally {
    await capabilityClient.query('RESET ROLE');
    capabilityClient.release();
  }
  console.log(JSON.stringify({ datasetRows: 100000, tenantCount: 50, windowDays: 30, samplesPerMetric: SAMPLE_COUNT, metrics, queryProfiles: profiles }, null, 2));
});
