import { Router } from 'express';
import { ColombianSisAdapter } from '@plataforma/integrations';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { LtiSyncService, LtiSyncError } from '../application/integrations/lti-sync.service.js';

export const integrationsRouter = Router();

defineRoute(integrationsRouter, {
  method: 'get',
  path: '/sis/export-csv',
  fullPath: '/api/v1/integrations/sis/export-csv',
  summary: 'Exportar calificaciones oficiales en formato SIS CSV (Decreto 1290) desde BD',
  permission: 'export:sis',
  handler: async (req, res, next) => {
    try {
      const pool = getDbPool();
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      const userId = req.principal?.userId || (req as any).userId || '';
      const userRole = (req.principal?.role || '').toLowerCase();
      const isSuperAdmin = !!req.principal?.isSuperAdmin;

      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }

      const { sectionId, periodId, includeDocument } = req.query as {
        sectionId?: string;
        periodId?: string;
        includeDocument?: string;
      };

      // Si es docente (no superadmin ni admin), restringir estrictamente a sus secciones
      let allowedSectionIds: string[] | null = null;
      if (userRole === 'docente' && !isSuperAdmin) {
        if (sectionId) {
          const isOwner = await withTenant(pool, tenantId, async (client) => {
            const sRes = await client.query(
              `SELECT teacher_id FROM class_sections WHERE id = $1 AND tenant_id = $2;`,
              [sectionId, tenantId]
            );
            return sRes.rowCount && sRes.rows[0].teacher_id === userId;
          });
          if (!isOwner) {
            res.status(404).json({ error: 'Sección no encontrada.' });
            return;
          }
          allowedSectionIds = [sectionId];
        } else {
          // Si omitió sectionId, limitar la consulta a las secciones asignadas al docente
          const mySections = await withTenant(pool, tenantId, async (client) => {
            const sRes = await client.query(
              `SELECT id FROM class_sections WHERE teacher_id = $1 AND tenant_id = $2;`,
              [userId, tenantId]
            );
            return sRes.rows.map(r => r.id);
          });
          if (mySections.length === 0) {
            // El docente no tiene secciones asignadas
            allowedSectionIds = ['__none__'];
          } else {
            allowedSectionIds = mySections;
          }
        }
      }

      // Consultar calificaciones oficiales y publicadas desde la BD Postgres
      const rows = await withTenant(pool, tenantId, async (client) => {
        let sql = `
          SELECT g.id, g.tenant_id, g.assignment_id, g.student_id, g.section_id,
                 g.score, g.scale, g.is_published, g.published_at,
                 u.name as student_name, u.email as student_email,
                 w.title as workshop_title,
                 s.code as subject_code, s.name as subject_name,
                 cs.group_name,
                 p.name as period_name
          FROM grades g
          JOIN users u ON u.id = g.student_id AND u.tenant_id = g.tenant_id
          JOIN workshop_assignments wa ON wa.id = g.assignment_id AND wa.tenant_id = g.tenant_id
          JOIN workshops w ON w.id = wa.workshop_id AND w.tenant_id = g.tenant_id
          JOIN class_sections cs ON cs.id = g.section_id AND cs.tenant_id = g.tenant_id
          JOIN subjects s ON s.id = cs.subject_id AND s.tenant_id = g.tenant_id
          LEFT JOIN academic_periods p ON p.id = cs.period_id AND p.tenant_id = g.tenant_id
          WHERE g.tenant_id = $1 AND g.is_published = TRUE
        `;
        const params: any[] = [tenantId];

        if (allowedSectionIds) {
          params.push(allowedSectionIds);
          sql += ` AND g.section_id = ANY($${params.length})`;
        } else if (sectionId) {
          params.push(sectionId);
          sql += ` AND g.section_id = $${params.length}`;
        }
        if (periodId) {
          params.push(periodId);
          sql += ` AND cs.period_id = $${params.length}`;
        }

        sql += ` ORDER BY s.code ASC, cs.group_name ASC, u.name ASC;`;

        const dbRes = await client.query(sql, params);
        return dbRes.rows;
      });

      // Mapear a formato SIS nacional
      const sisRows = rows.map((r) => ({
        studentDocument: r.student_email || '', // Por defecto email como identificador único si no hay documento
        studentName: r.student_name,
        studentEmail: r.student_email,
        subjectCode: r.subject_code || 'MAT',
        groupName: r.group_name || 'A',
        workshopTitle: r.workshop_title,
        numericScore: Number(r.score),
        performanceLevel: ColombianSisAdapter.getPerformanceLevel(Number(r.score)),
        period: r.period_name || '2026-1',
        publishedAt: Number(r.published_at)
      }));

      // Registrar auditoría de la exportación (Principio de Responsabilidad Demostrada)
      await withTenant(pool, tenantId, async (client) => {
        await client.query(
          `INSERT INTO audit_events (id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
          [
            `aud_sis_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            tenantId,
            userId,
            userRole,
            'EXPORT_SIS_GRADES',
            'section',
            sectionId || 'all',
            req.headers['x-correlation-id'] || `corr_${Date.now()}`,
            Date.now(),
            JSON.stringify({ recordsExported: sisRows.length, periodId: periodId || 'all', includeDocument: !!includeDocument })
          ]
        );
      });

      const csvContent = ColombianSisAdapter.exportToCsv(sisRows, {
        includeDocument: includeDocument === 'true'
      });

      const filename = `calificaciones_oficiales_sis_${sectionId || 'cohorte'}_${Date.now()}.csv`;

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');

      // Transmisión directa
      res.send(csvContent);
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(integrationsRouter, {
  method: 'post',
  path: '/lti/ags/sync',
  fullPath: '/api/v1/integrations/lti/ags/sync',
  summary: 'Sincronizar calificación con LMS mediante LTI 1.3 AGS',
  permission: 'lti:sync',
  handler: async (req, res, next) => {
    const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
    const gradeRevisionId = typeof req.body?.gradeRevisionId === 'string' ? req.body.gradeRevisionId : '';
    if (!tenantId || !gradeRevisionId) {
      res.status(400).json({ error: 'Se requiere gradeRevisionId de una calificación oficial publicada.' });
      return;
    }
    try {
      const result = await new LtiSyncService(getDbPool()).syncCurrentPublishedRevision(
        tenantId,
        gradeRevisionId,
        req.body?.timeoutMs
      );
      res.json({
        success: result.success,
        replayed: result.replayed,
        delivery: result.delivery
      });
    } catch (err) {
      if (err instanceof LtiSyncError) {
        res.status(err.httpStatus && err.httpStatus >= 400 ? err.httpStatus : 502).json({
          error: err.message,
          code: err.code,
          retryable: err.retryable
        });
        return;
      }
      next(err);
    }
  }
});

defineRoute(integrationsRouter, {
  method: 'get',
  path: '/lti/sync-deliveries',
  fullPath: '/api/v1/integrations/lti/sync-deliveries',
  summary: 'Consultar entregas y acuses de sincronización LMS LTI 1.3 AGS (CT16)',
  permission: 'lti:sync',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const { assignmentId, studentId, status } = req.query as {
        assignmentId?: string;
        studentId?: string;
        status?: string;
      };
      const deliveries = await new LtiSyncService(getDbPool()).listDeliveries(tenantId, {
        assignmentId,
        studentId,
        status
      });
      res.json({ success: true, deliveries });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(integrationsRouter, {
  method: 'post',
  path: '/lti/sync-deliveries/:id/retry',
  fullPath: '/api/v1/integrations/lti/sync-deliveries/:id/retry',
  summary: 'Reintentar y conciliar entrega de nota hacia LMS LTI 1.3 AGS (CT16)',
  permission: 'lti:sync',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const result = await new LtiSyncService(getDbPool()).retryDelivery(tenantId, req.params.id, {
        timeoutMs: req.body?.timeoutMs
      });
      res.json(result);
    } catch (err) {
      if (err instanceof LtiSyncError) {
        res.status(err.httpStatus && err.httpStatus >= 400 ? err.httpStatus : 502).json({
          error: err.message,
          code: err.code,
          retryable: err.retryable
        });
        return;
      }
      next(err);
    }
  }
});
