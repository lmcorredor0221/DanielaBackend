import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QuotaGuard,
  MemoryQuotaStore,
  QuotaExceededError,
  getPeriodYm,
  AiGateway,
  PriceCatalog,
  UnknownModelPriceError,
  quotaPurposeForWorkflow
} from '../dist/index.js';

test('T064 - QuotaGuard & MemoryQuotaStore: fail-closed, presupuesto USD y reinicio mensual en Bogota', async () => {
  const store = new MemoryQuotaStore();
  const guard = new QuotaGuard(store);

  // 1. Tenant desconocido sin registro => FAIL-CLOSED (bloqueado)
  await assert.rejects(
    async () => {
      await guard.checkQuotaAsync({
        tenantId: 'tenant_desconocido_fail_closed',
        estimatedTokens: 100
      });
    },
    (err) => {
      assert.ok(err instanceof QuotaExceededError);
      assert.ok(err.message.includes('fail-closed'));
      return true;
    },
    'Tenant sin registro debe ser bloqueado inmediatamente (fail-closed)'
  );

  // 2. Registrar tenant con cuota de 10,000 tokens y presupuesto de $5.00 USD
  const tenantId = 'inst_prueba_cuotas';
  guard.registerTenant({
    tenantId,
    monthlyTokenLimit: 10000,
    monthlyBudgetUsd: 5.0,
    alertThresholdPercentage: 80,
    dailyTokensPerUser: 10000,
    tokensPerMinute: 20000
  });

  // 3. Consumo permitido por debajo del límite
  const res1 = await guard.checkQuotaAsync({
    tenantId,
    userId: 'usr_docente_1',
    estimatedTokens: 1000,
    estimatedCostUsd: 0.50
  });
  assert.equal(res1.allowed, true);
  assert.equal(res1.warning, undefined);

  // 4. Consumo que cruza el umbral del 80% genera warning de alerta
  const res2 = await guard.checkQuotaAsync({
    tenantId,
    userId: 'usr_docente_1',
    estimatedTokens: 7500, // 1000 + 7500 = 8500 / 10000 = 85%
    estimatedCostUsd: 3.75
  });
  assert.equal(res2.allowed, true);
  assert.ok(res2.warning, 'Debe emitir warning de cuota al superar 80%');
  assert.ok(res2.warning.includes('85.0%'));

  // 5. Superar el presupuesto mensual en USD lanza QuotaExceededError
  await assert.rejects(
    async () => {
      await guard.checkQuotaAsync({
        tenantId,
        userId: 'usr_docente_2',
        estimatedTokens: 500,
        estimatedCostUsd: 1.00 // Total USD sería 0.50 + 3.75 + 1.00 = 5.25 > 5.00
      });
    },
    (err) => {
      assert.ok(err instanceof QuotaExceededError);
      assert.ok(err.message.includes('Presupuesto mensual de IA excedido'));
      return true;
    }
  );

  // 6. Superar el límite mensual de tokens lanza QuotaExceededError
  await assert.rejects(
    async () => {
      await guard.checkQuotaAsync({
        tenantId,
        userId: 'usr_docente_3',
        estimatedTokens: 2000 // 8500 + 2000 = 10500 > 10000
      });
    },
    (err) => {
      assert.ok(err instanceof QuotaExceededError);
      assert.ok(err.message.includes('Límite mensual de tokens de IA excedido'));
      return true;
    }
  );

  // 7. Cambio de mes (zona America/Bogota) reinicia el contador
  // Simular fecha en el siguiente mes (ej: 40 días en el futuro)
  const nextMonthMs = Date.now() + 40 * 24 * 60 * 60 * 1000;
  const nextMonthYm = getPeriodYm(nextMonthMs);

  const resNextMonth = await guard.checkQuotaAsync({
    tenantId,
    userId: 'usr_docente_1',
    estimatedTokens: 1000,
    estimatedCostUsd: 0.50,
    now: nextMonthMs
  });
  assert.equal(resNextMonth.allowed, true);
  assert.equal(resNextMonth.currentUsage.totalTokens, 1000);
  assert.equal(resNextMonth.currentUsage.totalCostUsd, 0.50);
});

