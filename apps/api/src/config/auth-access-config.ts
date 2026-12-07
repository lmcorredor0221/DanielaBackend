import { isIP } from 'node:net';

export type AuthAccessPurpose = 'IP_PER_MINUTE' | 'EMAIL_PER_HOUR' | 'RESEND_PER_MINUTE' | 'FLOW_VERIFY' | 'GLOBAL_SENDS_PER_HOUR';

export interface AuthAccessLimitsConfig {
  ipPerMinute: number;
  emailPerHour: number;
  resendPerMinute: number;
  verifyPerFlow: number;
  globalSendsPerHour: number;
}

export interface AuthAccessConfig {
  discoveryEnabled: boolean;
  publicAuthOrigins: readonly string[];
  activeHmacKeyId: string | null;
  hmacKeyring: ReadonlyMap<string, Buffer>;
  limits: AuthAccessLimitsConfig;
}

export interface AuthEmailDeliveryWorkerConfig {
  enabled: boolean;
  sendEnabled: boolean;
  databaseUrl: string | null;
  activeKeyId: string | null;
  keyring: ReadonlyMap<string, Buffer>;
  mail: AuthMailTransportConfig;
}

/** Minimal API-side codec material; deliberately excludes SMTP and worker DB credentials. */
export interface AuthEmailDeliveryCodecConfig {
  activeKeyId: string | null;
  keyring: ReadonlyMap<string, Buffer>;
}

export type AuthMailTransportConfig =
  | { status: 'disabled' | 'not_configured' | 'misconfigured'; reasonCode: string }
  | {
      status: 'configured';
      host: string;
      port: 465 | 587;
      user: string;
      pass: string;
      from: string;
      tlsServername: string;
      tlsCa?: string;
      connectionTimeoutMs: number;
      greetingTimeoutMs: number;
      socketTimeoutMs: number;
    };

const DEFAULT_LIMITS: AuthAccessLimitsConfig = {
  ipPerMinute: 20,
  emailPerHour: 5,
  resendPerMinute: 1,
  verifyPerFlow: 5,
  globalSendsPerHour: 1000
};

const KEY_LIMITS: Record<keyof AuthAccessLimitsConfig, number> = {
  ipPerMinute: 20,
  emailPerHour: 5,
  resendPerMinute: 1,
  verifyPerFlow: 5,
  globalSendsPerHour: 1000
};

function parseBoolean(value: string | undefined): boolean {
  if (value === undefined || value === '') return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('AUTH_ACCESS_DISCOVERY_ENABLED must be true or false');
}

function parseOrigins(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const values = raw.split(',').map(value => value.trim()).filter(Boolean);
  const origins = new Set<string>();
  for (const value of values) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new Error('PUBLIC_AUTH_ORIGIN contains an invalid URL'); }
    const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
    if ((parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) ||
        parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('PUBLIC_AUTH_ORIGIN must contain HTTPS origins, or loopback HTTP origins, without paths or credentials');
    }
    origins.add(parsed.origin);
  }
  return [...origins];
}

function parseLimits(raw: string | undefined): AuthAccessLimitsConfig {
  if (!raw) return { ...DEFAULT_LIMITS };
  let input: unknown;
  try { input = JSON.parse(raw); } catch { throw new Error('AUTH_ACCESS_LIMITS_JSON is invalid JSON'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('AUTH_ACCESS_LIMITS_JSON must be an object');
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(key => !(key in DEFAULT_LIMITS))) throw new Error('AUTH_ACCESS_LIMITS_JSON contains an unknown limit');
  const result = { ...DEFAULT_LIMITS };
  for (const key of keys as (keyof AuthAccessLimitsConfig)[]) {
    const value = record[key];
    if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > KEY_LIMITS[key]) {
      throw new Error(`AUTH_ACCESS_LIMITS_JSON.${key} must be an integer within the safe ceiling`);
    }
    result[key] = value as number;
  }
  return result;
}

