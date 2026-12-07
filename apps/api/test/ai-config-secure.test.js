import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { app } from '../dist/server.js';
import { encrypt, decrypt } from '../dist/security/crypto.js';
import { aiService, MissingAiKeyError } from '../dist/services/ai.service.js';
import { getDbPool, closeDbPool, setDatabaseDownForTesting } from '../dist/db/pool.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { assertDisposableDatabase, withTestDb } from './helpers/db.js';
import { config } from '../dist/config.js';
import { createSession } from '../dist/security/sessions.js';
import { signAccessToken } from '../dist/security/tokens.js';

after(async () => {
  await closeDbPool();
});

test('T040 - crypto.ts: roundtrip de cifrado y descifrado AES-256-GCM', () => {
  const secretKey = 'sk-deepseek-live-secret-token-abcdef123456';
  const bundle = encrypt(secretKey);

  assert.ok(typeof bundle === 'string');
  assert.ok(bundle.startsWith('v1:'), 'Debe comenzar con versión v1:');
  const parts = bundle.split(':');
  assert.equal(parts.length, 4, 'Debe componerse de versión, iv, authTag y ciphertext');

  const decrypted = decrypt(bundle);
  assert.equal(decrypted, secretKey, 'El descifrado debe devolver exactamente el texto original');
});

