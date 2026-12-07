import * as jose from 'jose';
import type { Response, Request } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export interface TokenPayload {
  sub: string;
  tid: string;
  role: string;
  sid?: string;
  email?: string;
  [key: string]: unknown;
}

export interface VerifiedToken extends TokenPayload {
  iss: string;
  aud: string;
  exp: number;
  iat: number;
}

export type KeyStatus = 'active' | 'retired' | 'revoked';

export interface KeyEntry {
  kid: string;
  status: KeyStatus;
  createdAt: number;
  retiredAt?: number;
  expiresAt?: number;
  publicKey: any;
  privateKey?: any;
  publicJwk?: jose.JWK;
  privateJwk?: jose.JWK;
}

export interface StoredKeyEntry {
  kid: string;
  status: KeyStatus;
  createdAt: number;
  retiredAt?: number;
  expiresAt?: number;
  publicJwk: jose.JWK;
  privateJwk?: jose.JWK;
}

const ISSUER = 'agente-tt';
const AUDIENCE = 'plataforma-pedagogica';
const ACCESS_TOKEN_EXPIRY = '15m';

// Ventana de gracia para claves retiradas: 24 horas por defecto
export const DEFAULT_ROTATION_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;
let rotationGracePeriodMs = DEFAULT_ROTATION_GRACE_PERIOD_MS;

export function setRotationGracePeriodMs(ms: number): void {
  rotationGracePeriodMs = ms;
}

// Almacén en memoria del Keyring
let keyring: Map<string, KeyEntry> = new Map();
let isInitialized = false;

// Ruta de persistencia por defecto para entornos dev/test
const DEV_KEYRING_DIR = path.resolve(process.cwd(), '.keys');
const DEV_KEYRING_FILE = path.join(DEV_KEYRING_DIR, 'dev-keyring.json');

/**
 * Genera una nueva entrada de clave Ed25519 con kid y JWKs asociados.
 */
export async function generateKeyEntry(
  kid: string,
  status: KeyStatus = 'active'
): Promise<KeyEntry> {
  const { publicKey, privateKey } = await jose.generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const publicJwk = await jose.exportJWK(publicKey);
  const privateJwk = await jose.exportJWK(privateKey);
  publicJwk.kid = kid;
  privateJwk.kid = kid;

  return {
    kid,
    status,
    createdAt: Date.now(),
    publicKey,
    privateKey,
    publicJwk,
    privateJwk
  };
}

/**
 * Convierte un StoredKeyEntry (con JWKs serializables) a KeyEntry listo para jose.
 */
export async function hydrateKeyEntry(stored: StoredKeyEntry): Promise<KeyEntry> {
  const publicKey = (await jose.importJWK(stored.publicJwk, 'EdDSA')) as any;
  let privateKey: any | undefined;
  if (stored.privateJwk) {
    privateKey = (await jose.importJWK(stored.privateJwk, 'EdDSA')) as any;
  }

  return {
    kid: stored.kid,
    status: stored.status,
    createdAt: stored.createdAt,
    retiredAt: stored.retiredAt,
    expiresAt: stored.expiresAt,
    publicKey,
    privateKey,
    publicJwk: stored.publicJwk,
    privateJwk: stored.privateJwk
  };
}

/**
 * Serializa el Keyring actual a formato JSON seguro para persistencia o inyección.
 */
export function exportKeyringJson(includePrivate: boolean = true): string {
  const entries: StoredKeyEntry[] = [];
  for (const entry of keyring.values()) {
    entries.push({
      kid: entry.kid,
      status: entry.status,
      createdAt: entry.createdAt,
      retiredAt: entry.retiredAt,
      expiresAt: entry.expiresAt,
      publicJwk: entry.publicJwk || {},
      privateJwk: includePrivate ? entry.privateJwk : undefined
    });
  }
  return JSON.stringify(entries, null, 2);
}

/**
 * Inicializa el Keyring desde una cadena JSON de claves serializadas.
 */
export async function loadKeyringFromJson(jsonStr: string): Promise<void> {
  const storedList: StoredKeyEntry[] = JSON.parse(jsonStr);
  keyring.clear();
  for (const stored of storedList) {
    const entry = await hydrateKeyEntry(stored);
    keyring.set(entry.kid, entry);
  }
  isInitialized = true;
}

/**
 * Inicializa o recupera el Keyring garantizando persistencia y consistencia.
 */
