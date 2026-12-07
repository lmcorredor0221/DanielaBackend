import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import {
  DemoLoginSchema,
  LoginSchema,
  OidcStartSchema,
  OidcCallbackSchema,
  LocalLoginSchema,
  RefreshSchema,
  LogoutSchema,
  MeSchema,
  RedeemSchema,
  IdentityLinkStartSchema
} from '@plataforma/contracts';
import { signAccessToken, setAuthCookies, clearAuthCookies } from '../security/tokens.js';
import { createSession, rotateSession, revokeSessionByToken, revokeFamily, hashRefreshToken } from '../security/sessions.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { config } from '../config.js';
import { sendProblem } from '../http/problem.js';
import { authRateLimiter } from '../http/rate-limit.js';
import { AuthAccessLimitUnavailableError, AuthAccessLimits } from '../security/auth-access-limits.js';
import { loadAuthAccessConfig } from '../config/auth-access-config.js';
import { UserAccessInvitationService } from '../application/user-access-invitation.service.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy } from '../security/tenant-auth-policy.js';
import { logger } from '../observability/logger.js';
import {
  initiateOidcFlow,
  handleOidcCallback,
  handleLocalLogin,
  OidcError
} from '../security/oidc.js';

export const authRouter = Router();

function noStoreSensitiveResponse(res: any): void {
  res.setHeader('Cache-Control', 'no-store, private, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function authOriginAllowed(req: any, origins: readonly string[]): boolean {
  const origin = String(req.get('origin') || '').trim();
  return Boolean(origin && origins.includes(origin));
}

authRouter.use('/access-invitations/redeem', (_req, res, next) => {
  noStoreSensitiveResponse(res);
  next();
});
authRouter.use(['/oidc/link/start'], (_req, res, next) => {
  noStoreSensitiveResponse(res);
  next();
});
authRouter.use(['/demo-login', '/login', '/local/login', '/oidc/start', '/oidc/link/start', '/access-invitations/redeem'], authRateLimiter);

type ValidRole = 'admin' | 'docente' | 'estudiante';
const VALID_ROLES = ['admin', 'docente', 'estudiante'] as const;

function resolveSessionTenant(req: any): { tenantId: string; source: 'hint' | 'explicit' | 'principal' | 'default' } | null | 'mismatch' {
  const hint = String(req.cookies?.['__Host-th'] || req.cookies?.th || '').trim();
  const explicit = typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '';
  const principal = String(req.principal?.tenantId || req.tenantId || '').trim();
  if ((hint && explicit && hint !== explicit) || (hint && principal && hint !== principal) ||
      (explicit && principal && explicit !== principal)) return 'mismatch';
  if (hint) return { tenantId: hint, source: 'hint' };
  if (explicit) return { tenantId: explicit, source: 'explicit' };
  if (principal) return { tenantId: principal, source: 'principal' };
  const fallback = String(process.env.DEFAULT_TENANT_ID || '').trim();
  return fallback ? { tenantId: fallback, source: 'default' } : null;
}

async function executeDemoLogin(roleInput: string, req: any, res: any) {
  if (config.NODE_ENV === 'production' || config.AUTH_MODE !== 'demo' || config.ENABLE_DEMO_ENDPOINTS !== 'true') {
    sendProblem(res, 404, 'NOT_FOUND', 'El modo demo está deshabilitado en este entorno.');
    return;
  }

  if (!roleInput || typeof roleInput !== 'string') {
    sendProblem(res, 400, 'BAD_REQUEST', 'El parámetro role es requerido.');
    return;
  }

  const normalized = roleInput.toLowerCase().trim();
  const targetRole = (normalized === 'teacher' ? 'docente' : normalized === 'student' ? 'estudiante' : normalized) as ValidRole;

  if (!VALID_ROLES.includes(targetRole)) {
    sendProblem(res, 400, 'BAD_REQUEST', `Rol inválido: ${roleInput}. Debe ser admin, docente o estudiante.`);
    return;
  }

  const hasExplicitTenant = Object.prototype.hasOwnProperty.call(req.body || {}, 'tenantId');
  const tenantInput = hasExplicitTenant ? req.body.tenantId : (req.tenantId || process.env.DEFAULT_TENANT_ID);
  const tenantId = typeof tenantInput === 'string' ? tenantInput.trim() : '';
  if (!tenantId) {
    sendProblem(res, 400, 'BAD_REQUEST', 'Tenant ID es obligatorio.');
    return;
  }
  let loginOutcome: any = null;
  const pool = getDbPool();
  try {
    loginOutcome = await withTenant(pool, tenantId, async (client) => {
      const tenantRes = await client.query('SELECT status FROM tenants WHERE id = $1 FOR SHARE;', [tenantId]);
      if (!tenantRes.rows[0]) return { denial: 'TENANT_NOT_FOUND' };
      if (tenantRes.rows[0].status !== 'ACTIVE') return { denial: 'TENANT_NOT_ACTIVE' };
      const policy = await readTenantAuthPolicy(client);
      if (!allowsTenantAuthMethod(policy, 'DEMO')) return { denial: 'AUTH_METHOD_DISABLED' };
      const resDb = await client.query(
        `SELECT id, email, name, role, tenant_id FROM users
       WHERE (LOWER(role) = $1 OR (role = 'TEACHER' AND $1 = 'docente') OR (role = 'STUDENT' AND $1 = 'estudiante') OR (role = 'ADMIN' AND $1 = 'admin')) 
         AND tenant_id = $2 AND status = 'ACTIVE' LIMIT 1;`,
        [targetRole, tenantId]
      );
      const userRecord = resDb.rows[0] || null;
      if (!userRecord) return { denial: 'DEMO_ACCOUNT_NOT_PROVISIONED' };
      const sessionRes = await createSession(client, {
        tenantId: userRecord.tenant_id,
        userId: userRecord.id,
        userAgent: req.headers['user-agent'] as string | undefined,
        ipAddress: req.ip,
        authMethod: 'DEMO',
        authPolicyVersion: policy.version
      });
      return { userRecord, sessionRes };
    });
  } catch {
    sendProblem(res, 503, 'AUTH_UNAVAILABLE', 'No fue posible validar la cuenta de demostración.');
    return;
  }

  if (loginOutcome?.denial === 'TENANT_NOT_FOUND') {
    sendProblem(res, 404, 'TENANT_NOT_FOUND', 'La institución seleccionada no está disponible.');
    return;
  }
  if (loginOutcome?.denial === 'TENANT_NOT_ACTIVE') {
    sendProblem(res, 403, 'TENANT_NOT_ACTIVE', 'La institución está suspendida o no está habilitada para iniciar sesión.');
    return;
  }
  if (loginOutcome?.denial === 'AUTH_METHOD_DISABLED') {
    sendProblem(res, 403, 'AUTH_METHOD_DISABLED', 'El acceso de demostración no está habilitado para esta institución.');
    return;
  }
  if (!loginOutcome?.userRecord) {
    sendProblem(res, 401, 'DEMO_ACCOUNT_NOT_PROVISIONED', 'El perfil de demostración no está provisionado.');
    return;
  }
  const { userRecord, sessionRes } = loginOutcome;

  const token = await signAccessToken({
    sub: userRecord.id,
    tid: userRecord.tenant_id,
    role: targetRole,
    sid: sessionRes.session.id,
    email: userRecord.email
  });

  setAuthCookies(res, {
    accessToken: token,
    refreshToken: sessionRes.rawRefreshToken,
    tenantId: userRecord.tenant_id,
    isProduction: (config.NODE_ENV as string) === 'production'
  });

  res.json({
    success: true,
    token,
    refreshToken: sessionRes.rawRefreshToken,
    tenantId: userRecord.tenant_id,
    user: {
      id: userRecord.id,
      name: userRecord.name,
      email: userRecord.email,
      role: targetRole
    },
    provider: (req.body && req.body.provider) || 'demo'
  });
}

// 1. Demo Login
defineRoute(authRouter, {
  method: 'post',
  path: '/demo-login',
  fullPath: '/api/v1/auth/demo-login',
  summary: 'Inicio de sesión rápido para demostración',
  permission: 'public',
  schema: DemoLoginSchema,
  handler: async (req, res) => {
    const { role } = req.body || {};
    await executeDemoLogin(role, req, res);
  }
});

defineRoute(authRouter, {
  method: 'post',
  path: '/login',
  fullPath: '/api/v1/auth/login',
  summary: 'Inicio de sesión unificado',
  permission: 'public',
  schema: LoginSchema,
  handler: async (req, res) => {
    const { role } = req.body || {};
    await executeDemoLogin(role || 'docente', req, res);
  }
});

// 2. OIDC Start
defineRoute(authRouter, {
  method: 'get',
  path: '/oidc/start',
  fullPath: '/api/v1/auth/oidc/start',
  summary: 'Iniciar flujo OIDC institucional con PKCE',
  permission: 'public',
  schema: OidcStartSchema,
  handler: async (req, res) => {
    try {
      const tenantIdProvided = Object.prototype.hasOwnProperty.call(req.query, 'tenantId');
      const tenantProvided = Object.prototype.hasOwnProperty.call(req.query, 'tenant');
      const tenantIdInput = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
      const tenantSlug = typeof req.query.tenant === 'string' ? req.query.tenant.trim() : 'andina';
      if ((tenantIdProvided && !tenantIdInput) || (tenantProvided && !tenantSlug)) {
        sendProblem(res, 400, 'INVALID_TENANT', 'Indica un identificador institucional válido. No se seleccionará otra institución automáticamente.');
        return;
      }
      const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/oidc/callback`;
      const pool = getDbPool();

      const { authUrl, stateData } = await initiateOidcFlow(pool, tenantSlug, redirectUri, tenantIdProvided ? tenantIdInput : undefined);

      // Guardar stateData en cookie firmada/efímera
      res.cookie('oidc_flow', JSON.stringify(stateData), {
        httpOnly: true,
        secure: config.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 10 * 60 * 1000
      });

      res.json({ success: true, authUrl });
    } catch (err: any) {
      const status = err?.code === 'TENANT_NOT_FOUND' ? 404 :
        err?.code === 'OIDC_METHOD_DISABLED' ? 403 :
        err?.code === 'OIDC_PROVIDER_UNAVAILABLE' ? 409 :
        ['OIDC_DISCOVERY_FAILED','OIDC_METADATA_INVALID','OIDC_PROVIDER_SECRET_INVALID'].includes(err?.code) ? 502 :
        err instanceof OidcError ? 400 : 500;
      sendProblem(res, status, err.code || 'OIDC_START_FAILED', err.message);
    }
  }
});

defineRoute(authRouter, {
  method: 'post',
  path: '/oidc/link/start',
  fullPath: '/api/v1/auth/oidc/link/start',
  summary: 'Iniciar vínculo OIDC verificado con invitación de un solo uso',
  permission: 'public',
  schema: IdentityLinkStartSchema,
  handler: async (req, res) => {
    noStoreSensitiveResponse(res);
    try {
      const authAccessConfig = loadAuthAccessConfig();
      if (!authOriginAllowed(req, authAccessConfig.publicAuthOrigins)) {
        sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'La solicitud de acceso institucional no proviene de un origen autorizado.');
        return;
      }
      const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/oidc/callback`;
      const { authUrl, stateData } = await initiateOidcFlow(
        getDbPool(), '', redirectUri, req.body.tenantId,
        { invitationId: req.body.invitationId, token: req.body.token }
      );
      res.cookie('oidc_flow', JSON.stringify(stateData), {
        httpOnly: true,
        secure: config.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 10 * 60 * 1000
      });
      res.json(IdentityLinkStartSchema.response.parse({ success: true, authUrl }));
    } catch (err: any) {
      const status = err?.code === 'TENANT_NOT_FOUND' ? 404 :
        ['TENANT_INACTIVE','OIDC_METHOD_DISABLED'].includes(err?.code) ? 403 :
        ['AUTH_POLICY_CHANGED','AUTH_PROVIDER_CHANGED','OIDC_IDENTITY_ALREADY_LINKED'].includes(err?.code) ? 409 :
        err?.code === 'OIDC_PROVIDER_UNAVAILABLE' ? 409 :
        ['OIDC_DISCOVERY_FAILED','OIDC_METADATA_INVALID','OIDC_PROVIDER_SECRET_INVALID'].includes(err?.code) ? 502 : 400;
      sendProblem(res, status, err.code || 'OIDC_LINK_START_FAILED', err.message || 'No fue posible iniciar el vínculo institucional.');
    }
  }
});

defineRoute(authRouter, {
  method: 'post',
  path: '/access-invitations/redeem',
  fullPath: '/api/v1/auth/access-invitations/redeem',
  summary: 'Activar una credencial local mediante invitación de un solo uso',
  permission: 'public',
  schema: RedeemSchema,
  handler: async (req, res) => {
    noStoreSensitiveResponse(res);
    try {
      const authAccessConfig = loadAuthAccessConfig();
      if (!authOriginAllowed(req, authAccessConfig.publicAuthOrigins)) {
        sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'La solicitud no proviene de un origen institucional autorizado.');
        return;
      }
      if (Object.keys(req.query || {}).length) {
        sendProblem(res, 400, 'ACCESS_INVITATION_INVALID_REQUEST', 'Envía el token y la contraseña en el cuerpo de la solicitud.');
        return;
      }
      const pool = getDbPool();
      const limited = await new AuthAccessLimits(pool, authAccessConfig).consume(
        'FLOW_VERIFY', `${req.body.tenantId}:${req.body.invitationId}`
      );
      if (!limited.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000))));
        sendProblem(res, 429, 'AUTH_ACCESS_RATE_LIMITED', 'Espera antes de volver a intentar.');
        return;
      }
      const result = await new UserAccessInvitationService(pool).redeemLocal({
        tenantId: req.body.tenantId,
        invitationId: req.body.invitationId,
        token: req.body.token,
        password: req.body.password
      });
      if (result.status !== 'REDEEMED') {
        sendProblem(res, 401, 'ACCESS_INVITATION_REJECTED',
          'No fue posible activar el acceso. Verifica la invitación o solicita una nueva.');
        return;
      }
      res.json(RedeemSchema.response.parse({ accepted: true, next: '/login' }));
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) {
        sendProblem(res, 503, 'ACCESS_INVITATION_UNAVAILABLE', 'El acceso no está disponible en este momento.');
        return;
      }
      sendProblem(res, 503, 'ACCESS_INVITATION_UNAVAILABLE', 'El acceso no está disponible en este momento.');
    }
  }
});

