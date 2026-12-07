import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformAuthService, type PlatformPrincipal } from '../security/platform-auth.service.js';

export function cookieNames(secure: boolean) {
  const prefix = secure ? '__Host-' : '';
  return { access: `${prefix}platform_at`, csrf: `${prefix}platform_csrf` };
}
export function cookie(req: Request, name: string): string | undefined {
  return (req.cookies as Record<string, string> | undefined)?.[name];
}
export function problem(res: Response, status: number, code: string, detail: string): void {
  res.status(status).type('application/problem+json').json({ type: `urn:daniela:problem:${code.toLowerCase()}`, title: code, status, detail });
}
export function origin(req: Request, config: PlatformConfig): string | null {
  const value = req.get('origin');
  return value && config.allowedOrigins.includes(value) ? value : null;
}
function csrfValid(req: Request, config: PlatformConfig): boolean {
  const names = cookieNames(config.secureCookies);
  const cookieValue = cookie(req, names.csrf);
  const headerValue = req.get('x-platform-csrf');
  if (!cookieValue || !headerValue || cookieValue.length !== headerValue.length) return false;
  return crypto.timingSafeEqual(Buffer.from(cookieValue), Buffer.from(headerValue));
}
export function writeGuard(req: Request, res: Response, config: PlatformConfig): boolean {
  if (!origin(req, config) || !csrfValid(req, config)) {
    problem(res, 403, 'CSRF_REJECTED', 'La solicitud no superó la validación de origen y CSRF.');
    return false;
  }
  return true;
}
export async function principal(req: Request, res: Response, config: PlatformConfig, auth: PlatformAuthService): Promise<PlatformPrincipal | null> {
  const access = cookie(req, cookieNames(config.secureCookies).access);
  if (!access) { problem(res, 401, 'UNAUTHORIZED', 'Inicia sesión como administrador de plataforma.'); return null; }
  const current = await auth.authenticate(access);
  if (!current) { problem(res, 401, 'UNAUTHORIZED', 'La sesión global no es válida o fue revocada.'); return null; }
  return current;
}
