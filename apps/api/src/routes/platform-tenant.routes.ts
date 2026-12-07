import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { canPlatform } from '@plataforma/domain';
import {
  PlatformActivateAdminSchema, PlatformIssueActivationLinkSchema, PlatformProvisionTenantSchema,
  PlatformAuditQuerySchema, PlatformTenantCatalogSchema, PlatformTenantConfigurationSchema, PlatformTenantStatusSchema
} from '@plataforma/contracts';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import { PlatformTenantProvisioningService } from '../application/platform/tenant-provisioning.service.js';
import { applicationSchemaForControl, PgPlatformProvisioningRepository } from '../infrastructure/pg/platform-provisioning.repo.js';
import { cookie, cookieNames, origin, principal, problem, writeGuard } from './platform-route-helpers.js';

export function createPlatformTenantRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const auth = new PlatformAuthService(pool, {
    schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs
  });
  const repository = new PgPlatformProvisioningRepository(pool, config.controlSchema, applicationSchemaForControl(config.controlSchema));
  const provisioning = new PlatformTenantProvisioningService(repository);

  router.get('/tenants', async (req, res) => {
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant:read')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar instituciones.');
    const parsed = PlatformTenantCatalogSchema.query.safeParse(req.query);
    if (!parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa los filtros de búsqueda.');
    try {
      const tenants = await repository.listTenants(parsed.data);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ tenants, limit: parsed.data.limit, offset: parsed.data.offset });
    } catch {
      return problem(res, 503, 'PLATFORM_CATALOG_UNAVAILABLE', 'No fue posible consultar el catálogo. Puedes reintentar; no se modificaron datos.');
    }
  });

  router.get('/tenants/:tenantId', async (req, res) => {
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant:read')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar instituciones.');
    const parsed = PlatformTenantCatalogSchema.params.safeParse(req.params);
    if (!parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'El identificador de la institución no es válido.');
    try {
      const tenants = await repository.listTenants({ tenantId: parsed.data.tenantId, limit: 1, offset: 0 });
      if (!tenants.length) return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ tenant: tenants[0] });
    } catch {
      return problem(res, 503, 'PLATFORM_CATALOG_UNAVAILABLE', 'No fue posible consultar el detalle. Puedes reintentar.');
    }
  });

  router.get('/audit', async (req, res) => {
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:audit:read')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar la auditoría.');
    const query = PlatformAuditQuerySchema.safeParse(req.query);
    if (!query.success) {
      return problem(res, 400, 'INVALID_REQUEST', 'Revisa el filtro y el límite de auditoría.');
    }
    try {
      const events = await repository.tenantActivity(query.data);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ events });
    } catch {
      return problem(res, 503, 'PLATFORM_AUDIT_UNAVAILABLE', 'No fue posible consultar la auditoría. Puedes reintentar.');
    }
  });

  router.patch('/tenants/:tenantId/configuration', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant:configure')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para configurar instituciones.');
    const params = PlatformTenantConfigurationSchema.params.safeParse(req.params);
    const body = PlatformTenantConfigurationSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa nombre, dominio opcional, marca y configuración regional.');
    try {
      const result = await repository.updateTenantConfiguration({
        actorId: actor.id, tenantId: params.data.tenantId, expectedVersion: body.data.expectedVersion,
        configuration: body.data, now: Date.now()
      });
      if (result.status === 'NOT_FOUND') return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      if (result.status === 'VERSION_CONFLICT') return problem(res, 409, 'TENANT_VERSION_CONFLICT', 'La institución cambió en otra sesión. Recarga el detalle antes de guardar.');
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ tenant: result.tenant });
    } catch {
      return problem(res, 503, 'PLATFORM_CONFIGURATION_UNAVAILABLE', 'No fue posible guardar la configuración. Los cambios no se aplicaron; puedes reintentar.');
    }
  });

  router.patch('/tenants/:tenantId/status', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant:status')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para cambiar el estado de instituciones.');
    const params = PlatformTenantConfigurationSchema.params.safeParse(req.params);
    const body = PlatformTenantStatusSchema.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Indica una acción válida, versión y motivo del cambio.');
    try {
      const result = await repository.changeTenantStatus({ actorId: actor.id, tenantId: params.data.tenantId,
        expectedVersion: body.data.expectedVersion, status: body.data.status, reason: body.data.reason, now: Date.now() });
      if (result.status === 'NOT_FOUND') return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      if (result.status === 'VERSION_CONFLICT') return problem(res, 409, 'TENANT_VERSION_CONFLICT', 'La institución cambió en otra sesión. Recarga el detalle antes de continuar.');
      if (result.status === 'INVALID_TRANSITION') return problem(res, 409, 'TENANT_STATUS_TRANSITION_NOT_ALLOWED', 'Ese cambio no está permitido para el estado actual. Recarga el detalle.');
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ tenant: result.tenant });
    } catch {
      return problem(res, 503, 'TENANT_STATUS_CHANGE_UNAVAILABLE', 'No fue posible cambiar el estado. No se aplicaron cambios; puedes reintentar.');
    }
  });

  router.post('/tenants', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant:create')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para crear instituciones.');
    const parsed = PlatformProvisionTenantSchema.body.safeParse(req.body);
    if (!parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa el identificador, nombre y datos del primer administrador.');
    try {
      const result = await provisioning.provision(actor.id, parsed.data);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json(result);
    } catch (error: any) {
      if (error?.message === 'IDEMPOTENCY_CONFLICT') return problem(res, 409, 'IDEMPOTENCY_CONFLICT', 'La clave de reintento ya se usó con otros datos.');
      if (error?.code === '23505') return problem(res, 409, 'TENANT_CONFLICT', 'El identificador institucional ya está en uso.');
      if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión global no está activa.');
      return problem(res, 503, 'PLATFORM_PROVISIONING_UNAVAILABLE', 'No fue posible completar el alta. Puedes reintentar con la misma clave de operación.');
    }
  });

  router.post('/tenants/:tenantId/initial-admin-link', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-admin:invite')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para emitir el enlace local.');
    const params = PlatformIssueActivationLinkSchema.params.safeParse(req.params);
    const body = PlatformIssueActivationLinkSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Confirma tu contraseña para emitir el enlace.');
    const requestOrigin = origin(req, config)!;
    try {
      const result = await provisioning.issueInitialAdminLink(actor.id, params.data.tenantId, body.data.password, requestOrigin);
      body.data.password = '';
      if (result.status === 'NOT_FOUND') return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      if (result.status === 'TENANT_NOT_PROVISIONING') return problem(res, 409, 'TENANT_NOT_PROVISIONING', 'La institución ya no está pendiente de activación.');
      if (result.status !== 'ISSUED') return problem(res, 409, String(result.status), 'No hay una invitación inicial pendiente que pueda emitirse.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      return res.status(200).json(result);
    } catch (error: any) {
      body.data.password = '';
      if (error?.code === 'REAUTHENTICATION_REQUIRED') return problem(res, 401, 'REAUTHENTICATION_REQUIRED', 'La contraseña no coincide. Vuelve a autenticarte.');
      return problem(res, 503, 'PLATFORM_LINK_UNAVAILABLE', 'No fue posible emitir el enlace. Puedes volver a emitir uno; el anterior dejará de servir.');
    }
  });

  router.post('/activation/initial-admin', async (req, res) => {
    if (!origin(req, config)) return problem(res, 403, 'ORIGIN_DENIED', 'Origen no permitido.');
    const parsed = PlatformActivateAdminSchema.body.safeParse(req.body);
    if (!parsed.success) return problem(res, 400, 'INVALID_REQUEST', 'El enlace o la contraseña no son válidos.');
    try {
      const result = await provisioning.activateInitialAdmin(parsed.data.token, parsed.data.password);
      parsed.data.password = '';
      if (result.status === 'ACTIVATED') {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        return res.status(200).json(result);
      }
      if (result.status === 'EXPIRED') return problem(res, 410, 'INVITATION_EXPIRED', 'El enlace venció. El administrador de plataforma debe emitir uno nuevo.');
      if (result.status === 'USED') return problem(res, 409, 'INVITATION_USED', 'El enlace ya se utilizó. Inicia sesión con el acceso institucional creado.');
      if (result.status === 'TENANT_UNAVAILABLE') return problem(res, 409, 'TENANT_UNAVAILABLE', 'La institución no está disponible para activación.');
      return problem(res, 400, 'INVALID_INVITATION', 'El enlace no es válido o ya fue revocado.');
    } catch {
      parsed.data.password = '';
      return problem(res, 503, 'PLATFORM_ACTIVATION_UNAVAILABLE', 'No fue posible activar el acceso. El estado anterior se conserva para reintentar.');
    }
  });

  return router;
}
