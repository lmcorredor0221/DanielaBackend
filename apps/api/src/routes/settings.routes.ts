import { Router, Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { PoolClient } from 'pg';
import { AssessmentPolicyUpdateSchema, CohortPolicyUpdateSchema } from '@plataforma/contracts';
import { PgAssessmentPolicyRepository } from '../infrastructure/pg/assessment-policy.repo.js';
import { PgCohortPolicyRepository } from '../infrastructure/pg/cohort-policy.repo.js';
import { z } from 'zod';
import { encrypt } from '../security/crypto.js';
import { DocumentPolicySchema } from '../application/documents/document-policy.js';
import { DocumentPolicyService } from '../application/documents/document-policy.service.js';
import { RetrievalPolicySchema, RetrievalPolicyService } from '../application/knowledge/retrieval-policy.js';
import { TenantBrandingService } from '../application/platform/tenant-branding.service.js';
import { sendProblem } from '../http/problem.js';

export const settingsRouter = Router();

defineRoute(settingsRouter, {
  method: 'get', path: '/cohort-policy', fullPath: '/api/v1/settings/cohort-policy',
  summary: 'Consultar política administrativa de calibración de cohortes', permission: 'cohort:policy:manage',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (principal.role !== 'admin' || principal.isSuperAdmin === true) {
        res.status(403).json({ code: 'FORBIDDEN', error: 'Solo el administrador institucional puede consultar esta política.' });
        return;
      }
      const snapshot = await new PgCohortPolicyRepository(getDbPool()).latest(principal.tenantId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, snapshot });
    } catch (error) { next(error); }
  }
});

defineRoute(settingsRouter, {
  method: 'put', path: '/cohort-policy', fullPath: '/api/v1/settings/cohort-policy',
  summary: 'Crear revisión de política institucional de cohortes', permission: 'cohort:policy:manage',
  schema: CohortPolicyUpdateSchema,
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (principal.role !== 'admin' || principal.isSuperAdmin === true) {
        res.status(403).json({ code: 'FORBIDDEN', error: 'Solo el administrador institucional puede cambiar esta política.' });
        return;
      }
      const snapshot = await new PgCohortPolicyRepository(getDbPool()).append({
        tenantId: principal.tenantId,
        actorId: principal.userId,
        actorRole: 'admin',
        expectedRevision: req.body.expectedRevision,
        policy: req.body.policy,
        correlationId: req.get('x-correlation-id') || `cor_${randomUUID()}`
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, snapshot });
    } catch (error: any) {
      if (error?.status) res.status(error.status).json({ code: error.code, error: error.message });
      else next(error);
    }
  }
});

defineRoute(settingsRouter,{method:'get',path:'/retrieval',fullPath:'/api/v1/settings/retrieval',permission:'settings:read',summary:'Consultar búsqueda institucional heredada por los cursos',
  handler:async(req,res,next)=>{try{res.json({success:true,...await new RetrievalPolicyService(getDbPool()).get(req.principal!.tenantId,'*')});}catch(e){next(e);}}
});
defineRoute(settingsRouter,{method:'put',path:'/retrieval',fullPath:'/api/v1/settings/retrieval',permission:'settings:write',summary:'Configurar búsqueda institucional para nuevas sesiones',
  schema:{body:z.object({revision:z.number().int().min(0),policy:RetrievalPolicySchema}).strict()},
  handler:async(req,res,next)=>{try{
    if(req.principal!.role!=='admin'){res.status(403).json({error:'Solo administración puede cambiar esta política.'});return;}
    res.json({success:true,...await new RetrievalPolicyService(getDbPool()).save(req.principal!.tenantId,'*',req.principal!.userId,req.body.revision,req.body.policy)});
  }catch(e:any){if(e.status)res.status(e.status).json({error:e.message,code:e.code});else next(e);}}
});

