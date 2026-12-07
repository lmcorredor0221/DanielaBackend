import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { OpenAiProviderAdapter } from '@plataforma/ai-gateway';
import { withTenant } from '../../dist/db/tenant-context.js';
import { config } from '../../dist/config.js';
import { seedTenantAiConfig } from './tenant-ai-config.js';

const FIXTURE_API_KEY = 'local-pedagogical-review-fixture-key';
const FIXTURE_MODEL = 'gpt-4o-mini';

async function closeServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function restoreTenantConfig(pool, tenantId, previous) {
  await withTenant(pool, tenantId, async client => {
    if (!previous) {
      await client.query('DELETE FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]);
      return;
    }
    const columns = Object.keys(previous);
    const quote = value => `"${String(value).replaceAll('"', '""')}"`;
    const values = columns.map(column => previous[column]);
    const placeholders = columns.map((_column, index) => `$${index + 1}`);
    const updates = columns.filter(column => column !== 'tenant_id')
      .map(column => `${quote(column)}=EXCLUDED.${quote(column)}`).join(',');
    await client.query(
      `INSERT INTO tenant_ai_configs(${columns.map(quote).join(',')}) VALUES(${placeholders.join(',')})
       ON CONFLICT(tenant_id) DO UPDATE SET ${updates}`,
      values
    );
  }, { setRole: false });
}

/**
 * Runs one review through the existing OpenAI adapter, pointed exclusively at
 * a local HTTP fixture. This satisfies requireLiveProvider without Internet,
 * vendor credentials, or a simulated/mock provider classification.
 */
export async function withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime }, run) {
  assert(pool && tenantId && aiService && AiRuntime && typeof run === 'function', 'Faltan dependencias del fixture local de revisión.');
  const priorEnv = new Map(['APP_KEK', 'AI_MODE'].map(key => [key, process.env[key]]));
  const fixtureKek = config.APP_KEK;
  const priorMemoryConfig = aiService.inMemoryConfigs?.get(tenantId);
  const priorAdapter = aiService.createAdapter;
  const previousConfig = await withTenant(pool, tenantId, async client =>
    (await client.query('SELECT * FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId])).rows[0] || null
  );
  let localRequests = 0;
  const taskTypes = new Set();
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end();
      return;
    }
    localRequests += 1;
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      // Keep the request parse in the fixture to fail loudly on a broken
      // OpenAI-compatible adapter contract without retaining prompt content.
      let body;
      try { body = JSON.parse(raw); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_fixture_request' }));
        return;
      }
      const systemPrompt = body.messages?.find(message => message.role === 'system')?.content || '';
      const taskType = String(systemPrompt).includes('Redacta una apertura pedagógica cálida')
        ? 'pedagogical_welcome'
        : 'pedagogical_review';
      taskTypes.add(taskType);
      const output = taskType === 'pedagogical_welcome'
        ? { opening: 'Explora cada idea con calma y conecta el procedimiento con su significado.' }
        : { status: 'PASS', issues: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(output) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 32, completion_tokens: 14, total_tokens: 46 }
      }));
    });
  });

  try {
    process.env.APP_KEK = fixtureKek;
    process.env.AI_MODE = 'live';
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const localUrl = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
    aiService.createAdapter = () => new OpenAiProviderAdapter(FIXTURE_API_KEY, FIXTURE_MODEL, localUrl);
    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'openai', openaiApiKey: FIXTURE_API_KEY, openaiModel: FIXTURE_MODEL
    });
    aiService.inMemoryConfigs?.delete(tenantId);
    AiRuntime.clearCache();

    const result = await run({ localRequests, taskTypes });
    assert.ok(localRequests > 0, 'La revisión pedagógica debe haber consumido el proveedor local del fixture.');
    return result;
  } finally {
    aiService.createAdapter = priorAdapter;
    await restoreTenantConfig(pool, tenantId, previousConfig);
    if (priorMemoryConfig === undefined) aiService.inMemoryConfigs?.delete(tenantId);
    else aiService.inMemoryConfigs?.set(tenantId, priorMemoryConfig);
    AiRuntime.clearCache();
    for (const [key, value] of priorEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await closeServer(server);
  }
}
