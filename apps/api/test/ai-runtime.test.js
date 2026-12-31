import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { AiGateway } from '@plataforma/ai-gateway';
import { AiRuntime, applyAiWorkflowDefaults } from '../dist/services/ai-runtime.js';
import { aiService, MissingAiKeyError } from '../dist/services/ai.service.js';
import { getDbPool, closeDbPool, setDatabaseDownForTesting } from '../dist/db/pool.js';
import { config } from '../dist/config.js';
import { PgPlatformTenantSettingsRepository } from '../dist/infrastructure/pg/platform-tenant-settings.repo.js';

test('AUTHORING_GENERATION limita a un intento por solicitud sin cambiar otros workflows ni overrides',()=>{
  const authoring={tenantId:'inst_policy',usageContext:{workflowType:'AUTHORING_GENERATION'},constraints:{maxOutputTokens:10000},input:{prompt:'contenido'}};
  const effective=applyAiWorkflowDefaults(authoring);
  assert.equal(effective.constraints.maxAttempts,1);
  assert.equal(effective.constraints.maxOutputTokens,10000);
  assert.equal(authoring.constraints.maxAttempts,undefined,'La normalización no muta el request original.');
  assert.equal(applyAiWorkflowDefaults({...authoring,constraints:{...authoring.constraints,maxAttempts:2}}).constraints.maxAttempts,2,
    'Respeta un límite explícito del caller.');
  const tutor={...authoring,usageContext:{workflowType:'TUTOR_TURN'}};
  assert.equal(applyAiWorkflowDefaults(tutor).constraints.maxAttempts,undefined,'Los otros workflows conservan el default global del gateway.');
});

