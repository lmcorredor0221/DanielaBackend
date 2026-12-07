import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import assert from 'node:assert';
import http from 'node:http';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SUPPRESS_LISTEN = 'true';
const fixtureAiKey = crypto.randomBytes(32).toString('hex');
process.env.TENANT_AI_KEYRING_JSON = JSON.stringify({ 'fixture-runtime-k1': fixtureAiKey });
process.env.TENANT_AI_ACTIVE_KEY_ID = 'fixture-runtime-k1';
process.env.TENANT_AI_WRITE_FORMAT = 'v1';

const { app } = await import('../dist/server.js');
const { aiService } = await import('../dist/services/ai.service.js');
const { config } = await import('../dist/config.js');
const { createTenantAiCredentialCodec } = await import('../dist/security/tenant-ai-credential-codec.js');
const { AiRuntime } = await import('../dist/services/ai-runtime.js');
const { signAccessToken } = await import('../dist/security/tokens.js');
const { createSession } = await import('../dist/security/sessions.js');
const { getDbPool, closeDbPool } = await import('../dist/db/pool.js');
const { PgUserRepository } = await import('../dist/infrastructure/pg/index.js');
const { User } = await import('@plataforma/domain');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const testTenantId = `tnt_ai_secrets_${crypto.randomBytes(6).toString('hex')}`;
const adminId = `u_admin_${crypto.randomBytes(6).toString('hex')}`;
const teacherId = `u_teacher_${crypto.randomBytes(6).toString('hex')}`;
const pool = getDbPool();

// Asegurar existencia del tenant de prueba
await pool.query(
  `INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
   VALUES ($1, 'Test Secrets', $2, $3, 'ACTIVE', $4, $4)
   ON CONFLICT (id) DO NOTHING;`,
  [testTenantId, testTenantId, `${testTenantId}.test`, Date.now()]
);
await new PgUserRepository(pool).save(new User(adminId, testTenantId, `${adminId}@andina.edu`, 'Admin de prueba', 'admin', 'local', 'ACTIVE', Date.now()));
await new PgUserRepository(pool).save(new User(teacherId, testTenantId, `${teacherId}@andina.edu`, 'Docente de prueba', 'docente', 'local', 'ACTIVE', Date.now()));

const policy = await pool.query('SELECT version FROM platform_control.tenant_auth_policies WHERE tenant_id=$1', [testTenantId]);
assert.equal(policy.rowCount, 1, 'el tenant fixture debe tener política de acceso local');
const adminSession = await createSession(pool, { tenantId: testTenantId, userId: adminId, authMethod: 'LOCAL', authPolicyVersion: policy.rows[0].version });
const teacherSession = await createSession(pool, { tenantId: testTenantId, userId: teacherId, authMethod: 'LOCAL', authPolicyVersion: policy.rows[0].version });

const adminToken = await signAccessToken({
  sub: adminId,
  tid: testTenantId,
  role: 'admin',
  email: `${adminId}@andina.edu`,
  sid: adminSession.session.id
});
const teacherToken = await signAccessToken({
  sub: teacherId,
  tid: testTenantId,
  role: 'docente',
  email: `${teacherId}@andina.edu`,
  sid: teacherSession.session.id
});