/** Parses only the PoC access policy; it deliberately has no tenant/default-tenant fallback. */
export function loadAuthAccessConfig(env: Record<string, string | undefined> = process.env): AuthAccessConfig {
  const discoveryEnabled = parseBoolean(env.AUTH_ACCESS_DISCOVERY_ENABLED);
  const publicAuthOrigins = parseOrigins(env.PUBLIC_AUTH_ORIGIN);
  const limits = parseLimits(env.AUTH_ACCESS_LIMITS_JSON);
  const rawKeys = env.AUTH_ACCESS_HMAC_KEYS_JSON;
  const activeHmacKeyId = env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID?.trim() || null;
  const hmacKeyring = new Map<string, Buffer>();

  if (rawKeys) {
    let parsed: unknown;
    try { parsed = JSON.parse(rawKeys); } catch { throw new Error('AUTH_ACCESS_HMAC_KEYS_JSON is invalid JSON'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AUTH_ACCESS_HMAC_KEYS_JSON must be an object');
    for (const [id, encoded] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || typeof encoded !== 'string' || !/^(?:[a-fA-F0-9]{64,}|[A-Za-z0-9+/]{43,}={0,2})$/.test(encoded)) {
        throw new Error('AUTH_ACCESS_HMAC_KEYS_JSON contains an invalid key entry');
      }
      const key = /^[a-fA-F0-9]+$/.test(encoded) ? Buffer.from(encoded, 'hex') : Buffer.from(encoded, 'base64');
      if (key.length < 32) throw new Error('Each auth access HMAC key must contain at least 32 bytes');
      hmacKeyring.set(id, key);
    }
  }

  if (activeHmacKeyId && !hmacKeyring.has(activeHmacKeyId)) throw new Error('Active auth access HMAC key id is not present in the keyring');
  if ((rawKeys && !activeHmacKeyId) || (!rawKeys && activeHmacKeyId)) throw new Error('Auth access HMAC keyring and active key id must be configured together');
  if (discoveryEnabled && (!publicAuthOrigins.length || !activeHmacKeyId || !hmacKeyring.size)) {
    throw new Error('Enabling email discovery requires explicit public origins and an explicit HMAC keyring');
  }

  return { discoveryEnabled, publicAuthOrigins, activeHmacKeyId, hmacKeyring, limits };
}

const AUTH_MAIL_DEFAULT_TIMEOUT_MS = 5_000;
const AUTH_MAIL_MAX_TIMEOUT_MS = 10_000;

function safeMailHost(value: string): boolean {
  return value.length <= 253 &&
    !/[\s/@\\:]/.test(value) &&
    value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function boundedMailTimeout(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return AUTH_MAIL_DEFAULT_TIMEOUT_MS;
  if (!/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1_000 && parsed <= AUTH_MAIL_MAX_TIMEOUT_MS ? parsed : null;
}

/**
 * Loads platform-owned SMTP configuration for authentication messages only.
 * Invalid/missing mail configuration is represented as a safe status so it
 * cannot prevent LOCAL, OIDC, or manual pilot access from starting.
 */
export function loadAuthMailTransportConfig(env: Record<string, string | undefined> = process.env): AuthMailTransportConfig {
  const enabled = env.AUTH_MAIL_ENABLED?.trim();
  if (enabled === undefined || enabled === '' || enabled === 'false') {
    return { status: 'disabled', reasonCode: 'AUTH_MAIL_DISABLED' };
  }
  if (enabled !== 'true') return { status: 'misconfigured', reasonCode: 'AUTH_MAIL_ENABLED_INVALID' };

  const host = env.AUTH_MAIL_HOST?.trim() || '';
  const portRaw = env.AUTH_MAIL_PORT?.trim() || '';
  const user = env.AUTH_MAIL_USER?.trim() || '';
  const pass = env.AUTH_MAIL_PASSWORD || '';
  const from = env.AUTH_MAIL_FROM?.trim() || '';
  if (!host || !portRaw || !user || !pass || !from) {
    return { status: 'not_configured', reasonCode: 'AUTH_MAIL_SETTINGS_MISSING' };
  }

  if (!safeMailHost(host) || /[\r\n]/.test(user) || /[\r\n]/.test(pass) ||
      !/^[^\s<>@,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(from) || /[\r\n]/.test(from)) {
    return { status: 'misconfigured', reasonCode: 'AUTH_MAIL_SETTINGS_INVALID' };
  }
  if (!/^(465|587)$/.test(portRaw)) return { status: 'misconfigured', reasonCode: 'AUTH_MAIL_PORT_UNSUPPORTED' };

  const connectionTimeoutMs = boundedMailTimeout(env.AUTH_MAIL_CONNECTION_TIMEOUT_MS);
  const greetingTimeoutMs = boundedMailTimeout(env.AUTH_MAIL_GREETING_TIMEOUT_MS);
  const socketTimeoutMs = boundedMailTimeout(env.AUTH_MAIL_SOCKET_TIMEOUT_MS);
  if (connectionTimeoutMs === null || greetingTimeoutMs === null || socketTimeoutMs === null) {
    return { status: 'misconfigured', reasonCode: 'AUTH_MAIL_TIMEOUT_INVALID' };
  }

  const tlsServername = env.AUTH_MAIL_TLS_SERVERNAME?.trim() || (isIP(host) === 0 ? host : '');
  if (!tlsServername || !safeMailHost(tlsServername)) {
    return { status: 'misconfigured', reasonCode: 'AUTH_MAIL_TLS_SERVERNAME_INVALID' };
  }
  const tlsCa = env.AUTH_MAIL_TLS_CA_PEM?.trim();
  if (tlsCa && (!tlsCa.startsWith('-----BEGIN CERTIFICATE-----') || !tlsCa.includes('-----END CERTIFICATE-----'))) {
    return { status: 'misconfigured', reasonCode: 'AUTH_MAIL_TLS_CA_INVALID' };
  }

  return {
    status: 'configured', host, port: Number(portRaw) as 465 | 587, user, pass, from,
    tlsServername, ...(tlsCa ? { tlsCa } : {}), connectionTimeoutMs, greetingTimeoutMs, socketTimeoutMs
  };
}

/** Safe capability check for routes; never returns SMTP credentials. */
export function isAuthMailTransportConfigured(env: Record<string, string | undefined> = process.env): boolean {
  // The API process receives a readiness bit from the isolated worker launcher,
  // never the worker's SMTP password or delivery-encryption keyring.
  if (env.AUTH_MAIL_READY === 'true') return true;
  if (env.AUTH_MAIL_READY === 'false') return false;
  return loadAuthMailTransportConfig(env).status === 'configured';
}

/** Platform policy routes consume this non-secret capability bit only. */
export function isAuthMailReadyCapability(env: Record<string, string | undefined> = process.env): boolean {
  return env.AUTH_MAIL_READY === 'true';
}

function parseDeliveryKeyring(rawKeys: string | undefined, activeKeyId: string | undefined): {
  activeKeyId: string | null;
  keyring: Map<string, Buffer>;
} {
  const active = activeKeyId?.trim() || null;
  const keyring = new Map<string, Buffer>();
  if (!rawKeys && !active) return { activeKeyId: null, keyring };
  if (!rawKeys || !active) throw new Error('Auth email delivery keyring and active key id must be configured together');

  let parsed: unknown;
  try { parsed = JSON.parse(rawKeys); } catch { throw new Error('AUTH_ACCESS_DELIVERY_KEYRING_JSON is invalid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AUTH_ACCESS_DELIVERY_KEYRING_JSON must be an object');
  for (const [id, encoded] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || typeof encoded !== 'string') throw new Error('AUTH_ACCESS_DELIVERY_KEYRING_JSON contains an invalid key entry');
    const isHex = /^[a-fA-F0-9]{64}$/.test(encoded);
    const isBase64 = /^[A-Za-z0-9+/]{43}=$/.test(encoded);
    if (!isHex && !isBase64) throw new Error('Each auth email delivery key must be exactly 32 bytes in hex or base64');
    const key = isHex ? Buffer.from(encoded, 'hex') : Buffer.from(encoded, 'base64');
    if (key.length !== 32) throw new Error('Each auth email delivery key must be exactly 32 bytes');
    keyring.set(id, key);
  }
  if (!keyring.has(active)) throw new Error('Active auth email delivery key id is not present in the keyring');
  return { activeKeyId: active, keyring };
}

/** The API needs this keyring only to encrypt queued payloads; it never loads mail transport or worker DB settings. */
export function loadAuthEmailDeliveryCodecConfig(env: Record<string, string | undefined> = process.env): AuthEmailDeliveryCodecConfig {
  return parseDeliveryKeyring(env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID);
}

export function isAuthEmailDeliveryCodecConfigured(env: Record<string, string | undefined> = process.env): boolean {
  try {
    const config = loadAuthEmailDeliveryCodecConfig(env);
    return Boolean(config.activeKeyId && config.keyring.size);
  } catch {
    return false;
  }
}

function parseWorkerDatabaseUrl(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error('AUTH_ACCESS_MAIL_DATABASE_URL is invalid'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      decodeURIComponent(parsed.username) !== 'auth_mail_executor_login' ||
      !parsed.hostname || !parsed.pathname || parsed.pathname === '/' || parsed.hash) {
    throw new Error('AUTH_ACCESS_MAIL_DATABASE_URL must use the dedicated auth_mail_executor_login principal');
  }
  return raw;
}

/**
 * Reads secrets only for the isolated authentication-mail worker. The API must
 * use AUTH_MAIL_READY and must not load this secret-bearing configuration.
 */
export function loadAuthEmailDeliveryWorkerConfig(env: Record<string, string | undefined> = process.env): AuthEmailDeliveryWorkerConfig {
  const enabledValue = env.AUTH_ACCESS_MAIL_WORKER_ENABLED;
  if (enabledValue !== undefined && enabledValue !== '' && enabledValue !== 'true' && enabledValue !== 'false') {
    throw new Error('AUTH_ACCESS_MAIL_WORKER_ENABLED must be true or false');
  }
  const enabled = enabledValue === 'true';
  const databaseUrl = parseWorkerDatabaseUrl(env.AUTH_ACCESS_MAIL_DATABASE_URL);
  const sendEnabled = env.AUTH_MAIL_ENABLED === 'true';
  const parsedKeys = sendEnabled
    ? parseDeliveryKeyring(env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID)
    : { activeKeyId: null, keyring: new Map<string, Buffer>() };
  const mail = loadAuthMailTransportConfig(env);
  if (enabled) {
    if (!databaseUrl) throw new Error('AUTH_ACCESS_MAIL_DATABASE_URL is required; no DATABASE_URL fallback is allowed');
    if (mail.status === 'misconfigured' && mail.reasonCode === 'AUTH_MAIL_ENABLED_INVALID') {
      throw new Error('AUTH_MAIL_ENABLED must be true or false');
    }
    if (sendEnabled) {
      if (env.AUTH_ACCESS_DISCOVERY_ENABLED !== 'true') throw new Error('Auth mail sending requires AUTH_ACCESS_DISCOVERY_ENABLED=true');
      if (!parsedKeys.activeKeyId || parsedKeys.keyring.size === 0) throw new Error('Auth email delivery requires a dedicated AES keyring');
      if (mail.status !== 'configured') throw new Error(`Auth mail worker transport is unavailable: ${mail.reasonCode}`);
    }
  }
  return { enabled, sendEnabled, databaseUrl, activeKeyId: parsedKeys.activeKeyId, keyring: parsedKeys.keyring, mail };
}
