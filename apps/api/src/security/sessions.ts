import crypto from 'node:crypto';
import type pg from 'pg';
import { newId } from '../util/ids.js';
import { withTenant } from '../db/tenant-context.js';
import type { TenantAuthMethod, TenantAuthProofChannel } from './tenant-auth-policy.js';

export interface SessionRecord {
  id: string;
  tenant_id: string;
  user_id: string;
  family_id: string;
  refresh_token_hash: string;
  user_agent?: string;
  ip_address?: string;
  expires_at: number;
  revoked: boolean;
  created_at: number;
  last_used_at?: number;
  auth_method: TenantAuthMethod;
  auth_policy_version: number;
  auth_provider_id?: string | null;
  proof_channel?: TenantAuthProofChannel | null;
  poc_policy_version?: number | null;
  absolute_expires_at?: number | null;
}

export interface SessionResult {
  session: SessionRecord;
  rawRefreshToken: string;
}

const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días

async function withSessionTenant<T>(
  clientOrPool: pg.Pool | pg.PoolClient,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  if (typeof (clientOrPool as pg.PoolClient).release === 'function') {
    return fn(clientOrPool as pg.PoolClient);
  }
  if (typeof (clientOrPool as pg.Pool).connect === 'function') {
    return withTenant(clientOrPool as pg.Pool, tenantId, fn);
  }
  return fn(clientOrPool as pg.PoolClient);
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function generateRawRefreshToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Crea una nueva sesión inicial con una nueva familia de rotación.
 */
export async function createSession(
  clientOrPool: pg.Pool | pg.PoolClient,
  params: {
    tenantId: string;
    userId: string;
    userAgent?: string;
    ipAddress?: string;
    familyId?: string;
    authMethod?: Exclude<TenantAuthMethod, 'LEGACY'>;
    authPolicyVersion?: number;
    authProviderId?: string;
    proofChannel?: TenantAuthProofChannel;
    pocPolicyVersion?: number;
    absoluteExpiresAt?: number;
  }
): Promise<SessionResult> {
  const sessionId = newId('ses_auth');
  const familyId = params.familyId || newId('fam');
  const rawRefreshToken = generateRawRefreshToken();
  const tokenHash = hashRefreshToken(rawRefreshToken);
  const now = Date.now();
  const authMethod = params.authMethod || 'LOCAL';
  let expiresAt = now + REFRESH_TOKEN_TTL_MS;
  if (authMethod === 'POC_ACCESS') {
    const absoluteExpiresAt = Number(params.absoluteExpiresAt);
    if (!['EMAIL_OTP', 'EMAIL_LINK', 'ADMIN_HANDOFF'].includes(String(params.proofChannel)) ||
        !Number.isSafeInteger(params.pocPolicyVersion) || Number(params.pocPolicyVersion) < 1 ||
        !Number.isSafeInteger(absoluteExpiresAt) || absoluteExpiresAt <= now || absoluteExpiresAt > now + 8 * 60 * 60 * 1000) {
      throw Object.assign(new Error('La sesión piloto requiere procedencia y expiración absoluta válidas.'), { code: 'INVALID_POC_SESSION_PROVENANCE' });
    }
    expiresAt = absoluteExpiresAt;
  } else if (params.proofChannel || params.pocPolicyVersion !== undefined || params.absoluteExpiresAt !== undefined) {
    throw Object.assign(new Error('Los metadatos de sesión piloto no aplican a este método de acceso.'), { code: 'INVALID_POC_SESSION_PROVENANCE' });
  }

  return withSessionTenant(clientOrPool, params.tenantId, async (client) => {
    const res = await client.query(
      `INSERT INTO auth_sessions (
        id, tenant_id, user_id, family_id, refresh_token_hash,
        user_agent, ip_address, expires_at, revoked, created_at, last_used_at,
        auth_method, auth_policy_version, auth_provider_id,
        proof_channel, poc_policy_version, absolute_expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *;`,
      [
        sessionId,
        params.tenantId,
        params.userId,
        familyId,
        tokenHash,
        params.userAgent || null,
        params.ipAddress || null,
        expiresAt,
        now,
        authMethod,
        params.authPolicyVersion || 1,
        params.authProviderId || null,
        authMethod === 'POC_ACCESS' ? params.proofChannel : null,
        authMethod === 'POC_ACCESS' ? params.pocPolicyVersion : null,
        authMethod === 'POC_ACCESS' ? params.absoluteExpiresAt : null
      ]
    );

    return {
      session: res.rows[0],
      rawRefreshToken
    };
  });
}

/**
 * Rota un refresh token de forma estrictamente atómica.
 * Ante refresh concurrentes, sólo una ejecución logra consumir el token.
 * La segunda ejecución detecta reutilización (TOKEN_REUSE_DETECTED) y revoca toda la familia.
 */
export async function rotateSession(
  clientOrPool: pg.Pool | pg.PoolClient,
  params: {
    tenantId: string;
    rawRefreshToken: string;
    userAgent?: string;
    ipAddress?: string;
  }
): Promise<SessionResult> {
  type RotationOutcome = { result: SessionResult } | { error: Error & { code?: string } };
  const outcome = await withSessionTenant(clientOrPool, params.tenantId, async (client): Promise<RotationOutcome> => {
    const tokenHash = hashRefreshToken(params.rawRefreshToken);
    const now = Date.now();

    // Consumo atómico: sólo una rotación concurrente puede consumir el token.
    const updateRes = await client.query(
      `UPDATE auth_sessions
       SET revoked = TRUE, last_used_at = $1
       WHERE tenant_id = $2 AND refresh_token_hash = $3 AND revoked = FALSE AND expires_at > $1
       RETURNING *;`,
      [now, params.tenantId, tokenHash]
    );

    if (updateRes.rows.length === 1) {
      const existingSession: SessionRecord = updateRes.rows[0];
      const result = await createSession(client, {
        tenantId: params.tenantId,
        userId: existingSession.user_id,
        userAgent: params.userAgent || existingSession.user_agent,
        ipAddress: params.ipAddress || existingSession.ip_address,
        familyId: existingSession.family_id,
        authMethod: existingSession.auth_method === 'LEGACY' ? 'LOCAL' : existingSession.auth_method,
        authPolicyVersion: existingSession.auth_policy_version || 1,
        authProviderId: existingSession.auth_provider_id || undefined,
        ...(existingSession.auth_method === 'POC_ACCESS' ? {
          proofChannel: existingSession.proof_channel || undefined,
          pocPolicyVersion: Number(existingSession.poc_policy_version),
          absoluteExpiresAt: Number(existingSession.absolute_expires_at)
        } : {})
      });
      return { result };
    }

    const findRes = await client.query(
      `SELECT * FROM auth_sessions WHERE tenant_id = $1 AND refresh_token_hash = $2;`,
      [params.tenantId, tokenHash]
    );
    if (findRes.rows.length === 0) {
      const error = new Error('SESSION_NOT_FOUND') as Error & { code?: string };
      error.code = 'SESSION_NOT_FOUND';
      return { error };
    }

    const existingSession: SessionRecord = findRes.rows[0];
    if (existingSession.revoked) {
      if (existingSession.family_id) {
        await revokeFamily(client, {
          tenantId: params.tenantId,
          familyId: existingSession.family_id
        });
      }
      const error = new Error('TOKEN_REUSE_DETECTED') as Error & { code?: string };
      error.code = 'TOKEN_REUSE_DETECTED';
      // Returning the error commits family revocation; throwing here would roll it back.
      return { error };
    }

    if (Number(existingSession.expires_at) <= now) {
      const error = new Error('SESSION_EXPIRED') as Error & { code?: string };
      error.code = 'SESSION_EXPIRED';
      return { error };
    }

    const error = new Error('SESSION_ROTATION_CONFLICT') as Error & { code?: string };
    error.code = 'SESSION_ROTATION_CONFLICT';
    return { error };
  });

  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}

/**
 * Revoca todas las sesiones de una familia ante sospecha de compromiso o cierre de sesión global.
 */
export async function revokeFamily(
  clientOrPool: pg.Pool | pg.PoolClient,
  params: {
    tenantId: string;
    familyId: string;
  }
): Promise<number> {
  return withSessionTenant(clientOrPool, params.tenantId, async (client) => {
    const res = await client.query(
      `UPDATE auth_sessions
       SET revoked = TRUE
       WHERE tenant_id = $1 AND family_id = $2 AND revoked = FALSE;`,
      [params.tenantId, params.familyId]
    );
    return res.rowCount || 0;
  });
}

/**
 * Revoca una sesión por el refresh token recibido (usado en logout).
 */
export async function revokeSessionByToken(
  clientOrPool: pg.Pool | pg.PoolClient,
  params: {
    tenantId: string;
    rawRefreshToken: string;
    /** Default-tenant compatibility must never revoke a POC session without its tenant hint. */
    rejectPocAccess?: boolean;
  }
): Promise<boolean> {
  return withSessionTenant(clientOrPool, params.tenantId, async (client) => {
    const tokenHash = hashRefreshToken(params.rawRefreshToken);
    const res = await client.query(
      `UPDATE auth_sessions
       SET revoked = TRUE, last_used_at = $1
       WHERE tenant_id = $2 AND refresh_token_hash = $3 AND revoked = FALSE
         AND ($4::boolean=FALSE OR auth_method<>'POC_ACCESS');`,
      [Date.now(), params.tenantId, tokenHash, params.rejectPocAccess === true]
    );
    return (res.rowCount || 0) > 0;
  });
}

/**
 * Revoca una sesión individual por ID.
 */
export async function revokeSession(
  clientOrPool: pg.Pool | pg.PoolClient,
  params: {
    tenantId: string;
    sessionId: string;
  }
): Promise<boolean> {
  return withSessionTenant(clientOrPool, params.tenantId, async (client) => {
    const res = await client.query(
      `UPDATE auth_sessions
       SET revoked = TRUE
       WHERE tenant_id = $1 AND id = $2;`,
      [params.tenantId, params.sessionId]
    );
    return (res.rowCount || 0) > 0;
  });
}

/**
 * Revoca todas las sesiones activas de un usuario (usado en desactivación o cambio crítico de credenciales).
 */
export async function revokeUserSessions(
  clientOrPool: pg.Pool | pg.PoolClient,
  params: {
    tenantId: string;
    userId: string;
  }
): Promise<number> {
  return withSessionTenant(clientOrPool, params.tenantId, async (client) => {
    const res = await client.query(
      `UPDATE auth_sessions
       SET revoked = TRUE, last_used_at = $1
       WHERE tenant_id = $2 AND user_id = $3 AND revoked = FALSE;`,
      [Date.now(), params.tenantId, params.userId]
    );
    return res.rowCount || 0;
  });
}
