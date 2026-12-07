import rateLimit from 'express-rate-limit';
import type pg from 'pg';
import { sendProblem } from './problem.js';
import { PgRateLimitStore } from './pg-rate-limit-store.js';
import { getDbPool } from '../db/pool.js';

export { PgRateLimitStore };

function resolveStore(pool?: pg.Pool) {
  if (pool) {
    return new PgRateLimitStore(pool);
  }
  try {
    const p = getDbPool();
    return new PgRateLimitStore(p);
  } catch {
    return undefined; // Memoria por defecto si no hay pool listo
  }
}

const isTestEnv = process.env.NODE_ENV === 'test';

export function createAuthRateLimiter(pool?: pg.Pool) {
  return rateLimit({
    windowMs: 60 * 1000, // 1 minuto
    max: isTestEnv ? 1000 : 10, // 10 peticiones/minuto en producción
    standardHeaders: true,
    legacyHeaders: false,
    store: resolveStore(pool),
    handler: (_req, res) => {
      sendProblem(res, 429, 'RATE_LIMIT_EXCEEDED', 'Demasiados intentos de autenticación. Intente más tarde.');
    }
  });
}

export function createAiRateLimiter(pool?: pg.Pool) {
  return rateLimit({
    windowMs: 60 * 1000, // 1 minuto
    max: isTestEnv ? 1000 : 30, // 30 peticiones/minuto en producción
    standardHeaders: true,
    legacyHeaders: false,
    store: resolveStore(pool),
    validate: { xForwardedForHeader: false, default: true },
    handler: (_req, res) => {
      sendProblem(res, 429, 'AI_RATE_LIMIT_EXCEEDED', 'Límite de solicitudes de IA excedido para este minuto.');
    }
  });
}

export function createUploadRateLimiter(pool?: pg.Pool) {
  return rateLimit({
    windowMs: 60 * 1000, // 1 minuto
    max: isTestEnv ? 1000 : 5, // 5 subidas/minuto en producción
    standardHeaders: true,
    legacyHeaders: false,
    store: resolveStore(pool),
    handler: (_req, res) => {
      sendProblem(res, 429, 'UPLOAD_RATE_LIMIT_EXCEEDED', 'Límite de subida de archivos excedido.');
    }
  });
}

export const authRateLimiter = createAuthRateLimiter();
export const aiRateLimiter = createAiRateLimiter();
export const uploadRateLimiter = createUploadRateLimiter();