test('F0-C memory quota: reservas idempotentes concilian cuotas diarias y por minuto', async () => {
  const store=new MemoryQuotaStore(),guard=new QuotaGuard(store),tenantId='inst_windows_test';
  guard.registerTenant({tenantId,monthlyTokenLimit:5000,monthlyBudgetUsd:5,alertThresholdPercentage:80,dailyTokensPerUser:1000,tokensPerMinute:1200});
  await guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'op_one',estimatedTokens:800,estimatedCostUsd:.2});
  await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'op_one',estimatedTokens:800,estimatedCostUsd:.2}),QuotaExceededError);
  await guard.recordUsageAsync({tenantId,userId:'usr_student',reservationId:'op_one',estimatedTokens:800,estimatedCostUsd:.2,inputTokens:100,outputTokens:50,costUsd:.05});
  const usage=await guard.getUsage(tenantId);
  assert.equal(usage?.totalTokens,150);
  assert.equal(usage?.totalCostUsd,.05);
  await guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'op_two',estimatedTokens:800,estimatedCostUsd:.2});
  await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'op_three',estimatedTokens:51,estimatedCostUsd:.02}),/Límite diario/);
  await guard.releaseReservationAsync({tenantId,userId:'usr_student',reservationId:'op_two',estimatedTokens:800,estimatedCostUsd:.2});
  await guard.releaseReservationAsync({tenantId,userId:'usr_student',reservationId:'op_two',estimatedTokens:800,estimatedCostUsd:.2});
  await guard.checkQuotaAsync({tenantId,userId:'usr_other',reservationId:'op_four',estimatedTokens:1000,estimatedCostUsd:.2});
  await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_other',reservationId:'op_five',estimatedTokens:201,estimatedCostUsd:.02}),/Límite de generación por minuto/);
});

test('F0-C purpose buckets: el tutor abierto no consume la bolsa de evaluación', async()=>{
  assert.equal(quotaPurposeForWorkflow('TUTOR_TURN'),'TUTOR_OPEN');
  assert.equal(quotaPurposeForWorkflow('WORKSHOP_EVALUATION'),'WORKSHOP_EVALUATION');
  assert.equal(quotaPurposeForWorkflow('AUTHORING_GENERATION'),'AUTHORING');
  assert.equal(quotaPurposeForWorkflow('AUTHORING_PREVIEW'),'TEACHER_TESTING');
  const store=new MemoryQuotaStore(),guard=new QuotaGuard(store),tenantId='inst_purpose_buckets_test';
  guard.registerTenant({tenantId,monthlyTokenLimit:10000,monthlyBudgetUsd:10,alertThresholdPercentage:80,dailyTokensPerUser:5000,tokensPerMinute:5000,
    purposeLimits:{
      TUTOR_OPEN:{monthlyTokenLimit:1000,monthlyBudgetUsd:1,dailyTokensPerUser:500},
      WORKSHOP_EVALUATION:{monthlyTokenLimit:2000,monthlyBudgetUsd:2,dailyTokensPerUser:1000},
      AUTHORING:{monthlyTokenLimit:1000,monthlyBudgetUsd:1,dailyTokensPerUser:500},
      TEACHER_TESTING:{monthlyTokenLimit:500,monthlyBudgetUsd:.5,dailyTokensPerUser:250},
      OTHER:{monthlyTokenLimit:500,monthlyBudgetUsd:.5,dailyTokensPerUser:250}
    }});
  await guard.checkQuotaAsync({tenantId,userId:'student_1',reservationId:'tutor-1',estimatedTokens:400,estimatedCostUsd:.04,purpose:'TUTOR_OPEN'});
  await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'student_1',reservationId:'tutor-2',estimatedTokens:101,estimatedCostUsd:.02,purpose:'TUTOR_OPEN'}),/límite diario de tutor abierto/i);
  const evaluation=await guard.checkQuotaAsync({tenantId,userId:'student_1',reservationId:'evaluation-1',estimatedTokens:800,estimatedCostUsd:.08,purpose:'WORKSHOP_EVALUATION'});
  assert.equal(evaluation.allowed,true,'la tutoría no debe consumir el cupo diario/mensual de evaluación');
  await guard.recordUsageAsync({tenantId,userId:'student_1',reservationId:'tutor-1',estimatedTokens:400,estimatedCostUsd:.04,inputTokens:250,outputTokens:50,costUsd:.03});
  await guard.releaseReservationAsync({tenantId,userId:'student_1',reservationId:'evaluation-1',estimatedTokens:800,estimatedCostUsd:.08});
  await guard.checkQuotaAsync({tenantId,userId:'student_1',reservationId:'evaluation-2',estimatedTokens:1000,estimatedCostUsd:.1,purpose:'WORKSHOP_EVALUATION'});
  await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'student_1',reservationId:'evaluation-3',estimatedTokens:1001,estimatedCostUsd:.1,purpose:'WORKSHOP_EVALUATION'}),/límite mensual de evaluación de talleres/i);
});

