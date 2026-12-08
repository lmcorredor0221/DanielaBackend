import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { AuthAccessContextSchema, AuthEmailContextSchema, PilotAccessMembershipsSchema, PilotAccessRequestSchema, PilotAccessSelectSchema, PilotAccessVerifySchema, PilotEmailLinkVerifySchema, PilotGrantRedeemSchema, PilotGrantStateSchema } from '@plataforma/contracts';
import { config } from '../config.js';
import { isAuthEmailDeliveryCodecConfigured, isAuthMailTransportConfigured, loadAuthAccessConfig, loadAuthEmailDeliveryCodecConfig, type AuthAccessConfig, type AuthAccessPurpose } from '../config/auth-access-config.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { sendProblem } from '../http/problem.js';
import { AuthAccessLimitUnavailableError, AuthAccessLimits } from '../security/auth-access-limits.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy } from '../security/tenant-auth-policy.js';
import { signAccessToken, setAuthCookies } from '../security/tokens.js';
import { PilotAccessGrantService } from '../application/pilot-access-grant.service.js';
import { EmailAccessService } from '../application/auth/email-access.service.js';
import { newId } from '../util/ids.js';
import { defineRoute } from './route-registry.js';

export interface PilotAccessRouteDependencies {
  pool?: pg.Pool;
  grants?: PilotAccessGrantService;
  emailAccessService?: EmailAccessService;
  authAccessConfig?: AuthAccessConfig;
  now?: () => number;
}

const CSRF_COOKIE_LIFETIME_MS = 10 * 60_000;
const EMAIL_FLOW_COOKIE_LIFETIME_MS = 10 * 60_000;
const EMAIL_PROOF_COOKIE_LIFETIME_MS = 120_000;
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const USER_ID_SCHEMA = { params: z.object({ id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/) }).strict() };
const PILOT_GRANT_STATE_OPENAPI_RESPONSES = {
  '200': {
    description: 'Estado mínimo de la concesión; nunca contiene token ni hash.',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['grant'],
          properties: {
            grant: {
              oneOf: [
                {
                  type: 'object', additionalProperties: false,
                  required: ['invitationId', 'status', 'createdAt', 'expiresAt'],
                  properties: {
                    invitationId: { type: 'string' },
                    status: { type: 'string', enum: ['PENDING', 'REVOKED', 'EXPIRED', 'CONSUMED'] },
                    createdAt: { type: 'integer', minimum: 0 },
                    expiresAt: { type: 'integer', minimum: 0 }
                  }
                },
                { type: 'null' }
              ]
            }
          }
        }
      }
    }
  }
} as const;
const PILOT_GRANT_ISSUE_OPENAPI_RESPONSES = {
  '201': {
    description: 'Concesión PoC creada. El token sólo se presenta una vez y no debe registrarse en logs.',
    content: {
      'application/json': {
        schema: {
          type: 'object', additionalProperties: false,
          required: ['success', 'grant', 'token'],
          properties: {
            success: { type: 'boolean' },
            grant: {
              type: 'object', additionalProperties: false,
              required: ['invitationId', 'expiresAt', 'accessUrl'],
              properties: {
                invitationId: { type: 'string' },
                expiresAt: { type: 'integer', minimum: 0 },
                accessUrl: { type: 'string', format: 'uri' }
              }
            },
            token: { type: 'string', description: 'Se muestra una sola vez; debe entregarse al usuario fuera de logs.' }
          }
        }
      }
    }
  }
} as const;
const GRANT_ID_SCHEMA = { params: z.object({
  id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/),
  grantId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/)
}).strict() };

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, private, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function cookieName(): string {
  return config.NODE_ENV === 'production' ? '__Host-poc-csrf' : 'poc-csrf';
}

function flowCookieName(suffix: 'context' | 'nonce' | 'tenant' | 'flow-kid' | 'proof'): string {
  const base = `poc-${suffix}`;
  return config.NODE_ENV === 'production' ? `__Host-${base}` : base;
}

function allowedOrigins(authConfig: AuthAccessConfig): string[] {
  const configured = authConfig.publicAuthOrigins.length
    ? authConfig.publicAuthOrigins
    : config.ALLOWED_ORIGINS.split(',').map(value => value.trim()).filter(Boolean);
  return [...new Set(configured)];
}

function originIsAllowed(req: Request, origins: readonly string[], required: boolean): boolean {
  const origin = req.get('origin')?.trim();
  if (!origin) return !required;
  return origins.includes(origin);
}

function adminMutationOriginIsAllowed(req: Request): boolean {
  const origin = req.get('origin')?.trim();
  const configured = config.ALLOWED_ORIGINS.split(',').map(value => value.trim()).filter(Boolean);
  if (origin) return configured.includes(origin);
  // Bearer authorization is not ambient browser authority; cookie-only writes must carry Origin.
  return Boolean(req.get('authorization'));
}

