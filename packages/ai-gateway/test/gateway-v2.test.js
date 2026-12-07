import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AiGateway,
  QuotaGuard,
  MemoryQuotaStore,
  QuotaExceededError,
  PriceCatalog,
  CircuitBreaker,
  CircuitBreakerOpenError
} from '../dist/index.js';

test('T061 - Gateway v2 Pipeline: execute, retries, timeout, truncado, medición real y fail-closed', async () => {
  const quotaStore = new MemoryQuotaStore();
  const quotaGuard = new QuotaGuard(quotaStore);
  const catalog = new PriceCatalog([{id:'fixture',provider:'test-prov',model:'test-model',inputCostPerM:1,outputCostPerM:2,cachedInputCostPerM:0.1,active:true,effectiveFrom:0}]);

  const tenantId = 'inst_gw_v2_test';
  quotaGuard.registerTenant({
    tenantId,
    monthlyTokenLimit: 10000,
    monthlyBudgetUsd: 10.0,
    alertThresholdPercentage: 80
  });

  // 1. Cuota excedida lanza QuotaExceededError SIN llamar al adaptador
  let adapterCalled = false;
  const noCallAdapter = {
    providerName: 'test-prov',
    defaultModel: 'test-model',
    async complete() {
      adapterCalled = true;
      return {
        text: 'OK',
        inputTokens: 10,
        outputTokens: 10,
        cachedTokens: 0,
        latencyMs: 10
      };
    }
  };

  const gatewayQuota = new AiGateway(quotaGuard, noCallAdapter, catalog);
  // Consumir toda la cuota
  await quotaGuard.recordUsageAsync({
    tenantId,
    inputTokens: 10000,
    outputTokens: 0,
    costUsd: 1.0
  });

  await assert.rejects(
    async () => {
      await gatewayQuota.execute({
        requestId: 'req_quota_overflow',
        correlationId: 'corr_1',
        tenantId,
        agentType: 'tutor',
        policyVersion: 'v1.0',
        input: { prompt: 'Hola' },
        constraints: { maxOutputTokens: 500, promptCacheEligible: false }
      });
    },
    (err) => {
      assert.ok(err instanceof QuotaExceededError);
      return true;
    }
  );
  assert.equal(adapterCalled, false, 'No debe invocar al proveedor si la cuota fue excedida');

  // Restablecer cuota para siguientes pruebas
  const tenantOk = 'inst_gw_v2_ok';
  quotaGuard.registerTenant({
    tenantId: tenantOk,
    monthlyTokenLimit: 50000,
    monthlyBudgetUsd: 50.0,
    alertThresholdPercentage: 80
  });

  // 2. Error 429: Reintentos con backoff y luego falla si persiste
  let rateLimitAttempts = 0;
  const rateLimitAdapter = {
    providerName: 'test-prov',
    defaultModel: 'test-model',
    async complete() {
      rateLimitAttempts++;
      const err = new Error('Rate limit exceeded');
      err.code = 'RATE_LIMIT';
      err.status = 429;
      throw err;
    }
  };

  const gatewayRetry = new AiGateway(quotaGuard, rateLimitAdapter, catalog);
  await assert.rejects(
    async () => {
      await gatewayRetry.execute({
        requestId: 'req_429',
        correlationId: 'corr_2',
        tenantId: tenantOk,
        agentType: 'tutor',
        policyVersion: 'v1.0',
        input: { prompt: 'Pregunta con 429' },
        constraints: { maxOutputTokens: 100, promptCacheEligible: false }
      });
    },
    (err) => {
      assert.equal(err.code, 'RATE_LIMIT');
      return true;
    }
  );
  assert.equal(rateLimitAttempts, 3, 'Debe haber realizado exactamente 3 intentos (1 inicial + 2 reintentos)');

  // 2b. El límite por petición restringe los intentos físicos y registra uso desconocido.
  let oneShotAttempts=0;let failedCallRecord;
  const oneShotAdapter={providerName:'test-prov',defaultModel:'test-model',async complete(){oneShotAttempts++;const err=new Error('timeout');err.code='TIMEOUT';throw err;}};
  const oneShotGateway=new AiGateway(quotaGuard,oneShotAdapter,catalog,{recordCall:async call=>{failedCallRecord=call;}});
  const usageBeforeOneShot=(await quotaGuard.getUsage(tenantOk))?.totalTokens||0;
  await assert.rejects(()=>oneShotGateway.execute({requestId:'req_math_one_shot',correlationId:'corr_math_one_shot',tenantId:tenantOk,
    agentType:'EvaluatorAgent',taskType:'normalize_math_notation',policyVersion:'test',input:{prompt:'solo notación'},
    usageContext:{stage:'math_notation_normalization'},constraints:{maxOutputTokens:80,maxAttempts:1}}));
  assert.equal(oneShotAttempts,1);
  assert.equal(failedCallRecord.callStatus,'FAILED_UNKNOWN');
  assert.equal(failedCallRecord.attemptCount,1);
  assert.equal(failedCallRecord.usageSource,'UNKNOWN');
  assert.equal(failedCallRecord.inputTokens,null);
  assert.equal(failedCallRecord.estimatedCostUsd,null);
  const usageAfterOneShot=await quotaGuard.getUsage(tenantOk);
  assert.equal(usageAfterOneShot.totalTokens-usageBeforeOneShot,80+Math.ceil('solo notación'.length/2),'El uso desconocido conserva el techo de cuota reservado.');

  // 3. Timeout lanza error
  const timeoutAdapter = {
    providerName: 'test-prov',
    defaultModel: 'test-model',
    async complete() {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      err.code = 'TIMEOUT';
      throw err;
    }
  };

  const gatewayTimeout = new AiGateway(quotaGuard, timeoutAdapter, catalog);
  await assert.rejects(
    async () => {
      await gatewayTimeout.execute({
        requestId: 'req_timeout',
        correlationId: 'corr_3',
        tenantId: tenantOk,
        agentType: 'evaluator',
        policyVersion: 'v1.0',
        input: { prompt: 'Evaluación pesada' },
        constraints: { maxOutputTokens: 200, promptCacheEligible: false }
      });
    },
    (err) => {
      assert.ok(err.name === 'TimeoutError' || err.code === 'TIMEOUT');
      return true;
    }
  );

  // 4. Truncado de respuesta (finish_reason=length) es considerado error
  const lengthTruncatedAdapter = {
    providerName: 'test-prov',
    defaultModel: 'test-model',
    async complete() {
      return {
        text: 'Texto incompleto por corte...',
        inputTokens: 50,
        outputTokens: 100,
        cachedTokens: 0,
        latencyMs: 80,
        finishReason: 'length'
      };
    }
  };

  const gatewayTruncated = new AiGateway(quotaGuard, lengthTruncatedAdapter, catalog);
  await assert.rejects(
    async () => {
      await gatewayTruncated.execute({
        requestId: 'req_truncado',
        correlationId: 'corr_4',
        tenantId: tenantOk,
        agentType: 'tutor',
        policyVersion: 'v1.0',
        input: { prompt: 'Genera texto extenso' },
        constraints: { maxOutputTokens: 100, promptCacheEligible: false }
      });
    },
    (err) => {
      assert.ok(err.message.includes('finish_reason=length'));
      return true;
    }
  );

  // 5. Medición REAL: el uso registrado coincide con el devuelto por el adaptador
  const recordedSinkCalls = [];
  const testSink = {
    async recordCall(call) {
      recordedSinkCalls.push(call);
    }
  };

  const exactUsageAdapter = {
    providerName: 'deepseek',
    defaultModel: 'deepseek-chat',
    async complete() {
      return {
        text: 'Respuesta completa y verídica.',
        inputTokens: 1234,
        outputTokens: 456,
        cachedTokens: 789,
        latencyMs: 345,
        finishReason: 'stop'
      };
    }
  };

  const gatewayRealData = new AiGateway(quotaGuard, exactUsageAdapter, catalog, testSink);
  const realRes = await gatewayRealData.execute({
    requestId: 'req_exact_metrics',
    correlationId: 'corr_5',
    tenantId: tenantOk,
    agentType: 'authoring',
    policyVersion: 'v1.0',
    input: { prompt: 'Crear rúbrica de física' },
    constraints: { maxOutputTokens: 500, promptCacheEligible: true }
  });

  assert.equal(realRes.status, 'COMPLETED');
  assert.equal(realRes.usage.inputTokens, 1234, 'Tokens de entrada deben coincidir exactamente');
  assert.equal(realRes.usage.outputTokens, 456, 'Tokens de salida deben coincidir exactamente');
  assert.equal(realRes.usage.cachedTokens, 789, 'Tokens cacheados deben coincidir exactamente');
  assert.equal(realRes.usage.latencyMs, 345, 'Latencia debe coincidir exactamente');

  // Validar registro en AiCallSink
  assert.equal(recordedSinkCalls.length, 1);
  const sinkRecord = recordedSinkCalls[0];
  assert.equal(sinkRecord.inputTokens, 1234);
  assert.equal(sinkRecord.outputTokens, 456);
  assert.equal(sinkRecord.cachedTokens, 789);
  assert.equal(sinkRecord.latencyMs, 345);
  assert.ok(sinkRecord.estimatedCostUsd > 0);

  // 6. Circuit breaker se abre tras fallos repetidos
  const cb = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 5000 });
  const cbKey = 'inst_gw_v2_ok:failing-provider';
  cb.recordFailure(cbKey);
  cb.recordFailure(cbKey);

  assert.throws(
    () => {
      cb.beforeCall(cbKey);
    },
    (err) => {
      assert.ok(err instanceof CircuitBreakerOpenError);
      return true;
    },
    'Circuit breaker debe bloquear tras alcanzar el umbral de fallos'
  );
});