defineRoute(settingsRouter,{method:'get',path:'/documents',fullPath:'/api/v1/settings/documents',permission:'settings:read',summary:'Consultar política institucional de procesamiento documental',
  handler:async(req,res,next)=>{try{res.json({success:true,...await new DocumentPolicyService(getDbPool()).get(req.principal!.tenantId)});}catch(e){next(e);}}
});
defineRoute(settingsRouter,{method:'put',path:'/documents',fullPath:'/api/v1/settings/documents',permission:'settings:write',summary:'Configurar límites documentales sin cambiar políticas LLM',
  schema:{body:z.object({expectedRevision:z.number().int().positive(),policy:DocumentPolicySchema}).strict()},
  handler:async(req,res,next)=>{try{
    if(req.principal!.role!=='admin'){res.status(403).json({error:'Sólo administración puede cambiar los límites documentales.'});return;}
    res.json({success:true,...await new DocumentPolicyService(getDbPool()).save(req.principal!.tenantId,req.principal!.userId,req.body.expectedRevision,req.body.policy)});
  }catch(e:any){if(e.status)res.status(e.status).json({error:e.message,code:e.code});else next(e);}}
});

defineRoute(settingsRouter,{
  method:'get',path:'/notification-deliveries',fullPath:'/api/v1/settings/notification-deliveries',
  summary:'Consultar entregas institucionales de notificaciones',permission:'settings:read',
  handler:async(req,res,next)=>{
    try{
      if(req.principal?.role!=='admin'){res.status(403).json({error:'Sólo administración puede gestionar esta configuración institucional.'});return;}
      const deliveries=await withTenant(getDbPool(),req.principal!.tenantId,async client=>(await client.query(
        `SELECT d.id,d.created_at,d.recipient,d.channel,d.status,d.last_error,n.title
         FROM notification_deliveries d JOIN notifications n ON n.tenant_id=d.tenant_id AND n.id=d.notification_id
         WHERE d.tenant_id=$1 ORDER BY d.created_at DESC,d.id LIMIT 100`,[req.principal!.tenantId])).rows);
      res.json({success:true,deliveries});
    }catch(error){next(error)}
  }
});

defineRoute(settingsRouter, {
  method: 'get', path: '/lti', fullPath: '/api/v1/settings/lti',
  summary: 'Consultar configuración de integración LTI del tenant', permission: 'settings:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || '';
      const config = await withTenant(getDbPool(), tenantId, async client => {
        const result = await client.query(`SELECT line_item_url,assignment_line_items,student_map,
          (access_token_enc IS NOT NULL) AS access_token_configured,updated_at
          FROM tenant_lti_configs WHERE tenant_id=$1`, [tenantId]);
        return result.rows[0] || null;
      });
      res.json({ success: true, config: config ? {
        lineItemUrl: config.line_item_url,
        assignmentLineItems: config.assignment_line_items || {},
        studentMap: config.student_map || {},
        accessTokenConfigured: config.access_token_configured,
        updatedAt: config.updated_at
      } : { lineItemUrl: null, assignmentLineItems: {}, studentMap: {}, accessTokenConfigured: false } });
    } catch (error) { next(error); }
  }
});