try {
  const sentinel = 'SENTINEL-KEY-123456789';
  const unconfiguredTenantId = `tnt_ai_unconfigured_${crypto.randomBytes(6).toString('hex')}`;
  const defaults = await aiService.getConfig(unconfiguredTenantId);
  assert.equal(defaults.activeProvider, 'deepseek', 'un tenant sin fila conserva el proveedor por defecto');
  assert.equal(defaults.monthlyTokenLimit, 5000000);
  assert.equal(defaults.hasKey.deepseek, false);
  assert.equal(Object.hasOwn(defaults, 'last4'), false);
  assert.equal((await aiService.getConfigWithSecrets(unconfiguredTenantId)).deepseekApiKey, '',
    'sin fila ni credencial el runtime conserva el estado sin proveedor configurado');

  // La escritura institucional fue transferida a la consola global de plataforma.
  // El servicio runtime conserva la lectura de credenciales tenant cifradas.
  await seedTenantAiConfig(pool, testTenantId, { deepseekApiKey: sentinel, activeProvider: 'deepseek' });
  const runtimeDto = await aiService.getConfig(testTenantId);
  const runtimeDtoText = JSON.stringify(runtimeDto);
  assert.ok(!runtimeDtoText.includes(sentinel), 'el DTO del servicio nunca devuelve la clave cruda');
  assert.ok(!runtimeDtoText.includes('SENT'), 'el DTO tampoco devuelve prefijos de la clave');
  assert.strictEqual(runtimeDto.hasKey.deepseek, true);
  assert.strictEqual(Object.hasOwn(runtimeDto, 'last4'), false, 'el DTO no expone sufijos secretos');
  assert.strictEqual(Object.hasOwn(runtimeDto, 'maskedKeys'), false, 'el DTO no expone claves enmascaradas');
  const stored = await pool.query('SELECT deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1;', [testTenantId]);
  const legacyColumns = await pool.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='tenant_ai_configs'
      AND column_name IN ('deepseek_api_key','openai_api_key','gemini_api_key')`);
  assert.equal(legacyColumns.rowCount, 0, 'el esquema final ya no contiene columnas plaintext');
  assert.ok(stored.rows[0].deepseek_api_key_enc.startsWith('v1:'));
  assert.strictEqual((await aiService.getConfigWithSecrets(testTenantId)).deepseekApiKey, sentinel,
    'el runtime institucional descifra las credenciales persistidas');

  const codec = createTenantAiCredentialCodec({ keyring: config.tenantAiKeyring, legacyAppKek: config.APP_KEK });
  const openaiSentinel = `OPENAI-SENTINEL-${crypto.randomBytes(5).toString('hex')}`;
  const geminiSentinel = `GEMINI-SENTINEL-${crypto.randomBytes(5).toString('hex')}`;
  await pool.query(`UPDATE tenant_ai_configs SET openai_api_key_enc=$2,gemini_api_key_enc=$3 WHERE tenant_id=$1`, [
    testTenantId,
    codec.encrypt(openaiSentinel, { tenantId: testTenantId, provider: 'openai', field: 'openai_api_key_enc' }),
    codec.encrypt(geminiSentinel, { tenantId: testTenantId, provider: 'gemini', field: 'gemini_api_key_enc' })
  ]);
  const mixedFormat = await aiService.getConfigWithSecrets(testTenantId);
  assert.equal(mixedFormat.deepseekApiKey, sentinel, 'el runtime conserva lectura del envelope v1');
  assert.equal(mixedFormat.openaiApiKey, openaiSentinel, 'el runtime descifra aiv2 ligado a proveedor/campo');
  assert.equal(mixedFormat.geminiApiKey, geminiSentinel, 'el runtime descifra aiv2 para cada proveedor');

  // 1. El PUT legacy se rechaza sin filtrar el secreto: lo administra plataforma.
  const putRes = await fetch(`${baseUrl}/api/ai/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
      'x-tenant-id': 'inst_test_secrets'
    },
    body: JSON.stringify({
      deepseekApiKey: sentinel,
      activeProvider: 'deepseek'
    })
  });

  const putBodyText = await putRes.text();
  assert.strictEqual(putRes.status, 403, `la configuración la administra plataforma: ${putBodyText}`);
  assert.strictEqual(putBodyText.includes(sentinel), false, 'la respuesta de rechazo no filtra el secreto');

  // 2. GET de configuración; lectura pública de metadatos no descifra secretos.
  const getRes = await fetch(`${baseUrl}/api/v1/ai/config`, {
    headers: {
      'Authorization': `Bearer ${adminToken}`,
      'x-tenant-id': 'inst_test_secrets'
    }
  });

  assert.strictEqual(getRes.status, 200, 'GET /api/v1/ai/config debe responder con éxito');
  assert.match(getRes.headers.get('cache-control') || '', /no-store/);
  const getData = await getRes.json();
  const getText = JSON.stringify(getData);

  assert.ok(!getText.includes(sentinel), 'GET response must NOT contain sentinel key in plain text');
  assert.ok(!getText.includes('6789'), 'GET no debe devolver el sufijo de la clave');
  assert.strictEqual(getData.config.hasKey.deepseek, true, 'hasKey.deepseek must be true in GET');
  assert.strictEqual(Object.hasOwn(getData.config, 'last4'), false);
  assert.strictEqual(Object.hasOwn(getData.config, 'maskedKeys'), false);
  assert.strictEqual(getData.config.deepseekApiKey, undefined, 'deepseekApiKey must NOT be present in DTO');

  // 3. En el servicio runtime, una clave enmascarada conserva el secreto existente.
  await seedTenantAiConfig(pool, testTenantId, { deepseekApiKey: '••••••••6789', temperature: 0.2 });
  const maskedDto = await aiService.getConfig(testTenantId);
  assert.strictEqual(maskedDto.hasKey.deepseek, true);
  const internalCfg = await aiService.getConfigWithSecrets(testTenantId);
  assert.strictEqual(internalCfg.deepseekApiKey, sentinel, 'Internal config should have preserved sentinel key');

  // Una lectura de estado se mantiene disponible aunque el cifrado requiera atención.
  await pool.query("UPDATE tenant_ai_configs SET deepseek_api_key_enc='invalid-ciphertext-fixture' WHERE tenant_id=$1;", [testTenantId]);
  await assert.rejects(aiService.getConfigWithSecrets(testTenantId), /credencial IA inválido|descifrar/,
    'ciphertext corrupto no debe recurrir al plaintext residual');
  const afterCorruptCiphertext = await fetch(`${baseUrl}/api/v1/ai/config`, {
    headers: { 'Authorization': `Bearer ${adminToken}` }
  });
  assert.equal(afterCorruptCiphertext.status, 200, 'la lectura de metadatos no intenta descifrar el ciphertext');
  assert.match(afterCorruptCiphertext.headers.get('cache-control') || '', /no-store/);
  const corruptDto = await afterCorruptCiphertext.json();
  const corruptText = JSON.stringify(corruptDto);
  assert.equal(corruptDto.config.hasKey.deepseek, true, 'hasKey solo indica existencia, no validez de credencial');
  assert.ok(!corruptText.includes('invalid-ciphertext-fixture'));
  assert.ok(!corruptText.includes('6789'));
  assert.ok(!corruptText.includes('invalid-ciphertext-fixture'), 'los metadatos públicos no exponen ciphertext inválido');

  await pool.query('UPDATE tenant_ai_configs SET deepseek_api_key_enc=NULL WHERE tenant_id=$1', [testTenantId]);
  assert.equal((await aiService.getConfigWithSecrets(testTenantId)).deepseekApiKey, '',
    'sin envelope el runtime no intenta leer ni recuperar una credencial legacy');

  const tenantB = `${testTenantId}_B`;
  const tenantBKey = `TENANT-B-SECRET-${crypto.randomBytes(5).toString('hex')}`;
  const tenantBCiphertext = codec.encrypt(tenantBKey, {
    tenantId: tenantB,
    provider: 'deepseek',
    field: 'deepseek_api_key_enc'
  });
  await pool.query('UPDATE tenant_ai_configs SET deepseek_api_key_enc=$2 WHERE tenant_id=$1', [testTenantId, tenantBCiphertext]);
  await assert.rejects(aiService.getConfigWithSecrets(testTenantId),
    'un ciphertext asociado a otro tenant no habilita fallback a texto plano');

  await pool.query("UPDATE tenant_ai_configs SET deepseek_api_key_enc='invalid-ciphertext-fixture' WHERE tenant_id=$1", [testTenantId]);

  const teacherRead = await fetch(`${baseUrl}/api/v1/ai/config`, {
    headers: { 'Authorization': `Bearer ${teacherToken}` }
  });
  assert.equal(teacherRead.status, 200, 'el docente puede consultar solo el estado de la configuración');
  const teacherDto = await teacherRead.json();
  assert.equal(teacherDto.config.hasKey.deepseek, true);
  assert.equal(Object.hasOwn(teacherDto.config, 'last4'), false);
  assert.equal(Object.hasOwn(teacherDto.config, 'maskedKeys'), false);

  const infoRead = await fetch(`${baseUrl}/api/v1/ai/info`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
  assert.equal(infoRead.status, 200, 'GET /ai/info depende de los metadatos, no del runtime ni del descifrado');
  assert.match(infoRead.headers.get('cache-control') || '', /no-store/);
  const infoDto = await infoRead.json();
  assert.equal(infoDto.activeProvider, 'deepseek');
  assert.equal(infoDto.activeModel, 'deepseek-chat');
  assert.ok(!JSON.stringify(infoDto).includes('6789'));

  const originalGetConfig = aiService.getConfig;
  try {
    aiService.getConfig = async () => { throw new Error(`fixture database detail ${sentinel}`); };
    const failedConfig = await fetch(`${baseUrl}/api/v1/ai/config`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
    const failedInfo = await fetch(`${baseUrl}/api/v1/ai/info`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
    assert.equal(failedConfig.status, 503);
    assert.equal(failedInfo.status, 503);
    assert.match(failedConfig.headers.get('cache-control') || '', /no-store/);
    assert.match(failedInfo.headers.get('cache-control') || '', /no-store/);
    assert.ok(!(await failedConfig.text()).includes(sentinel), 'los errores de DB no exponen secretos');
    assert.ok(!(await failedInfo.text()).includes(sentinel), 'los errores de /info no exponen detalles internos');
  } finally {
    aiService.getConfig = originalGetConfig;
    AiRuntime.clearCache();
  }

  console.log('[ai-config-secrets.test] PASS: lectura sin fragmentos/descifrado, no-store, docentes y runtime separado');
} finally {
  try {
    await pool.query('DELETE FROM auth_sessions WHERE tenant_id = $1;', [testTenantId]);
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [testTenantId]);
    await pool.query('DELETE FROM users WHERE tenant_id = $1;', [testTenantId]);
    await pool.query('DELETE FROM tenants WHERE id = $1;', [testTenantId]);
  } catch {}
  await new Promise((resolve) => server.close(resolve));
  await closeDbPool();
}
