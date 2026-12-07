import { Router } from 'express';
import type pg from 'pg';
import { canPlatform } from '@plataforma/domain';
import { PlatformTenantAuthPolicyPatchSchema, PlatformTenantAuthPolicySchema, PlatformTenantAuthProviderPatchSchema, PlatformTenantAuthProviderValidationSchema, PlatformTenantAuthProvidersSchema } from '@plataforma/contracts';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import { PlatformTenantAuthConfigError, PlatformTenantAuthConfigService } from '../application/platform/tenant-auth-config.service.js';
import { isAuthMailReadyCapability } from '../config/auth-access-config.js';
import { PgPlatformTenantSettingsRepository } from '../infrastructure/pg/platform-tenant-settings.repo.js';
import { principal, problem, writeGuard } from './platform-route-helpers.js';

export function createPlatformTenantAuthRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const auth = new PlatformAuthService(pool, {
    schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs
  });
  const service = new PlatformTenantAuthConfigService(new PgPlatformTenantSettingsRepository(pool, config.controlSchema), config.appKek);

  router.get('/tenants/:tenantId/auth-settings', async (req, res) => {
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-auth:read')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar las opciones de acceso institucional.');
    const params = PlatformTenantAuthPolicySchema.params.safeParse(req.params);
    if (!params.success) return problem(res, 400, 'INVALID_REQUEST', 'El identificador de la institución no es válido.');
    try {
      const result = await service.get(actor.id, params.data.tenantId);
      if (!result) return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      const policy = PlatformTenantAuthPolicySchema.response.safeParse(result.policy);
      const providers = PlatformTenantAuthProvidersSchema.response.safeParse(result.providers);
      if (!policy.success || !providers.success) return problem(res, 503, 'PLATFORM_AUTH_CONFIG_INVALID', 'La política guardada no cumple el contrato actual.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      return res.json({ policy: policy.data, providers: providers.data });
    } catch {
      return problem(res, 503, 'PLATFORM_AUTH_CONFIG_UNAVAILABLE', 'No fue posible leer la configuración de acceso. Puedes reintentar.');
    }
  });

  router.patch('/tenants/:tenantId/auth-policy', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-auth:write')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para cambiar la política de acceso.');
    const params = PlatformTenantAuthPolicyPatchSchema.params.safeParse(req.params);
    const body = PlatformTenantAuthPolicyPatchSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa el método de acceso, proveedor y versión.');
    if ('pocAccess' in body.data && body.data.pocAccess.enabled) {
      const channels = body.data.pocAccess.channels;
      if ((channels.includes('EMAIL_OTP') || channels.includes('EMAIL_LINK')) && !isAuthMailReadyCapability()) {
        return problem(res, 409, 'AUTH_EMAIL_DELIVERY_NOT_READY', 'El envío seguro de correo no está listo. La política no cambió.');
      }
    }
    try {
      const result = await service.update(actor.id, params.data.tenantId, body.data);
      if (!result) return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      if ('status' in result) {
        if (result.status === 'VERSION_CONFLICT') return problem(res, 409, 'AUTH_POLICY_VERSION_CONFLICT', 'La política cambió en otra sesión. Recarga y revisa antes de guardar.');
        if (result.status === 'PROVIDER_NOT_VALIDATED') return problem(res, 409, 'AUTH_PROVIDER_NOT_VALIDATED', 'Valida y habilita el proveedor antes de seleccionarlo. El acceso actual se conserva.');
        if (result.status === 'OIDC_ADMIN_LOGIN_REQUIRED') return problem(res, 409, 'OIDC_ADMIN_LOGIN_REQUIRED', 'Un administrador debe completar un inicio OIDC correcto con este proveedor antes de desactivar el acceso local.');
        if (result.status === 'INVALID_POC_ACCESS_POLICY') return problem(res, 422, 'PILOT_ACCESS_POLICY_INVALID', 'Revisa las fechas y los canales del acceso piloto. No se guardaron cambios.');
        return problem(res, 503, 'PLATFORM_AUTH_CONFIG_UNAVAILABLE', 'No se confirmó el cambio de política.');
      }
      const policy = PlatformTenantAuthPolicySchema.response.safeParse(result.policy);
      if (!policy.success) return problem(res, 503, 'PLATFORM_AUTH_CONFIG_INVALID', 'No se confirmó una política válida. No se considera aplicado el cambio.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      return res.json({ policy: policy.data, revokedSessions: result.revokedSessions });
    } catch (error: any) {
      if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión de administración ya no está activa.');
      if (error?.code === '22023') return problem(res, 422, 'AUTH_POLICY_INVALID', 'La combinación de método y proveedor no es válida. No se guardaron cambios.');
      return problem(res, 503, 'PLATFORM_AUTH_CONFIG_UNAVAILABLE', 'No fue posible guardar la política. No se confirmó el cambio; puedes reintentar.');
    }
  });

  router.put('/tenants/:tenantId/auth-providers/:providerId', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-auth:write')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para configurar proveedores OIDC.');
    const params = PlatformTenantAuthProviderPatchSchema.params.safeParse(req.params);
    const body = PlatformTenantAuthProviderPatchSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa los datos del proveedor, la credencial y la versión editada.');
    try {
      const result = await service.updateProvider(actor.id, params.data.tenantId, params.data.providerId, body.data);
      if (!result) return problem(res, 404, 'TENANT_OR_PROVIDER_NOT_FOUND', 'No existe la institución o el proveedor indicado.');
      if ('status' in result) {
        if (result.status === 'VERSION_CONFLICT') return problem(res, 409, 'AUTH_PROVIDER_VERSION_CONFLICT', 'El proveedor cambió en otra sesión. Recarga su configuración antes de guardar.');
        return problem(res, 409, 'ACTIVE_PROVIDER_SECRET_REQUIRED', 'No puedes quitar la credencial del proveedor OIDC que utiliza la política activa. Cambia primero la política de acceso.');
      }
      const validated = PlatformTenantAuthProvidersSchema.response.safeParse([result.provider]);
      if (!validated.success) return problem(res, 503, 'PLATFORM_AUTH_PROVIDER_INVALID', 'No se confirmó una configuración válida.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      return res.json({ provider: validated.data[0] });
    } catch (error: any) {
      if (error instanceof PlatformTenantAuthConfigError) return problem(res, 503, error.code, error.message);
      if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión de administración ya no está activa.');
      if (error?.code === '22023') return problem(res, 422, 'AUTH_PROVIDER_INVALID', 'La base rechazó los datos del proveedor. No se guardaron cambios.');
      if (error?.code === '23505') return problem(res, 409, 'AUTH_PROVIDER_DUPLICATE', 'Ya existe un proveedor con ese identificador.');
      return problem(res, 503, 'PLATFORM_AUTH_CONFIG_UNAVAILABLE', 'No fue posible guardar el proveedor. No se confirmó el cambio; puedes reintentar.');
    } finally {
      if (req.body?.clientSecret && typeof req.body.clientSecret.secret === 'string') req.body.clientSecret.secret = '';
      if (body.data?.clientSecret.action === 'replace') (body.data.clientSecret as { action: 'replace'; secret: string }).secret = '';
    }
  });

  router.post('/tenants/:tenantId/auth-providers/:providerId/validate', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-auth:write')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para validar proveedores OIDC.');
    const params = PlatformTenantAuthProviderValidationSchema.params.safeParse(req.params);
    const body = PlatformTenantAuthProviderValidationSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa la institución, el proveedor y la versión que quieres validar.');
    try {
      const result = await service.validateProvider(actor.id, params.data.tenantId, params.data.providerId, body.data.expectedVersion);
      if (!result) return problem(res, 404, 'TENANT_OR_PROVIDER_NOT_FOUND', 'No existe la institución o el proveedor indicado.');
      if ('status' in result && result.status === 'VERSION_CONFLICT') return problem(res, 409, 'AUTH_PROVIDER_VERSION_CONFLICT', 'El proveedor cambió mientras se validaba. Recarga su estado antes de continuar.');
      const safe = PlatformTenantAuthProviderValidationSchema.response.safeParse(result);
      if (!safe.success) return problem(res, 503, 'PLATFORM_AUTH_VALIDATION_INVALID', 'La validación no produjo un resultado confirmado.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      return res.json(safe.data);
    } catch (error: any) {
      if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión de administración ya no está activa.');
      return problem(res, 503, 'PLATFORM_AUTH_VALIDATION_UNAVAILABLE', 'No fue posible confirmar el proveedor. El estado de acceso existente no se modificó.');
    }
  });

  return router;
}