test('IA04-T02 / IA02b-T02 / T060 - AiRuntime: revisión durable, aislamiento multi-tenant y limpieza de caché', async t => {
  assert.equal(typeof aiService.updateConfig, 'undefined', 'La lectura no depende del writer retirado.');
  assert.equal(typeof aiService.testConnection, 'undefined', 'El probe sólo está disponible en el servicio global de plataforma.');
  const pool = getDbPool();
  const now = Date.now();

  const tenantA = 'inst_runtime_tenant_a';
  const tenantB = 'inst_runtime_tenant_b';
  const platformActor = `ap09_runtime_${Date.now()}_${Math.random().toString(16).slice(2)}`;

  // Limpiar caché antes de empezar
  AiRuntime.clearCache();

  try {
    // 1. Sembrar ambos inquilinos en BD
    await pool.query(
      `INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
       VALUES 
         ($1, 'Universidad Alpha', 'uni-alpha', 'alpha.edu', 'ACTIVE', $3, $3),
         ($2, 'Universidad Beta', 'uni-beta', 'beta.edu', 'ACTIVE', $3, $3)
       ON CONFLICT (id) DO NOTHING;`,
      [tenantA, tenantB, now]
    );

    // 2. Configurar Tenant A con Mock Provider
    await seedTenantAiConfig(pool, tenantA, {
      activeProvider: 'mock',
      temperature: 0.1,
      maxOutputTokens: 500
    });

    // 3. Configurar Tenant B con OpenAI (clave sintética de prueba) y modelo gpt-4o-mini
    await seedTenantAiConfig(pool, tenantB, {
      activeProvider: 'openai',
      openaiApiKey: 'sk-test-fake-key-for-tenant-b-1234567890',
      openaiModel: 'gpt-4o-mini',
      temperature: 0.7,
      maxOutputTokens: 1200
    });

    await pool.query(`INSERT INTO platform_control.principals(id,username,display_name,role,status,created_at,updated_at)
      VALUES($1,$1,'AP09 runtime fixture','platform_admin','ACTIVE',$2,$2)`, [platformActor, now]);

    // 4. Instanciar runtimes en paralelo
    const [runtimeA, runtimeB] = await Promise.all([
      AiRuntime.forTenant(tenantA),
      AiRuntime.forTenant(tenantB)
    ]);

    // 5. Verificar aislamiento estricto: cada uno debe tener su propio proveedor y configuración
    assert.equal(runtimeA.tenantId, tenantA);
    assert.equal(runtimeB.tenantId, tenantB);

    assert.equal(runtimeA.provider.providerName, 'mock-provider');
    assert.equal(runtimeB.provider.providerName, 'openai');
    assert.equal(runtimeB.provider.defaultModel, 'gpt-4o-mini');

    assert.equal(runtimeA.config.temperature, 0.1);
    assert.equal(runtimeB.config.temperature, 0.7);

    // Observe the exact request before the gateway reserves quota. Never contact a live provider.
    const capture = t.mock.method(AiGateway.prototype, 'dispatch', async request => ({
      status: 'COMPLETED', output: request.constraints
    }));
    const tutor = (tenantId, workflowType) => ({
      tenantId, agentType: 'TutorAgent', usageContext: { workflowType },
      constraints: { language: 'es', maxAttempts: 1, requireLiveProvider: true }
    });
    const preview = tutor(tenantA, 'TUTOR_PREVIEW');
    const student = tutor(tenantB, 'SUBJECT_TUTOR');
    student.constraints.maxOutputTokens = 1000;
    const [a, b] = await Promise.all([AiRuntime.dispatch(preview), AiRuntime.dispatch(student)]);
    assert.deepEqual(a.output, { ...preview.constraints, maxOutputTokens: 500 });
    assert.deepEqual(b.output, { ...student.constraints, maxOutputTokens: 1200 });
    assert.equal(preview.constraints.maxOutputTokens, undefined);
    assert.equal(student.constraints.maxOutputTokens, 1000);

    // 6. Verificar que son instancias de AiGateway y ProviderAdapter totalmente independientes
    assert.notEqual(runtimeA.gateway, runtimeB.gateway, 'Los gateways deben ser instancias distintas');
    assert.notEqual(runtimeA.provider, runtimeB.provider, 'Los providers deben ser instancias distintas');

    // 7. Reutilización por caché: consultar nuevamente retorna la misma instancia mientras no expire
    const runtimeACached = await AiRuntime.forTenant(tenantA);
    assert.equal(runtimeACached, runtimeA, 'AiRuntime debe reutilizar la instancia en caché');
    const runtimeARefreshed = await AiRuntime.forTenant(tenantA, true);
    assert.notEqual(runtimeARefreshed, runtimeA, 'un refresco forzado construye un snapshot nuevo');
    assert.equal(runtimeARefreshed.version, runtimeA.version,
      'refrescar sin un cambio durable no altera la identidad de versión del proveedor');

    // 8. Cambiar la configuración de Tenant A NO debe afectar a Tenant B
    await seedTenantAiConfig(pool, tenantA, {
      activeProvider: 'deepseek',
      deepseekApiKey: 'sk-fake-deepseek-key-for-tenant-a-0987654321',
      deepseekModel: 'deepseek-chat',
      temperature: 0.3
    });

    // Tenant A debe reflejar el cambio (la caché fue invalidada automáticamente)
    const runtimeANew = await AiRuntime.forTenant(tenantA);
    assert.notEqual(runtimeANew, runtimeA, 'La instancia de runtime de Tenant A debe ser renovada tras cambio');
    assert.equal(runtimeANew.provider.providerName, 'deepseek');
    assert.equal(runtimeANew.config.temperature, 0.3);
    assert.ok(runtimeANew.version > runtimeA.version, 'la escritura institucional también actualiza el snapshot monotónico');
    assert.equal(runtimeANew.configRevision, runtimeA.configRevision + 1);

    // Tenant B DEBE PERMANECER INTACTO (sigue siendo openai gpt-4o-mini, temp 0.7)
    const runtimeBAfter = await AiRuntime.forTenant(tenantB);
    assert.equal(runtimeBAfter.provider.providerName, 'openai');
    assert.equal(runtimeBAfter.provider.defaultModel, 'gpt-4o-mini');
    assert.equal(runtimeBAfter.config.temperature, 0.7);

    // A separate platform-control process changes A. The warm API cache must
    // compare the durable revision before the next dispatch and adopt it.
    const platformRepo = new PgPlatformTenantSettingsRepository(pool, 'platform_control');
    const remoteUpdate = await platformRepo.updateAiConfig({ actorId: platformActor, tenantId: tenantA,
      expectedVersion: runtimeANew.configRevision, configId: `ap09_runtime_${Date.now()}`,
      patch: { temperature: 0.45, max_output_tokens: 10000 }, now: Date.now() + 10 });
    assert.equal(remoteUpdate.version, runtimeANew.configRevision + 1);
    const runtimeAAfterPlatformChange = await AiRuntime.forTenant(tenantA);
    assert.notEqual(runtimeAAfterPlatformChange, runtimeANew, 'un cambio remoto debe reemplazar el runtime cacheado');
    assert.equal(runtimeAAfterPlatformChange.config.temperature, 0.45);
    const reinforcement = tutor(tenantA, 'REMEDIATION_TUTOR');
    reinforcement.constraints.reasoningEffort = 'none';
    assert.deepEqual((await AiRuntime.dispatch(reinforcement)).output, { ...reinforcement.constraints, maxOutputTokens: 10000 });
    assert.equal((await AiRuntime.dispatch(preview)).output.maxOutputTokens, 10000);
    assert.equal((await AiRuntime.dispatch(student)).output.maxOutputTokens, 1200);
    const evaluation = { ...student, agentType: 'EvaluatorAgent' };
    assert.equal((await AiRuntime.dispatch(evaluation)).output.maxOutputTokens, 1000);
    capture.mock.restore();
    assert.equal(runtimeAAfterPlatformChange.configRevision, remoteUpdate.version);
    assert.ok(runtimeAAfterPlatformChange.version > runtimeANew.version, 'la revisión de snapshot histórica cambia de manera estricta');
    assert.equal(runtimeANew.config.temperature, 0.3, 'el snapshot runtime ya capturado permanece inmutable');
    assert.equal((await AiRuntime.forTenant(tenantB)), runtimeBAfter, 'el cambio remoto A no invalida B');

    setDatabaseDownForTesting(true);
    await assert.rejects(AiRuntime.forTenant(tenantA), /Connection refused/, 'una caché caliente no debe ocultar caída de PostgreSQL');
    setDatabaseDownForTesting(false);
    assert.equal((await AiRuntime.forTenant(tenantA)).configRevision, remoteUpdate.version);

    // An isolated Node process (worker/API restart equivalent) loads the new
    // durable version through the same runtime entry point, with no provider call.
    const workerState = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { AiRuntime } from './apps/api/dist/services/ai-runtime.js';
      import { closeDbPool } from './apps/api/dist/db/pool.js';
      const runtime = await AiRuntime.forTenant(process.env.AP09_RUNTIME_TENANT);
      console.log(JSON.stringify({ configRevision: runtime.configRevision, version: runtime.version, temperature: runtime.config.temperature }));
      await closeDbPool();
    `], { encoding: 'utf8', env: { ...process.env, AP09_RUNTIME_TENANT: tenantA } });
    const workerConfig = JSON.parse(workerState.trim());
    assert.equal(workerConfig.configRevision, remoteUpdate.version);
    assert.equal(workerConfig.temperature, 0.45);

    // La limpieza global de la clave debe ser visible aunque el runtime de A ya estuviera caliente.
    const clearKey = await platformRepo.updateAiConfig({ actorId: platformActor, tenantId: tenantA,
      expectedVersion: remoteUpdate.version, configId: `ap09_runtime_clear_${Date.now()}`,
      patch: { deepseek_api_key_enc: null }, now: Date.now() + 20 });
    assert.equal(clearKey.version, remoteUpdate.version + 1);
    const runtimeAAfterKeyClear = await AiRuntime.forTenant(tenantA);
    assert.notEqual(runtimeAAfterKeyClear, runtimeAAfterPlatformChange, 'la revisión durable invalida la instancia caliente');
    assert.equal(runtimeAAfterKeyClear.config.deepseekApiKey, '', 'la caché no puede resucitar una clave ya eliminada');
    assert.equal(runtimeAAfterKeyClear.configRevision, clearKey.version);
    assert.equal((await AiRuntime.forTenant(tenantB)), runtimeBAfter, 'limpiar la clave de A no cambia ni invalida B');

    // 9. Ejecutar llamadas a dispatch/complete concurrentes
    const mockRequest = {
      requestId: `req_runtime_${tenantA}_${Date.now()}`,
      tenantId: tenantA,
      agentType: 'TutorAgent',
      usageContext: { workflowType: 'WORKSHOP_SUPPORT' },
      policyVersion: 'v1.0',
      input: { prompt: 'Hola tutor de prueba' },
      constraints: { maxOutputTokens: 50, promptCacheEligible: false }
    };

    // Usar el runtime con mock para probar dispatch sin llamadas externas
    await seedTenantAiConfig(pool, tenantA, { activeProvider: 'mock', maxOutputTokens: 10000 });
    const response = await AiRuntime.dispatch(mockRequest);
    assert.ok(response, 'AiRuntime.dispatch debe resolver exitosamente');
    assert.ok(response.output, 'Debe devolver un output procesado');
    assert.equal(response.modelMetadata.effectiveMaxOutputTokens, 10000);

  } finally {
    // Limpieza
    AiRuntime.clearCache();
    setDatabaseDownForTesting(false);
    await pool.query('DELETE FROM platform_control.audit_events WHERE actor_id=$1', [platformActor]);
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id IN ($1, $2);', [tenantA, tenantB]);
    await pool.query('DELETE FROM platform_control.principals WHERE id=$1', [platformActor]);
    await pool.query('DELETE FROM tenants WHERE id IN ($1, $2);', [tenantA, tenantB]);
    await closeDbPool();
  }
});