test('TT11 L2 - uso FIXTURE requiere marca explícita, NODE_ENV=test no cambia proveedor reportado', async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorCallUsageSource = process.env.AI_CALL_USAGE_SOURCE;
  process.env.NODE_ENV = 'test';
  delete process.env.AI_CALL_USAGE_SOURCE;
  try {
    const store = new MemoryQuotaStore();
    const guard = new QuotaGuard(store);
    const tenantId = 'tt11_usage_source_test';
    guard.registerTenant({ tenantId, monthlyTokenLimit: 10000, monthlyBudgetUsd: 10, alertThresholdPercentage: 80 });
    const sinkCalls = [];
    const sink = { async recordCall(call) { sinkCalls.push(call); } };
    const responseAdapter = (simulated) => ({
      providerName: 'openai',
      defaultModel: 'gpt-4o-mini',
      async complete() {
        return { text: '{"reply":"ok"}', inputTokens: 10, outputTokens: 2, cachedTokens: 0, latencyMs: 1, simulated };
      }
    });
    const request = (requestId) => ({
      requestId, correlationId: `corr_${requestId}`, tenantId, agentType: 'authoring', policyVersion: '1.0',
      input: { prompt: 'Fixture source attribution test' }, constraints: { maxOutputTokens: 100 }
    });

    const reported = await new AiGateway(guard, responseAdapter(false), new PriceCatalog(), sink).execute(request('req_reported'));
    assert.equal(reported.modelMetadata.usageSource, 'PROVIDER_REPORTED');
    assert.equal(sinkCalls[0].usageSource, 'PROVIDER_REPORTED');

    const fixture = await new AiGateway(guard, responseAdapter(true), new PriceCatalog(), sink).execute(request('req_fixture'));
    assert.equal(fixture.modelMetadata.usageSource, 'FIXTURE');
    assert.equal(sinkCalls[1].usageSource, 'FIXTURE');

    process.env.AI_CALL_USAGE_SOURCE = 'FIXTURE';
    const explicitlyFixture = await new AiGateway(guard, responseAdapter(false), new PriceCatalog(), sink).execute(request('req_explicit_fixture'));
    assert.equal(explicitlyFixture.modelMetadata.usageSource, 'FIXTURE');
    assert.equal(sinkCalls[2].usageSource, 'FIXTURE');
  } finally {
    if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = priorNodeEnv;
    if (priorCallUsageSource === undefined) delete process.env.AI_CALL_USAGE_SOURCE;
    else process.env.AI_CALL_USAGE_SOURCE = priorCallUsageSource;
  }
});

