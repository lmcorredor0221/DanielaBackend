import crypto from 'node:crypto';

export interface AuthEmailDeliveryKeyring {
  activeKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
}

export interface AuthEmailDeliveryContext {
  flowId: string;
  deliveryId: string;
  channel: 'EMAIL_OTP' | 'EMAIL_LINK';
  expiresAt: number;
}

const DOMAIN = 'daniela/auth-email-delivery/v1';

function validateContext(context: AuthEmailDeliveryContext): void {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(context.flowId) ||
      !/^[A-Za-z0-9_-]{12,64}$/.test(context.deliveryId) ||
      !['EMAIL_OTP', 'EMAIL_LINK'].includes(context.channel) ||
      !Number.isSafeInteger(context.expiresAt) || context.expiresAt <= 0) {
    throw new Error('AUTH_EMAIL_DELIVERY_CONTEXT_INVALID');
  }
}

function aad(context: AuthEmailDeliveryContext): Buffer {
  validateContext(context);
  return Buffer.from([DOMAIN, context.flowId, context.deliveryId, context.channel, String(context.expiresAt)].join('\0'));
}

function validateKeyring(keyring: AuthEmailDeliveryKeyring): Buffer {
  if (!keyring || !/^[A-Za-z0-9_-]{1,32}$/.test(keyring.activeKeyId)) throw new Error('AUTH_EMAIL_DELIVERY_KEYRING_INVALID');
  const key = keyring.keys.get(keyring.activeKeyId);
  if (!key || key.length !== 32) throw new Error('AUTH_EMAIL_DELIVERY_ACTIVE_KEY_INVALID');
  return key;
}

export function encryptAuthEmailDelivery(
  plaintext: string | Buffer,
  context: AuthEmailDeliveryContext,
  keyring: AuthEmailDeliveryKeyring
): { ciphertext: Buffer; keyId: string } {
  if ((typeof plaintext !== 'string' && !Buffer.isBuffer(plaintext)) || Buffer.byteLength(plaintext) < 1 || Buffer.byteLength(plaintext) > 16_000) {
    throw new Error('AUTH_EMAIL_DELIVERY_PAYLOAD_INVALID');
  }
  const key = validateKeyring(keyring);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(context));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext: Buffer.concat([iv, cipher.getAuthTag(), encrypted]), keyId: keyring.activeKeyId };
}

export function decryptAuthEmailDelivery(
  ciphertext: Buffer,
  keyId: string,
  context: AuthEmailDeliveryContext,
  keyring: AuthEmailDeliveryKeyring
): Buffer {
  validateContext(context);
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length < 29 || ciphertext.length > 16_384) throw new Error('AUTH_EMAIL_DELIVERY_CIPHERTEXT_INVALID');
  const key = keyring.keys.get(keyId);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId) || !key || key.length !== 32) throw new Error('AUTH_EMAIL_DELIVERY_KEY_UNAVAILABLE');
  const iv = ciphertext.subarray(0, 12);
  const tag = ciphertext.subarray(12, 28);
  const body = ciphertext.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad(context));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}
