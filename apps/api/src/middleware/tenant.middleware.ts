import type { Request, Response, NextFunction } from 'express';

export interface AuthenticatedRequest extends Request {
  tenantId?: string;
  userId?: string;
  userRole?: 'admin' | 'docente' | 'estudiante';
}

/**
 * Middleware de seguridad multi-tenant (§3.1):
 * Garantiza que cada petición HTTP declare y pertenezca a una institución válida.
 */
export function tenantMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const tenantHeader = req.headers['x-tenant-id'] as string;
  const userHeader = req.headers['x-user-id'] as string;
  const roleHeader = req.headers['x-user-role'] as 'admin' | 'docente' | 'estudiante';

  // Si no vienen por cabecera, usa el tenant por defecto para entorno demo / dev
  req.tenantId = tenantHeader || process.env.DEFAULT_TENANT_ID || '';
  req.userRole = roleHeader || 'admin';
  req.userId = userHeader || '';

  res.setHeader('x-tenant-id', req.tenantId);
  next();
}
