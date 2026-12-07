import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { PriceCatalog, AiGateway, MockProviderAdapter, QuotaGuard, PgQuotaStore } from '@plataforma/ai-gateway';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { PgAiCallRepository } from '../dist/infrastructure/pg/ai-calls.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { aiService } from '../dist/services/ai.service.js';
import { app } from '../dist/server.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { createSession } from '../dist/security/sessions.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User } from '@plataforma/domain';

test('IA04-T03 / T063 - Ledger, replay de reserva y conciliación de IA', async () => {
  let metricsServer;
  const pool = getDbPool();
  const now = Date.now();
  const testTenant = `inst_ledger_${now}`;
  const callId = requestId => `aic_${crypto.createHash('sha256').update(requestId).digest('hex').slice(0,60)}`;

  // Sembrar tenant y su configuración de IA de prueba
  await pool.query(
    `INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
     VALUES ($1, 'Institución Ledger Test', 'inst-ledger', 'ledger.edu', 'ACTIVE', $2, $2)
     ON CONFLICT (id) DO NOTHING;`,
    [testTenant, now]
  );

  await seedTenantAiConfig(pool, testTenant, {
    activeProvider: 'mock',
    monthlyTokenLimit: 10000000,
    monthlyBudgetUsd: 100,
    alertThresholdPct: 80
  });

  const aiCallRepo = new PgAiCallRepository(pool);

  try {
    // =========================================================================
    // 1. Verificación del PriceCatalog y cálculo diferenciado por proveedor
    // =========================================================================
    const catalog = new PriceCatalog();

    const usage = {
      inputTokens: 100000,   // 100k tokens
      outputTokens: 20000,   // 20k tokens
      cachedTokens: 50000    // 50k cached, 50k fresh
    };

    const costDeepSeek = catalog.costUsd('deepseek', 'deepseek-chat', usage);
    const costOpenAi = catalog.costUsd('openai', 'gpt-4o-mini', usage);
    const costGemini = catalog.costUsd('gemini', 'gemini-1.5-flash', usage);
    const costMock = catalog.costUsd('mock', 'mock-model', usage);

    // Verificaciones de orden y diferenciación de costos
    assert.ok(costDeepSeek > 0, 'DeepSeek debe tener costo mayor a cero');
    assert.ok(costOpenAi > 0, 'OpenAI debe tener costo mayor a cero');
    assert.ok(costGemini > 0, 'Gemini debe tener costo mayor a cero');
    assert.equal(costMock, 0, 'Mock provider debe tener costo cero');

    assert.notEqual(costDeepSeek, costOpenAi, 'Costos deben diferir entre DeepSeek y OpenAI');
    assert.notEqual(costDeepSeek, costGemini, 'Costos deben diferir entre DeepSeek y Gemini');
    assert.notEqual(costOpenAi, costGemini, 'Costos deben diferir entre OpenAI y Gemini');

    // DeepSeek esperado: (50k fresh * 0.14 + 50k cached * 0.014 + 20k out * 0.28) / 1M
    // = (0.007 + 0.0007 + 0.0056) = 0.0133 USD
    assert.equal(costDeepSeek, 0.0133);

    // =========================================================================
    // 2. Ejecución con Mock Adapter -> simulated = true en ai_calls
    // =========================================================================
    const quotaGuard = new QuotaGuard(new PgQuotaStore(pool));
    const mockAdapter = new MockProviderAdapter();
    const gatewayMock = new AiGateway(quotaGuard, mockAdapter, catalog, aiCallRepo);

    const reqMock = {
      requestId: `req_mock_${now}`,
      correlationId: `corr_mock_${now}`,
      tenantId: testTenant,
      agentType: 'tutor',
      taskType: 'socratic_guidance',
      usageContext: { workflowType: 'SUBJECT_TUTOR', workflowId: `ses_${now}`, stage: 'RESPONSE' },
      policyVersion: 'v1.0',
      input: { prompt: '¿Cuál es la fórmula del agua?' },
      constraints: { maxOutputTokens: 100, promptCacheEligible: false }
    };

    const resMock = await gatewayMock.dispatch(reqMock);
    assert.equal(resMock.status, 'COMPLETED');
    assert.equal(resMock.usage.estimatedCostUsd, 0);

    // Verificar en BD que se guardó en ai_calls con simulated = true
    const recentMockCalls = await pool.query(
      'SELECT * FROM ai_calls WHERE tenant_id = $1 AND id = $2;',
      [testTenant, callId(reqMock.requestId)]
    );
    assert.equal(recentMockCalls.rows.length, 1);
    const rowMock = recentMockCalls.rows[0];
    assert.equal(rowMock.simulated, true, 'Mock adapter debe registrar simulated=true');
    assert.equal(Number(rowMock.estimated_cost_usd), 0);
    assert.equal(rowMock.provider, 'mock-provider');

    // =========================================================================
    // 3. Ejecución con Adaptador Real/Sintético -> simulated = false en ai_calls
    // =========================================================================
    const realLikeAdapter = {
      providerName: 'deepseek',
      defaultModel: 'deepseek-chat',
      async complete() {
        return {
          text: 'El agua es H2O.',
          inputTokens: 1000,
          outputTokens: 100,
          cachedTokens: 400,
          latencyMs: 150
        };
      }
    };

    const gatewayReal = new AiGateway(quotaGuard, realLikeAdapter, catalog, aiCallRepo);

    const reqReal = {
      requestId: `req_real_${now}`,
      correlationId: `corr_real_${now}`,
      tenantId: testTenant,
      agentType: 'evaluator',
      taskType: 'normalize_evidence',
      usageContext: { workflowType: 'WORKSHOP_EVALUATION', workflowId: `eval_${now}`, stage: 'SEMANTIC_EVALUATION', interactionId: `ws_test_${now}` },
      policyVersion: 'v2.0',
      input: { prompt: 'Evaluar respuesta de química' },
      constraints: { maxOutputTokens: 200, promptCacheEligible: true }
    };

    const resReal = await gatewayReal.dispatch(reqReal);
    assert.equal(resReal.status, 'COMPLETED');
    assert.ok(resReal.usage.estimatedCostUsd > 0, 'Adaptador DeepSeek debe reportar costo > 0');

    // Verificar en BD que se guardó en ai_calls con simulated = false y costo real
    const recentRealCalls = await pool.query(
      'SELECT * FROM ai_calls WHERE tenant_id = $1 AND id = $2;',
      [testTenant, callId(reqReal.requestId)]
    );
    assert.equal(recentRealCalls.rows.length, 1);
    const rowReal = recentRealCalls.rows[0];
    assert.equal(rowReal.simulated, false, 'Adaptador real no-mock debe registrar simulated=false');
    assert.ok(Number(rowReal.estimated_cost_usd) > 0, 'Debe registrar costo real');
    assert.equal(rowReal.provider, 'deepseek');
    assert.equal(rowReal.model, 'deepseek-chat');
    assert.equal(rowReal.interaction_id, `ws_test_${now}`, 'attribution keeps the accepted interaction in the AI ledger');
    assert.equal(rowReal.license_period_id, null, 'calls without a confirmed license period remain unassigned');

    // =========================================================================
    // 4. AiRuntime dinámico con repositorio y catálogo persistido
    // =========================================================================
    AiRuntime.clearCache();
    await seedTenantAiConfig(pool, testTenant, {
      activeProvider: 'mock',
      temperature: 0.2
    });

    const runtime = await AiRuntime.forTenant(testTenant);
    assert.ok(runtime.gateway.getPriceCatalog(), 'Runtime debe exponer PriceCatalog');

    const reqRuntime = {
      requestId: `req_runtime_${now}`,
      correlationId: `corr_runtime_${now}`,
      tenantId: testTenant,
      agentType: 'authoring',
      policyVersion: 'v1.0',
      input: { prompt: 'Diseña una actividad sobre enlaces químicos' },
      constraints: { maxOutputTokens: 150, promptCacheEligible: false }
    };

    const resRuntime = await runtime.gateway.dispatch(reqRuntime);
    assert.equal(resRuntime.status, 'COMPLETED');

    // Fallo incierto y reintento exitoso se registran una vez por solicitud lógica.
    const failedId = `req_failed_${now}`;
    const failingGateway = new AiGateway(quotaGuard, {
      providerName: 'deepseek', defaultModel: 'deepseek-chat',
      async complete() { const error = new Error('timeout de fixture'); error.code = 'TIMEOUT'; throw error; }
    }, catalog, aiCallRepo);
    await assert.rejects(() => failingGateway.dispatch({ requestId: failedId, correlationId: `corr_${failedId}`, tenantId: testTenant,
      agentType: 'EvaluatorAgent', taskType: 'normalize_evidence',
      usageContext: { workflowType: 'TUTOR_TURN', workflowId: `ses_${now}`, stage: 'SEMANTIC_EVALUATION' },
      policyVersion: 'fixture', input: { prompt: 'sin proveedor externo' }, constraints: { maxOutputTokens: 32, maxAttempts: 1 } }));

    let retryAttempts = 0;
    const retryGateway = new AiGateway(quotaGuard, {
      providerName: 'deepseek', defaultModel: 'deepseek-chat',
      async complete() {
        retryAttempts++;
        if (retryAttempts === 1) { const error = new Error('429 de fixture'); error.code = 'RATE_LIMIT'; error.status = 429; throw error; }
        return { text: 'respuesta fixture', inputTokens: 25, outputTokens: 6, cachedTokens: 8, latencyMs: 2 };
      }
    }, catalog, aiCallRepo);
    const retryId = `req_retry_${now}`;
    await retryGateway.dispatch({ requestId: retryId, correlationId: `corr_${retryId}`, tenantId: testTenant,
      agentType: 'AuthoringAgent', taskType: 'item_assessment',
      usageContext: { workflowType: 'AUTHORING_GENERATION', workflowId: `draft_${now}`, stage: 'QUESTION_ITEM' },
      policyVersion: 'fixture', input: { prompt: 'retry fixture' }, constraints: { maxOutputTokens: 32, maxAttempts: 2 } });
    assert.equal(retryAttempts, 2);

    // Reconciliar dos veces la misma operación lógica conserva una sola reserva y un único consumo.
    const replayReservationId = `ledger-replay-${now}`;
    const replayQuota = { tenantId: testTenant, userId: null, reservationId: replayReservationId,
      estimatedTokens: 500, estimatedCostUsd: 0.05, purpose: 'OTHER', now: now + 120000 };
    const readPurposeUsage = async () => (await pool.query(`SELECT
      COALESCE(SUM(total_tokens),0)::text AS tokens,COALESCE(SUM(total_cost_usd),0)::text AS cost
      FROM ai_quota_purpose_usage WHERE tenant_id=$1 AND purpose='OTHER' AND dimension='TENANT_MONTH' AND subject_key=$1`, [testTenant])).rows[0];
    const purposeBeforeReplay = await readPurposeUsage();
    await quotaGuard.checkQuotaAsync(replayQuota);
    const reconciledQuota = { ...replayQuota, inputTokens: 13, outputTokens: 7, cachedTokens: 0, costUsd: 0.012, now: now + 120001 };
    await quotaGuard.recordUsageAsync(reconciledQuota);
    const purposeAfterFirstCommit = await readPurposeUsage();
    await quotaGuard.recordUsageAsync({ ...reconciledQuota, now: now + 120002 });
    const purposeAfterReplay = await readPurposeUsage();
    assert.equal(Number(purposeAfterFirstCommit.tokens) - Number(purposeBeforeReplay.tokens), 20,
      'la reserva estimada se reconcilia al uso real una sola vez');
    assert.equal(purposeAfterReplay.tokens, purposeAfterFirstCommit.tokens, 'repetir el commit no duplica tokens');
    assert.equal(purposeAfterReplay.cost, purposeAfterFirstCommit.cost, 'repetir el commit no duplica el costo');
    const committedReservation = await pool.query(`SELECT status FROM ai_quota_reservations
      WHERE tenant_id=$1 AND reservation_id=$2`, [testTenant, replayReservationId]);
    assert.deepEqual(committedReservation.rows.map(row => row.status), ['COMMITTED']);

    // La cancelación repetida libera la reserva huérfana una vez; un fallo incierto queda marcado UNKNOWN.
    const cancelReservationId = `ledger-cancel-${now}`;
    const cancelQuota = { ...replayQuota, reservationId: cancelReservationId, estimatedTokens: 100, estimatedCostUsd: 0.01, now: now + 120010 };
    await quotaGuard.checkQuotaAsync(cancelQuota);
    const purposeBeforeCancel = await readPurposeUsage();
    await quotaGuard.releaseReservationAsync(cancelQuota);
    const purposeAfterFirstCancel = await readPurposeUsage();
    await quotaGuard.releaseReservationAsync(cancelQuota);
    const purposeAfterCancel = await readPurposeUsage();
    assert.equal(Number(purposeBeforeCancel.tokens) - Number(purposeAfterCancel.tokens), 100,
      'la cancelación revierte la reserva exactamente una vez');
    assert.equal(purposeAfterCancel.tokens, purposeAfterFirstCancel.tokens, 'repetir la cancelación no duplica el ajuste');
    const releasedReservation = await pool.query(`SELECT status FROM ai_quota_reservations
      WHERE tenant_id=$1 AND reservation_id=$2`, [testTenant, cancelReservationId]);
    assert.deepEqual(releasedReservation.rows.map(row => row.status), ['RELEASED']);
    const failedReservation = await pool.query(`SELECT status FROM ai_quota_reservations
      WHERE tenant_id=$1 AND reservation_id=$2`, [testTenant, failedId]);
    assert.deepEqual(failedReservation.rows.map(row => row.status), ['UNKNOWN']);

    const recorded = await aiCallRepo.listRecentCalls(testTenant, 10);
    assert.equal(recorded.length, 5, 'Cada solicitud lógica, incluido el retry, debe generar exactamente una fila.');
    assert.ok(recorded.some((c) => c.id === callId(reqRuntime.requestId)));

    // Recorrido de integración: gateway → ai_calls → repositorio → API analítica.
    metricsServer = http.createServer(app);
    await new Promise(resolve => metricsServer.listen(0, '127.0.0.1', resolve));
    const metricsUserId = `usr_ledger_${now}`;
    const metricsEmail = `ledger_${now}@example.invalid`;
    await new PgUserRepository(pool).save(new User(metricsUserId, testTenant, metricsEmail, 'Administrador de ledger', 'admin', 'local', 'ACTIVE', now));
    const metricsSession = await createSession(pool, { tenantId: testTenant, userId: metricsUserId, authMethod: 'LOCAL', authPolicyVersion: 1 });
    const metricsToken = await signAccessToken({ sub: metricsUserId, tid: testTenant, role: 'admin', email: metricsEmail, sid: metricsSession.session.id });
    const metricsResponse = await fetch(`http://127.0.0.1:${metricsServer.address().port}/api/v1/analytics/ai-metrics?limit=10`, {
      headers: { Authorization: `Bearer ${metricsToken}` }
    });
    assert.equal(metricsResponse.status, 200, await metricsResponse.clone().text());
    const metrics = await metricsResponse.json();
    const byRequest = new Map(metrics.calls.map(call => [call.requestId, call]));
    assert.equal(metrics.calls.length, 5, 'Cada dispatch debe aparecer una sola vez en la lectura del ledger.');
    assert.equal(byRequest.get(reqMock.requestId).usageDimensions.feature, 'TUTORING');
    assert.equal(byRequest.get(reqMock.requestId).simulated, true, 'La clasificación no debe borrar el indicador simulado.');
    assert.equal(byRequest.get(reqReal.requestId).usageDimensions.feature, 'EVALUATION');
    assert.equal(byRequest.get(reqRuntime.requestId).usageDimensions.feature, 'UNCLASSIFIED', 'La falta de workflow debe permanecer visible.');
    assert.equal(byRequest.get(reqRuntime.requestId).usageDimensions.classification, 'UNCLASSIFIED');
    const failed = byRequest.get(failedId);
    assert.equal(failed.callStatus, 'FAILED_UNKNOWN');
    assert.equal(failed.inputTokens, null);
    assert.equal(failed.estimatedCostUsd, null);
    assert.equal(failed.usageDimensions.feature, 'EVALUATION');
    assert.equal(failed.workflowType, 'TUTOR_TURN', 'La dimensión de analítica no debe cambiar el bucket de cuota del gateway.');
    const retried = byRequest.get(retryId);
    assert.equal(retried.attemptCount, 2);
    assert.equal(retried.usageSource, 'ESTIMATED');
    assert.ok(retried.inputTokens > 25, 'El ledger conserva el consumo estimado del intento previo junto con el uso reportado.');
    assert.equal(retried.cachedTokens, 8, 'cachedTokens conserva su semántica de subconjunto de entrada.');

  } finally {
    if (metricsServer) await new Promise(resolve => metricsServer.close(resolve));
    // Limpieza
    AiRuntime.clearCache();
    await pool.query('DELETE FROM ai_calls WHERE tenant_id = $1;', [testTenant]);
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [testTenant]);
    await pool.query('DELETE FROM tenants WHERE id = $1;', [testTenant]);
    await closeDbPool();
  }
});