// 3. OIDC Callback (POST y GET)
const oidcCallbackHandler = async (req: any, res: any) => {
  try {
    // Identity claims are accepted only from a verified ID Token, never from a client payload.
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'mockClaims')) {
      sendProblem(res, 400, 'MOCK_CLAIMS_DISABLED', 'La identidad debe provenir de un ID token firmado por el proveedor configurado.');
      return;
    }
    const pool = getDbPool();
    let stateCookieData: any = null;

    try {
      const raw = req.cookies?.['oidc_flow'];
      if (raw) stateCookieData = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}

    // Inmediatamente invalidar la cookie oidc_flow para garantizar estado de un solo uso
    res.clearCookie('oidc_flow', { path: '/' });

    if (!stateCookieData) {
      sendProblem(res, 400, 'INVALID_STATE', 'Cookie de flujo OIDC (oidc_flow) no encontrada o inválida.');
      return;
    }

    const state = req.body?.state || (req.query?.state as string);
    const code = req.body?.code || (req.query?.code as string);

    const result = await handleOidcCallback(pool, {
      queryState: state,
      queryCode: code,
      stateData: stateCookieData,
      userAgent: req.headers['user-agent'] as string | undefined,
      ipAddress: req.ip
    });

    setAuthCookies(res, {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      tenantId: result.user.tenant_id,
      isProduction: config.NODE_ENV === 'production'
    });

    // Browser identity-link callbacks return to the allowlisted Daniela origin;
    // direct API clients retain the stable JSON callback contract below.
    if (result.identityLink && String(req.headers.accept || '').includes('text/html')) {
      const publicOrigin = loadAuthAccessConfig().publicAuthOrigins[0];
      if (!publicOrigin) {
        sendProblem(res, 503, 'OIDC_RETURN_UNAVAILABLE', 'No fue posible volver a la aplicación después de vincular la identidad.');
        return;
      }
      noStoreSensitiveResponse(res);
      res.redirect(303, new URL('/#/login', publicOrigin).toString());
      return;
    }

    res.json({
      success: true,
      token: result.accessToken,
      refreshToken: result.refreshToken,
      tenantId: result.user.tenant_id,
      user: result.user
    });
  } catch (err: any) {
    const status = err?.code === 'TENANT_NOT_ACTIVE' ? 403 : err?.code === 'TENANT_NOT_FOUND' ? 404 :
      ['AUTH_POLICY_CHANGED','AUTH_PROVIDER_CHANGED','OIDC_IDENTITY_ALREADY_LINKED'].includes(err?.code) ? 409 : err?.code === 'OIDC_METHOD_DISABLED' ? 403 :
      err?.code === 'OIDC_PROVIDER_UNAVAILABLE' ? 409 :
      ['OIDC_DISCOVERY_FAILED','OIDC_METADATA_INVALID','OIDC_PROVIDER_SECRET_INVALID'].includes(err?.code) ? 502 : 400;
    sendProblem(res, status, err.code || 'OIDC_CALLBACK_FAILED', err.message);
  }
};

