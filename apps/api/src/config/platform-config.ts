import { resolveAppKek, resolveTenantAiKeyring, resolveTenantAiWriteFormat, type TenantAiKeyring, type TenantAiWriteFormat } from './app-kek.js';

export interface PlatformConfig {
  port: number;
  host: string;
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  controlSchema: string;
  jwtSecret: string;
  /** Reuse the institutional APP_KEK only for encrypting tenant secrets; never used for session signing. */
  appKek?: string;
  tenantAiKeyring?: TenantAiKeyring;
  tenantAiWriteFormat: TenantAiWriteFormat;
  allowedOrigins: string[];
  secureCookies: boolean;
  accessTtlSeconds: number;
  sessionTtlMs: number;
}

const SECRET_MIN_BYTES = 32;
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function loadPlatformConfig(env: Record<string, string | undefined> = process.env): PlatformConfig {
  if (env.NODE_ENV && !['development', 'test', 'production'].includes(env.NODE_ENV)) throw new Error('NODE_ENV de plataforma debe ser development, test o production.');
  const nodeEnv = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development';
  const databaseUrl = env.PLATFORM_DATABASE_URL?.trim();
  const jwtSecret = env.PLATFORM_JWT_SECRET || '';
  const controlSchema = env.PLATFORM_CONTROL_SCHEMA?.trim() || 'platform_control';
  const allowedOrigins = (env.PLATFORM_ALLOWED_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000')
    .split(',').map((origin) => origin.trim()).filter(Boolean);
  const port = Number(env.PLATFORM_PORT || 3001);
  const accessTtlSeconds = Number(env.PLATFORM_ACCESS_TTL_SECONDS || 600);
  const sessionTtlMs = Number(env.PLATFORM_SESSION_TTL_MS || 8 * 60 * 60 * 1000);
  const tenantAiKeyring = resolveTenantAiKeyring(env.TENANT_AI_KEYRING_JSON, env.TENANT_AI_ACTIVE_KEY_ID);
  const tenantAiWriteFormat = resolveTenantAiWriteFormat(env.TENANT_AI_WRITE_FORMAT, tenantAiKeyring);

  if (!databaseUrl) throw new Error('PLATFORM_DATABASE_URL es obligatoria; no hay fallback al pool institucional.');
  try { new URL(databaseUrl); } catch { throw new Error('PLATFORM_DATABASE_URL debe ser una URL PostgreSQL válida.'); }
  if (Buffer.byteLength(jwtSecret, 'utf8') < SECRET_MIN_BYTES) throw new Error('PLATFORM_JWT_SECRET debe contener al menos 32 bytes aleatorios.');
  if (jwtSecret === env.JWT_SECRET || jwtSecret === env.SESSION_SECRET) throw new Error('PLATFORM_JWT_SECRET debe ser independiente de los secretos institucionales.');
  if (/^(.)\1{31,}$/.test(jwtSecret)) throw new Error('PLATFORM_JWT_SECRET no puede ser un valor repetido.');
  if (!SCHEMA_RE.test(controlSchema)) throw new Error('PLATFORM_CONTROL_SCHEMA no es un identificador de esquema permitido.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PLATFORM_PORT inválido.');
  if (!Number.isInteger(accessTtlSeconds) || accessTtlSeconds < 60 || accessTtlSeconds > 1800) throw new Error('PLATFORM_ACCESS_TTL_SECONDS inválido.');
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 15 * 60_000 || sessionTtlMs > 24 * 60 * 60_000) throw new Error('PLATFORM_SESSION_TTL_MS inválido.');
  for (const origin of allowedOrigins) {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error(`Origen permitido inválido: ${origin}`);
    if (nodeEnv === 'production' && url.protocol !== 'https:') throw new Error('Los orígenes de plataforma en producción deben usar HTTPS.');
  }
  if (nodeEnv === 'production' && /^(test|change-me|example|default)/i.test(jwtSecret)) throw new Error('PLATFORM_JWT_SECRET de prueba o ejemplo no está permitido en producción.');

  return {
    port, host: env.PLATFORM_HOST || '127.0.0.1', nodeEnv, databaseUrl, controlSchema, jwtSecret,
    appKek: resolveAppKek(env.APP_KEK, nodeEnv),
    tenantAiKeyring,
    tenantAiWriteFormat,
    allowedOrigins, secureCookies: nodeEnv === 'production' || env.PLATFORM_COOKIE_SECURE === 'true',
    accessTtlSeconds, sessionTtlMs
  };
}