function sameToken(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string' || !CSRF_TOKEN_PATTERN.test(left) || !CSRF_TOKEN_PATTERN.test(right)) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setCsrfCookie(res: Response, token: string): void {
  const production = config.NODE_ENV === 'production';
  res.cookie(cookieName(), token, {
    httpOnly: true,
    secure: production,
    sameSite: 'strict',
    path: '/',
    maxAge: CSRF_COOKIE_LIFETIME_MS
  });
}

function setOpaqueFlowCookie(res: Response, suffix: 'context' | 'nonce' | 'tenant' | 'flow-kid', value: string): void {
  const production = config.NODE_ENV === 'production';
  res.cookie(flowCookieName(suffix), value, {
    httpOnly: true, secure: production, sameSite: 'strict', path: '/', maxAge: EMAIL_FLOW_COOKIE_LIFETIME_MS
  });
}

function setProofCookie(res: Response, value: string, maxAge: number): void {
  const production = config.NODE_ENV === 'production';
  res.cookie(flowCookieName('proof'), value, {
    httpOnly: true, secure: production, sameSite: 'strict', path: '/', maxAge: Math.min(EMAIL_PROOF_COOKIE_LIFETIME_MS, maxAge)
  });
}

function clearFlowCookie(res: Response, suffix: 'context' | 'nonce' | 'tenant' | 'flow-kid' | 'proof'): void {
  const production = config.NODE_ENV === 'production';
  res.clearCookie(flowCookieName(suffix), { httpOnly: true, secure: production, sameSite: 'strict', path: '/' });
}

function clearCsrfCookie(res: Response): void {
  const production = config.NODE_ENV === 'production';
  res.clearCookie(cookieName(), { httpOnly: true, secure: production, sameSite: 'strict', path: '/' });
  clearFlowCookie(res, 'context');
  clearFlowCookie(res, 'nonce');
  clearFlowCookie(res, 'tenant');
  clearFlowCookie(res, 'flow-kid');
  clearFlowCookie(res, 'proof');
}

async function findTenant(pool: pg.Pool, value: string): Promise<{ id: string; slug: string; status: string } | null> {
  const byId = await pool.query<{ id: string; slug: string; status: string }>(
    'SELECT id,slug,status FROM lookup_tenant_for_auth(NULL,$1)', [value]
  );
  if (byId.rows[0]) return byId.rows[0];
  const bySlug = await pool.query<{ id: string; slug: string; status: string }>(
    'SELECT id,slug,status FROM lookup_tenant_for_auth($1,NULL)', [value]
  );
  return bySlug.rows[0] || null;
}

function genericTenantUnavailable(res: Response): void {
  sendProblem(res, 404, 'TENANT_UNAVAILABLE', 'La institución seleccionada no está disponible.');
}

function unavailable(res: Response): void {
  sendProblem(res, 503, 'PILOT_ACCESS_UNAVAILABLE', 'El acceso piloto no está disponible en este momento.');
}

async function consumeLimit(
  pool: pg.Pool,
  authConfig: AuthAccessConfig,
  purpose: AuthAccessPurpose,
  key: string,
  res: Response,
  now: () => number
): Promise<boolean> {
  const result = await new AuthAccessLimits(pool, authConfig, now).consume(purpose, key);
  if (result.allowed) return true;
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil((result.resetAt - now()) / 1000))));
  sendProblem(res, 429, 'AUTH_ACCESS_RATE_LIMITED', 'Espera antes de volver a intentar.');
  return false;
}

function failClosedLimit(res: Response, error: unknown): void {
  if (error instanceof AuthAccessLimitUnavailableError) {
    unavailable(res);
    return;
  }
  unavailable(res);
}

function tenantAdminOnly(req: Request, res: Response): boolean {
  const principal = req.principal;
  const role = String(principal?.role || '').trim().toLowerCase();
  const normalizedGlobalAlias = role.replace(/[._-]/g, '') === 'superadmin' || role.replace(/[._-]/g, '') === 'platformadmin';
  if (!principal || principal.isSuperAdmin || normalizedGlobalAlias || role !== 'admin') {
    sendProblem(res, 403, 'INSTITUTION_ADMIN_REQUIRED', 'La concesión solo puede administrarla un administrador institucional.');
    return false;
  }
  return true;
}

function actionOrigin(req: Request, res: Response): boolean {
  if (adminMutationOriginIsAllowed(req)) return true;
  sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'El origen de la solicitud no está permitido.');
  return false;
}

function publicActionOrigin(req: Request, res: Response, origins: readonly string[]): boolean {
  if (originIsAllowed(req, origins, true)) return true;
  sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'El origen de la solicitud no está permitido.');
  return false;
}