defineRoute(authRouter, {
  method: 'post',
  path: '/oidc/callback',
  fullPath: '/api/v1/auth/oidc/callback',
  summary: 'Callback de autenticación OIDC institucional (form_post)',
  permission: 'public',
  schema: OidcCallbackSchema,
  handler: oidcCallbackHandler
});

defineRoute(authRouter, {
  method: 'get',
  path: '/oidc/callback',
  fullPath: '/api/v1/auth/oidc/callback',
  summary: 'Callback de autenticación OIDC institucional (GET redirect)',
  permission: 'public',
  schema: OidcCallbackSchema,
  handler: oidcCallbackHandler
});

// 4. Local Login con Argon2id
defineRoute(authRouter, {
  method: 'post',
  path: '/local/login',
  fullPath: '/api/v1/auth/local/login',
  summary: 'Autenticación con credenciales locales',
  permission: 'public',
  schema: LocalLoginSchema,
  handler: async (req, res) => {
    try {
      const body = req.body || {};
      const tenantId = Object.prototype.hasOwnProperty.call(body, 'tenantId')
        ? (typeof body.tenantId === 'string' ? body.tenantId.trim() : '')
        : (process.env.DEFAULT_TENANT_ID || '').trim();
      const { email, password } = body;
      if (!tenantId) {
        sendProblem(res, 400, 'BAD_REQUEST', 'Tenant ID es obligatorio.');
        return;
      }
      if (!email || !password) {
        sendProblem(res, 400, 'BAD_REQUEST', 'Email y contraseña son obligatorios.');
        return;
      }

      const pool = getDbPool();
      const result = await handleLocalLogin(pool, {
        tenantId,
        email,
        password,
        userAgent: req.headers['user-agent'] as string | undefined,
        ipAddress: req.ip
      });

      setAuthCookies(res, {
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        tenantId: result.user.tenant_id,
        isProduction: config.NODE_ENV === 'production'
      });

      res.json({
        success: true,
        token: result.accessToken,
        refreshToken: result.refreshToken,
        tenantId: result.user.tenant_id,
        user: result.user
      });
    } catch (err: any) {
      if (err instanceof OidcError) {
        if (err.code === 'TENANT_NOT_ACTIVE') {
          sendProblem(res, 403, 'TENANT_NOT_ACTIVE', 'La institución está suspendida o no está habilitada para iniciar sesión.');
        } else if (err.code === 'TENANT_NOT_FOUND') {
          sendProblem(res, 404, 'TENANT_NOT_FOUND', 'La institución seleccionada no está disponible.');
        } else if (err.code === 'LOCAL_METHOD_DISABLED') {
          sendProblem(res, 403, err.code, err.message);
        } else {
          sendProblem(res, 401, 'INVALID_CREDENTIALS', 'Credenciales inválidas o cuenta inactiva.');
        }
      } else {
        sendProblem(res, 503, 'AUTH_UNAVAILABLE', 'No fue posible validar las credenciales. Intenta de nuevo.');
      }
    }
  }
});