defineRoute(settingsRouter, {
  method: 'put', path: '/lti', fullPath: '/api/v1/settings/lti',
  summary: 'Guardar configuración LTI del tenant con secreto cifrado', permission: 'settings:write',
  schema: { body: z.object({
    lineItemUrl: z.string().url().max(2048).nullable().optional(),
    assignmentLineItems: z.record(z.string().max(2048)).optional(),
    studentMap: z.record(z.string().max(255)).optional(),
    accessToken: z.string().min(1).max(4096).optional(),
    clearAccessToken: z.boolean().optional()
  }) },
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (principal.role !== 'admin') { res.status(403).json({ error: 'Sólo la administración puede configurar el conector LMS.' }); return; }
      const tenantId = principal.tenantId;
      const { lineItemUrl, assignmentLineItems, studentMap, accessToken, clearAccessToken } = req.body;
      const urls = [lineItemUrl, ...Object.values(assignmentLineItems || {})].filter(Boolean) as string[];
      if (urls.some(value => { try { return new URL(value).protocol !== 'https:'; } catch { return true; } })) {
        res.status(400).json({ error: 'Las URL del LMS deben usar HTTPS.' }); return;
      }
      const now = Date.now();
      const configured = await withTenant(getDbPool(), tenantId, async client => {
        await client.query(`INSERT INTO tenant_lti_configs(
          tenant_id,line_item_url,assignment_line_items,access_token_enc,student_map,updated_by,created_at,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$7)
        ON CONFLICT(tenant_id) DO UPDATE SET
          line_item_url=CASE WHEN $8 THEN EXCLUDED.line_item_url ELSE tenant_lti_configs.line_item_url END,
          assignment_line_items=CASE WHEN $9 THEN EXCLUDED.assignment_line_items ELSE tenant_lti_configs.assignment_line_items END,
          access_token_enc=CASE WHEN $10 THEN NULL WHEN $11 THEN EXCLUDED.access_token_enc ELSE tenant_lti_configs.access_token_enc END,
          student_map=CASE WHEN $12 THEN EXCLUDED.student_map ELSE tenant_lti_configs.student_map END,
          updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`, [
          tenantId, lineItemUrl ?? null, JSON.stringify(assignmentLineItems || {}), accessToken ? encrypt(accessToken) : null,
          JSON.stringify(studentMap || {}), principal.userId, now,
          lineItemUrl !== undefined, assignmentLineItems !== undefined, clearAccessToken === true, Boolean(accessToken), studentMap !== undefined
        ]);
        const state = await client.query('SELECT access_token_enc IS NOT NULL AS configured FROM tenant_lti_configs WHERE tenant_id=$1', [tenantId]);
        return Boolean(state.rows[0]?.configured);
      });
      res.json({ success: true, accessTokenConfigured: configured });
    } catch (error) { next(error); }
  }
});

defineRoute(settingsRouter, {
  method:'get', path:'/assessment-policy', fullPath:'/api/v1/settings/assessment-policy',
  summary:'Consultar política institucional versionada de talleres', permission:'settings:read',
  handler:async(req,res,next)=>{
    try {
      const snapshot=await new PgAssessmentPolicyRepository(getDbPool()).latest(req.principal!.tenantId);
      res.json({success:true,snapshot});
    } catch(error) { next(error); }
  }
});
defineRoute(settingsRouter, {
  method:'put', path:'/assessment-policy', fullPath:'/api/v1/settings/assessment-policy',
  summary:'Crear revisión de política institucional de talleres', permission:'settings:write',
  schema:AssessmentPolicyUpdateSchema,
  handler:async(req,res,next)=>{
    try {
      if(req.principal!.role!=='admin') { res.status(403).json({code:'FORBIDDEN',error:'Sólo la administración puede cambiar la política institucional.'}); return; }
      const snapshot=await new PgAssessmentPolicyRepository(getDbPool()).append(req.principal!.tenantId,req.principal!.userId,req.body.expectedRevision,req.body.policy);
      res.json({success:true,snapshot});
    } catch(error) { next(error); }
  }
});