function grantFailure(res: Response, status: unknown): void {
  if (status === 'ACTOR_NOT_ALLOWED' || status === 'USER_NOT_FOUND' || status === 'USER_INACTIVE' || status === 'ROLE_NOT_ALLOWED' || status === 'TENANT_INACTIVE') {
    sendProblem(res, 403, 'PILOT_GRANT_NOT_ALLOWED', 'No se puede conceder acceso piloto a este usuario.');
    return;
  }
  if (status === 'PILOT_ACCESS_NOT_ALLOWED') {
    sendProblem(res, 403, 'PILOT_ACCESS_NOT_ALLOWED', 'El acceso piloto no está habilitado para esta institución.');
    return;
  }
  sendProblem(res, 409, 'PILOT_GRANT_NOT_CHANGED', 'La concesión no pudo modificarse.');
}

/** Public tenant context and one-time admin-handoff redemption; the normal auth router still owns refresh/me/logout. */
export function createPilotAccessRouter(dependencies: PilotAccessRouteDependencies = {}) {
  const router = Router();
  const pool = dependencies.pool || getDbPool();
  const grants = dependencies.grants || new PilotAccessGrantService(pool);
  const now = dependencies.now || Date.now;
  let authConfigCache: AuthAccessConfig | undefined = dependencies.authAccessConfig;
  const getAuthConfig = () => authConfigCache ||= loadAuthAccessConfig();
  let authMailConfiguredCache: boolean | undefined;
  const authMailConfigured = () => authMailConfiguredCache ??= isAuthMailTransportConfigured();
  let emailAccessServiceCache = dependencies.emailAccessService;
  const getEmailAccessService = () => {
    if (emailAccessServiceCache) return emailAccessServiceCache;
    const codec = loadAuthEmailDeliveryCodecConfig();
    if (!codec.activeKeyId || codec.keyring.size === 0) return null;
    emailAccessServiceCache = new EmailAccessService({
      pool,
      authConfig: getAuthConfig(),
      deliveryKeyring: { activeKeyId: codec.activeKeyId, keys: codec.keyring },
      now
    });
    return emailAccessServiceCache;
  };
  const emailDeliveryReady = () => Boolean(dependencies.emailAccessService) ||
    (authMailConfigured() && isAuthEmailDeliveryCodecConfigured());

  const requestEmailContext = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!originIsAllowed(req, origins, false)) {
        sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'El origen de la solicitud no está permitido.');
        return;
      }
      if (!authConfig.discoveryEnabled || !emailDeliveryReady() || !getEmailAccessService()) {
        unavailable(res);
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const csrfToken = crypto.randomBytes(32).toString('base64url');
      setCsrfCookie(res, csrfToken);
      setOpaqueFlowCookie(res, 'context', newId('ctx'));
      setOpaqueFlowCookie(res, 'nonce', crypto.randomBytes(32).toString('base64url'));
      clearFlowCookie(res, 'tenant');
      clearFlowCookie(res, 'flow-kid');
      clearFlowCookie(res, 'proof');
      res.json(AuthEmailContextSchema.response.parse({ csrfToken }));
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) { unavailable(res); return; }
      next(error);
    }
  };

  const requestAccessContext = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!originIsAllowed(req, origins, false)) {
        sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'El origen de la solicitud no está permitido.');
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const identifier = String(req.query.tenant || '').trim();
      const resolved = await findTenant(pool, identifier);
      if (!resolved || resolved.status !== 'ACTIVE') {
        genericTenantUnavailable(res);
        return;
      }
      const context = await withTenant(pool, resolved.id, async client => {
        const tenantResult = await client.query<{ name: string; branding: unknown }>(
          `SELECT name,branding FROM tenants WHERE id=$1 AND status='ACTIVE' LIMIT 1`, [resolved.id]
        );
        if (!tenantResult.rows[0]) return null;
        const policy = await readTenantAuthPolicy(client);
        const tenant = tenantResult.rows[0];
        const branding = typeof tenant.branding === 'string'
          ? JSON.parse(tenant.branding) as Record<string, unknown>
          : (tenant.branding && typeof tenant.branding === 'object' ? tenant.branding as Record<string, unknown> : {});
        const startsAt = Date.parse(String(policy.pocAccess?.startsAt || ''));
        const endsAt = Date.parse(String(policy.pocAccess?.endsAt || ''));
        const pilotActive = policy.pocAccess?.enabled === true && Number.isFinite(startsAt) && Number.isFinite(endsAt) && startsAt <= now() && now() < endsAt;
        const methods: Array<'LOCAL' | 'OIDC' | 'EMAIL_OTP' | 'EMAIL_LINK' | 'ADMIN_HANDOFF'> = [];
        if (allowsTenantAuthMethod(policy, 'LOCAL')) methods.push('LOCAL');
        if (allowsTenantAuthMethod(policy, 'OIDC', policy.providerId)) methods.push('OIDC');
        const canOfferEmailAccess = authConfig.discoveryEnabled && pilotActive && emailDeliveryReady();
        if (canOfferEmailAccess && policy.pocAccess?.channels.includes('EMAIL_OTP')) methods.push('EMAIL_OTP');
        if (canOfferEmailAccess && policy.pocAccess?.channels.includes('EMAIL_LINK')) methods.push('EMAIL_LINK');
        if (pilotActive && policy.pocAccess?.allowInstitutionalHandoff) methods.push('ADMIN_HANDOFF');
        const color = typeof branding.color === 'string' && /^#[0-9a-f]{6}$/i.test(branding.color) ? branding.color : '#315eea';
        const tagline = typeof branding.tagline === 'string' ? branding.tagline.slice(0, 160) : '';
        return { tenantId: resolved.id, name: String(tenant.name), branding: { color, tagline }, methods };
      });
      if (!context) {
        genericTenantUnavailable(res);
        return;
      }
      const csrfToken = crypto.randomBytes(32).toString('base64url');
      const contextId = newId('ctx');
      const browserNonce = crypto.randomBytes(32).toString('base64url');
      setCsrfCookie(res, csrfToken);
      setOpaqueFlowCookie(res, 'context', contextId);
      setOpaqueFlowCookie(res, 'nonce', browserNonce);
      setOpaqueFlowCookie(res, 'tenant', resolved.id);
      const response = AuthAccessContextSchema.response.parse({ ...context, csrfToken });
      res.json(response);
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) { unavailable(res); return; }
      next(error);
    }
  };

  const emailRequest = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!publicActionOrigin(req, res, origins)) return;
      if (Object.keys(req.query || {}).length) {
        sendProblem(res, 400, 'AUTH_EMAIL_INVALID_REQUEST', 'Envía el correo y el método en el cuerpo de la solicitud.');
        return;
      }
      if (!sameToken(req.cookies?.[cookieName()], req.get('x-csrf-token'))) {
        sendProblem(res, 403, 'CSRF_VALIDATION_FAILED', 'Actualiza el contexto de acceso e inténtalo nuevamente.');
        return;
      }
      const contextId = String(req.cookies?.[flowCookieName('context')] || '');
      const browserNonce = String(req.cookies?.[flowCookieName('nonce')] || '');
      if (!OPAQUE_ID_PATTERN.test(contextId) || !CSRF_TOKEN_PATTERN.test(browserNonce)) {
        sendProblem(res, 403, 'AUTH_EMAIL_CONTEXT_REQUIRED', 'Actualiza el contexto de acceso e inténtalo nuevamente.');
        return;
      }
      const body = PilotAccessRequestSchema.body.parse(req.body);
      if (!authConfig.discoveryEnabled || !emailDeliveryReady() || !getEmailAccessService()) {
        unavailable(res);
        return;
      }
      const contextTenantId = String(req.cookies?.[flowCookieName('tenant')] || '').trim();
      if (contextTenantId) {
        let contextAllowsChannel = false;
        try {
          contextAllowsChannel = await withTenant(pool, contextTenantId, async client => {
            const tenant = (await client.query(`SELECT status FROM tenants WHERE id=$1 LIMIT 1`, [contextTenantId])).rows[0];
            const policy = await readTenantAuthPolicy(client);
            const startsAt = Date.parse(String(policy.pocAccess?.startsAt || ''));
            const endsAt = Date.parse(String(policy.pocAccess?.endsAt || ''));
            const pilotActive = policy.pocAccess?.enabled === true && Number.isFinite(startsAt) && Number.isFinite(endsAt)
              && startsAt <= now() && now() < endsAt;
            return tenant?.status === 'ACTIVE' && pilotActive && policy.pocAccess?.channels.includes(body.channel) === true;
          });
        } catch { contextAllowsChannel = false; }
        if (!contextAllowsChannel) {
          sendProblem(res, 409, 'AUTH_EMAIL_CHANNEL_UNAVAILABLE', 'Este método no está disponible para la institución seleccionada.');
          return;
        }
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const result = await getEmailAccessService()!.request({
        email: body.email,
        channel: body.channel,
        contextId,
        browserNonce,
        // Prefer the tenant chosen in the same-browser HttpOnly context. A
        // request body may carry a discovery hint, but cannot override it.
        tenantHint: contextTenantId || body.tenantHint
      });
      if (result.status === 'GLOBAL_LIMITED') {
        res.setHeader('Retry-After', '3600');
        sendProblem(res, 429, 'AUTH_ACCESS_RATE_LIMITED', 'Espera antes de volver a intentar.');
        return;
      }
      if (result.status === 'UNAVAILABLE') { unavailable(res); return; }
      if (!authConfig.activeHmacKeyId) { unavailable(res); return; }
      setOpaqueFlowCookie(res, 'flow-kid', authConfig.activeHmacKeyId);
      const response = PilotAccessRequestSchema.response.parse({ accepted: true, flowId: result.flowId });
      res.status(202).json(response);
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) { unavailable(res); return; }
      if ((error as { name?: string })?.name === 'ZodError') {
        sendProblem(res, 400, 'VALIDATION_FAILED', 'Los datos suministrados no cumplen con el esquema requerido.');
        return;
      }
      next(error);
    }
  };

  const emailVerify = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!publicActionOrigin(req, res, origins)) return;
      if (Object.keys(req.query || {}).length) {
        sendProblem(res, 400, 'AUTH_EMAIL_INVALID_REQUEST', 'Envía el código únicamente en el cuerpo de la solicitud.');
        return;
      }
      if (!sameToken(req.cookies?.[cookieName()], req.get('x-csrf-token'))) {
        sendProblem(res, 403, 'CSRF_VALIDATION_FAILED', 'Actualiza el contexto de acceso e inténtalo nuevamente.');
        return;
      }
      const body = PilotAccessVerifySchema.body.parse(req.body);
      const contextId = String(req.cookies?.[flowCookieName('context')] || '');
      const browserNonce = String(req.cookies?.[flowCookieName('nonce')] || '');
      const challengeKeyId = String(req.cookies?.[flowCookieName('flow-kid')] || '');
      if (!OPAQUE_ID_PATTERN.test(contextId) || !CSRF_TOKEN_PATTERN.test(browserNonce) ||
          !/^[A-Za-z0-9_-]{1,32}$/.test(challengeKeyId)) {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'El código no se pudo verificar. Solicita uno nuevo e inténtalo nuevamente.');
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const result = await getEmailAccessService()?.verify({
        flowId: body.flowId, otp: body.otp, contextId, browserNonce, challengeKeyId
      });
      if (!result || result.status === 'UNAVAILABLE') { unavailable(res); return; }
      if (result.status === 'RATE_LIMITED') {
        sendProblem(res, 429, 'AUTH_ACCESS_RATE_LIMITED', 'Espera antes de volver a intentar.');
        return;
      }
      if (result.status !== 'VERIFIED' || !result.proofTicket || !result.proofExpiresAt) {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'El código no se pudo verificar. Solicita uno nuevo e inténtalo nuevamente.');
        return;
      }
      const remaining = Math.max(0, result.proofExpiresAt - now());
      setProofCookie(res, result.proofTicket, remaining);
      clearFlowCookie(res, 'flow-kid');
      const response = PilotAccessVerifySchema.response.parse({
        verified: true,
        contextId,
        expiresAt: new Date(result.proofExpiresAt).toISOString()
      });
      res.json(response);
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) { unavailable(res); return; }
      if ((error as { name?: string })?.name === 'ZodError') {
        sendProblem(res, 400, 'VALIDATION_FAILED', 'Los datos suministrados no cumplen con el esquema requerido.');
        return;
      }
      next(error);
    }
  };

  const emailVerifyLink = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!publicActionOrigin(req, res, origins)) return;
      if (Object.keys(req.query || {}).length) {
        sendProblem(res, 400, 'AUTH_EMAIL_INVALID_REQUEST', 'Envía el enlace únicamente en el cuerpo de la solicitud.');
        return;
      }
      const body = PilotEmailLinkVerifySchema.body.parse(req.body);
      const contextId = String(req.cookies?.[flowCookieName('context')] || '');
      const browserNonce = String(req.cookies?.[flowCookieName('nonce')] || '');
      if (!OPAQUE_ID_PATTERN.test(contextId) || !CSRF_TOKEN_PATTERN.test(browserNonce)) {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'El enlace no se pudo verificar en este navegador. Solicita un código de acceso e inténtalo nuevamente.');
        return;
      }
      if (!authConfig.discoveryEnabled || !emailDeliveryReady() || !getEmailAccessService()) {
        unavailable(res);
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const result = await getEmailAccessService()?.verifyLink({
        flowId: body.flowId, token: body.token, contextId, browserNonce
      });
      if (!result || result.status === 'UNAVAILABLE') { unavailable(res); return; }
      if (result.status === 'RATE_LIMITED') {
        sendProblem(res, 429, 'AUTH_ACCESS_RATE_LIMITED', 'Espera antes de volver a intentar.');
        return;
      }
      if (result.status !== 'VERIFIED' || !result.proofTicket || !result.proofExpiresAt) {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'El enlace no se pudo verificar en este navegador o ya venció. Solicita un código de acceso e inténtalo nuevamente.');
        return;
      }
      const remaining = Math.max(0, result.proofExpiresAt - now());
      const csrfToken = crypto.randomBytes(32).toString('base64url');
      setProofCookie(res, result.proofTicket, remaining);
      setCsrfCookie(res, csrfToken);
      clearFlowCookie(res, 'flow-kid');
      const response = PilotEmailLinkVerifySchema.response.parse({
        verified: true,
        contextId,
        expiresAt: new Date(result.proofExpiresAt).toISOString(),
        csrfToken
      });
      res.json(response);
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) { unavailable(res); return; }
      if ((error as { name?: string })?.name === 'ZodError') {
        sendProblem(res, 400, 'VALIDATION_FAILED', 'El enlace no cumple el formato requerido.');
        return;
      }
      next(error);
    }
  };

  const emailMemberships = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!originIsAllowed(req, origins, false)) {
        sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'El origen de la solicitud no está permitido.');
        return;
      }
      if (!sameToken(req.cookies?.[cookieName()], req.get('x-csrf-token'))) {
        sendProblem(res, 403, 'CSRF_VALIDATION_FAILED', 'Actualiza el contexto de acceso e inténtalo nuevamente.');
        return;
      }
      const query = PilotAccessMembershipsSchema.query.parse(req.query);
      const contextId = String(req.cookies?.[flowCookieName('context')] || '');
      const browserNonce = String(req.cookies?.[flowCookieName('nonce')] || '');
      const proofTicket = String(req.cookies?.[flowCookieName('proof')] || '');
      if (query.contextId !== contextId || !CSRF_TOKEN_PATTERN.test(browserNonce) || !CSRF_TOKEN_PATTERN.test(proofTicket)) {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'Verifica de nuevo tu correo para consultar las instituciones disponibles.');
        return;
      }
      const result = await getEmailAccessService()?.memberships({
        flowId: query.flowId, contextId, browserNonce, proofTicket
      });
      if (!result || result.status === 'UNAVAILABLE') { unavailable(res); return; }
      if (result.status !== 'OK') {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'Verifica de nuevo tu correo para consultar las instituciones disponibles.');
        return;
      }
      const response = PilotAccessMembershipsSchema.response.parse({ memberships: result.memberships });
      res.json(response);
    } catch (error) {
      if ((error as { name?: string })?.name === 'ZodError') {
        sendProblem(res, 400, 'VALIDATION_FAILED', 'Los datos suministrados no cumplen con el esquema requerido.');
        return;
      }
      next(error);
    }
  };

  const emailSelect = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!publicActionOrigin(req, res, origins)) return;
      if (Object.keys(req.query || {}).length) {
        sendProblem(res, 400, 'AUTH_EMAIL_INVALID_REQUEST', 'Envía la institución y el flujo en el cuerpo de la solicitud.');
        return;
      }
      if (!sameToken(req.cookies?.[cookieName()], req.get('x-csrf-token'))) {
        sendProblem(res, 403, 'CSRF_VALIDATION_FAILED', 'Actualiza el contexto de acceso e inténtalo nuevamente.');
        return;
      }
      const body = PilotAccessSelectSchema.body.parse(req.body);
      const contextId = String(req.cookies?.[flowCookieName('context')] || '');
      const browserNonce = String(req.cookies?.[flowCookieName('nonce')] || '');
      const proofTicket = String(req.cookies?.[flowCookieName('proof')] || '');
      if (body.contextId !== contextId || !CSRF_TOKEN_PATTERN.test(browserNonce) || !CSRF_TOKEN_PATTERN.test(proofTicket)) {
        sendProblem(res, 401, 'AUTH_EMAIL_PROOF_REJECTED', 'Verifica de nuevo tu correo antes de seleccionar la institución.');
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const result = await getEmailAccessService()?.select({
        tenantId: body.tenantId, flowId: body.flowId, contextId, browserNonce, proofTicket,
        userAgent: req.get('user-agent') || undefined, ipAddress: req.ip || undefined
      });
      if (!result || result.status === 'UNAVAILABLE') { unavailable(res); return; }
      if (result.status !== 'SELECTED' || !result.user || !result.session) {
        sendProblem(res, 401, 'AUTH_EMAIL_MEMBERSHIP_REJECTED', 'No se pudo confirmar el acceso. Inicia de nuevo el proceso.');
        return;
      }
      const accessToken = await signAccessToken({
        sub: result.user.id, tid: body.tenantId, role: result.user.role, sid: result.session.id, email: result.user.email
      });
      setAuthCookies(res, {
        accessToken, refreshToken: result.session.rawRefreshToken, tenantId: body.tenantId,
        absoluteExpiresAt: result.session.absoluteExpiresAt, isProduction: config.NODE_ENV === 'production'
      });
      clearCsrfCookie(res);
      const response = PilotAccessSelectSchema.response.parse({
        success: true, user: result.user, expiresAt: result.session.expiresAt,
        absoluteExpiresAt: result.session.absoluteExpiresAt
      });
      res.json(response);
    } catch (error) {
      if ((error as { name?: string })?.name === 'ZodError') {
        sendProblem(res, 400, 'VALIDATION_FAILED', 'Los datos suministrados no cumplen con el esquema requerido.');
        return;
      }
      next(error);
    }
  };

  const redeemPilotGrant = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    noStore(res);
    try {
      const authConfig = getAuthConfig();
      const origins = allowedOrigins(authConfig);
      if (!publicActionOrigin(req, res, origins)) return;
      if (Object.keys(req.query || {}).length) {
        sendProblem(res, 400, 'PILOT_GRANT_INVALID_REQUEST', 'Envía los datos de canje en el cuerpo de la solicitud.');
        return;
      }
      const body = PilotGrantRedeemSchema.body.parse(req.body);
      const cookieToken = req.cookies?.[cookieName()];
      const headerToken = req.get('x-csrf-token');
      if (!sameToken(body.csrfToken, cookieToken) || !sameToken(body.csrfToken, headerToken)) {
        sendProblem(res, 403, 'CSRF_VALIDATION_FAILED', 'Actualiza el contexto de acceso e inténtalo nuevamente.');
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'IP_PER_MINUTE', req.ip || 'unknown', res, now)) return;
      const resolved = await findTenant(pool, body.tenantId);
      if (!resolved || resolved.status !== 'ACTIVE') {
        sendProblem(res, 401, 'PILOT_ACCESS_REJECTED', 'El acceso no está disponible. Verifica la institución y la concesión o solicita otra.');
        return;
      }
      if (!await consumeLimit(pool, authConfig, 'FLOW_VERIFY', `${resolved.id}:${body.invitationId}`, res, now)) return;
      const outcome = await grants.redeem({
        tenantId: resolved.id,
        invitationId: body.invitationId,
        email: body.email,
        token: body.token,
        userAgent: req.get('user-agent') || undefined,
        ipAddress: req.ip || undefined
      });
      if (outcome.status !== 'REDEEMED') {
        // Invalid, unknown, revoked, expired, disabled and mismatched grants are intentionally indistinguishable.
        sendProblem(res, 401, 'PILOT_ACCESS_REJECTED', 'El acceso no está disponible. Verifica la institución y la concesión o solicita otra.');
        return;
      }
      const user = outcome.user as { id: string; email: string; role: string };
      const session = outcome.session as { id: string; expiresAt: number; absoluteExpiresAt: number };
      const rawRefreshToken = String(outcome.refreshToken || '');
      if (!rawRefreshToken || !session.id || !Number.isSafeInteger(session.absoluteExpiresAt)) {
        unavailable(res);
        return;
      }
      const accessToken = await signAccessToken({ sub: user.id, tid: resolved.id, role: user.role, sid: session.id, email: user.email });
      setAuthCookies(res, {
        accessToken,
        refreshToken: rawRefreshToken,
        tenantId: resolved.id,
        absoluteExpiresAt: session.absoluteExpiresAt,
        isProduction: config.NODE_ENV === 'production'
      });
      clearCsrfCookie(res);
      res.json({ success: true, user, expiresAt: session.expiresAt, absoluteExpiresAt: session.absoluteExpiresAt });
    } catch (error) {
      if (error instanceof AuthAccessLimitUnavailableError) { unavailable(res); return; }
      if ((error as { name?: string })?.name === 'ZodError') {
        sendProblem(res, 400, 'VALIDATION_FAILED', 'Los datos de canje no cumplen el formato requerido.');
        return;
      }
      next(error);
    }
  };

  defineRoute(router, {
    method: 'get', path: '/access-context', fullPath: '/api/v1/auth/access-context',
    permission: 'public', summary: 'Consultar el contexto público mínimo de una institución',
    schema: { query: AuthAccessContextSchema.query, response: AuthAccessContextSchema.response, tags: ['auth', 'pilot-access'] },
    handler: requestAccessContext
  });
  defineRoute(router, {
    method: 'get', path: '/email/context', fullPath: '/api/v1/auth/email/context',
    permission: 'public', summary: 'Crear un contexto anónimo para acceso email-first sin seleccionar institución',
    schema: { response: AuthEmailContextSchema.response, tags: ['auth', 'pilot-access'] },
    handler: requestEmailContext
  });
  defineRoute(router, {
    method: 'post', path: '/email/request', fullPath: '/api/v1/auth/email/request',
    permission: 'public', summary: 'Solicitar un código de acceso por correo sin revelar si la cuenta existe',
    schema: { body: PilotAccessRequestSchema.body, response: PilotAccessRequestSchema.response, tags: ['auth', 'pilot-access'] },
    handler: emailRequest
  });
  defineRoute(router, {
    method: 'post', path: '/email/verify', fullPath: '/api/v1/auth/email/verify',
    permission: 'public', summary: 'Verificar el código de acceso ligado al contexto del navegador',
    schema: { body: PilotAccessVerifySchema.body, response: PilotAccessVerifySchema.response, tags: ['auth', 'pilot-access'] },
    handler: emailVerify
  });
  defineRoute(router, {
    method: 'post', path: '/email/verify-link', fullPath: '/api/v1/auth/email/verify-link',
    permission: 'public', summary: 'Confirmar un enlace mágico de un solo uso en el navegador que inició el acceso',
    schema: { body: PilotEmailLinkVerifySchema.body, response: PilotEmailLinkVerifySchema.response, tags: ['auth', 'pilot-access'] },
    handler: emailVerifyLink
  });
  defineRoute(router, {
    method: 'get', path: '/email/memberships', fullPath: '/api/v1/auth/email/memberships',
    permission: 'public', summary: 'Listar instituciones disponibles después de verificar el correo',
    schema: { query: PilotAccessMembershipsSchema.query, response: PilotAccessMembershipsSchema.response, tags: ['auth', 'pilot-access'] },
    handler: emailMemberships
  });
  defineRoute(router, {
    method: 'post', path: '/email/select', fullPath: '/api/v1/auth/email/select',
    permission: 'public', summary: 'Seleccionar una institución y crear la sesión piloto en una transacción',
    schema: { body: PilotAccessSelectSchema.body, response: PilotAccessSelectSchema.response, tags: ['auth', 'pilot-access'] },
    handler: emailSelect
  });
  defineRoute(router, {
    method: 'post', path: '/pilot-grants/redeem', fullPath: '/api/v1/auth/pilot-grants/redeem',
    permission: 'public', summary: 'Canjear una concesión PoC de un solo uso',
    schema: { body: PilotGrantRedeemSchema.body, tags: ['auth', 'pilot-access'] },
    handler: redeemPilotGrant
  });
  return router;
}