// 5. Refresh Token
defineRoute(authRouter, {
  method: 'post',
  path: '/refresh',
  fullPath: '/api/v1/auth/refresh',
  summary: 'Rotación segura de refresh token',
  permission: 'public',
  schema: RefreshSchema,
  handler: async (req, res) => {
    try {
      const rawRefreshToken = req.cookies?.['rt'] || req.cookies?.['__Host-rt'] || req.body?.refreshToken;
      const tenantResolution = resolveSessionTenant(req);
      if (tenantResolution === 'mismatch') {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        sendProblem(res, 401, 'INVALID_SESSION', 'La sesión no es válida o fue revocada. Inicia sesión nuevamente.');
        return;
      }
      if (!tenantResolution) {
        sendProblem(res, 400, 'BAD_REQUEST', 'Tenant ID es obligatorio.');
        return;
      }
      const { tenantId, source: tenantSource } = tenantResolution;

      if (!rawRefreshToken) {
        sendProblem(res, 401, 'REFRESH_TOKEN_MISSING', 'Refresh token ausente.');
        return;
      }

      const pool = getDbPool();
      const invalidSessionCodes = new Set(['SESSION_NOT_FOUND', 'TOKEN_REUSE_DETECTED', 'SESSION_EXPIRED', 'SESSION_ROTATION_CONFLICT']);
      const outcome = await withTenant(pool, tenantId, async (client) => {
        const tenantRes = await client.query('SELECT status FROM tenants WHERE id = $1 FOR SHARE;', [tenantId]);
        if (!tenantRes.rows[0]) return { kind: 'tenant-not-found' as const };
        if (tenantRes.rows[0].status !== 'ACTIVE') return { kind: 'tenant-not-active' as const };

        // Lock the tenant policy before the session row. Platform policy updates
        // use the same order and revoke incompatible sessions atomically.
        const policy = await readTenantAuthPolicy(client);
        const sessionLocator = await client.query(
          'SELECT id,user_id FROM auth_sessions WHERE tenant_id=$1 AND refresh_token_hash=$2 LIMIT 1;',
          [tenantId, hashRefreshToken(rawRefreshToken)]
        );
        const located = sessionLocator.rows[0];
        if (!located) return { kind: 'invalid-session' as const, error: { code: 'SESSION_NOT_FOUND' } };

        // Match user administration's lock order: tenant -> policy -> user -> session.
        const userRes = await client.query(
          'SELECT role,email,status FROM users WHERE tenant_id=$1 AND id=$2 FOR SHARE;',
          [tenantId, located.user_id]
        );
        const user = userRes.rows[0] || null;
        const currentSession = await client.query(
          `SELECT id,user_id,family_id,auth_method,auth_policy_version,auth_provider_id,
                  proof_channel,poc_policy_version,absolute_expires_at,created_at,expires_at,revoked
             FROM auth_sessions WHERE tenant_id=$1 AND id=$2 AND refresh_token_hash=$3 FOR UPDATE;`,
          [tenantId, located.id, hashRefreshToken(rawRefreshToken)]
        );
        const candidate = currentSession.rows[0];
        if (!candidate) return { kind: 'invalid-session' as const, error: { code: 'SESSION_NOT_FOUND' } };
        if (tenantSource === 'default' && candidate.auth_method === 'POC_ACCESS') {
          return { kind: 'invalid-session' as const, error: { code: 'SESSION_NOT_FOUND' } };
        }
        if (!user || user.status !== 'ACTIVE') {
          await revokeFamily(client, { tenantId, familyId: candidate.family_id });
          return { kind: 'inactive-user' as const };
        }
        const now = Date.now();
        if (candidate.revoked || Number(candidate.expires_at) <= now) {
          return { kind: 'invalid-session' as const, error: { code: candidate.revoked ? 'SESSION_NOT_FOUND' : 'SESSION_EXPIRED' } };
        }
        if (!allowsTenantAuthMethod(policy, candidate.auth_method, candidate.auth_provider_id, {
          proofChannel: candidate.proof_channel,
          pocPolicyVersion: candidate.poc_policy_version === null ? null : Number(candidate.poc_policy_version),
          role: user.role,
          now,
          absoluteExpiresAt: candidate.absolute_expires_at === null ? null : Number(candidate.absolute_expires_at),
          expiresAt: Number(candidate.expires_at),
          sessionCreatedAt: Number(candidate.created_at)
        })) {
          await revokeFamily(client, { tenantId, familyId: candidate.family_id });
          return { kind: 'auth-method-disabled' as const };
        }

        let rotationResult;
        try {
          rotationResult = await rotateSession(client, {
            tenantId,
            rawRefreshToken,
            userAgent: req.headers['user-agent'] as string | undefined,
            ipAddress: req.ip
          });
        } catch (error: any) {
          // rotateSession intentionally commits family revocation on replay. Return the
          // denial as data so withTenant commits that security action before replying.
          if (invalidSessionCodes.has(error?.code)) return { kind: 'invalid-session' as const, error };
          throw error;
        }

        if (tenantSource === 'default') {
          logger.warn({ event: 'auth_refresh_legacy_default_tenant_fallback' }, 'Renovación sin tenant hint; compatibilidad temporal de acceso institucional.');
        }
        return { kind: 'ok' as const, rotationResult, user };
      });

      if (outcome.kind === 'tenant-not-found' || outcome.kind === 'tenant-not-active') {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        const missing = outcome.kind === 'tenant-not-found';
        sendProblem(res, missing ? 404 : 401, missing ? 'TENANT_NOT_FOUND' : 'TENANT_NOT_ACTIVE',
          missing ? 'La institución seleccionada no está disponible.' : 'La institución no está habilitada. Inicia sesión cuando el acceso sea reactivado.');
        return;
      }
      if (outcome.kind === 'auth-method-disabled') {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        sendProblem(res, 401, 'AUTH_METHOD_DISABLED', 'La política institucional cambió y revocó esta sesión. Inicia sesión con un método habilitado.');
        return;
      }
      if (outcome.kind === 'invalid-session') {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        sendProblem(res, 401, outcome.error.code || 'INVALID_SESSION', 'La sesión no es válida o fue revocada. Inicia sesión nuevamente.');
        return;
      }
      if (outcome.kind === 'inactive-user') {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        sendProblem(res, 401, 'INVALID_SESSION', 'La cuenta no está activa. Inicia sesión nuevamente.');
        return;
      }

      const { rotationResult, user } = outcome;

      const newAccessToken = await signAccessToken({
        sub: rotationResult.session.user_id,
        tid: tenantId,
        role: user.role,
        sid: rotationResult.session.id,
        email: user?.email
      });

      setAuthCookies(res, {
        accessToken: newAccessToken,
        refreshToken: rotationResult.rawRefreshToken,
        tenantId,
        ...(rotationResult.session.auth_method === 'POC_ACCESS'
          ? { absoluteExpiresAt: Number(rotationResult.session.absolute_expires_at) }
          : {}),
        isProduction: config.NODE_ENV === 'production'
      });

      res.json({
        success: true,
        token: newAccessToken,
        refreshToken: rotationResult.rawRefreshToken
      });
    } catch (err: any) {
      const invalidSessionCodes = new Set(['SESSION_NOT_FOUND', 'TOKEN_REUSE_DETECTED', 'SESSION_EXPIRED', 'SESSION_ROTATION_CONFLICT']);
      if (invalidSessionCodes.has(err.code)) {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        sendProblem(res, 401, err.code, 'La sesión no es válida o fue revocada. Inicia sesión nuevamente.');
      } else {
        sendProblem(res, 503, 'AUTH_UNAVAILABLE', 'No fue posible validar la sesión. Intenta de nuevo.');
      }
    }
  }
});

