import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { canPlatform } from '@plataforma/domain';
import {
  PlatformLicensePeriodAmendSchema, PlatformLicensePeriodConfirmSchema, PlatformLicensePeriodCreateSchema,
  PlatformLicensePeriodListSchema, PlatformLicensePeriodTransitionSchema, PlatformPeriodCostCreateSchema,
  PlatformPeriodCostReverseSchema
} from '@plataforma/contracts';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import { PlatformLicensesService } from '../application/platform/platform-licenses.service.js';
import { PgPlatformLicensePeriodRepository } from '../infrastructure/pg/platform-license-period.repo.js';
import { cookie, cookieNames, principal, problem, writeGuard } from './platform-route-helpers.js';

function operationStatus(status: unknown): number {
  switch (status) {
    case 'OK': case 'CREATED': case 'UPDATED': case 'REVERSED': return 200;
    case 'NOT_FOUND': return 404;
    case 'VERSION_CONFLICT': case 'INVALID_TRANSITION': case 'LICENSE_PERIOD_OVERLAP': case 'CAPACITY_BELOW_USAGE':
    case 'PERIOD_HAS_ACTIVATIONS': case 'ALREADY_REVERSED': return 409;
    default: return 422;
  }
}

function invalidCommandDetail(issues: Array<{ path: Array<string | number> }>, action: string): string {
  const labels: Record<string, string> = {
    tenantId: 'institución', periodId: 'período contractual', expectedVersion: 'revisión', capacity: 'licencias contratadas',
    unitPrice: 'precio unitario', contractTotal: 'valor total', currency: 'moneda', taxBasis: 'impuestos',
    effectiveAt: 'fecha efectiva', reason: 'motivo', idempotencyKey: 'clave de operación'
  };
  const fields = [...new Set(issues.map(issue => issue.path[0]).filter((field): field is string => typeof field === 'string'))]
    .map(field => labels[field] || 'datos del período');
  const problemFields = fields.length ? [...new Set(fields)].join(', ') : 'datos del período';
  const verb = action === 'confirm' ? 'confirmar la capacidad' : 'guardar el cambio';
  return `No se pudo ${verb}. Revisa estos campos: ${problemFields}. No se guardó ningún cambio.`;
}

