import type { Request, Response, NextFunction } from 'express';
import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';

export interface IdempotencyOptions {
  ttlMs?: number; // Tiempo de vida del registro (por defecto 24h)
}

/**
 * Middleware que garantiza la idempotencia de peticiones POST/PUT/PATCH
 * respaldado por la tabla `idempotency_keys` en PostgreSQL con aislamiento multi-tenant.
 */
export function idempotencyMiddleware(
  pool: pg.Pool,
  options: IdempotencyOptions = {}
) {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Solo aplicar a mutaciones
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) {
      return next();
    }

    const key = (req.headers['idempotency-key'] || req.headers['Idempotency-Key']) as string;
    if (!key || !key.trim()) {
      return next();
    }

    const tenantId =
      (req as any).user?.tenantId ||
      (req as any).tenantId ||
      (req.headers['x-tenant-id'] as string) ||
      'global';

    const now = Date.now();

    try {
      // 1. Verificar si ya existe una respuesta previa no expirada
      const existing = await withTenant(pool, tenantId, async (client) => {
        const queryRes = await client.query(
          `SELECT response_body, status_code
           FROM idempotency_keys
           WHERE tenant_id = $1 AND key = $2 AND expires_at > $3;`,
          [tenantId, key.trim(), now]
        );
        return queryRes.rows.length > 0 ? queryRes.rows[0] : null;
      });

      if (existing) {
        res.set('X-Idempotent-Replay', 'true');
        const body =
          typeof existing.response_body === 'string'
            ? JSON.parse(existing.response_body)
            : existing.response_body;
        res.status(existing.status_code).json(body);
        return;
      }

      // 2. Interceptar res.json / res.send para persistir la respuesta exitosa
      const originalJson = res.json.bind(res);
      const originalSend = res.send.bind(res);

      res.json = (body: any): Response => {
        // Restaurar para evitar doble llamada
        res.json = originalJson;

        // Persistir solo si el código es exitoso (2xx)
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const expiresAt = Date.now() + ttlMs;
          withTenant(pool, tenantId, async (client) => {
            await client.query(
              `INSERT INTO idempotency_keys (
                key, tenant_id, response_body, status_code, created_at, expires_at
              ) VALUES ($1, $2, $3, $4, $5, $6)
              ON CONFLICT (tenant_id, key) DO UPDATE SET
                response_body = EXCLUDED.response_body,
                status_code = EXCLUDED.status_code,
                expires_at = EXCLUDED.expires_at;`,
              [
                key.trim(),
                tenantId,
                JSON.stringify(body),
                res.statusCode,
                Date.now(),
                expiresAt
              ]
            );
          }).catch((err) => {
            console.error('[idempotency] Error persistiendo clave de idempotencia:', err.message);
          });
        }

        return originalJson(body);
      };

      res.send = (body: any): Response => {
        res.send = originalSend;

        if (res.statusCode >= 200 && res.statusCode < 300) {
          let parsedBody = body;
          try {
            if (typeof body === 'string') {
              parsedBody = JSON.parse(body);
            }
          } catch {
            parsedBody = { raw: String(body) };
          }

          const expiresAt = Date.now() + ttlMs;
          withTenant(pool, tenantId, async (client) => {
            await client.query(
              `INSERT INTO idempotency_keys (
                key, tenant_id, response_body, status_code, created_at, expires_at
              ) VALUES ($1, $2, $3, $4, $5, $6)
              ON CONFLICT (tenant_id, key) DO UPDATE SET
                response_body = EXCLUDED.response_body,
                status_code = EXCLUDED.status_code,
                expires_at = EXCLUDED.expires_at;`,
              [
                key.trim(),
                tenantId,
                JSON.stringify(parsedBody),
                res.statusCode,
                Date.now(),
                expiresAt
              ]
            );
          }).catch((err) => {
            console.error('[idempotency] Error persistiendo clave de idempotencia:', err.message);
          });
        }

        return originalSend(body);
      };

      next();
    } catch (err) {
      console.error('[idempotency] Error consultando clave:', err);
      next();
    }
  };
}
