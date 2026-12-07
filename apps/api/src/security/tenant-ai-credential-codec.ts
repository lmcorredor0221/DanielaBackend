import crypto from 'node:crypto';
import { createAppSecretCipher } from './crypto.js';
import type { TenantAiKeyring } from '../config/app-kek.js';

export interface TenantAiCredentialContext {
  tenantId: string;
  provider: string;
  field: string;
}

export interface TenantAiCredentialCodecOptions {
  keyring?: TenantAiKeyring;
  legacyAppKek?: string;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const AAD_DOMAIN = 'daniela/tenant-ai-credential/aiv2';

function associatedData(context: TenantAiCredentialContext): Buffer {
  for (const name of ['tenantId', 'provider', 'field'] as const) {
    const value = context?.[name];
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256) {
      throw new Error('Contexto de credencial IA incompleto.');
    }
  }
  return Buffer.from(JSON.stringify([AAD_DOMAIN, context.tenantId, context.provider, context.field]), 'utf8');
}

function requireKey(keyring: TenantAiKeyring | undefined, keyId: string): Buffer {
  const key = keyring?.getKey(keyId);
  if (!key || key.length !== KEY_BYTES) {
    key?.fill(0);
    throw new Error('Clave de cifrado IA no disponible.');
  }
  return key;
}

export function createTenantAiCredentialCodec(options: TenantAiCredentialCodecOptions) {
  return {
    encrypt(plaintext: string, context: TenantAiCredentialContext): string {
      if (typeof plaintext !== 'string' || plaintext.length === 0) throw new Error('La credencial IA debe ser texto no vacío.');
      const keyring = options.keyring;
      if (!keyring || !KEY_ID_RE.test(keyring.activeKeyId)) throw new Error('Keyring de credenciales IA no configurado.');
      const key = requireKey(keyring, keyring.activeKeyId);
      try {
        const iv = crypto.randomBytes(IV_BYTES);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
        cipher.setAAD(associatedData(context));
        const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        return `aiv2:${keyring.activeKeyId}:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
      } finally {
        key.fill(0);
      }
    },
    decrypt(bundle: string, context: TenantAiCredentialContext): string {
      associatedData(context);
      if (typeof bundle !== 'string') throw new Error('Formato de credencial IA inválido.');
      if (/^v\d+:/.test(bundle)) {
        if (!bundle.startsWith('v1:') || !options.legacyAppKek) throw new Error('Formato legacy de credencial IA no disponible.');
        try { return createAppSecretCipher(options.legacyAppKek).decrypt(bundle); }
        catch { throw new Error('No fue posible descifrar la credencial IA.'); }
      }

      const parts = bundle.split(':');
      if (parts.length !== 5 || parts[0] !== 'aiv2' || !KEY_ID_RE.test(parts[1]) ||
          !/^[0-9a-f]{24}$/i.test(parts[2]) || !/^[0-9a-f]{32}$/i.test(parts[3]) ||
          !/^(?:[0-9a-f]{2})+$/i.test(parts[4])) {
        throw new Error('Formato de credencial IA inválido.');
      }

      const key = requireKey(options.keyring, parts[1]);
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'hex'), { authTagLength: TAG_BYTES });
        decipher.setAAD(associatedData(context));
        decipher.setAuthTag(Buffer.from(parts[3], 'hex'));
        return Buffer.concat([decipher.update(parts[4], 'hex'), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('No fue posible descifrar la credencial IA.');
      } finally {
        key.fill(0);
      }
    }
  };
}
