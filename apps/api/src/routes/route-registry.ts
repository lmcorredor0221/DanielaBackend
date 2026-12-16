import { json, type Router, type RequestHandler } from 'express';
import type { Permission } from '@plataforma/domain';
import type { ZodSchema } from 'zod';
import { authenticate, authorize } from '../security/auth-middleware.js';
import { validate } from '../http/validate.js';

export interface RouteSchema {
  body?: ZodSchema<any>;
  params?: ZodSchema<any>;
  query?: ZodSchema<any>;
  response?: ZodSchema<any>;
  /** Explicit response contracts for OpenAPI where a consumer-facing shape must remain precise. */
  openapiResponses?: Record<string, unknown>;
  summary?: string;
  description?: string;
  tags?: string[];
}

export interface RouteDefinition {
  method: 'get' | 'post' | 'put' | 'delete' | 'patch';
  path: string;
  fullPath?: string;
  permission: Permission | 'public';
  /** JSON diferido para rutas protegidas excluidas del parser global. */
  jsonLimitBytes?: number;
  schema?: RouteSchema;
  /** Set only when a legacy route deliberately accepts no request body. */
  noRequestBody?: boolean;
  summary?: string;
  handler: RequestHandler;
}

export const ROUTES: RouteDefinition[] = [];

/**
 * Define y registra una ruta en un Router de Express, garantizando deny-by-default y validación zod.
 * Las rutas públicas deben ser explícitamente marcadas como 'public'.
 * Toda otra ruta requiere autenticación válida y el permiso RBAC indicado.
 */
export function defineRoute(router: Router, def: RouteDefinition): void {
  ROUTES.push(def);

  const middlewares: RequestHandler[] = [];

  if (def.permission !== 'public') {
    middlewares.push(authenticate, authorize(def.permission));
    if (def.jsonLimitBytes !== undefined) {
      middlewares.push(json({ limit: def.jsonLimitBytes }));
    }
  }

  if (def.schema && (def.schema.body || def.schema.params || def.schema.query)) {
    middlewares.push(
      validate({
        body: def.schema.body,
        params: def.schema.params,
        query: def.schema.query
      })
    );
  }

  middlewares.push(def.handler);

  router[def.method](def.path, ...middlewares);
}