test('DeepSeek authoring reasoning mode reaches the provider adapter', async () => {
  const store = new MemoryQuotaStore();
  const guard = new QuotaGuard(store);
  const tenantId = 'deepseek_reasoning_route_test';
  guard.registerTenant({ tenantId, monthlyTokenLimit: 50000, monthlyBudgetUsd: 10, alertThresholdPercentage: 80 });
  let received;
  const adapter = {
    providerName: 'deepseek', defaultModel: 'deepseek-flash',
    async complete(params) {
      received = params;
      return { text: '{"ok":true}', inputTokens: 10, outputTokens: 3, cachedTokens: 0, latencyMs: 1 };
    }
  };
  const gateway = new AiGateway(guard, adapter, new PriceCatalog([{id:'fixture_flash',provider:'deepseek',model:'deepseek-flash',inputCostPerM:1,outputCostPerM:2,cachedInputCostPerM:0.1,active:true,effectiveFrom:0}]));
  await gateway.execute({
    requestId: 'reasoning_none', correlationId: 'reasoning_none', tenantId, agentType: 'AuthoringAgent',
    taskType: 'authoring_rubric', policyVersion: 'test', contextReferences: [], input: { prompt: 'json' },
    constraints: { language: 'es', maxOutputTokens: 10000, reasoningEffort: 'none' }
  });
  assert.equal(received.reasoningEffort, 'none');
});

