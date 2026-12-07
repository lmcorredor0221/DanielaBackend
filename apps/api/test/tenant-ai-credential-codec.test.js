import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVELOPMENT_APP_KEK, resolveTenantAiKeyring } from '../dist/config/app-kek.js';
import { createAppSecretCipher } from '../dist/security/crypto.js';
import { createTenantAiCredentialCodec } from '../dist/security/tenant-ai-credential-codec.js';

test('IA03a1-T01 cifra credenciales con contexto, conserva lectura v1 y soporta mezcla de keyId', () => {
  const oldHex = '11'.repeat(32);
  const newHex = '22'.repeat(32);
  const oldRing = resolveTenantAiKeyring(JSON.stringify({ old: oldHex, active: newHex }), 'old');
  const newRing = resolveTenantAiKeyring(JSON.stringify({ old: oldHex, active: newHex }), 'active');
  const oldCodec = createTenantAiCredentialCodec({ keyring: oldRing, legacyAppKek: DEVELOPMENT_APP_KEK });
  const newCodec = createTenantAiCredentialCodec({ keyring: newRing, legacyAppKek: DEVELOPMENT_APP_KEK });
  const contextA = { tenantId: 'tenant-a', provider: 'deepseek', field: 'deepseek_api_key_enc' };
  const contextB = { tenantId: 'tenant-b', provider: 'deepseek', field: 'deepseek_api_key_enc' };
  const otherProvider = { ...contextA, provider: 'openai' };
  const otherField = { ...contextA, field: 'deepseek_api_key_shadow_enc' };
  const contextOpenAi = { tenantId: 'tenant-a', provider: 'openai', field: 'openai_api_key_enc' };

  const oldFieldEnvelope = oldCodec.encrypt('synthetic-old-key', contextA);
  const activeFieldEnvelope = newCodec.encrypt('synthetic-active-key', contextOpenAi);
  assert.match(oldFieldEnvelope, /^aiv2:old:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  assert.equal(oldCodec.decrypt(oldFieldEnvelope, contextA), 'synthetic-old-key');
  assert.equal(newCodec.decrypt(oldFieldEnvelope, contextA), 'synthetic-old-key', 'el lector dual conserva envelopes bajo keys anteriores');
  assert.equal(newCodec.decrypt(activeFieldEnvelope, contextOpenAi), 'synthetic-active-key');
  assert.notEqual(oldFieldEnvelope.split(':')[1], activeFieldEnvelope.split(':')[1]);

  const legacyV1 = createAppSecretCipher(DEVELOPMENT_APP_KEK).encrypt('synthetic-legacy-key');
  assert.equal(newCodec.decrypt(legacyV1, contextA), 'synthetic-legacy-key');
  assert.throws(() => newCodec.decrypt(oldFieldEnvelope, contextB), /No fue posible descifrar/);
  assert.throws(() => newCodec.decrypt(oldFieldEnvelope, otherProvider), /No fue posible descifrar/);
  assert.throws(() => newCodec.decrypt(oldFieldEnvelope, otherField), /No fue posible descifrar/);

  const damagedTag = oldFieldEnvelope.split(':');
  damagedTag[3] = `${damagedTag[3].slice(0, -1)}${damagedTag[3].endsWith('0') ? '1' : '0'}`;
  assert.throws(() => newCodec.decrypt(damagedTag.join(':'), contextA), /No fue posible descifrar/);
  const unknownKey = oldFieldEnvelope.split(':');
  unknownKey[1] = 'unknown';
  assert.throws(() => newCodec.decrypt(unknownKey.join(':'), contextA), /Clave de cifrado IA no disponible/);
  assert.throws(() => newCodec.encrypt('synthetic', { tenantId: '', provider: 'deepseek', field: 'deepseek_api_key_enc' }), /Contexto de credencial IA incompleto/);
});
