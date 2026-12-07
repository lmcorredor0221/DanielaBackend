import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { loadAuthEmailDeliveryCodecConfig, loadAuthEmailDeliveryWorkerConfig, isAuthEmailDeliveryCodecConfigured, isAuthMailTransportConfigured } from '../dist/config/auth-access-config.js';
import { decryptAuthEmailDelivery, encryptAuthEmailDelivery } from '../dist/security/auth-email-delivery-codec.js';

const key1 = Buffer.alloc(32, 1);
const key2 = Buffer.alloc(32, 2);
const goodEnv = {
  AUTH_ACCESS_DISCOVERY_ENABLED: 'true',
  AUTH_ACCESS_MAIL_WORKER_ENABLED: 'true',
  AUTH_ACCESS_MAIL_DATABASE_URL: 'postgres://auth_mail_executor_login:fixture@127.0.0.1:5432/plataforma_test_disposable',
  AUTH_ACCESS_DELIVERY_KEYRING_JSON: JSON.stringify({ delivery1: key1.toString('hex'), delivery2: key2.toString('hex') }),
  AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID: 'delivery2',
  AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: '127.0.0.1', AUTH_MAIL_PORT: '587',
  AUTH_MAIL_USER: 'fixture-user', AUTH_MAIL_PASSWORD: 'fixture-password', AUTH_MAIL_FROM: 'daniela@example.test',
  AUTH_MAIL_TLS_SERVERNAME: 'localhost'
};

test('PA10b-T04: el worker requiere URL dedicada, keyring AEAD y SMTP sin fallback', () => {
  assert.equal(loadAuthEmailDeliveryWorkerConfig({}).enabled, false);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({ ...goodEnv, AUTH_ACCESS_MAIL_DATABASE_URL: undefined }), /AUTH_ACCESS_MAIL_DATABASE_URL is required/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({ ...goodEnv, AUTH_ACCESS_MAIL_DATABASE_URL: 'postgres://app_rw:x@127.0.0.1:5432/plataforma_test_disposable' }), /dedicated auth_mail_executor_login/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({ ...goodEnv, AUTH_ACCESS_DELIVERY_KEYRING_JSON: JSON.stringify({ delivery2: 'abcd' }) }), /exactly 32 bytes/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({ ...goodEnv, AUTH_ACCESS_DISCOVERY_ENABLED: 'false' }), /requires AUTH_ACCESS_DISCOVERY_ENABLED=true/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({ ...goodEnv, AUTH_MAIL_PASSWORD: '' }), /AUTH_MAIL_SETTINGS_MISSING/);

  const config = loadAuthEmailDeliveryWorkerConfig(goodEnv);
  assert.equal(config.enabled, true);
  assert.equal(config.activeKeyId, 'delivery2');
  assert.equal(config.keyring.get('delivery1').length, 32);
  assert.equal(config.mail.status, 'configured');
  assert.equal(isAuthMailTransportConfigured({ ...goodEnv, AUTH_MAIL_READY: 'false' }), false);
  assert.equal(isAuthMailTransportConfigured({ AUTH_MAIL_READY: 'true' }), true);
});

test('PA12-T03: el worker de retención no requiere discovery, keyring ni SMTP y el envío falla cerrado', () => {
  const retentionOnly = {
    AUTH_ACCESS_MAIL_WORKER_ENABLED: 'true',
    AUTH_ACCESS_MAIL_DATABASE_URL: goodEnv.AUTH_ACCESS_MAIL_DATABASE_URL,
    AUTH_ACCESS_DISCOVERY_ENABLED: 'false',
    AUTH_MAIL_ENABLED: 'false'
  };
  const config = loadAuthEmailDeliveryWorkerConfig(retentionOnly);
  assert.equal(config.enabled, true);
  assert.equal(config.sendEnabled, false);
  assert.equal(config.activeKeyId, null);
  assert.equal(config.keyring.size, 0);
  assert.equal(config.mail.status, 'disabled');
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({ ...retentionOnly, AUTH_ACCESS_MAIL_DATABASE_URL: undefined }), /AUTH_ACCESS_MAIL_DATABASE_URL is required/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({
    ...retentionOnly, AUTH_MAIL_ENABLED: 'true', AUTH_ACCESS_DISCOVERY_ENABLED: 'false'
  }), /Auth mail sending requires AUTH_ACCESS_DISCOVERY_ENABLED=true/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({
    ...goodEnv, AUTH_MAIL_PASSWORD: ''
  }), /AUTH_MAIL_SETTINGS_MISSING/);
  assert.throws(() => loadAuthEmailDeliveryWorkerConfig({
    ...retentionOnly, AUTH_MAIL_ENABLED: 'sometimes'
  }), /AUTH_MAIL_ENABLED must be true or false/);
});

