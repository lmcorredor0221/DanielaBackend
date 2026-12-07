import { Router } from 'express';
import { defineRoute } from '../routes/route-registry.js';
import { metricsCollector } from './metrics.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { sendProblem } from '../http/problem.js';

export const internalMetricsRouter = Router();

// 1. GET /metrics (expuesto como /internal/metrics o /api/v1/internal/metrics)
defineRoute(internalMetricsRouter, {
  method: 'get',
  path: '/metrics',
  fullPath: '/internal/metrics',
  summary: 'Métricas de observabilidad de IA y del sistema (solo admin/servicio)',
  permission: 'metrics:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId;
      if (!tenantId) {
        sendProblem(res, 403, 'TENANT_CONTEXT_REQUIRED', 'Las métricas requieren una institución autenticada.');
        return;
      }
      let pool;
      try {
        pool = getDbPool();
      } catch {
        // Ignorar si el pool no está inicializado
      }
      let snapshot;
      if (pool) {
        try {
          snapshot = await withTenant(pool, tenantId, client => metricsCollector.getSnapshot(client, tenantId));
        } catch {
          // La caída de BD degrada a contadores en memoria del mismo tenant.
          snapshot = await metricsCollector.getSnapshot(undefined, tenantId);
        }
      } else {
        snapshot = await metricsCollector.getSnapshot(undefined, tenantId);
      }
      res.json(snapshot);
    } catch (err) {
      next(err);
    }
  }
});