export async function ensureKeyring(): Promise<void> {
  if (isInitialized && keyring.size > 0) {
    return;
  }

  const isProd = config.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';

  // 1. Revisar si se inyectó JWT_KEYRING por variable de entorno
  const envKeyring = config.JWT_KEYRING || process.env.JWT_KEYRING;
  if (envKeyring) {
    await loadKeyringFromJson(envKeyring);
    return;
  }

  // 2. En producción, prohibido estrictamente generar claves efímeras al vuelo
  if (isProd) {
    throw new Error(
      'SEGURIDAD CRÍTICA: En producción se requiere un JWT_KEYRING persistente configurado. Prohibidas claves efímeras.'
    );
  }

  // 3. En development / test: intentar cargar desde archivo persistente para que dos procesos y reinicios compartan claves
  try {
    if (fs.existsSync(DEV_KEYRING_FILE)) {
      const content = fs.readFileSync(DEV_KEYRING_FILE, 'utf8');
      await loadKeyringFromJson(content);
      if (keyring.size > 0) return;
    }
  } catch {}

  // 4. Si no existía archivo persistente en dev/test, generar clave inicial y persistirla
  const initialEntry = await generateKeyEntry('k_dev_2026_1', 'active');
  keyring.set(initialEntry.kid, initialEntry);
  isInitialized = true;

  try {
    if (!fs.existsSync(DEV_KEYRING_DIR)) {
      fs.mkdirSync(DEV_KEYRING_DIR, { recursive: true });
    }
    fs.writeFileSync(DEV_KEYRING_FILE, exportKeyringJson(true), 'utf8');
  } catch {}
}

/**
 * Registra o reemplaza una clave en el Keyring.
 */
export function addKeyToKeyring(entry: KeyEntry): void {
  keyring.set(entry.kid, entry);
  isInitialized = true;
}

/**
 * Obtiene todas las entradas del Keyring actual.
 */
export function getKeyring(): KeyEntry[] {
  return Array.from(keyring.values());
}

/**
 * Retira una clave del Keyring (transición active -> retired) con timestamp de retiro.
 */
export function retireKey(kid: string, retiredAt: number = Date.now()): void {
  const entry = keyring.get(kid);
  if (entry) {
    entry.status = 'retired';
    entry.retiredAt = retiredAt;
  }
}

/**
 * Revoca de inmediato una clave del Keyring.
 */
export function revokeKey(kid: string): void {
  const entry = keyring.get(kid);
  if (entry) {
    entry.status = 'revoked';
  }
}

/**
 * Reinicia el Keyring en memoria (usado en tests aislados).
 */
export function resetKeyring(): void {
  keyring.clear();
  isInitialized = false;
  rotationGracePeriodMs = DEFAULT_ROTATION_GRACE_PERIOD_MS;
}

/**
 * Obtiene la clave activa para firma. Si hay más de una, selecciona la más reciente.
 */
async function getActiveSigningKey(): Promise<KeyEntry> {
  await ensureKeyring();
  const activeKeys = Array.from(keyring.values()).filter(
    k => k.status === 'active' && k.privateKey != null
  );

  if (activeKeys.length === 0) {
    throw new Error('NO_ACTIVE_SIGNING_KEY: No hay clave activa disponible para firmar tokens.');
  }

  activeKeys.sort((a, b) => b.createdAt - a.createdAt);
  return activeKeys[0];
}

/**
 * Firma un Access JWT utilizando EdDSA (Ed25519) con claims obligatorios y kid en header.
 */
export async function signAccessToken(
  payload: TokenPayload,
  explicitKeyId?: string,
  customPrivateKey?: any
): Promise<string> {
  await ensureKeyring();

  let signingKey: KeyEntry | undefined;
  if (explicitKeyId) {
    signingKey = keyring.get(explicitKeyId);
    if (!signingKey || !signingKey.privateKey) {
      throw new Error(`SIGNING_KEY_NOT_FOUND: No se encontró la clave privada con kid ${explicitKeyId}`);
    }
  } else {
    signingKey = await getActiveSigningKey();
  }

  const privateKey = customPrivateKey || signingKey.privateKey!;
  const kid = explicitKeyId || signingKey.kid;

  return new jose.SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'EdDSA', kid, typ: 'JWT' })
    .setSubject(payload.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(ACCESS_TOKEN_EXPIRY)
    .sign(privateKey);
}

/**
 * Verifica un Access JWT, asegurando alg EdDSA, kid reconocido, iss, aud, no revocación ni retiro fuera de gracia.
 */