test('PA11-T04: el API puede cargar solo el keyring AEAD sin leer credenciales de worker o SMTP', () => {
  const apiOnlyEnv = {
    AUTH_ACCESS_DELIVERY_KEYRING_JSON: JSON.stringify({ delivery1: key1.toString('hex'), delivery2: key2.toString('hex') }),
    AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID: 'delivery2',
    AUTH_ACCESS_MAIL_DATABASE_URL: 'postgres://auth_mail_executor_login:secret@127.0.0.1:5432/plataforma_pedagogica',
    AUTH_MAIL_PASSWORD: 'must-not-enter-api-config'
  };
  const codec = loadAuthEmailDeliveryCodecConfig(apiOnlyEnv);
  assert.deepEqual(Object.keys(codec).sort(), ['activeKeyId', 'keyring']);
  assert.equal(codec.activeKeyId, 'delivery2');
  assert.equal(codec.keyring.get('delivery1').length, 32);
  assert.equal(isAuthEmailDeliveryCodecConfigured(apiOnlyEnv), true);
  assert.equal(isAuthEmailDeliveryCodecConfigured({}), false);
  assert.throws(() => loadAuthEmailDeliveryCodecConfig({
    ...apiOnlyEnv, AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID: 'missing'
  }), /Active auth email delivery key id is not present/);
  assert.doesNotMatch(JSON.stringify(codec), /must-not-enter-api-config|auth_mail_executor_login/);
});

test('PA10b-T04: AEAD ata flow, delivery, channel y caducidad, con rotación de keyring', () => {
  const oldRing = { activeKeyId: 'delivery1', keys: new Map([['delivery1', key1]]) };
  const rotatedRing = { activeKeyId: 'delivery2', keys: new Map([['delivery1', key1], ['delivery2', key2]]) };
  const context = { flowId: 'flow_fixture_0001', deliveryId: 'delivery_fixture_0001', channel: 'EMAIL_OTP', expiresAt: 1_800_000_000_000 };
  const encrypted = encryptAuthEmailDelivery('fixture-only-secret', context, oldRing);
  assert.equal(encrypted.keyId, 'delivery1');
  assert.equal(decryptAuthEmailDelivery(encrypted.ciphertext, encrypted.keyId, context, rotatedRing).toString(), 'fixture-only-secret');
  assert.throws(() => decryptAuthEmailDelivery(encrypted.ciphertext, encrypted.keyId, { ...context, flowId: 'flow_fixture_0002' }, rotatedRing));
  assert.throws(() => decryptAuthEmailDelivery(encrypted.ciphertext, encrypted.keyId, { ...context, channel: 'EMAIL_LINK' }, rotatedRing));
  const tampered = Buffer.from(encrypted.ciphertext);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decryptAuthEmailDelivery(tampered, encrypted.keyId, context, rotatedRing));
  assert.throws(() => encryptAuthEmailDelivery('x', context, { activeKeyId: 'missing', keys: new Map() }), /ACTIVE_KEY_INVALID/);
  assert.match(crypto.createHash('sha256').update(encrypted.ciphertext).digest('hex'), /^[a-f0-9]{64}$/);
});