export const pilotAccessRouter = createPilotAccessRouter();

export function registerPilotGrantAdministration(router: Router, pool: pg.Pool = getDbPool()): void {
  const grants = new PilotAccessGrantService(pool);
  defineRoute(router, {
    method: 'get', path: '/users/:id/pilot-access-grants', fullPath: '/api/v1/academic/users/:id/pilot-access-grants',
    permission: 'academic:user:manage', summary: 'Consultar el estado mínimo de la concesión PoC más reciente',
    schema: {
      params: PilotGrantStateSchema.params,
      response: PilotGrantStateSchema.response,
      openapiResponses: PILOT_GRANT_STATE_OPENAPI_RESPONSES
    },
    handler: async (req, res, next) => {
      noStore(res);
      if (!tenantAdminOnly(req, res)) return;
      try {
        const grant = await grants.getLatestState({ tenantId: req.principal!.tenantId, userId: req.params.id });
        const response = PilotGrantStateSchema.response.safeParse({ grant });
        if (!response.success) {
          sendProblem(res, 503, 'PILOT_GRANT_STATE_INVALID', 'No fue posible validar el estado mínimo de acceso.');
          return;
        }
        res.json(response.data);
      } catch (error) { next(error); }
    }
  });

  defineRoute(router, {
    method: 'post', path: '/users/:id/pilot-access-grants', fullPath: '/api/v1/academic/users/:id/pilot-access-grants',
    permission: 'academic:user:manage', summary: 'Emitir una concesión PoC manual a un docente o estudiante',
    noRequestBody: true,
    schema: { params: USER_ID_SCHEMA.params, openapiResponses: PILOT_GRANT_ISSUE_OPENAPI_RESPONSES },
    handler: async (req, res, next) => {
      noStore(res);
      if (!tenantAdminOnly(req, res) || !actionOrigin(req, res)) return;
      try {
        const authConfig = loadAuthAccessConfig();
        const origins = allowedOrigins(authConfig);
        if (!authConfig.activeHmacKeyId || !authConfig.hmacKeyring.size || !origins.length) {
          unavailable(res);
          return;
        }
        const result = await grants.issue({ tenantId: req.principal!.tenantId, userId: req.params.id, actorId: req.principal!.userId });
        if (result.status !== 'ISSUED') { grantFailure(res, result.status); return; }
        const accessUrl = new URL('/', origins[0]);
        const tenant = await withTenant(pool, req.principal!.tenantId, async client => {
          const row = await client.query<{ slug: string }>("SELECT slug FROM tenants WHERE id=$1 AND status='ACTIVE'", [req.principal!.tenantId]);
          return row.rows[0] || null;
        });
        if (!tenant) {
          sendProblem(res, 409, 'PILOT_GRANT_NOT_CHANGED', 'La concesión no pudo modificarse.');
          return;
        }
        accessUrl.hash = `/login?tenant=${encodeURIComponent(tenant.slug)}&invitationId=${encodeURIComponent(String(result.invitationId))}`;
        res.status(201).json({
          success: true,
          grant: { invitationId: result.invitationId, expiresAt: result.expiresAt, accessUrl: accessUrl.toString() },
          token: result.token
        });
      } catch (error) { next(error); }
    }
  });

  defineRoute(router, {
    method: 'delete', path: '/users/:id/pilot-access-grants/:grantId', fullPath: '/api/v1/academic/users/:id/pilot-access-grants/:grantId',
    permission: 'academic:user:manage', summary: 'Revocar una concesión PoC manual pendiente',
    schema: { params: GRANT_ID_SCHEMA.params },
    handler: async (req, res, next) => {
      noStore(res);
      if (!tenantAdminOnly(req, res) || !actionOrigin(req, res)) return;
      try {
        const result = await grants.revoke({ tenantId: req.principal!.tenantId, invitationId: req.params.grantId, actorId: req.principal!.userId });
        if (result.status !== 'REVOKED') { grantFailure(res, result.status); return; }
        res.json({ success: true, grant: { invitationId: req.params.grantId, status: 'REVOKED' } });
      } catch (error) { next(error); }
    }
  });
}
