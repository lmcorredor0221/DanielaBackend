import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import {
  NotificationService,
  SmtpMailAdapter,
  SmtpConfig
} from '../application/notifications/index.js';

export const notificationsRouter = Router();

function getNotificationService(): NotificationService {
  const pool = getDbPool();
  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = parseInt(process.env.SMTP_PORT || '25', 10);

  const smtpConfig: SmtpConfig | null = smtpHost
    ? {
        host: smtpHost,
        port: smtpPort,
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
        secure: process.env.SMTP_SECURE === 'true'
      }
    : null;

  const mailAdapter = new SmtpMailAdapter(smtpConfig);
  return new NotificationService(pool, mailAdapter);
}

// 1. GET /notifications - Listar notificaciones del usuario autenticado
defineRoute(notificationsRouter, {
  method: 'get',
  path: '/',
  fullPath: '/api/v1/notifications',
  summary: 'Listar notificaciones del usuario autenticado',
  permission: 'notification:read',
  handler: async (req, res, next) => {
    try {
      const pool = getDbPool();
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || '';

      const rows = await withTenant(pool, tenantId, async (client) => {
        const query = `
          SELECT id, title, body, read, type, link, metadata, created_at
          FROM notifications
          WHERE tenant_id = $1 AND user_id = $2
            AND (metadata->>'inAppEnabled') IS DISTINCT FROM 'false'
          ORDER BY created_at DESC
          LIMIT 50;
        `;
        const result = await client.query(query, [tenantId, userId]);
        return result.rows;
      });

      res.json({
        success: true,
        notifications: rows.map(r => ({
          id: r.id,
          title: r.title,
          body: r.body,
          read: r.read,
          type: r.type,
          link: r.link,
          metadata: r.metadata,
          createdAt: Number(r.created_at)
        }))
      });
    } catch (err) {
      next(err);
    }
  }
});

// 2. PATCH /notifications/:id/read - Marcar notificación como leída
defineRoute(notificationsRouter, {
  method: 'patch',
  path: '/:id/read',
  fullPath: '/api/v1/notifications/:id/read',
  summary: 'Marcar notificación como leída',
  permission: 'notification:read',
  handler: async (req, res, next) => {
    try {
      const pool = getDbPool();
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || '';
      const notifId = req.params.id;

      const updated = await withTenant(pool, tenantId, async (client) => {
        const query = `
          UPDATE notifications
          SET read = TRUE
          WHERE id = $1 AND tenant_id = $2 AND user_id = $3
          RETURNING id;
        `;
        const result = await client.query(query, [notifId, tenantId, userId]);
        return (result.rowCount || 0) > 0;
      });

      if (!updated) {
        res.status(404).json({ error: 'Notificación no encontrada' });
        return;
      }

      res.json({ success: true, id: notifId, read: true });
    } catch (err) {
      next(err);
    }
  }
});

// 3. POST /notifications/webhook - Webhook del proveedor para estados DELIVERED y BOUNCED
defineRoute(notificationsRouter, {
  method: 'post',
  path: '/webhook',
  fullPath: '/api/v1/notifications/webhook',
  summary: 'Webhook del proveedor para actualizar estado a DELIVERED o BOUNCED',
  permission: 'public',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || req.body?.tenantId || (req as any).tenantId || '';
      const { deliveryId, event, reason } = req.body || {};

      if (!deliveryId || !event || (event !== 'delivered' && event !== 'bounced')) {
        res.status(400).json({ error: 'deliveryId y event (delivered | bounced) son requeridos.' });
        return;
      }

      const service = getNotificationService();
      const ok = await service.processProviderWebhook({
        tenantId,
        deliveryId,
        event,
        reason
      });

      if (!ok) {
        res.status(404).json({ error: 'Entrega no encontrada en el sistema' });
        return;
      }

      res.json({ success: true, deliveryId, event });
    } catch (err) {
      next(err);
    }
  }
});