// 6. Logout
defineRoute(authRouter, {
  method: 'post',
  path: '/logout',
  fullPath: '/api/v1/auth/logout',
  summary: 'Revocar sesión y limpiar cookies',
  permission: 'public',
  schema: LogoutSchema,
  handler: async (req, res) => {
    try {
      const rawRefreshToken = req.cookies?.['rt'] || req.cookies?.['__Host-rt'] || req.body?.refreshToken;
      const tenantResolution = resolveSessionTenant(req);
      if (tenantResolution === 'mismatch') {
        clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
        sendProblem(res, 401, 'INVALID_SESSION', 'La sesión no es válida o fue revocada. Inicia sesión nuevamente.');
        return;
      }

      if (rawRefreshToken && tenantResolution) {
        const pool = getDbPool();
        if (tenantResolution.source === 'default') {
          logger.warn({ event: 'auth_logout_legacy_default_tenant_fallback' }, 'Cierre sin tenant hint; compatibilidad temporal de acceso institucional.');
        }
        await revokeSessionByToken(pool, {
          tenantId: tenantResolution.tenantId,
          rawRefreshToken,
          rejectPocAccess: tenantResolution.source === 'default'
        });
      }

      clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
      res.json({ success: true, message: 'Sesión finalizada exitosamente.' });
    } catch {
      clearAuthCookies(res, { isProduction: config.NODE_ENV === 'production' });
      sendProblem(res, 503, 'AUTH_UNAVAILABLE', 'El dispositivo cerró su sesión local, pero la sesión no pudo revocarse en el servidor.');
    }
  }
});

// 7. Perfil autenticado
defineRoute(authRouter, {
  method: 'get',
  path: '/me',
  fullPath: '/api/v1/auth/me',
  summary: 'Consultar perfil del usuario autenticado',
  permission: 'auth:me',
  schema: MeSchema,
  handler: (req, res) => {
    const role = req.principal?.role;
    res.json({
      id: req.principal?.userId,
      userId: req.principal?.userId,
      tenantId: req.principal?.tenantId,
      role,
      roles: role ? [role] : [],
      email: req.principal?.email
    });
  }
});
