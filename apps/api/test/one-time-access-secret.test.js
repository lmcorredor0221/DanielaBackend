import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateOtp,
  hashAccessToken,
  macOtp,
  newAccessToken,
  verifyAccessSecret
} from '../dist/security/one-time-access-secret.js';

test('PA01-T02 - secretos de un uso son aleatorios, contextuales y verificables sin defaults', () => {
  const tokens = Array.from({ length: 64 }, () => newAccessToken());
  assert.equal(new Set(tokens).size, tokens.length, 'los tokens independientes no colisionan');
  for (const token of tokens) {
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(token, 'base64url').length, 32, 'cada token transporta 256 bits');
  }

  const context = { purpose: 'PILOT_LOGIN', contextId: 'flow_test_001' };
  const token = tokens[0];
  const digest = hashAccessToken(token, context);
  const tokenVerifier = { scheme: 'TOKEN_SHA256_V1', digest };
  assert.equal(verifyAccessSecret(token, tokenVerifier, context), true);
  assert.equal(verifyAccessSecret(digest, tokenVerifier, context), false, 'el hash almacenado no sirve como bearer HTTP');
  assert.equal(verifyAccessSecret(token, tokenVerifier, { ...context, contextId: 'flow_test_002' }), false);
  assert.equal(verifyAccessSecret(token, tokenVerifier, { ...context, purpose: 'ADMIN_HANDOFF' }), false);

  const otpKeyring = {
    activeKeyId: 'pilot-v2',
    keys: { 'pilot-v1': Buffer.alloc(32, 0x11), 'pilot-v2': Buffer.alloc(32, 0x22) }
  };
  const otp = generateOtp();
  assert.match(otp, /^\d{8}$/);
  const otpVerifier = macOtp(otp, otpKeyring, context);
  assert.equal(otpVerifier.scheme, 'OTP_HMAC_SHA256_V1');
  assert.equal(otpVerifier.keyId, 'pilot-v2');
  assert.equal(verifyAccessSecret(otp, otpVerifier, context, otpKeyring), true);
  assert.equal(verifyAccessSecret(otp, otpVerifier, { ...context, contextId: 'flow_test_002' }, otpKeyring), false);
  assert.equal(verifyAccessSecret(otp, otpVerifier, { ...context, purpose: 'ADMIN_HANDOFF' }, otpKeyring), false);
  assert.equal(verifyAccessSecret(otp, otpVerifier, context), false, 'no se usa una clave implícita');
  assert.equal(verifyAccessSecret(otp, otpVerifier, context, { activeKeyId: 'other', keys: { other: Buffer.alloc(32, 0x33) } }), false);
  assert.throws(() => macOtp(otp, { activeKeyId: 'missing', keys: {} }, context), /versioned/);
  assert.throws(() => macOtp('1234', otpKeyring, context), /OTP/);
});
