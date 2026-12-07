import type { Request, Response, NextFunction } from 'express';
import { sendProblem } from '../http/problem.js';
import { extractAccessToken, verifyAccessToken } from './tokens.js';
import { can, normalizeRole, type Permission, type SecurityPrincipal, type SecurableResource } from '@plataforma/domain';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy } from './tenant-auth-policy.js';

declare global {
  namespace Express {
    interface Request {
      principal?: SecurityPrincipal & { email?: string };
      tenantId?: string;
      userId?: string;
    }
  }
}

/**
 * Middleware authenticate: extrae y valida el JWT Bearer o Cookie.
 * Inyecta el principal verificado en req.principal y req.tenantId.
 * No confía en cabeceras arbitrarias (x-tenant-id / x-user-id).
 */
export async function authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = extractAccessToken(req);

  if (!token) {
    sendProblem(res, 401, 'UNAUTHORIZED', 'Se requiere autenticación para acceder a este recurso.');
    return;
  }

  let verified: Awaited<ReturnType<typeof verifyAccessToken>>;
  try {
    verified = await verifyAccessToken(token);
  } catch {
    sendProblem(res, 401, 'UNAUTHORIZED', 'El token suministrado es inválido o ha expirado.');
    return;
  }

  try {
    const current = await withTenant(getDbPool(), verified.tid, async (client) => {
      const policy = await readTenantAuthPolicy(client);
      // Tokens without a persisted session cannot prove which authentication
      // method was used and therefore cannot be checked against tenant policy.
      if (!verified.sid) return null;
      const result = await client.query(
        `SELECT s.id,s.auth_method,s.auth_policy_version,s.auth_provider_id,
                s.proof_channel,s.poc_policy_version,s.absolute_expires_at,s.created_at,s.expires_at,
                u.role,u.status
           FROM auth_sessions s
           INNER JOIN users u ON u.tenant_id=s.tenant_id AND u.id=s.user_id
           INNER JOIN tenants t ON t.id=s.tenant_id AND t.status='ACTIVE'
          WHERE s.tenant_id=$1 AND s.id=$2 AND s.user_id=$3
            AND s.revoked=FALSE AND s.expires_at>$4
          LIMIT 1;`,
        [verified.tid, verified.sid, verified.sub, Date.now()]
      );
      const session = result.rows[0] || null;
      if (!session || !allowsTenantAuthMethod(policy, session.auth_method, session.auth_provider_id, {
        proofChannel: session.proof_channel,
        pocPolicyVersion: session.poc_policy_version === null ? null : Number(session.poc_policy_version),
        role: session.role,
        now: Date.now(),
        absoluteExpiresAt: session.absolute_expires_at === null ? null : Number(session.absolute_expires_at),
        expiresAt: Number(session.expires_at),
        sessionCreatedAt: Number(session.created_at)
      })) return null;
      return session;
    });

    if (!current || current.status !== 'ACTIVE' || normalizeRole(current.role) !== normalizeRole(verified.role)) {
      sendProblem(res, 401, 'UNAUTHORIZED', 'La sesión fue revocada, no acredita un método vigente o la cuenta cambió. Inicia sesión nuevamente.');
      return;
    }
  } catch {
    sendProblem(res, 503, 'AUTH_UNAVAILABLE', 'No fue posible validar la sesión. Intenta de nuevo.');
    return;
  }

  req.principal = {
    userId: verified.sub,
    tenantId: verified.tid,
    role: verified.role as any,
    email: verified.email
  };
  req.tenantId = verified.tid;
  req.userId = verified.sub;

  next();
}

/**
 * Middleware authorize: comprueba el permiso según la matriz RBAC de dominio.
 */
export function authorize(
  permission: Permission,
  resourceResolver?: (req: Request) => SecurableResource | undefined
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.principal) {
      sendProblem(res, 401, 'UNAUTHORIZED', 'Se requiere autenticación para esta acción.');
      return;
    }

    const resource = resourceResolver ? resourceResolver(req) : undefined;

    // Validación estricta multi-tenant: si el recurso especifica un tenantId distinto, responder 404
    // para prevenir enumeración o filtración cross-tenant
    if (resource && resource.tenantId && resource.tenantId !== req.principal.tenantId && !req.principal.isSuperAdmin) {
      sendProblem(res, 404, 'NOT_FOUND', 'Recurso no encontrado.');
      return;
    }

    const isAllowed = can(req.principal, permission, resource);

    if (!isAllowed) {
      sendProblem(res, 403, 'FORBIDDEN', `Permiso insuficiente (${permission}) para realizar esta acción.`);
      return;
    }

    next();
  };
}
