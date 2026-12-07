import { Router } from 'express';
import type pg from 'pg';
import { canPlatform } from '@plataforma/domain';
import { PlatformTenantAiConfigPatchSchema, PlatformTenantAiConfigSchema, PlatformTenantAiProbeSchema, PlatformTenantAiProbeStatusSchema } from '@plataforma/contracts';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import { PlatformTenantAiConfigError, PlatformTenantAiConfigService } from '../application/platform/tenant-ai-config.service.js';
import { PgPlatformTenantSettingsRepository } from '../infrastructure/pg/platform-tenant-settings.repo.js';
import { PgPlatformAiProbeRepository } from '../infrastructure/pg/platform-ai-probe.repo.js';
import { PlatformAiProbeError, PlatformTenantAiProbeService } from '../application/platform/tenant-ai-probe.service.js';
import { principal, problem, writeGuard } from './platform-route-helpers.js';

export function createPlatformTenantAiRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const auth = new PlatformAuthService(pool, {
    schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs
  });
  const repository = new PgPlatformTenantSettingsRepository(pool, config.controlSchema);
  const service = new PlatformTenantAiConfigService(repository, {
    appKek: config.appKek,
    tenantAiKeyring: config.tenantAiKeyring,
    writeFormat: config.tenantAiWriteFormat
  });
  const probeService = new PlatformTenantAiProbeService(new PgPlatformAiProbeRepository(pool,config.controlSchema));

  router.post('/tenants/:tenantId/ai-config/test',async(req,res)=>{
    if(!writeGuard(req,res,config))return;
    const actor=await principal(req,res,config,auth);if(!actor)return;
    if(!canPlatform(actor,'platform:tenant-ai:test'))return problem(res,403,'FORBIDDEN','No tienes permiso para probar proveedores de IA.');
    const params=PlatformTenantAiProbeSchema.params.safeParse(req.params),body=PlatformTenantAiProbeSchema.body.safeParse(req.body);
    if(!params.success||!body.success)return problem(res,400,'INVALID_REQUEST','Indica la versión guardada y una clave de idempotencia para la prueba.');
    try{
      const result=await probeService.request(actor.id,params.data.tenantId,body.data.expectedVersion,body.data.idempotencyKey);
      const safe=PlatformTenantAiProbeSchema.response.safeParse(result);
      if(!safe.success)return problem(res,503,'AI_PROBE_RECEIPT_INVALID','La prueba no devolvió un recibo válido; consulta su estado antes de reintentar.');
      res.setHeader('Cache-Control','no-store');res.setHeader('Pragma','no-cache');
      return res.status(202).json(safe.data);
    }catch(error:any){
      if(error instanceof PlatformAiProbeError)return problem(res,error.status,error.code,error.message);
      if(error?.code==='P0001'&&error?.message==='IDEMPOTENCY_CONFLICT')return problem(res,409,'AI_PROBE_IDEMPOTENCY_CONFLICT','Esta clave ya se usó con otra configuración. Recarga antes de solicitar una prueba nueva.');
      if(error?.code==='42501')return problem(res,401,'UNAUTHORIZED','La sesión global ya no está activa.');
      return problem(res,503,'AI_PROBE_UNAVAILABLE','No se pudo registrar la prueba. No inicies otra con una clave distinta hasta consultar el estado.');
    }
  });

  router.get('/tenants/:tenantId/ai-config/tests/:operationId',async(req,res)=>{
    const actor=await principal(req,res,config,auth);if(!actor)return;
    if(!canPlatform(actor,'platform:tenant-ai:read'))return problem(res,403,'FORBIDDEN','No tienes permiso para consultar pruebas de IA.');
    const params=PlatformTenantAiProbeStatusSchema.params.safeParse(req.params);
    if(!params.success)return problem(res,400,'INVALID_REQUEST','El identificador de prueba no es válido.');
    try{
      const result=await probeService.get(actor.id,params.data.tenantId,params.data.operationId);
      const safe=PlatformTenantAiProbeSchema.response.safeParse(result);
      if(!safe.success)return problem(res,503,'AI_PROBE_RECEIPT_INVALID','El recibo guardado no cumple el contrato actual.');
      res.setHeader('Cache-Control','no-store');res.setHeader('Pragma','no-cache');return res.json(safe.data);
    }catch(error:any){
      if(error instanceof PlatformAiProbeError)return problem(res,error.status,error.code,error.message);
      if(error?.code==='42501')return problem(res,401,'UNAUTHORIZED','La sesión global ya no está activa.');
      return problem(res,503,'AI_PROBE_UNAVAILABLE','No se pudo leer el resultado guardado. Puedes volver a consultar.');
    }
  });

  router.get('/tenants/:tenantId/ai-config', async (req, res) => {
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-ai:read')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar la configuración de IA.');
    const params = PlatformTenantAiConfigSchema.params.safeParse(req.params);
    if (!params.success) return problem(res, 400, 'INVALID_REQUEST', 'El identificador de la institución no es válido.');
    try {
      const result = await service.get(actor.id, params.data.tenantId);
      if (!result) return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      const safe = PlatformTenantAiConfigSchema.response.safeParse(result);
      if (!safe.success) return problem(res, 503, 'PLATFORM_AI_CONFIG_INVALID', 'La configuración guardada no cumple el contrato actual. No se expusieron credenciales.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      return res.json(safe.data);
    } catch {
      return problem(res, 503, 'PLATFORM_AI_CONFIG_UNAVAILABLE', 'No fue posible leer la configuración. No se aplicaron cambios; puedes reintentar.');
    }
  });

  router.patch('/tenants/:tenantId/ai-config', async (req, res) => {
    if (!writeGuard(req, res, config)) return;
    const actor = await principal(req, res, config, auth);
    if (!actor) return;
    if (!canPlatform(actor, 'platform:tenant-ai:write')) return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para cambiar la configuración de IA.');
    const params = PlatformTenantAiConfigPatchSchema.params.safeParse(req.params);
    const body = PlatformTenantAiConfigPatchSchema.body.safeParse(req.body);
    if (!params.success || !body.success) return problem(res, 400, 'INVALID_REQUEST', 'Revisa el proveedor, modelo, credenciales, cuotas y versión editada.');
    try {
      const result = await service.update(actor.id, params.data.tenantId, body.data);
      if (!result) return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
      if ('status' in result && result.status === 'VERSION_CONFLICT') return problem(res, 409, 'AI_CONFIG_VERSION_CONFLICT', 'La configuración cambió en otra sesión. Recarga el detalle y revisa los cambios antes de guardar.');
      const safe = PlatformTenantAiConfigSchema.response.safeParse(result);
      if (!safe.success) return problem(res, 503, 'PLATFORM_AI_CONFIG_INVALID', 'No se confirmó una configuración válida. Los cambios no se consideran guardados.');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      return res.json(safe.data);
    } catch (error: any) {
      if (error instanceof PlatformTenantAiConfigError) return problem(res, error.status, error.code, error.message);
      if (error?.status === 422 && typeof error?.code === 'string' && error.code.startsWith('AI_PURPOSE_QUOTA_')) {
        return problem(res, 422, error.code, error.message || 'La distribución de cuotas no coincide con los límites institucionales.');
      }
      if (error?.code === '22023') return problem(res, 422, 'AI_CONFIG_INVALID', 'La base rechazó la configuración por sus límites o formato. No se guardaron cambios.');
      if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión de administración ya no está activa.');
      return problem(res, 503, 'PLATFORM_AI_CONFIG_UNAVAILABLE', 'No fue posible guardar la configuración. No se confirmó el cambio; puedes reintentar.');
    } finally {
      // Drop references to submitted credentials as soon as the request completes.
      if (req.body?.credentials) for (const value of Object.values(req.body.credentials as Record<string, any>)) {
        if (value && typeof value === 'object' && typeof value.secret === 'string') value.secret = '';
      }
      if (body.data?.credentials) for (const value of Object.values(body.data.credentials)) {
        if (value && typeof value === 'object' && 'secret' in value) value.secret = '';
      }
    }
  });

  return router;
}