test('F0-C gateway: price desconocido bloquea antes del proveedor; los reintentos reservan su exposición',async()=>{
  const store=new MemoryQuotaStore(),guard=new QuotaGuard(store),tenantId='inst_gateway_retries';
  guard.registerTenant({tenantId,monthlyTokenLimit:10000,monthlyBudgetUsd:5,alertThresholdPercentage:80,dailyTokensPerUser:10000,tokensPerMinute:10000});
  const catalog=new PriceCatalog([{id:'test_flash',provider:'deepseek',model:'deepseek-flash',inputCostPerM:.3,outputCostPerM:1.2,cachedInputCostPerM:.006,active:true,effectiveFrom:1}]);
  let calls=0;
  const adapter={providerName:'deepseek',defaultModel:'deepseek-flash',async complete(){calls++;if(calls===1)throw Object.assign(new Error('temporary upstream'),{code:'SERVER'});return{text:'ok',inputTokens:120,outputTokens:40,cachedTokens:0,latencyMs:5}}};
  const gateway=new AiGateway(guard,adapter,catalog);
  const req={requestId:'retry_once',correlationId:'retry_once',tenantId,userId:'usr_student',agentType:'TutorAgent',taskType:'tutor_turn',policyVersion:'test',input:{prompt:'respuesta corta',systemPrompt:'sistema'},constraints:{language:'es',maxOutputTokens:100,maxAttempts:2}};
  const response=await gateway.execute(req);
  const estimatedRetryInput=Math.ceil((req.input.prompt.length+req.input.systemPrompt.length)/2);
  assert.equal(calls,2);
  assert.equal(response.usage.inputTokens,120+estimatedRetryInput);
  assert.equal(response.modelMetadata.usageSource,'ESTIMATED');
  const usage=await guard.getUsage(tenantId);
  assert.equal(usage?.totalTokens,response.usage.inputTokens+response.usage.outputTokens);
  assert.ok(usage?.totalCostUsd>0);
  await assert.rejects(()=>gateway.execute(req),QuotaExceededError);
  assert.equal(calls,2,'Repetir requestId no debe volver a llamar al proveedor');

  let unknownCalls=0;
  const unknownGateway=new AiGateway(guard,{providerName:'deepseek',defaultModel:'unpriced-model',async complete(){unknownCalls++;return{text:'x',inputTokens:1,outputTokens:1,cachedTokens:0,latencyMs:1}}},catalog);
  await assert.rejects(()=>unknownGateway.execute({...req,requestId:'unpriced',constraints:{...req.constraints,maxAttempts:1}}),UnknownModelPriceError);
  assert.equal(unknownCalls,0,'Sin tarifa exacta debe fallar antes del proveedor');
});