// ---------------------------------------------------------------------------
// 1. BRANDING & REGIONAL SETTINGS
// ---------------------------------------------------------------------------
defineRoute(settingsRouter, {
  method: 'get',
  path: '/branding',
  fullPath: '/api/v1/settings/branding',
  summary: 'Obtener marca e idioma institucional por tenant',
  permission: 'auth:me',
  handler: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = (req as any).principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();
      const result = await withTenant(pool, tenantId, async (client: PoolClient) => {
        const tRes = await client.query(
          'SELECT name, domain, branding, regional, control_version FROM tenants WHERE id = $1;',
          [tenantId]
        );
        if (tRes.rows.length === 0) {
          return null;
        }
        const row = tRes.rows[0];
        const branding = typeof row.branding === 'string' ? JSON.parse(row.branding) : (row.branding || {});
        const regional = typeof row.regional === 'string' ? JSON.parse(row.regional) : (row.regional || {});
        return {
          name: row.name,
          domain: row.domain,
          branding,
          regional,
          controlVersion: row.control_version
        };
      });

      if (!result) {
        res.status(404).json({ error: 'Institución no encontrada', code: 'NOT_FOUND' });
        return;
      }

      // Every signed-in user needs the institution's presentation. Broader
      // branding and regional configuration are reserved for the institution administrator.
      const settings = req.principal?.role === 'admin' ? result : {
        name: result.name,
        branding: Object.fromEntries([
          'color', 'logo', 'favicon', 'loginImg', 'tagline', 'welcome', 'legal', 'academicGrouping',
          'emailFooter', 'uiLang', 'workshopLang', 'tutorLang', 'notifLang', 'defaultWorkshopLang'
        ].filter(key => typeof result.branding[key] === 'string' || result.branding[key] === null)
          .map(key => [key, result.branding[key]]).concat(
            Array.isArray(result.branding.langs)
              ? [['langs', result.branding.langs.filter((lang: unknown) => typeof lang === 'string')]] : [],
            Array.isArray(result.branding.workshopLanguages)
              ? [['workshopLanguages', result.branding.workshopLanguages.filter((lang: unknown) => typeof lang === 'string')]] : []
          )),
        regional: Object.fromEntries(['locale', 'timezone']
          .filter(key => typeof result.regional[key] === 'string')
          .map(key => [key, result.regional[key]]))
      };
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, settings });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(settingsRouter, {
  method: 'put',
  path: '/branding',
  fullPath: '/api/v1/settings/branding',
  summary: 'Actualizar configuración de marca e idiomas por tenant',
  permission: 'settings:write',
  schema: { body: z.object({
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(255).optional(),
    branding: z.record(z.unknown()).optional(),
    regional: z.record(z.unknown()).optional()
  }).strict().refine(body => Boolean(body.name || body.branding || body.regional), 'Indica al menos un cambio.') },
  handler: async (req: Request, res: Response, next: NextFunction) => {
    try {
      if(req.principal?.role!=='admin'){res.status(403).json({error:'Sólo administración puede gestionar esta configuración institucional.'});return;}
      const tenantId = (req as any).principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const settings = await new TenantBrandingService(getDbPool()).update({
        tenantId,
        actorId: req.principal!.userId,
        actorRole: req.principal!.role,
        expectedVersion: req.body.expectedVersion,
        name: req.body.name,
        branding: req.body.branding,
        regional: req.body.regional,
        correlationId: res.locals.correlationId || req.get('x-request-id') || `cor_${Date.now()}`
      });
      res.json({ success: true, message: 'Marca institucional actualizada con éxito', controlVersion: settings.controlVersion });
    } catch (err) {
      if ((err as any)?.status === 409 || (err as any)?.status === 404 || (err as any)?.status === 422) {
        sendProblem(res, (err as any).status, (err as any).code || 'CONFIGURATION_ERROR', (err as Error).message);
        return;
      }
      next(err);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. AUTH PROVIDERS SETTINGS
// ---------------------------------------------------------------------------
defineRoute(settingsRouter, {
  method: 'get',
  path: '/auth-providers',
  fullPath: '/api/v1/settings/auth-providers',
  summary: 'Listar proveedores de autenticación configurados por tenant',
  permission: 'settings:read',
  handler: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = (req as any).principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();
      const providers = await withTenant(pool, tenantId, async (client: PoolClient) => {
        const pRes = await client.query(
          `SELECT id, name, type, enabled, connected, client_id, issuer_url AS issuer, domain_restriction,
             default_role, (client_secret_encrypted IS NOT NULL) AS secret_configured
           FROM auth_providers
           WHERE tenant_id = $1
           ORDER BY name ASC;`,
          [tenantId]
        );
        return pRes.rows;
      });

      res.json({ success: true, providers });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(settingsRouter, {
  method: 'put',
  path: '/auth-providers/:id',
  fullPath: '/api/v1/settings/auth-providers/:id',
  summary: 'Crear o actualizar proveedor de autenticación institucional',
  permission: 'settings:write',
  schema: { params: z.object({id:z.string().min(1).max(64)}), body: z.object({
    name:z.string().trim().min(1).max(128), type:z.literal('OIDC').default('OIDC'),
    enabled:z.boolean().default(false), clientId:z.string().trim().min(1).max(255),
    clientSecret:z.string().max(4096).optional(),
    issuer:z.string().url().max(2048).refine(value=>new URL(value).protocol==='https:', 'El emisor debe usar HTTPS.'),
    domainRestriction:z.string().trim().max(255).default(''),
    defaultRole:z.enum(['estudiante','docente']).default('estudiante')
  }) },
  handler: async (req: Request, res: Response, next: NextFunction) => {
    try {
      return res.status(403).json({ code: 'PLATFORM_ADMIN_REQUIRED', error: 'La configuración de proveedores de identidad se administra desde la consola global de plataforma.' });
    } finally {
      if (typeof req.body?.clientSecret === 'string') req.body.clientSecret = '';
    }
  }
});

// ---------------------------------------------------------------------------
// 3. NOTIFICATION TEMPLATES SETTINGS
// ---------------------------------------------------------------------------
defineRoute(settingsRouter, {
  method: 'get',
  path: '/templates',
  fullPath: '/api/v1/settings/templates',
  summary: 'Obtener reglas y plantillas de notificación por tenant',
  permission: 'settings:read',
  handler: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = (req as any).principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();
      const templates = await withTenant(pool, tenantId, async (client: PoolClient) => {
        const tRes = await client.query('SELECT regional FROM tenants WHERE id = $1;', [tenantId]);
        if (tRes.rows.length === 0) return [];
        const reg = typeof tRes.rows[0].regional === 'string' ? JSON.parse(tRes.rows[0].regional) : (tRes.rows[0].regional || {});
        return reg.notificationTemplates || [];
      });

      res.json({ success: true, templates });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(settingsRouter, {
  method: 'put',
  path: '/templates',
  fullPath: '/api/v1/settings/templates',
  summary: 'Guardar reglas y plantillas de notificación por tenant',
  permission: 'settings:write',
  schema: {body:z.object({templates:z.array(z.object({
    id:z.string().min(1).max(100), event:z.string().min(1).max(200),
    templateKey:z.enum(['grade_published','reminder_due','intervention_recommended','general_info']).optional(),
    inApp:z.boolean().optional(),email:z.boolean().optional(),
    tpl:z.object({es:z.object({subject:z.string().min(1).max(500),body:z.string().min(1).max(10000)}),en:z.object({subject:z.string().min(1).max(500),body:z.string().min(1).max(10000)})})
  }).passthrough()).max(100)})},
  handler: async (req: Request, res: Response, next: NextFunction) => {
    try {
      if(req.principal?.role!=='admin'){res.status(403).json({error:'Sólo administración puede gestionar esta configuración institucional.'});return;}
      const tenantId = (req as any).principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const { templates } = req.body;
      const pool = getDbPool();

      await withTenant(pool, tenantId, async (client: PoolClient) => {
        await client.query("UPDATE tenants SET regional = COALESCE(regional, '{}'::jsonb) || $1::jsonb, updated_at = $2 WHERE id = $3;", [
          JSON.stringify({notificationTemplates:templates}),
          Date.now(),
          tenantId
        ]);
      });

      res.json({ success: true, message: 'Plantillas guardadas con éxito' });
    } catch (err) {
      next(err);
    }
  }
});
