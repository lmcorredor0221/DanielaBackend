import assert from 'node:assert';
import {
  PiiRedactor,
  QuotaGuard,
  QuotaExceededError,
  AiGateway,
  DeepSeekProviderAdapter
} from './dist/index.js';

console.log('[ai-gateway:test] Verificando Slice 8: Operación y AI Gateway...');

// 1. PiiRedactor Tests (Ley 1581 / Circular 002 SIC)
const rawInput = 'Hola, soy Laura Gómez con TI 1023456789 y mi correo es laura.gomez@est.andina.edu o al cel 3105551234';
const redaction = PiiRedactor.redact(rawInput, { studentName: 'Laura Gómez' });

assert.strictEqual(redaction.hasRedactions, true);
assert.ok(!redaction.redactedText.includes('Laura Gómez'));
assert.ok(!redaction.redactedText.includes('1023456789'));
assert.ok(!redaction.redactedText.includes('laura.gomez@est.andina.edu'));
assert.ok(!redaction.redactedText.includes('3105551234'));
assert.ok(redaction.redactedText.includes('[EST_ALIAS_1]'));
assert.ok(redaction.redactedText.includes('[EMAIL_PROTEGIDO_'));

// Restauración
const restored = PiiRedactor.restore(redaction.redactedText, redaction.replacements);
assert.strictEqual(restored, rawInput);

// 2. QuotaGuard Tests
const quotaGuard = new QuotaGuard();
quotaGuard.registerTenant({
  tenantId: 'inst1',
  monthlyTokenLimit: 10000,
  monthlyBudgetUsd: 20,
  alertThresholdPercentage: 80
});

// Consumo inicial permitido
const check1 = quotaGuard.checkQuota('inst1', 500);
assert.strictEqual(check1.allowed, true);
assert.strictEqual(check1.warning, undefined);

// Consumo que supera el 80%
quotaGuard.recordUsage('inst1', 8500, 0.05);
const check2 = quotaGuard.checkQuota('inst1', 500);
assert.strictEqual(check2.allowed, true);
assert.ok(check2.warning?.includes('85.0%'));

// Consumo que excede el límite mensual
assert.throws(() => {
  quotaGuard.checkQuota('inst1', 2000); // 8500 + 2000 = 10500 > 10000
}, QuotaExceededError);

// 3. AiGateway Dispatch
const gateway = new AiGateway(new QuotaGuard());
const response = await gateway.dispatch({
  requestId: 'req_1',
  correlationId: 'corr_1',
  tenantId: 'inst_test',
  agentType: 'TutorAgent',
  taskType: 'tutor_turn',
  policyVersion: 'v1.0',
  contextReferences: ['sec1'],
  input: {
    prompt: 'Mi correo es estudiante@andina.edu y tengo una duda sobre fracciones'
  },
  constraints: {
    language: 'es',
    maxOutputTokens: 200,
    promptCacheEligible: true
  }
});

assert.strictEqual(response.status, 'COMPLETED');
assert.strictEqual(response.agentType, 'TutorAgent');
assert.ok(response.observations.some(o => o.includes('Seudonimización Ley 1581')));
assert.ok(response.usage.inputTokens > 0);
assert.ok(response.usage.cachedTokens > 0);

// 4. DeepSeek Provider Adapter & Prompt Caching Tests
console.log('[ai-gateway:test] Verificando DeepSeekProviderAdapter y forzado de Prompt Cache...');
const deepseek = new DeepSeekProviderAdapter();
const staticPrefix = `
=== [BLOQUE 1: PREFIJO ESTÁTICO CACHEABLE POR SECCIÓN — TutorPromptSpec] ===
ROL PEDAGÓGICO: Eres TutorAgent, un tutor socrático adaptativo institucional. Idioma de respuesta: español.
PROHIBICIÓN ESTRICTA: Tienes prohibido revelar la respuesta final resuelta o calificar numéricamente.
TALLER: Fracciones y Operaciones Básicas
OBJETIVO DE APRENDIZAJE: Operar fracciones con común denominador y justificar el método con argumentos matemáticos.
RÚBRICA ANALÍTICA:
1. Planteamiento: Relaciona numeradores y denominadores con rigor.
2. Autonomía: Resuelve sin solicitar pistas directas.
3. Justificación: Explica el algoritmo con claridad conceptual.
`;

const dsRes = await deepseek.complete({
  systemPrompt: staticPrefix,
  userPrompt: '¿Cómo sumo 1/2 y 1/3?',
  maxTokens: 150,
  cacheKey: 'sec_mat101_fracciones'
});

assert.strictEqual(deepseek.providerName, 'deepseek');
assert.ok(dsRes.text.includes('DeepSeek'));
assert.ok(dsRes.cachedTokens > 0, 'Debe registrar tokens cacheados del prefijo estático');
assert.ok(dsRes.inputTokens > dsRes.cachedTokens, 'Los tokens totales deben incluir tanto prefijo como consulta');
assert.ok(dsRes.latencyMs <= 150, 'Un hit en caché debe reflejar menor latencia');

// Despacho a través de AiGateway con DeepSeek como motor
const dsGateway = new AiGateway(new QuotaGuard(), deepseek);
const dsGateRes = await dsGateway.dispatch({
  requestId: 'req_ds_1',
  correlationId: 'corr_ds_1',
  tenantId: 'inst_andina',
  agentType: 'TutorAgent',
  taskType: 'tutor_turn',
  policyVersion: '1.0',
  contextReferences: ['sec1'],
  input: {
    prompt: `${staticPrefix}\nAlumno: Tengo dudas con el común denominador`
  },
  constraints: {
    language: 'es',
    maxOutputTokens: 200,
    promptCacheEligible: true
  }
});

assert.strictEqual(dsGateRes.status, 'COMPLETED');
assert.strictEqual(dsGateRes.modelMetadata.provider, 'deepseek');

console.log('[ai-gateway:test] Todas las validaciones de Slice 8 (incluyendo DeepSeek y Prompt Caching) pasaron al 100%.');
