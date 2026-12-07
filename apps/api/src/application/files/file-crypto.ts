import crypto from 'node:crypto';
import { config } from '../../config.js';

const CURRENT_KEY_VERSION = 1;

function getKekBuffer(): Buffer {
  const rawKey = config.APP_KEK || process.env.APP_KEK || '0123456789abcdef0123456789abcdef';
  if (rawKey.length === 64 && /^[0-9a-fA-F]+$/.test(rawKey)) {
    return Buffer.from(rawKey, 'hex');
  }
  return crypto.createHash('sha256').update(rawKey).digest();
}

/**
 * Cifra un buffer arbitrario utilizando AES-256-GCM.
 * Estructura del paquete binario devuelto:
 * [1 byte version] + [12 bytes IV] + [16 bytes AuthTag] + [resto: ciphertext]
 */
export function encryptBuffer(data: Buffer, keyVersion: number = CURRENT_KEY_VERSION): Buffer {
  const kek = getKekBuffer();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);

  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(1 + 12 + 16);
  header.writeUInt8(keyVersion, 0);
  iv.copy(header, 1);
  authTag.copy(header, 1 + 12);

  return Buffer.concat([header, encrypted]);
}

/**
 * Descifra un buffer binario cifrado con encryptBuffer.
 */
export function decryptBuffer(encryptedBuffer: Buffer): Buffer {
  if (encryptedBuffer.length < 1 + 12 + 16) {
    throw new Error('Buffer cifrado incompleto o corrupto.');
  }

  const _keyVersion = encryptedBuffer.readUInt8(0);
  const iv = encryptedBuffer.subarray(1, 1 + 12);
  const authTag = encryptedBuffer.subarray(1 + 12, 1 + 12 + 16);
  const ciphertext = encryptedBuffer.subarray(1 + 12 + 16);

  const kek = getKekBuffer();
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Genera un token HMAC firmado para una URL de descarga con expiración temporal.
 */
export function generateSignedDownloadToken(storageKey: string, expiresAt: number): string {
  const kek = getKekBuffer();
  const payload = `${storageKey}:${expiresAt}`;
  const hmac = crypto.createHmac('sha256', kek).update(payload).digest('hex');
  return `${expiresAt}:${hmac}`;
}

/**
 * Verifica el token HMAC de descarga y si ha expirado.
 */
export function verifySignedDownloadToken(storageKey: string, token: string): boolean {
  if (!token || !token.includes(':')) return false;
  const [expiresAtStr, hmac] = token.split(':');
  const expiresAt = Number(expiresAtStr);
  if (!expiresAt || Date.now() > expiresAt) {
    return false; // Token expirado
  }

  const kek = getKekBuffer();
  const payload = `${storageKey}:${expiresAt}`;
  const expectedHmac = crypto.createHmac('sha256', kek).update(payload).digest('hex');

  return crypto.timingSafeEqual(Buffer.from(hmac, 'utf8'), Buffer.from(expectedHmac, 'utf8'));
}