test('CB-03b-Q: una sola etapa de autoría cabe bajo 50k TPM; tres intentos siguen reservando su exposición',async()=>{
  const store=new MemoryQuotaStore(),guard=new QuotaGuard(store),tenantId='inst_authoring_minute_budget';
  guard.registerTenant({tenantId,monthlyTokenLimit:100000,monthlyBudgetUsd:100,alertThresholdPercentage:80,dailyTokensPerUser:100000,tokensPerMinute:50000,
    purposeLimits:{AUTHORING:{monthlyTokenLimit:100000,monthlyBudgetUsd:100,dailyTokensPerUser:100000}}});
  let calls=0;
  const adapter={providerName:'deepseek',defaultModel:'deepseek-flash',async complete(){calls++;return{text:'ok',inputTokens:20,outputTokens:10,cachedTokens:0,latencyMs:2}}};
  const catalog=new PriceCatalog([{id:'authoring_flash_test',provider:'deepseek',model:'deepseek-flash',inputCostPerM:.3,outputCostPerM:1.2,cachedInputCostPerM:.006,active:true,effectiveFrom:1}]);
  const gateway=new AiGateway(guard,adapter,catalog);
  const base={correlationId:'cb03b_minute',tenantId,userId:'teacher_cb03b',agentType:'AuthoringAgent',taskType:'authoring_design',policyVersion:'test',
    usageContext:{workflowId:'cb03b_minute',workflowType:'AUTHORING_GENERATION',stage:'DESIGN'},
    input:{systemPrompt:'s'.repeat(1000),prompt:'p'.repeat(14000)},constraints:{language:'es',maxOutputTokens:10000}};
  const result=await gateway.execute({...base,requestId:'cb03b_minute_one',constraints:{...base.constraints,maxAttempts:1}});
  assert.equal(result.status,'COMPLETED');
  assert.equal(calls,1,'Una etapa con intento explícito debe alcanzar al proveedor una sola vez.');
  const estimateOnce=Math.ceil((base.input.systemPrompt.length+base.input.prompt.length)/2)+base.constraints.maxOutputTokens;
  assert.ok(estimateOnce<50000,'La reserva de una sola ejecución debe caber bajo el tope tenant/minuto de 50k.');
  await assert.rejects(()=>gateway.execute({...base,requestId:'cb03b_minute_default'}),/Límite de generación por minuto/,
    'Sin override el default de tres intentos conserva la reserva completa y no se admite bajo este mismo tope.');
  assert.equal(calls,1,'La solicitud denegada por reserva no llega al proveedor.');
});

test('E32 - MemoryQuotaStore: reconciliación sin doble conteo y liberación de reservas', async () => {
  const store = new MemoryQuotaStore();
  const guard = new QuotaGuard(store);
  const tenantId = 'inst_reconcile_test';

  guard.registerTenant({
    tenantId,
    monthlyTokenLimit: 10000,
    monthlyBudgetUsd: 10.0,
    alertThresholdPercentage: 80
  });

  // 1. Reservar 1,000 tokens
  await guard.checkQuotaAsync({
    tenantId,
    estimatedTokens: 1000,
    estimatedCostUsd: 0.20
  });

  let usage = await guard.getUsage(tenantId);
  assert.equal(usage?.totalTokens, 1000);
  assert.equal(usage?.totalCostUsd, 0.20);
  assert.equal(usage?.totalCalls, 1);

  // 2. Simular fallo y liberar reserva: debe volver a 0
  await guard.releaseReservationAsync({
    tenantId,
    estimatedTokens: 1000,
    estimatedCostUsd: 0.20
  });

  usage = await guard.getUsage(tenantId);
  assert.equal(usage?.totalTokens, 0, 'Liberar reserva huérfana debe decrementar tokens a 0');
  assert.equal(usage?.totalCostUsd, 0, 'Liberar reserva huérfana debe decrementar costo a 0');
  assert.equal(usage?.totalCalls, 0, 'Liberar reserva huérfana debe decrementar llamadas a 0');

  // 3. Reservar 2,000 tokens estimados y luego confirmar uso real de 300 entrada + 150 salida ($0.05)
  await guard.checkQuotaAsync({
    tenantId,
    estimatedTokens: 2000,
    estimatedCostUsd: 0.40
  });

  await guard.recordUsageAsync({
    tenantId,
    estimatedTokens: 2000,
    estimatedCostUsd: 0.40,
    inputTokens: 300,
    outputTokens: 150,
    costUsd: 0.05
  });

  usage = await guard.getUsage(tenantId);
  // Total real debe ser 300 + 150 = 450 tokens (NO 2000 + 450 = 2450)
  assert.equal(usage?.totalTokens, 450, 'Reconciliación debe ajustar al consumo real sin doble conteo');
  assert.equal(usage?.totalCostUsd, 0.05, 'Costo real debe coincidir con la reconciliación');
  assert.equal(usage?.totalCalls, 1, 'Total de llamadas debe ser exactamente 1');
});
