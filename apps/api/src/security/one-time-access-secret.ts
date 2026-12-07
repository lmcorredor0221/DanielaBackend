import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ACCESS_TOKEN_BYTES = 32;
const OTP_RANGE = 100_000_000;
const OTP_KEY_MIN_BYTES = 32;
const HEX_SHA256 = /^[a-f0-9]{64}$/i;

export interface AccessSecretContext {
  /** Purpose is persisted alongside the digest and prevents cross-flow reuse. */
  purpose: string;
  /** Opaque grant id or flow id; use flowId for an email OTP. */
  contextId: string;
}

export interface OneTimeAccessKeyring {
  activeKeyId: string;
  keys: Readonly<Record<string, Uint8Array>>;
}

export type AccessSecretVerifier =
  | { scheme: 'TOKEN_SHA256_V1'; digest: string }
  | { scheme: 'OTP_HMAC_SHA256_V1'; keyId: string; digest: string };

function contextBytes(kind: 'TOKEN_SHA256' | 'OTP_HMAC_SHA256', context: AccessSecretContext): Buffer {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(context.purpose)) throw new TypeError('Invalid one-time secret purpose.');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(context.contextId)) throw new TypeError('Invalid one-time secret context.');
  return Buffer.from(`daniela:one-time-access:${kind}:v1\0${context.purpose}\0${context.contextId}\0`, 'utf8');
}

function validateRawToken(token: string): Buffer {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new TypeError('Invalid one-time access token.');
  const decoded = Buffer.from(token, 'base64url');
  if (decoded.length !== ACCESS_TOKEN_BYTES || decoded.toString('base64url') !== token) throw new TypeError('Invalid one-time access token.');
  return decoded;
}

function keyFor(keyring: OneTimeAccessKeyring | undefined, keyId: string): Uint8Array | null {
  if (!keyring || !/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || !Object.prototype.hasOwnProperty.call(keyring.keys, keyId)) return null;
  const key = keyring.keys[keyId];
  return key instanceof Uint8Array && key.byteLength >= OTP_KEY_MIN_BYTES ? key : null;
}

function safeHexEqual(actualHex: string, expectedHex: string): boolean {
  if (!HEX_SHA256.test(actualHex) || !HEX_SHA256.test(expectedHex)) return false;
  return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

/** A fresh 256-bit bearer secret encoded without padding for HTTP-safe transport. */
export function newAccessToken(): string {
  return randomBytes(ACCESS_TOKEN_BYTES).toString('base64url');
}

/** Store only this context-bound digest; the stored digest itself is not a bearer token. */
export function hashAccessToken(token: string, context: AccessSecretContext): string {
  const raw = validateRawToken(token);
  return createHash('sha256').update(contextBytes('TOKEN_SHA256', context)).update(raw).digest('hex');
}

/** Generate a zero-padded eight-digit code using the platform CSPRNG. */
export function generateOtp(): string {
  return randomInt(0, OTP_RANGE).toString().padStart(8, '0');
}

/** Create a versioned MAC using an explicitly configured keyring; contextId is the flowId for OTP. */
export function macOtp(otp: string, keyring: OneTimeAccessKeyring, context: AccessSecretContext): AccessSecretVerifier {
  if (!/^\d{8}$/.test(otp)) throw new TypeError('Invalid one-time access OTP.');
  if (!keyring) throw new TypeError('A valid versioned one-time access key is required.');
  const keyId = keyring.activeKeyId;
  const key = keyFor(keyring, keyId);
  if (!key) throw new TypeError('A valid versioned one-time access key is required.');
  const prefix = contextBytes('OTP_HMAC_SHA256', context);
  const digest = createHmac('sha256', key).update(prefix).update(`${keyId}\0${otp}`, 'utf8').digest('hex');
  return { scheme: 'OTP_HMAC_SHA256_V1', keyId, digest };
}

/** Compare a presented secret to its stored verifier without timing-sensitive string equality. */
export function verifyAccessSecret(
  presented: string,
  expected: AccessSecretVerifier,
  context: AccessSecretContext,
  keyring?: OneTimeAccessKeyring
): boolean {
  try {
    if (expected.scheme === 'TOKEN_SHA256_V1') {
      return safeHexEqual(hashAccessToken(presented, context), expected.digest);
    }
    if (expected.scheme === 'OTP_HMAC_SHA256_V1' && /^\d{8}$/.test(presented)) {
      const key = keyFor(keyring, expected.keyId);
      if (!key) return false;
      const prefix = contextBytes('OTP_HMAC_SHA256', context);
      const actual = createHmac('sha256', key).update(prefix).update(`${expected.keyId}\0${presented}`, 'utf8').digest('hex');
      return safeHexEqual(actual, expected.digest);
    }
    return false;
  } catch {
    return false;
  }
}
