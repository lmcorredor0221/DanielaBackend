import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import { aiService } from '../services/ai.service.js';

export const aiRouter = Router();

// 1. Información y capacidades del runtime de IA
defineRoute(aiRouter, {
  method: 'get',
  path: '/info',
  fullPath: '/api/v1/ai/info',
  summary: 'Información y capacidades del runtime de IA',
  permission: 'ai_config:read',
  handler: async (req, res, next) => {
    res.set('Cache-Control', 'no-store, private');
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId;
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const config = await aiService.getConfig(tenantId);
      const activeModel = config.activeProvider === 'mock'
        ? 'mock'
        : config[`${config.activeProvider}Model` as 'deepseekModel' | 'openaiModel' | 'geminiModel'];
      res.json({
        activeProvider: config.activeProvider,
        activeModel,
        promptCachingStatus: 'FORCED_PREFIX_ALIGNMENT_ACTIVE',
        cacheBlockAlignment: '64_tokens',
        estimatedDiscountRate: config.activeProvider === 'deepseek' ? '75% - 90%' : '50%'
      });
    } catch {
      res.status(503).json({ code: 'AI_CONFIG_UNAVAILABLE', error: 'No fue posible consultar el estado de IA.' });
    }
  }
});

// 2. Obtener configuración de IA persistida para la consola de administración
defineRoute(aiRouter, {
  method: 'get',
  path: '/config',
  fullPath: '/api/v1/ai/config',
  summary: 'Consultar configuración del proveedor de IA institucional',
  permission: 'ai_config:read',
  handler: async (req, res, next) => {
    res.set('Cache-Control', 'no-store, private');
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId;
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const config = await aiService.getConfig(tenantId);
      res.json({ success: true, config });
    } catch {
      res.status(503).json({ code: 'AI_CONFIG_UNAVAILABLE', error: 'No fue posible consultar la configuración de IA.' });
    }
  }
});

// 3. Guardar configuración de IA desde el Frontend (sin reiniciar ni desplegar)
defineRoute(aiRouter, {
  method: 'put',
  path: '/config',
  fullPath: '/api/v1/ai/config',
  summary: 'Ruta legacy bloqueada: la configuración de IA se administra en la consola global de plataforma',
  permission: 'ai_config:read',
  noRequestBody: true,
  handler: async (req, res, next) => {
    try {
      return res.status(403).json({ code: 'PLATFORM_ADMIN_REQUIRED', error: 'La configuración de proveedores, credenciales y cuotas de IA se administra desde la consola global de plataforma.' });
    } finally {
      for (const key of ['deepseekApiKey', 'openaiApiKey', 'geminiApiKey']) if (typeof req.body?.[key] === 'string') req.body[key] = '';
    }
  }
});

// 4. Prueba en vivo de conectividad y Prompt Caching
defineRoute(aiRouter, {
  method: 'post',
  path: '/test-connection',
  fullPath: '/api/v1/ai/test-connection',
  summary: 'Ruta legacy bloqueada: las pruebas de proveedores se ejecutan desde la consola global de plataforma',
  permission: 'ai_config:read',
  noRequestBody: true,
  handler: async (req, res, next) => {
    try {
      return res.status(403).json({ code: 'PLATFORM_ADMIN_REQUIRED', error: 'La prueba de proveedores se ejecuta desde la consola global, con cuota y trazabilidad.' });
    } finally {
      if (typeof req.body?.apiKey === 'string') req.body.apiKey = '';
    }
  }
});
