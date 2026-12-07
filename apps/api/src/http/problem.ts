import type { Response, Request, NextFunction } from 'express';
import crypto from 'node:crypto';

export interface ProblemDetails {
  type?: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance?: string;
  correlationId: string;
  errors?: any;
}

export function getCorrelationId(req: Request): string {
  const incoming = req.headers['x-request-id'] || req.headers['x-correlation-id'];
  if (typeof incoming === 'string' && incoming.trim().length > 0) {
    return incoming.trim();
  }
  return crypto.randomUUID();
}

export function sendProblem(
  res: Response,
  status: number,
  code: string,
  detail?: string,
  errors?: any
): void {
  const req = res.req;
  const correlationId = (res.locals && res.locals.correlationId) || (req ? getCorrelationId(req) : crypto.randomUUID());

  res.setHeader('Content-Type', 'application/problem+json');
  res.setHeader('x-correlation-id', correlationId);

  const body: ProblemDetails = {
    title: status >= 500 ? 'Internal Server Error' : 'Request Error',
    status,
    code,
    correlationId
  };

  // Solo exponer el detalle si no es un error de servidor interno 5xx (a menos que se esté en test/dev)
  if (detail && (status < 500 || process.env.NODE_ENV !== 'production')) {
    body.detail = detail;
  }

  if (errors) {
    body.errors = errors;
  }

  res.status(status).json(body);
}

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const cid = getCorrelationId(req);
  res.locals = res.locals || {};
  res.locals.correlationId = cid;
  res.setHeader('x-correlation-id', cid);
  next();
}

export function problemErrorHandler(
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const correlationId = res.locals?.correlationId || getCorrelationId(req);

  // Manejo de límite de payload de Express
  if (err.type === 'entity.too.large' || err.status === 413) {
    sendProblem(res, 413, 'PAYLOAD_TOO_LARGE', 'El tamaño del payload supera el límite permitido.');
    return;
  }

  // Manejo de errores de sintaxis JSON
  if (err instanceof SyntaxError && 'body' in err) {
    sendProblem(res, 400, 'INVALID_JSON', 'El cuerpo de la petición no es un JSON válido.');
    return;
  }

  const status = typeof err.status === 'number' && err.status >= 400 ? err.status : 500;
  const code = err.code || (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'ERROR');

  console.error(`[http:error] [${correlationId}]`, err);

  // En 5xx NUNCA filtrar err.message en producción
  const detail = status >= 500 && process.env.NODE_ENV === 'production'
    ? 'Ha ocurrido un error interno en el servidor.'
    : err.message;

  sendProblem(res, status, code, detail);
}