test('P12-05a captura la respuesta antes del asiento de cuota y permite reconciliarla sin redispatch',async()=>{
  const store=new MemoryQuotaStore(),guard=new QuotaGuard(store),tenantId='p12_05a_receipt_test';
  guard.registerTenant({tenantId,monthlyTokenLimit:50000,monthlyBudgetUsd:20,alertThresholdPercentage:80,tokensPerMinute:50000});
  let providerCalls=0;const callRows=new Map();
  const adapter={providerName:'test-prov',defaultModel:'test-model',async complete(){providerCalls++;return {text:'{"answer":"durable"}',inputTokens:12,outputTokens:4,cachedTokens:0,latencyMs:2};}};
  const sink={async recordCall(row){callRows.set(row.id,row);}};
  const gateway=new AiGateway(guard,adapter,new PriceCatalog([{id:'p12-receipt-fixture',provider:'test-prov',model:'test-model',inputCostPerM:1,outputCostPerM:2,cachedInputCostPerM:0.1,active:true,effectiveFrom:0}]),sink);
  const request={requestId:'p12_05a_response_1',correlationId:'p12_05a_corr_1',tenantId,userId:'teacher',agentType:'AuthoringAgent',taskType:'authoring_question_item',
    usageContext:{workflowId:'operation',workflowType:'AUTHORING_GENERATION',stage:'QUESTION_ITEM'},policyVersion:'test',input:{systemPrompt:'system',prompt:'single question'},
    constraints:{maxOutputTokens:100,maxAttempts:1}};
  let capture,aiCallSawCapture=false;
  const originalSink=sink.recordCall.bind(sink);sink.recordCall=async row=>{aiCallSawCapture=Boolean(capture);await originalSink(row)};
  const response=await gateway.dispatch(request,undefined,async value=>{capture=value;});
  assert.equal(capture.response.output.reply,'{"answer":"durable"}');
  assert.equal(aiCallSawCapture,true,'el recibo se persistiría antes del asiento de ai_calls y la cuota');
  const usagePeriod=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Bogota',year:'numeric',month:'2-digit'}).format(new Date());
  const usageAfterDispatch=await store.getUsage(tenantId,usagePeriod);
  const totalAfterDispatch=usageAfterDispatch.totalTokens;
  await gateway.reconcileCapturedResponse(request,capture);
  await gateway.reconcileCapturedResponse(request,capture);
  const usageAfterReplay=await store.getUsage(tenantId,usagePeriod);
  assert.equal(usageAfterReplay.totalTokens,totalAfterDispatch,'la reserva de cuota solo se concilia una vez');
  assert.equal(callRows.size,1,'ai_calls conserva un solo asiento idempotente');
  assert.equal(providerCalls,1,'recuperar un recibo no vuelve a llamar al proveedor');
  assert.equal(response.status,'COMPLETED');
});
