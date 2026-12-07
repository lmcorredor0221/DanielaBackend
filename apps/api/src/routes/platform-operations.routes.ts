import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { PlatformOperationsQuerySchema } from '@plataforma/contracts';
import { canPlatform } from '@plataforma/domain';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformOperationsService } from '../application/platform/platform-operations.service.js';
import { PgPlatformOperationsRepository } from '../infrastructure/pg/platform-operations.repo.js';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import { principal, problem } from './platform-route-helpers.js';

export function createPlatformOperationsRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const auth = new PlatformAuthService(pool, { schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs });
  const service = new PlatformOperationsService(new PgPlatformOperationsRepository(pool, config.controlSchema));

  router.get('/analytics/operations', async (req: Request, res: Response) => {
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:operations:read')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar la operación global.');
    const parsed = PlatformOperationsQuerySchema.query.safeParse(req.query);
    if (!parsed.success) return problem(res, 400, 'INVALID_OPERATIONS_FILTER', 'Revisa el intervalo de fechas y la institución.');
    try {
      const result = await service.snapshot(actor.id, parsed.data);
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Pragma', 'no-cache');
      return res.json(result);
    } catch (error: any) {
      if (error?.code === 'TENANT_NOT_FOUND') return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión global ya no está activa.');
      return problem(res, 503, 'PLATFORM_OPERATIONS_UNAVAILABLE', 'No fue posible consultar la operación; puedes reintentar.');
    }
  });
  return router;
}
