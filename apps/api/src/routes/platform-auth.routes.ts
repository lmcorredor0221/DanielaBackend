import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { PlatformLoginSchema } from '@plataforma/contracts';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import type { PlatformConfig } from '../config/platform-config.js';

function cookieNames(secure: boolean) {
  const prefix = secure ? '__Host-' : '';
  return { access: `${prefix}platform_at`, refresh: `${prefix}platform_rt`, csrf: `${prefix}platform_csrf` };
}

function setSessionCookies(res: Response, config: PlatformConfig, session: Awaited<ReturnType<PlatformAuthService['login']>>): void {
  if (!session) return;
  const names = cookieNames(config.secureCookies);
  const common = { sameSite: 'lax' as const, secure: config.secureCookies, path: '/', expires: new Date(session.expiresAt) };
  res.cookie(names.access, session.accessToken, { ...common, httpOnly: true, maxAge: config.accessTtlSeconds * 1000 });
  res.cookie(names.refresh, session.refreshToken, { ...common, httpOnly: true });
  res.cookie(names.csrf, session.csrfToken, { ...common, httpOnly: false });
}

function clearSessionCookies(res: Response, config: PlatformConfig): void {
  const names = cookieNames(config.secureCookies);
  const common = { sameSite: 'lax' as const, secure: config.secureCookies, path: '/' };
  for (const name of Object.values(names)) res.clearCookie(name, common);
}

function cookie(req: Request, name: string): string | undefined {
  return (req.cookies as Record<string, string> | undefined)?.[name];
}

function problem(res: Response, status: number, code: string, detail: string): void {
  res.status(status).type('application/problem+json').json({ type: `urn:daniela:problem:${code.toLowerCase()}`, title: code, status, detail });
}

function requestOriginAllowed(req: Request, config: PlatformConfig): boolean {
  const origin = req.get('origin');
  return !!origin && config.allowedOrigins.includes(origin);
}

function csrfValid(req: Request, config: PlatformConfig): boolean {
  const names = cookieNames(config.secureCookies);
  const cookieValue = cookie(req, names.csrf);
  const headerValue = req.get('x-platform-csrf');
  if (!cookieValue || !headerValue || cookieValue.length !== headerValue.length) return false;
  return crypto.timingSafeEqual(Buffer.from(cookieValue), Buffer.from(headerValue));
}

export function createPlatformAuthRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const service = new PlatformAuthService(pool, {
    schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs
  });
  const names = cookieNames(config.secureCookies);

  router.post('/login', async (req, res) => {
    if (!requestOriginAllowed(req, config)) return problem(res, 403, 'ORIGIN_DENIED', 'Origen no permitido.');
    const parsed = PlatformLoginSchema.body.safeParse(req.body);
    if (!parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'Escribe un usuario y una contraseña válidos.');
    try {
      if (await service.consumeLoginAttempt(parsed.data.username, req.ip)) {
        res.setHeader('Retry-After', '900');
        return problem(res, 429, 'RATE_LIMITED', 'Demasiados intentos. Espera antes de volver a intentar.');
      }
      const session = await service.login(parsed.data.username, parsed.data.password, {
        ip: req.ip, userAgent: req.get('user-agent'), correlationId: req.get('x-request-id') || undefined
      });
      if (!session) {
        return problem(res, 401, 'INVALID_CREDENTIALS', 'Usuario o contraseña incorrectos.');
      }
      setSessionCookies(res, config, session);
      return res.status(200).json({ principal: session.principal, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
    } catch {
      return problem(res, 503, 'PLATFORM_AUTH_UNAVAILABLE', 'No fue posible iniciar sesión en la administración de plataforma.');
    }
  });

  router.get('/me', async (req, res) => {
    const access = cookie(req, names.access);
    if (!access) return problem(res, 401, 'UNAUTHORIZED', 'Inicia sesión como administrador de plataforma.');
    try {
      const principal = await service.authenticate(access);
      if (!principal) return problem(res, 401, 'UNAUTHORIZED', 'La sesión global no es válida o fue revocada.');
      return res.json({ principal });
    } catch {
      return problem(res, 503, 'PLATFORM_AUTH_UNAVAILABLE', 'No fue posible validar la sesión global.');
    }
  });

  router.post('/refresh', async (req, res) => {
    if (!requestOriginAllowed(req, config) || !csrfValid(req, config)) return problem(res, 403, 'CSRF_REJECTED', 'La solicitud no superó la validación de origen y CSRF.');
    const rawRefresh = cookie(req, names.refresh);
    if (!rawRefresh) return problem(res, 401, 'UNAUTHORIZED', 'La sesión global expiró. Inicia sesión nuevamente.');
    try {
      const session = await service.refresh(rawRefresh, req.get('x-request-id') || undefined);
      if (!session) {
        clearSessionCookies(res, config);
        return problem(res, 401, 'UNAUTHORIZED', 'La sesión global expiró o fue revocada. Inicia sesión nuevamente.');
      }
      setSessionCookies(res, config, session);
      return res.json({ principal: session.principal, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
    } catch {
      return problem(res, 503, 'PLATFORM_AUTH_UNAVAILABLE', 'No fue posible renovar la sesión global.');
    }
  });

  router.post('/logout', async (req, res) => {
    if (!requestOriginAllowed(req, config) || !csrfValid(req, config)) return problem(res, 403, 'CSRF_REJECTED', 'La solicitud no superó la validación de origen y CSRF.');
    try {
      await service.logout(cookie(req, names.refresh), req.get('x-request-id') || undefined);
      clearSessionCookies(res, config);
      return res.status(204).end();
    } catch {
      return problem(res, 503, 'PLATFORM_AUTH_UNAVAILABLE', 'No fue posible cerrar la sesión global.');
    }
  });

  return router;
}
