import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { PlatformAnalyticsExportQuerySchema, PlatformAnalyticsQuerySchema, PlatformInstitutionComparisonSchema, type PlatformAnalyticsQueryInput } from '@plataforma/contracts';
import { canPlatform } from '@plataforma/domain';
import type { PlatformConfig } from '../config/platform-config.js';
import { PlatformAnalyticsService } from '../application/platform/platform-analytics.service.js';
import { PgPlatformAnalyticsRepository } from '../infrastructure/pg/platform-analytics.repo.js';
import { PlatformAuthService } from '../security/platform-auth.service.js';
import { principal, problem } from './platform-route-helpers.js';

export function createPlatformAnalyticsRouter(pool: pg.Pool, config: PlatformConfig): Router {
  const router = Router();
  const auth = new PlatformAuthService(pool, { schema: config.controlSchema, jwtSecret: config.jwtSecret,
    accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs });
  const service = new PlatformAnalyticsService(new PgPlatformAnalyticsRepository(pool, config.controlSchema));

  const endpoint = (method: (actorId: string, input: PlatformAnalyticsQueryInput) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      const actor = await principal(req, res, config, auth);
      if (!actor) return;
      if (!canPlatform(actor, 'platform:analytics:read'))
        return problem(res, 403, 'FORBIDDEN', 'No tienes permiso para consultar analítica global.');
      const parsed = PlatformAnalyticsQuerySchema.query.safeParse(req.query);
      if (!parsed.success) return problem(res, 400, 'INVALID_ANALYTICS_FILTER', 'Revisa el rango, la zona horaria y los filtros de analítica.');
      try {
        const result = await method.call(service, actor.id, parsed.data);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        return res.json(result);
      } catch (error: any) {
        if (error?.code === 'TENANT_NOT_FOUND') return problem(res, 404, 'TENANT_NOT_FOUND', 'No existe la institución indicada.');
        if (error?.code === 'PLATFORM_ANALYTICS_FILTER_INVALID' || error?.code === 'PLATFORM_ANALYTICS_TIMEZONE_INVALID')
          return problem(res, 400, 'INVALID_ANALYTICS_FILTER', 'Revisa el rango y la zona horaria.');
        if (error?.code === '42501') return problem(res, 401, 'UNAUTHORIZED', 'La sesión global ya no está activa.');
        return problem(res, 503, 'PLATFORM_ANALYTICS_UNAVAILABLE', 'No fue posible consultar la analítica; puedes reintentar.');
      }
    };

  router.get('/analytics/overview', endpoint(PlatformAnalyticsService.prototype.overview));
  router.get('/analytics/usage/summary', endpoint(PlatformAnalyticsService.prototype.summary));
  router.get('/analytics/usage/timeseries', endpoint(PlatformAnalyticsService.prototype.timeseries));
  router.get('/analytics/usage/breakdown', endpoint(PlatformAnalyticsService.prototype.breakdown));
  router.get('/analytics/usage/calls', endpoint(PlatformAnalyticsService.prototype.calls));
  router.get('/analytics/usage/export', async (req: Request, res: Response) => {
    const actor=await principal(req,res,config,auth);if(!actor)return;
    if(!canPlatform(actor,'platform:analytics:export'))return problem(res,403,'FORBIDDEN','No tienes permiso para exportar analítica global.');
    const parsed=PlatformAnalyticsExportQuerySchema.query.safeParse(req.query);
    if(!parsed.success)return problem(res,400,'INVALID_ANALYTICS_FILTER','Revisa el período y los filtros de exportación.');
    try{
      const result=await service.exportCalls(actor.id,parsed.data,()=>req.aborted||res.destroyed);
      res.setHeader('Cache-Control','no-store');res.setHeader('Pragma','no-cache');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Type','text/csv; charset=utf-8');
      res.setHeader('Content-Disposition',`attachment; filename="${result.fileName}"`);
      res.setHeader('X-Export-Rows',String(result.rows));
      res.setHeader('X-Export-As-Of',String(result.asOf));
      return res.status(200).send(result.csv);
    }catch(error:any){
      if(error?.code==='TENANT_NOT_FOUND')return problem(res,404,'TENANT_NOT_FOUND','No existe la institución indicada.');
      if(error?.code==='PLATFORM_EXPORT_TOO_LARGE')return res.status(413).type('application/problem+json').json({
        type:'urn:daniela:problem:platform_export_too_large',title:'PLATFORM_EXPORT_TOO_LARGE',status:413,
        detail:'El filtro supera el límite de 10.000 llamadas; acota el período o la institución.',maxRows:10000,
        count:error.exportCount,asOf:error.asOf
      });
      if(error?.code==='PLATFORM_ANALYTICS_FILTER_INVALID'||error?.code==='PLATFORM_ANALYTICS_TIMEZONE_INVALID')
        return problem(res,400,'INVALID_ANALYTICS_FILTER','Revisa el período y los filtros de exportación.');
      if(error?.code==='42501')return problem(res,401,'UNAUTHORIZED','La sesión global ya no está activa.');
      if(error?.code==='PLATFORM_EXPORT_CANCELLED'&&(req.aborted||res.destroyed))return;
      return problem(res,503,'PLATFORM_ANALYTICS_EXPORT_UNAVAILABLE','No fue posible completar la exportación; puedes acotar el período o reintentar.');
    }
  });
  router.get('/analytics/licenses/usage', endpoint(PlatformAnalyticsService.prototype.licenseUsage));
  router.post('/analytics/institution-comparison', async (req: Request, res: Response) => {
    const actor=await principal(req,res,config,auth);if(!actor)return;
    if(!canPlatform(actor,'platform:analytics:read'))return problem(res,403,'FORBIDDEN','No tienes permiso para consultar analítica global.');
    const parsed=PlatformInstitutionComparisonSchema.body.safeParse(req.body);
    if(!parsed.success)return problem(res,400,'INVALID_COMPARISON_REQUEST','Revisa instituciones, períodos, fechas y filtros.');
    try{
      const result=await service.compareInstitutions(actor.id,parsed.data);
      res.setHeader('Cache-Control','no-store');res.setHeader('Pragma','no-cache');return res.json(result);
    }catch(error:any){
      if(error?.code==='COMPARISON_PAIR_NOT_FOUND')return problem(res,404,'COMPARISON_PAIR_NOT_FOUND','Una institución o período no está disponible para comparar.');
      if(error?.code==='42501')return problem(res,401,'UNAUTHORIZED','La sesión global ya no está activa.');
      return problem(res,503,'PLATFORM_COMPARISON_UNAVAILABLE','No fue posible generar la comparación; puedes reintentar.');
    }
  });

  return router;
}
