/**
 * Resolución compartida de la clave que cifra secretos institucionales.
 * En desarrollo/pruebas conserva la clave histórica para no invalidar ciphertext;
 * producción nunca recibe un fallback implícito.
 */
export const DEVELOPMENT_APP_KEK = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export type TenantAiWriteFormat = 'v1' | 'aiv2';

/** Key material is held in a closure so serializing runtime config cannot expose it. */
export interface TenantAiKeyring {
  readonly activeKeyId: string;
  getKey(keyId: string): Buffer | undefined;
}

export function resolveAppKek(value: string | undefined, nodeEnv: string | undefined): string | undefined {
  const key = value === undefined ? (nodeEnv === 'production' ? undefined : DEVELOPMENT_APP_KEK) : value;
  if (key !== undefined && Buffer.byteLength(key, 'utf8') < 32) {
    throw new Error('APP_KEK debe contener al menos 32 bytes para cifrar secretos de configuración.');
  }
  return key;
}

const TENANT_AI_KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function resolveTenantAiKeyring(serialized: string | undefined, activeKeyId: string | undefined): TenantAiKeyring | undefined {
  const json = serialized?.trim();
  const active = activeKeyId?.trim();
  if (!json && !active) return undefined;
  if (!json || !active) throw new Error('TENANT_AI_KEYRING_JSON y TENANT_AI_ACTIVE_KEY_ID deben configurarse juntos.');

  let parsed: unknown;
  try { parsed = JSON.parse(json); }
  catch { throw new Error('TENANT_AI_KEYRING_JSON debe ser un objeto JSON válido.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('TENANT_AI_KEYRING_JSON debe ser un objeto no vacío de keyId a clave hexadecimal.');
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) throw new Error('TENANT_AI_KEYRING_JSON debe contener al menos una clave.');
  const keys = new Map<string, Buffer>();
  for (const [keyId, value] of entries) {
    if (!TENANT_AI_KEY_ID_RE.test(keyId)) throw new Error('TENANT_AI_KEYRING_JSON contiene un keyId inválido.');
    if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error('Cada clave TENANT_AI_KEYRING_JSON debe tener exactamente 64 caracteres hexadecimales.');
    }
    keys.set(keyId, Buffer.from(value, 'hex'));
  }
  if (!TENANT_AI_KEY_ID_RE.test(active) || !keys.has(active)) {
    throw new Error('TENANT_AI_ACTIVE_KEY_ID debe identificar una clave existente del keyring.');
  }

  return Object.freeze({
    activeKeyId: active,
    getKey(keyId: string): Buffer | undefined {
      const key = keys.get(keyId);
      return key ? Buffer.from(key) : undefined;
    }
  });
}

export function resolveTenantAiWriteFormat(value: string | undefined, keyring: TenantAiKeyring | undefined): TenantAiWriteFormat {
  const format = value?.trim() || 'v1';
  if (format !== 'v1' && format !== 'aiv2') throw new Error('TENANT_AI_WRITE_FORMAT debe ser v1 o aiv2.');
  if (format === 'aiv2' && !keyring) throw new Error('TENANT_AI_WRITE_FORMAT=aiv2 requiere un keyring IA válido y una clave activa.');
  return format;
}