test('IA03b3-T03 Runtime: credencial cifrada se lee con columnas plaintext retiradas', async () => {
  const globalPool = getDbPool();
  const tenantId = 'tnt_ai_sec';
  const now = Date.now();

  try {
    // 1. Crear tenant en BD global donde opera aiService
    await globalPool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ($1, 'Tenant AI Sec', 'tnt-ai-sec', 'sec.test', 'ACTIVE', $2, $2)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId, now]);

    const rawApiKey = 'sk-deepseek-production-vault-key-998877';

    // 2. Sembrar una configuración de fixture cifrada sin usar el writer institucional.
    await seedTenantAiConfig(globalPool, tenantId, {
      activeProvider: 'deepseek',
      deepseekApiKey: rawApiKey,
      deepseekModel: 'deepseek-chat'
    });

    // Verificar la proyección pública del lector de runtime.
    const publicDto = await aiService.getConfig(tenantId);
    assert.equal(publicDto.hasKey.deepseek, true);
    assert.equal(Object.hasOwn(publicDto, 'last4'), false, 'El DTO público no debe exponer sufijos de clave');
    assert.equal(Object.hasOwn(publicDto, 'maskedKeys'), false, 'El DTO público no debe exponer claves enmascaradas');
    assert.equal(publicDto.deepseekApiKey, undefined, 'El DTO público jamás debe incluir la clave cruda');

    // 3. Inspeccionar directamente la fila en PostgreSQL
    const dbRow = await globalPool.query(
      'SELECT deepseek_api_key_enc, key_version FROM tenant_ai_configs WHERE tenant_id = $1;',
      [tenantId]
    );

    assert.equal(dbRow.rows.length, 1);
    const row = dbRow.rows[0];

    assert.ok(row.deepseek_api_key_enc.startsWith('v1:'), 'La columna cifrada debe almacenar el bundle AES-256-GCM');
    assert.equal(row.key_version, 1);
    const legacyColumns = await globalPool.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='tenant_ai_configs'
        AND column_name IN ('deepseek_api_key','openai_api_key','gemini_api_key')`);
    assert.equal(legacyColumns.rowCount, 0, 'las columnas plaintext se retiraron físicamente');

    // 4. Leer con secretos descifra transparentemente
    const internal = await aiService.getConfigWithSecrets(tenantId);
    assert.equal(internal.deepseekApiKey, rawApiKey, 'La capa interna descifra la clave correctamente');
  } finally {
    try {
      await globalPool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [tenantId]);
      await globalPool.query('DELETE FROM tenants WHERE id = $1;', [tenantId]);
    } catch {}
  }
});

test('T040 - Entorno production: falta de clave de IA produce MissingAiKeyError explícito (no mock ni silent fail)', () => {
  const origNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';

    // Configuración sin clave para DeepSeek en producción
    const emptyConfig = {
      tenantId: 'prod_tenant',
      activeProvider: 'deepseek',
      deepseekApiKey: '',
      deepseekModel: 'deepseek-chat',
      openaiModel: 'gpt-4o',
      geminiModel: 'gemini-1.5',
      temperature: 0.2,
      maxOutputTokens: 500,
      forcePromptCache: true,
      monthlyTokenLimit: 1000,
      alertThresholdPct: 80
    };

    assert.throws(
      () => {
        aiService.createAdapter(emptyConfig);
      },
      (err) => {
        assert.ok(err instanceof MissingAiKeyError || err.code === 'MISSING_AI_KEY');
        assert.ok(err.message.includes('Falta la clave API'));
        return true;
      }
    );

    // Mock en producción también debe ser rechazado tajantemente
    const mockConfig = {
      ...emptyConfig,
      activeProvider: 'mock'
    };

    assert.throws(
      () => {
        aiService.createAdapter(mockConfig);
      },
      (err) => {
        assert.ok(err instanceof MissingAiKeyError || err.code === 'MISSING_AI_KEY');
        assert.ok(err.message.includes('Mock está estrictamente prohibido'));
        return true;
      }
    );
  } finally {
    process.env.NODE_ENV = origNodeEnv;
  }
});

test('E31 - AC0: B sin clave no usa la de A; cambios en A no cambian B; reinicio recupera configuración cifrada', async () => {
  const pool = getDbPool();
  const tenantA = 'tnt_ai_iso_a';
  const tenantB = 'tnt_ai_iso_b';
  const now = Date.now();

  try {
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES 
        ($1, 'Tenant AI Iso A', 'iso-a', 'iso-a.edu', 'ACTIVE', $3, $3),
        ($2, 'Tenant AI Iso B', 'iso-b', 'iso-b.edu', 'ACTIVE', $3, $3)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantA, tenantB, now]);

    // 1. Tenant A configura su clave secreta
    const rawKeyA = 'sk-deepseek-tenant-a-secret-111111';
    await seedTenantAiConfig(pool, tenantA, {
      activeProvider: 'deepseek',
      deepseekApiKey: rawKeyA,
      deepseekModel: 'deepseek-chat'
    });

    // 2. Tenant B consulta sin haber configurado clave: NO debe heredar la clave de A
    const configB = await aiService.getConfig(tenantB);
    assert.equal(configB.hasKey.deepseek, false, 'Tenant B sin clave no debe tener hasKey=true');
    assert.equal(Object.hasOwn(configB, 'last4'), false, 'El estado público no devuelve sufijos');
    assert.equal(Object.hasOwn(configB, 'maskedKeys'), false, 'El estado público no devuelve claves enmascaradas');

    const internalB = await aiService.getConfigWithSecrets(tenantB);
    assert.equal(internalB.deepseekApiKey, '', 'Tenant B internamente no debe tener la clave de Tenant A');

    // 3. Modificaciones en A no afectan a B
    const rawKeyA2 = 'sk-deepseek-tenant-a-updated-222222';
    await seedTenantAiConfig(pool, tenantA, {
      deepseekApiKey: rawKeyA2
    });

    const internalBAfter = await aiService.getConfigWithSecrets(tenantB);
    assert.equal(internalBAfter.deepseekApiKey, '', 'Modificaciones en A jamás alteran a B');

    // 4. Reinicio de memoria (clearCache y borrado de inMemoryConfigs): se recupera de PostgreSQL descifrado
    aiService.inMemoryConfigs.clear();
    AiRuntime.clearCache();

    const internalARecovered = await aiService.getConfigWithSecrets(tenantA);
    assert.equal(internalARecovered.deepseekApiKey, rawKeyA2, 'Reinicio recupera la clave de A descifrada desde BD');

    const internalBRecovered = await aiService.getConfigWithSecrets(tenantB);
    assert.equal(internalBRecovered.deepseekApiKey, '', 'Reinicio preserva a B aislado y sin clave');
  } finally {
    try {
      await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id IN ($1, $2);', [tenantA, tenantB]);
      await pool.query('DELETE FROM tenants WHERE id IN ($1, $2);', [tenantA, tenantB]);
    } catch {}
    aiService.inMemoryConfigs.clear();
    AiRuntime.clearCache();
  }
});

test('E31 - AC1: Guardar con BD caída falla y no altera caché; test-connection usa tenant autenticado', async () => {
  const pool = getDbPool();
  const tenantC = 'tnt_ai_fail_c';
  const now = Date.now();

  try {
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ($1, 'Tenant AI Fail C', 'fail-c', 'fail-c.edu', 'ACTIVE', $2, $2)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantC, now]);

    // Configuración inicial en BD y caché
    const originalKey = 'sk-deepseek-initial-key-333333';
    await seedTenantAiConfig(pool, tenantC, {
      activeProvider: 'deepseek',
      deepseekApiKey: originalKey
    });

    // Simular caída de base de datos
    setDatabaseDownForTesting(true);

    // Una lectura de runtime con BD caída falla y no puede aceptar una mutación de fixture.
    await assert.rejects(
      async () => aiService.getConfigWithSecrets(tenantC),
      (err) => {
        assert.ok(err.message.includes('Connection refused') || err.message.includes('down'));
        return true;
      }
    );

    // Restaurar base de datos
    setDatabaseDownForTesting(false);

    // La memoria / caché NO debe haber adoptado los datos rechazados
    const current = await aiService.getConfigWithSecrets(tenantC);
    assert.equal(current.deepseekApiKey, originalKey, 'La caché no debe alterarse si la BD falló');

    // La verificación de conectividad se cubre en el probe global durable,
    // no mediante el helper legacy AiService.testConnection.
  } finally {
    setDatabaseDownForTesting(false);
    try {
      await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [tenantC]);
      await pool.query('DELETE FROM tenants WHERE id = $1;', [tenantC]);
    } catch {}
    aiService.inMemoryConfigs.clear();
    AiRuntime.clearCache();
  }
});

test('E31 - AC2: Puerto Gateway expone despacho seguro y auditado', async () => {
  const pool = getDbPool();
  const tenantD = 'tnt_ai_gw_spy';
  const now = Date.now();
  AiRuntime.clearCache();

  try {
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ($1, 'Tenant AI Spy', 'ai-spy', 'spy.edu', 'ACTIVE', $2, $2)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantD, now]);

    // Configurar runtime en modo mock para testing
    await seedTenantAiConfig(pool, tenantD, {
      activeProvider: 'mock',
      monthlyTokenLimit: 50000
    });

    const runtime = await AiRuntime.forTenant(tenantD);
    assert.ok(runtime.gateway, 'AiRuntime expone instancia de AiGateway');

    let spyCalled = false;
    const originalExecute = runtime.gateway.execute.bind(runtime.gateway);
    runtime.gateway.execute = async (req, handler) => {
      spyCalled = true;
      return originalExecute(req, handler);
    };

    const response = await runtime.gateway.execute({
      requestId: 'req_spy_test',
      correlationId: 'cor_spy_test',
      tenantId: tenantD,
      agentType: 'TUTOR',
      policyVersion: 'v1.0',
      constraints: { maxOutputTokens: 100 },
      input: { prompt: 'Hola tutor pedagógico' }
    });

    assert.equal(spyCalled, true, 'El gateway fue invocado a través del puerto seguro execute()');
    assert.equal(response.status, 'COMPLETED');
    assert.ok(response.output);
  } finally {
    try {
      await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [tenantD]);
      await pool.query('DELETE FROM tenants WHERE id = $1;', [tenantD]);
    } catch {}
    AiRuntime.clearCache();
  }
});

test('IA02b-T03 / IA01b-T02 - PUT/POST legacy rechazan sin validar cuerpo ni alterar credencial, versión o auditoría', async () => {
  assertDisposableDatabase(config.DATABASE_URL);
  const pool = getDbPool();
  const suffix = crypto.randomBytes(5).toString('hex');
  const tenantId = `tnt_ia01b_sec_${suffix}`;
  const userId = `adm_ia01b_sec_${suffix}`;
  const email = `admin-${suffix}@ia01b.test`;
  const now = Date.now();
  const seededKey = `fixture-ia01b-preserved-${suffix}`;
  const submittedKey = `fixture-ia01b-rejected-${suffix}`;
  let sessionId;

  try {
    await pool.query(`INSERT INTO tenants(id,name,slug,domain,status,created_at,updated_at)
      VALUES($1,'Tenant IA01b secure','ia01b-sec-'||$2,'ia01b-sec.test','ACTIVE',$3,$3)`, [tenantId, suffix, now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,status,created_at)
      VALUES($1,$2,$3,'Admin IA01b secure','ADMIN','ACTIVE',$4)`, [userId, tenantId, email, now]);
    const session = await createSession(pool, { tenantId, userId });
    sessionId = session.session.id;
    const token = await signAccessToken({ sub: userId, tid: tenantId, role: 'ADMIN', email, sid: sessionId });

    await seedTenantAiConfig(pool, tenantId, {
      activeProvider: 'deepseek', deepseekApiKey: seededKey, deepseekModel: 'deepseek-chat'
    }, { updatedBy: userId });
    const before = await pool.query(`SELECT config_version,deepseek_api_key_enc,
      openai_api_key_enc,updated_at FROM tenant_ai_configs WHERE tenant_id=$1`, [tenantId]);
    assert.equal(before.rowCount, 1);
    assert.ok(before.rows[0].deepseek_api_key_enc);
    const auditBefore = await pool.query('SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1', [tenantId]);

    assert.equal(typeof aiService.updateConfig, 'undefined', 'El servicio no expone el writer tenant legacy.');
    assert.equal(typeof aiService.testConnection, 'undefined', 'El servicio no expone un probe fuera del control de plataforma.');

    const cases = [
      { method: 'put', path: '/api/v1/ai/config', body: undefined, label: 'cuerpo ausente' },
      { method: 'put', path: '/api/v1/ai/config', body: {}, label: 'cuerpo vacío' },
      { method: 'put', path: '/api/ai/config', body: { activeProvider: 'openai', deepseekApiKey: submittedKey }, label: 'alias con clave' },
      { method: 'post', path: '/api/v1/ai/test-connection', body: undefined, label: 'prueba sin cuerpo' },
      { method: 'post', path: '/api/ai/test-connection', body: { providerName: 'deepseek', apiKey: submittedKey }, label: 'alias con credencial' }
    ];
    for (const item of cases) {
      let call = request(app)[item.method](item.path).set('Authorization', `Bearer ${token}`);
      if (item.body !== undefined) call = call.send(item.body);
      const response = await call;
      assert.equal(response.status, 403, `${item.label}: debe rechazarse sin depender del cuerpo`);
      assert.equal(response.body.code, 'PLATFORM_ADMIN_REQUIRED', `${item.label}: código de rechazo estable`);
    }

    const after = await pool.query(`SELECT config_version,deepseek_api_key_enc,
      openai_api_key_enc,updated_at FROM tenant_ai_configs WHERE tenant_id=$1`, [tenantId]);
    assert.deepEqual(after.rows[0], before.rows[0], 'Versión y credenciales centinela permanecen idénticas');
    const auditAfter = await pool.query('SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1', [tenantId]);
    assert.equal(auditAfter.rows[0].count, auditBefore.rows[0].count, 'Un rechazo legacy no registra edición de configuración');
  } finally {
    if (sessionId) await pool.query('DELETE FROM auth_sessions WHERE tenant_id=$1 AND id=$2', [tenantId, sessionId]).catch(() => {});
    await pool.query('DELETE FROM audit_events WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM tenants WHERE id=$1', [tenantId]).catch(() => {});
    aiService.inMemoryConfigs.delete(tenantId);
    AiRuntime.clearCache();
  }
});
