import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVELOPMENT_APP_KEK, resolveAppKek, resolveTenantAiKeyring } from '../dist/config/app-kek.js';
import { loadConfig, sanitizeConfig } from '../dist/config.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createAppSecretCipher, decrypt, encrypt } from '../dist/security/crypto.js';
import { createTenantAiCredentialCodec } from '../dist/security/tenant-ai-credential-codec.js';
import { PlatformTenantAiConfigService } from '../dist/application/platform/tenant-ai-config.service.js';
import { PlatformTenantAuthConfigService } from '../dist/application/platform/tenant-auth-config.service.js';

test('IA03a1-T02 / AP-10-01 conserva APP_KEK y lectura de secretos OIDC/PKCE/LMS v1', async () => {
  assert.equal(resolveAppKek(undefined, 'development'), DEVELOPMENT_APP_KEK);
  assert.equal(resolveAppKek(undefined, 'test'), DEVELOPMENT_APP_KEK);
  assert.equal(resolveAppKek(undefined, 'production'), undefined);
  assert.throws(() => resolveAppKek('short', 'development'), /APP_KEK debe contener al menos 32 bytes/);
  assert.throws(() => resolveAppKek('', 'development'), /APP_KEK debe contener al menos 32 bytes/);

  const platformConfig = loadPlatformConfig({
    NODE_ENV: 'test',
    PLATFORM_DATABASE_URL: 'postgres://tester:tester@127.0.0.1:5432/platform_test_disposable',
    PLATFORM_JWT_SECRET: 'platform-runtime-test-secret-'.concat('x'.repeat(32))
  });
  assert.equal(platformConfig.appKek, DEVELOPMENT_APP_KEK, 'plataforma y runtime institucional resuelven el mismo valor histórico');

  const plaintext = 'AP10-01-fixture-secret';
  const bundle = createAppSecretCipher(platformConfig.appKek).encrypt(plaintext);
  assert.equal(createAppSecretCipher(DEVELOPMENT_APP_KEK).decrypt(bundle), plaintext);
  assert.throws(() => createAppSecretCipher(undefined).encrypt(plaintext), /APP_KEK debe contener al menos 32 bytes/);

  let aiWrites = 0;
  const aiRepository = {
    getAiConfig: async () => ({ status: 'NOT_CONFIGURED' }),
    updateAiConfig: async () => { aiWrites++; return { status: 'UPDATED' }; }
  };
  const aiService = new PlatformTenantAiConfigService(aiRepository);
  await assert.rejects(aiService.update('actor', 'tenant-a', { expectedVersion: 0,
    credentials: { deepseek: { action: 'replace', secret: 'fixture-ai-secret' } } }),
  error => error.code === 'APP_KEK_UNAVAILABLE');
  assert.equal(aiWrites, 0, 'sin KEK el servicio de IA falla antes de escribir');

  let authWrites = 0;
  const authRepository = {
    getAuthSettings: async () => ({ status: 'OK', policy: { mode: 'LOCAL', version: 1 }, providers: [] }),
    upsertAuthProvider: async () => { authWrites++; return { status: 'UPDATED', version: 1 }; }
  };
  const authService = new PlatformTenantAuthConfigService(authRepository);
  await assert.rejects(authService.updateProvider('actor', 'tenant-b', 'provider-b', {
    expectedVersion: 0, name: 'Fixture', clientId: 'fixture-client', issuer: 'https://idp.example.test',
    domainRestriction: '', defaultRole: 'docente', enabled: false,
    clientSecret: { action: 'replace', secret: 'fixture-oidc-secret' }
  }), error => error.code === 'AUTH_SECRET_ENCRYPTION_UNAVAILABLE');
  assert.equal(authWrites, 0, 'sin KEK el servicio OIDC falla antes de escribir');

  const priorInstitutionalSecrets = { jwt: process.env.JWT_SECRET, session: process.env.SESSION_SECRET };
  try {
    process.env.JWT_SECRET = '';
    process.env.SESSION_SECRET = '';
    await import('../dist/platform-app.js');
  } finally {
    if (priorInstitutionalSecrets.jwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = priorInstitutionalSecrets.jwt;
    if (priorInstitutionalSecrets.session === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = priorInstitutionalSecrets.session;
  }

  const previousEnv = { nodeEnv: process.env.NODE_ENV, appKek: process.env.APP_KEK };
  try {
    process.env.NODE_ENV = 'test';
    delete process.env.APP_KEK;
    const legacyBundle = encrypt(plaintext);
    assert.equal(decrypt(legacyBundle), plaintext, 'los wrappers institucionales conservan la clave histórica local');

    process.env.NODE_ENV = 'production';
    delete process.env.APP_KEK;
    assert.throws(() => encrypt(plaintext), /APP_KEK debe configurarse para cifrar secretos en producción/);
  } finally {
    if (previousEnv.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv.nodeEnv;
    if (previousEnv.appKek === undefined) delete process.env.APP_KEK;
    else process.env.APP_KEK = previousEnv.appKek;
  }

});

test('IA03a1-T03 valida el keyring y redacciona sus claves en API y consola de plataforma', () => {
  const secretHex = 'ab'.repeat(32);
  const keyringJson = JSON.stringify({ 'tenant-ai-k1': secretHex });
  const apiEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://tester:tester@127.0.0.1:5432/plataforma_test_disposable',
    TENANT_AI_KEYRING_JSON: keyringJson,
    TENANT_AI_ACTIVE_KEY_ID: 'tenant-ai-k1',
    TENANT_AI_WRITE_FORMAT: 'aiv2'
  };
  const api = loadConfig(apiEnv);
  assert.equal(api.tenantAiWriteFormat, 'aiv2');
  assert.equal(api.tenantAiKeyring.activeKeyId, 'tenant-ai-k1');
  assert.deepEqual(api.tenantAiKeyring.getKey('tenant-ai-k1'), Buffer.from(secretHex, 'hex'));
  assert.equal(api.tenantAiKeyring.getKey('missing'), undefined);
  assert.ok(!JSON.stringify(api).includes(secretHex), 'la configuración runtime no serializa el key material');
  assert.ok(!JSON.stringify(sanitizeConfig(api)).includes(secretHex), 'sanitizeConfig no filtra el key material');
  assert.ok(!JSON.stringify(sanitizeConfig(api)).includes(keyringJson), 'sanitizeConfig no filtra el JSON del keyring');

  const platform = loadPlatformConfig({
    NODE_ENV: 'test',
    PLATFORM_DATABASE_URL: 'postgres://tester:tester@127.0.0.1:5432/platform_test_disposable',
    PLATFORM_JWT_SECRET: 'platform-runtime-test-secret-'.concat('x'.repeat(32)),
    ...apiEnv
  });
  assert.equal(platform.tenantAiWriteFormat, api.tenantAiWriteFormat);
  assert.equal(platform.tenantAiKeyring.activeKeyId, api.tenantAiKeyring.activeKeyId);
  assert.deepEqual(platform.tenantAiKeyring.getKey('tenant-ai-k1'), Buffer.from(secretHex, 'hex'));
  assert.ok(!JSON.stringify(platform).includes(secretHex), 'serializar PlatformConfig no revela claves');

  const defaultApi = loadConfig({ NODE_ENV: 'test', DATABASE_URL: apiEnv.DATABASE_URL });
  const defaultPlatform = loadPlatformConfig({
    NODE_ENV: 'test',
    PLATFORM_DATABASE_URL: 'postgres://tester:tester@127.0.0.1:5432/platform_test_disposable',
    PLATFORM_JWT_SECRET: 'platform-runtime-test-secret-'.concat('x'.repeat(32))
  });
  assert.equal(defaultApi.tenantAiWriteFormat, 'v1');
  assert.equal(defaultPlatform.tenantAiWriteFormat, 'v1');
  assert.equal(defaultApi.tenantAiKeyring, undefined);
  assert.equal(defaultPlatform.tenantAiKeyring, undefined);

  const invalidCases = [
    [{ TENANT_AI_KEYRING_JSON: '{bad', TENANT_AI_ACTIVE_KEY_ID: 'k1' }, /JSON válido/],
    [{ TENANT_AI_KEYRING_JSON: '{}' }, /al menos una clave/],
    [{ TENANT_AI_KEYRING_JSON: JSON.stringify({ k1: secretHex }), TENANT_AI_ACTIVE_KEY_ID: '' }, /deben configurarse juntos/],
    [{ TENANT_AI_KEYRING_JSON: JSON.stringify({ k1: 'abc' }), TENANT_AI_ACTIVE_KEY_ID: 'k1' }, /64 caracteres/],
    [{ TENANT_AI_KEYRING_JSON: JSON.stringify({ k1: secretHex }), TENANT_AI_ACTIVE_KEY_ID: 'k2' }, /clave existente/],
    [{ TENANT_AI_KEYRING_JSON: JSON.stringify({ k1: secretHex }), TENANT_AI_ACTIVE_KEY_ID: 'k1', TENANT_AI_WRITE_FORMAT: 'v3' }, /TENANT_AI_WRITE_FORMAT|v1 o aiv2/],
    [{ TENANT_AI_KEYRING_JSON: '', TENANT_AI_ACTIVE_KEY_ID: '', TENANT_AI_WRITE_FORMAT: 'aiv2' }, /requiere un keyring IA válido/]
  ];
  for (const [patch, expected] of invalidCases) {
    assert.throws(() => loadConfig({ ...apiEnv, ...patch }), expected, 'API rechaza keyring o formato inválido');
    assert.throws(() => loadPlatformConfig({
      NODE_ENV: 'test',
      PLATFORM_DATABASE_URL: 'postgres://tester:tester@127.0.0.1:5432/platform_test_disposable',
      PLATFORM_JWT_SECRET: 'platform-runtime-test-secret-'.concat('x'.repeat(32)),
      ...apiEnv,
      ...patch
    }), expected, 'consola de plataforma rechaza keyring o formato inválido');
  }
  assert.throws(() => resolveTenantAiKeyring(JSON.stringify({ 'bad id': secretHex }), 'bad id'), /keyId inválido/);
});

test('AP-10-01 conserva el export público de validación OIDC', async () => {
  const oidc = await import('../dist/security/oidc.js');
  const metadata = await import('../dist/security/oidc-metadata.js');
  assert.equal(oidc.validateOidcProviderMetadata, metadata.validateOidcProviderMetadata);
});
