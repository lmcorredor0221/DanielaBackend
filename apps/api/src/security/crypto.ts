import crypto from 'node:crypto';
import { resolveAppKek } from '../config/app-kek.js';

const CURRENT_KEY_VERSION = 1;

function deriveKekBuffer(rawKey: string): Buffer {
  if (typeof rawKey !== 'string' || Buffer.byteLength(rawKey, 'utf8') < 32) {
    throw new Error('APP_KEK debe contener al menos 32 bytes para cifrar secretos de configuración.');
  }
  if (rawKey.length === 64 && /^[0-9a-fA-F]+$/.test(rawKey)) {
    return Buffer.from(rawKey, 'hex');
  }
  return crypto.createHash('sha256').update(rawKey).digest();
}

function currentRawKey(): string {
  const key = resolveAppKek(process.env.APP_KEK, process.env.NODE_ENV);
  if (!key) throw new Error('APP_KEK debe configurarse para cifrar secretos en producción.');
  return key;
}

/**
 * Cifrador explícito compartido por procesos institucionales y de plataforma.
 * Conserva exactamente el bundle AES-256-GCM que ya consume el runtime.
 */
export function createAppSecretCipher(rawKey: string): { encrypt(plaintext: string, keyVersion?: number): string; decrypt(bundle: string): string } {
  const kek = deriveKekBuffer(rawKey);
  return {
    encrypt(plaintext: string, keyVersion: number = CURRENT_KEY_VERSION): string {
      if (!plaintext || typeof plaintext !== 'string') return '';
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
      let encrypted = cipher.update(plaintext, 'utf8', 'hex');
      encrypted += cipher.final('hex');
      return `v${keyVersion}:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;
    },
    decrypt(bundle: string): string {
      if (!bundle || typeof bundle !== 'string') return '';
      const parts = bundle.split(':');
      if (parts.length !== 4 || !/^v\d+$/.test(parts[0]) || !/^[0-9a-f]{24}$/i.test(parts[1]) ||
          !/^[0-9a-f]{32}$/i.test(parts[2]) || !/^(?:[0-9a-f]{2})*$/i.test(parts[3])) {
        throw new Error('Formato de bundle de cifrado inválido.');
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', kek, Buffer.from(parts[1], 'hex'));
      decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
      let decrypted = decipher.update(parts[3], 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    }
  };
}

/**
 * Cifra un texto plano utilizando AES-256-GCM.
 * Formato del bundle resultante: `v<version>:<iv_hex>:<authTag_hex>:<ciphertext_hex>`
 */
export function encrypt(plaintext: string, keyVersion: number = CURRENT_KEY_VERSION): string {
  return createAppSecretCipher(currentRawKey()).encrypt(plaintext, keyVersion);
}

/**
 * Descifra un bundle cifrado con AES-256-GCM.
 */
export function decrypt(bundle: string): string {
  return createAppSecretCipher(currentRawKey()).decrypt(bundle);
}