export function createPlatformLicenseRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const auth = new PlatformAuthService(pool, { schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs });
  const service = new PlatformLicensesService(new PgPlatformLicensePeriodRepository(pool, config.controlSchema));

  async function actorFor(req: Request, res: Response, permission: string) {
    const actor = await principal(req, res, config, auth);
    if (!actor) return null;
    if (!canPlatform(actor, permission)) { problem(res, 403, 'FORBIDDEN', 'No tienes permiso para esta operación.'); return null; }
    return actor;
  }

  router.get('/tenants/:tenantId/license-periods', async (req, res) => {
    const actor = await actorFor(req, res, 'platform:licenses:read'); if (!actor) return;
    const parsed = PlatformLicensePeriodListSchema.params.safeParse(req.params);
    if (!parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa la institución indicada.');
    try {
      const result: any = await service.list(actor.id, parsed.data.tenantId);
      res.setHeader('Cache-Control', 'no-store');
      return result.status === 'NOT_FOUND' ? problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.') : res.json(result);
    } catch { return problem(res, 503, 'LICENSE_PERIOD_LIST_UNAVAILABLE', 'No fue posible consultar los períodos; puedes reintentar.'); }
  });

  router.post('/tenants/:tenantId/license-periods', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await actorFor(req, res, 'platform:licenses:manage'); if (!actor) return;
    const parsed = PlatformLicensePeriodCreateSchema.body.safeParse(req.body);
    const params = PlatformLicensePeriodCreateSchema.params.safeParse(req.params);
    if (!params.success || !parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa nombre, fechas, zona horaria y referencia académica.');
    try {
      const result: any = await service.create(actor.id, params.data.tenantId, parsed.data);
      res.setHeader('Cache-Control', 'no-store');
      if (result.status === 'NOT_FOUND') return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      return res.status(201).json(result);
    } catch (error: any) {
      if (error?.code === 'INVALID_TIMEZONE') return problem(res, 422, 'INVALID_TIMEZONE', 'Selecciona una zona horaria válida.');
      if (error?.message === 'IDEMPOTENCY_CONFLICT') return problem(res, 409, 'IDEMPOTENCY_CONFLICT', 'La clave de reintento ya se usó con otros datos.');
      if (error?.code === '23503') return problem(res, 422, 'INVALID_ACADEMIC_PERIOD', 'El período académico no pertenece a esta institución o no existe.');
      if (error?.code === '23505') return problem(res, 409, 'LICENSE_PERIOD_CONFLICT', 'El período ya existe o la clave de operación está duplicada.');
      return problem(res, 503, 'LICENSE_PERIOD_CREATE_UNAVAILABLE', 'No se pudo crear el borrador contractual. No se aplicó el cambio; puedes reintentar.');
    }
  });

  const command = (action: 'confirm' | 'amend' | 'close' | 'cancel') => async (req: Request, res: Response) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await actorFor(req, res, 'platform:licenses:manage'); if (!actor) return;
    const params = PlatformLicensePeriodTransitionSchema.params.safeParse(req.params);
    const schema = action === 'confirm' ? PlatformLicensePeriodConfirmSchema : action === 'amend' ? PlatformLicensePeriodAmendSchema : PlatformLicensePeriodTransitionSchema;
    const body = schema.body.safeParse(req.body);
    if (!params.success || !body.success) {
      const issues = [
        ...(params.success ? [] : params.error.issues),
        ...(body.success ? [] : body.error.issues)
      ];
      return problem(res, 400, 'INVALID_REQUEST', invalidCommandDetail(issues, action));
    }
    try {
      const method = action === 'confirm' ? service.confirm : action === 'amend' ? service.amend : action === 'close' ? service.close : service.cancel;
      const result: any = await method.call(service, actor.id, params.data.tenantId, params.data.periodId, body.data);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(operationStatus(result.status)).json(result);
    } catch (error: any) {
      if (error?.message === 'IDEMPOTENCY_CONFLICT') return problem(res, 409, 'IDEMPOTENCY_CONFLICT', 'La clave de reintento ya se usó con otros datos.');
      return problem(res, 503, 'LICENSE_PERIOD_COMMAND_UNAVAILABLE', 'No se pudo guardar el cambio. No se aplicó; puedes reintentar.');
    }
  };
  router.post('/tenants/:tenantId/license-periods/:periodId/confirm', command('confirm'));
  router.post('/tenants/:tenantId/license-periods/:periodId/amendments', command('amend'));
  router.post('/tenants/:tenantId/license-periods/:periodId/close', command('close'));
  router.post('/tenants/:tenantId/license-periods/:periodId/cancel', command('cancel'));

  router.get('/tenants/:tenantId/license-periods/:periodId/history', async (req, res) => {
    const actor = await actorFor(req, res, 'platform:licenses:read'); if (!actor) return;
    const params = PlatformLicensePeriodTransitionSchema.params.safeParse(req.params);
    if (!params.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa los identificadores.');
    try {
      const result: any = await service.history(actor.id, params.data.tenantId, params.data.periodId);
      if (result.status === 'NOT_FOUND') return problem(res, 404, 'LICENSE_PERIOD_NOT_FOUND', 'No existe el período indicado.');
      res.setHeader('Cache-Control', 'no-store');
      if (!canPlatform(actor, 'platform:costs:read')) delete result.costEntries;
      return res.json(result);
    } catch { return problem(res, 503, 'LICENSE_HISTORY_UNAVAILABLE', 'No fue posible consultar el historial.'); }
  });

  router.get('/tenants/:tenantId/license-periods/:periodId/cost-entries', async (req, res) => {
    const actor = await actorFor(req, res, 'platform:costs:read'); if (!actor) return;
    const params = PlatformLicensePeriodTransitionSchema.params.safeParse(req.params);
    if (!params.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa los identificadores.');
    try {
      const result: any = await service.history(actor.id, params.data.tenantId, params.data.periodId);
      if (result.status === 'NOT_FOUND') return problem(res, 404, 'LICENSE_PERIOD_NOT_FOUND', 'No existe el período indicado.');
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ costEntries: result.costEntries });
    } catch { return problem(res, 503, 'PERIOD_COST_LIST_UNAVAILABLE', 'No fue posible consultar los costos.'); }
  });

  router.post('/tenants/:tenantId/license-periods/:periodId/cost-entries', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await actorFor(req, res, 'platform:costs:manage'); if (!actor) return;
    const params = PlatformLicensePeriodTransitionSchema.params.safeParse(req.params);
    const body = PlatformPeriodCostCreateSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa el costo, su moneda, período de servicio y fuente.');
    try {
      const result: any = await service.addCost(actor.id, params.data.tenantId, params.data.periodId, body.data);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(result.status === 'CREATED' ? 201 : operationStatus(result.status)).json(result);
    } catch (error: any) {
      if (error?.message === 'IDEMPOTENCY_CONFLICT') return problem(res, 409, 'IDEMPOTENCY_CONFLICT', 'La clave ya se utilizó con otros datos.');
      if (error?.code === '23505') return problem(res, 409, 'PERIOD_COST_DUPLICATE', 'La fuente ya fue registrada en este período.');
      return problem(res, 503, 'PERIOD_COST_CREATE_UNAVAILABLE', 'No se registró el costo; puedes reintentar.');
    }
  });

  router.post('/tenants/:tenantId/license-periods/:periodId/cost-entries/:costId/reversal', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await actorFor(req, res, 'platform:costs:manage'); if (!actor) return;
    const params = PlatformPeriodCostReverseSchema.params.safeParse(req.params);
    const body = PlatformPeriodCostReverseSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Indica motivo y clave de idempotencia para la reversión.');
    try {
      const result: any = await service.reverseCost(actor.id, params.data.tenantId, params.data.periodId, params.data.costId, body.data);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(operationStatus(result.status)).json(result);
    } catch (error: any) {
      if (error?.message === 'IDEMPOTENCY_CONFLICT') return problem(res, 409, 'IDEMPOTENCY_CONFLICT', 'La clave ya se usó para otra reversión.');
      return problem(res, 503, 'PERIOD_COST_REVERSAL_UNAVAILABLE', 'No se aplicó la reversión; puedes reintentar.');
    }
  });

  return router;
}