export async function verifyAccessToken(
  token: string,
  customPublicKey?: any
): Promise<VerifiedToken> {
  if (!token || typeof token !== 'string') {
    const err = new Error('TOKEN_MISSING');
    (err as any).code = 'TOKEN_MISSING';
    throw err;
  }

  await ensureKeyring();

  try {
    // 1. Decodificar header protegido para inspeccionar alg y kid
    const header = jose.decodeProtectedHeader(token);
    if (header.alg !== 'EdDSA') {
      const err = new Error('TOKEN_ALGORITHM_INVALID: Solo se permite EdDSA (Ed25519)');
      (err as any).code = 'TOKEN_ALGORITHM_INVALID';
      throw err;
    }

    let publicKey = customPublicKey;

    if (!publicKey) {
      const kid = header.kid;
      if (!kid) {
        const err = new Error('TOKEN_KID_MISSING: El encabezado del token no contiene kid');
        (err as any).code = 'TOKEN_KID_MISSING';
        throw err;
      }

      const keyEntry = keyring.get(kid);
      if (!keyEntry) {
        const err = new Error(`KEY_NOT_FOUND: Clave ${kid} no encontrada en el keyring`);
        (err as any).code = 'KEY_NOT_FOUND';
        throw err;
      }

      // Validar estado de la clave
      if (keyEntry.status === 'revoked') {
        const err = new Error(`KEY_REVOKED: La clave ${kid} fue revocada`);
        (err as any).code = 'KEY_REVOKED';
        throw err;
      }

      if (keyEntry.status === 'retired') {
        const retiredAt = keyEntry.retiredAt || keyEntry.createdAt;
        const elapsed = Date.now() - retiredAt;
        if (elapsed > rotationGracePeriodMs) {
          const err = new Error(
            `KEY_RETIRED: La clave ${kid} fue retirada y expiró su ventana de rotación (${elapsed}ms > ${rotationGracePeriodMs}ms)`
          );
          (err as any).code = 'KEY_RETIRED';
          throw err;
        }
      }

      publicKey = keyEntry.publicKey;
    }

    // 2. Verificar firma y claims estándar
    const { payload, protectedHeader } = await jose.jwtVerify(token, publicKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['EdDSA']
    });

    if (protectedHeader.alg !== 'EdDSA') {
      throw new Error('TOKEN_ALGORITHM_INVALID');
    }

    if (!payload.sub || !payload.tid) {
      throw new Error('TOKEN_CLAIMS_INCOMPLETE');
    }

    return payload as unknown as VerifiedToken;
  } catch (err: unknown) {
    const error = err as Error;
    if (error.name === 'JWTExpired' || error.message.includes('expired')) {
      const e = new Error('TOKEN_EXPIRED');
      (e as any).code = 'TOKEN_EXPIRED';
      throw e;
    }
    const e = new Error(`TOKEN_INVALID: ${error.message}`);
    (e as any).code = (error as any).code || 'TOKEN_INVALID';
    throw e;
  }
}

/**
 * Establece cookies seguras para autenticación.
 */
export function setAuthCookies(
  res: Response,
  options: {
    accessToken: string;
    refreshToken: string;
    /** Untrusted routing hint only; the persisted refresh token remains the credential. */
    tenantId: string;
    /** Pilot sessions may never outlive their absolute DB deadline. */
    absoluteExpiresAt?: number;
    isProduction?: boolean;
    cookiePrefix?: boolean;
  }
): void {
  const isProd = options.isProduction ?? (config.NODE_ENV === 'production' || process.env.NODE_ENV === 'production');
  const namePrefix = isProd && options.cookiePrefix !== false ? '__Host-' : '';
  const tenantHintCookieName = `${namePrefix}th`;
  const tenantId = typeof options.tenantId === 'string' ? options.tenantId.trim() : '';
  if (!tenantId) throw new Error('La sesión requiere el identificador tenant para enrutar la renovación.');
  const refreshMaxAge = options.absoluteExpiresAt === undefined
    ? 30 * 24 * 60 * 60 * 1000
    : Math.min(30 * 24 * 60 * 60 * 1000, Number(options.absoluteExpiresAt) - Date.now());
  if (!Number.isSafeInteger(refreshMaxAge) || refreshMaxAge <= 0) {
    throw new Error('La sesión expiró antes de emitir sus cookies.');
  }

  const atCookieName = `${namePrefix}at`;
  const rtCookieName = `${namePrefix}rt`;

  res.cookie(atCookieName, options.accessToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: Math.min(15 * 60 * 1000, refreshMaxAge) // Access token nunca supera el límite de sesión.
  });

  res.cookie(rtCookieName, options.refreshToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: refreshMaxAge
  });

  res.cookie(tenantHintCookieName, tenantId, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: refreshMaxAge
  });
}

/**
 * Elimina las cookies de autenticación.
 */
export function clearAuthCookies(
  res: Response,
  options: {
    isProduction?: boolean;
    cookiePrefix?: boolean;
  } = {}
): void {
  const isProd = options.isProduction ?? (config.NODE_ENV === 'production' || process.env.NODE_ENV === 'production');
  const namePrefix = isProd && options.cookiePrefix !== false ? '__Host-' : '';

  const atCookieName = `${namePrefix}at`;
  const rtCookieName = `${namePrefix}rt`;
  const tenantHintCookieName = `${namePrefix}th`;

  res.clearCookie(atCookieName, { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie(rtCookieName, { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie(tenantHintCookieName, { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie('at', { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie('rt', { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie('th', { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie('__Host-at', { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie('__Host-rt', { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
  res.clearCookie('__Host-th', { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
}

/**
 * Extrae el access token desde Authorization header o cookies.
 */
export function extractAccessToken(req: Request): string | null {
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7).trim();
  }

  const cookies = req.cookies || {};
  if (cookies['__Host-at']) return cookies['__Host-at'];
  if (cookies['at']) return cookies['at'];

  const rawCookieHeader = req.headers?.cookie;
  if (rawCookieHeader) {
    const parts = rawCookieHeader.split(';').map(p => p.trim());
    for (const part of parts) {
      if (part.startsWith('__Host-at=')) return decodeURIComponent(part.substring('__Host-at='.length));
      if (part.startsWith('at=')) return decodeURIComponent(part.substring('at='.length));
    }
  }

  return null;
}
