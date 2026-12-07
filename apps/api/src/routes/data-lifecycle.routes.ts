import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { DataLifecycleService } from '../application/data-lifecycle/data-lifecycle.service.js';
import { blobStore } from './files.routes.js';

export const lifecycleRouter = Router();

/**
 * 1. GET /export-personal
 * Exporta todos los datos personales del usuario solicitante (Ley 1581 / Habeas Data).
 * Admins pueden exportar cualquier usuario de su tenant suministrando ?userId=...
 */
defineRoute(lifecycleRouter, {
  method: 'get',
  path: '/export-personal',
  fullPath: '/api/v1/lifecycle/export-personal',
  summary: 'Exportar datos personales estructurados del usuario (Habeas Data / Ley 1581)',
  permission: 'auth:me',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const callerUserId = req.principal?.userId;
      const callerRole = (req.principal?.role || '').toLowerCase();
      let targetUserId = callerUserId;

      // Si se pasa ?userId y el invocador es admin, se permite exportar otro usuario del mismo tenant
      const requestedUserId = req.query.userId as string;
      if (requestedUserId && requestedUserId !== callerUserId) {
        if (callerRole !== 'admin' && !req.principal?.isSuperAdmin) {
          res.status(403).json({ error: 'Solo administradores pueden exportar datos de terceros.' });
          return;
        }
        targetUserId = requestedUserId;
      }

      if (!targetUserId) {
        res.status(400).json({ error: 'Identificador de usuario no suministrado.' });
        return;
      }

      const pool = getDbPool();
      const service = new DataLifecycleService(pool, blobStore);
      const exportData = await service.exportUserData(tenantId, targetUserId, callerUserId!, callerRole);

      res.status(200).json({
        success: true,
        tenantId,
        userId: targetUserId,
        exportedAt: Date.now(),
        data: exportData
      });
    } catch (err: any) {
      if (err.message?.includes('no encontrado')) {
        res.status(404).json({ error: err.message });
        return;
      }
      next(err);
    }
  }
});

/**
 * 2. POST /delete-account
 * Borrado o anonimización autorizada de la cuenta de usuario y destrucción de PII / blobs.
 * Idempotente: si el usuario ya no existe o fue eliminado, devuelve 200 OK sin fallar.
 */
defineRoute(lifecycleRouter, {
  method: 'post',
  path: '/delete-account',
  fullPath: '/api/v1/lifecycle/delete-account',
  summary: 'Eliminar o anonimizar cuenta personal y destruir PII/blobs asociados (Ley 1581)',
  permission: 'auth:me',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const callerUserId = req.principal?.userId;
      const callerRole = (req.principal?.role || '').toLowerCase();
      let targetUserId = callerUserId;

      const requestedUserId = req.body?.userId;
      if (requestedUserId && requestedUserId !== callerUserId) {
        if (callerRole !== 'admin' && !req.principal?.isSuperAdmin) {
          res.status(403).json({ error: 'Solo administradores pueden solicitar borrado de cuentas de terceros.' });
          return;
        }
        targetUserId = requestedUserId;
      }

      if (!targetUserId) {
        res.status(400).json({ error: 'Identificador de usuario no suministrado.' });
        return;
      }

      const pool = getDbPool();
      const service = new DataLifecycleService(pool, blobStore);
      const result = await service.deleteUserData(tenantId, targetUserId, callerUserId!, callerRole);

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 3. DELETE /user/:userId
 * Endpoint REST para administradores que solicitan el borrado/anonimización de un usuario específico.
 */
defineRoute(lifecycleRouter, {
  method: 'delete',
  path: '/user/:userId',
  fullPath: '/api/v1/lifecycle/user/:userId',
  summary: 'Eliminación administrativa de usuario y sus datos asociados',
  permission: 'academic:user:manage',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const targetUserId = req.params.userId;
      const callerUserId = req.principal?.userId;
      const callerRole = req.principal?.role || 'admin';

      const pool = getDbPool();
      const service = new DataLifecycleService(pool, blobStore);
      const result = await service.deleteUserData(tenantId, targetUserId, callerUserId!, callerRole);

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 4. DELETE /source/:sourceId
 * Elimina una fuente de conocimiento y todos sus fragmentos indexados (knowledge_chunks).
 * "Una fuente eliminada deja de recuperarse".
 * Idempotente: si no existe, devuelve 200 OK con success: true.
 */
defineRoute(lifecycleRouter, {
  method: 'delete',
  path: '/source/:sourceId',
  fullPath: '/api/v1/lifecycle/source/:sourceId',
  summary: 'Eliminar fuente de conocimiento y purgar sus chunks asociados',
  permission: 'authoring:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const callerRole = (req.principal?.role || '').toLowerCase();
      if (callerRole !== 'admin' && callerRole !== 'docente' && !req.principal?.isSuperAdmin) {
        res.status(403).json({ error: 'Solo docentes o administradores pueden eliminar fuentes de conocimiento.' });
        return;
      }

      const sourceId = req.params.sourceId;
      const callerUserId = req.principal?.userId || 'unknown';

      const pool = getDbPool();
      const service = new DataLifecycleService(pool, blobStore);
      const result = await service.deleteKnowledgeSource(tenantId, sourceId, callerUserId, callerRole);

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 5. POST /retention/purge-expired
 * Purga de sesiones expiradas, jobs antiguos y rate-limits vencidos según política de retención institucional.
 */
defineRoute(lifecycleRouter, {
  method: 'post',
  path: '/retention/purge-expired',
  fullPath: '/api/v1/lifecycle/retention/purge-expired',
  summary: 'Ejecutar purga de retención de datos temporales vencidos',
  permission: 'settings:write',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const callerUserId = req.principal?.userId || 'system';
      const callerRole = req.principal?.role || 'admin';

      const pool = getDbPool();
      const service = new DataLifecycleService(pool, blobStore);
      const result = await service.purgeRetention(tenantId, callerUserId, callerRole);

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
});
