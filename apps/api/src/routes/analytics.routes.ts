import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { PgAuditRepository } from '../infrastructure/pg/audit.repo.js';
import { PgAiCallRepository } from '../infrastructure/pg/ai-call.repo.js';
import { AcademicOfferingAccessService } from '../application/academic/subject-offering-access.service.js';
import { classifyAiUsageDimensions } from '@plataforma/domain';
import { CohortAnalyticsQuerySchema } from '@plataforma/contracts';
import { z } from 'zod';
import { CohortAnalyticsService } from '../application/analytics/cohort-analytics.service.js';

export const analyticsRouter = Router();

defineRoute(analyticsRouter, {
  method: 'get', path: '/cohort-calibrations', fullPath: '/api/v1/analytics/cohort-calibrations',
  summary: 'Consultar ajustes de cohorte agregados y protegidos por período', permission: 'cohort:read',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (principal.role !== 'admin' || principal.isSuperAdmin === true) {
        res.status(403).json({ code: 'FORBIDDEN', error: 'Solo administración institucional puede consultar este resumen.' });
        return;
      }
      const result = await new CohortAnalyticsService(getDbPool()).tenantCalibrationSummary(principal);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...result });
    } catch (error: any) {
      if (error?.status) res.status(error.status).json({ code: error.code, error: error.message });
      else next(error);
    }
  }
});

defineRoute(analyticsRouter, {
  method: 'get', path: '/section/:sectionId/gauss', fullPath: '/api/v1/analytics/section/:sectionId/gauss',
  summary: 'Consultar distribución agregada de notas oficiales de una asignación', permission: 'cohort:read',
  schema: {
    params: z.object({ sectionId: z.string().trim().min(1).max(128) }).strict(),
    query: CohortAnalyticsQuerySchema
  },
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (!['admin', 'docente', 'teacher'].includes(principal.role) || principal.isSuperAdmin === true) {
        res.status(403).json({ code: 'FORBIDDEN', error: 'El perfil no puede consultar calificaciones institucionales.' });
        return;
      }
      const result = await new CohortAnalyticsService(getDbPool()).section(
        principal, req.params.sectionId, req.query.assignmentId as string
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...result });
    } catch (error: any) {
      if (error?.status) res.status(error.status).json({ code: error.code, error: error.message });
      else next(error);
    }
  }
});

interface AnalyticsThresholds {
  minK: number;
  greenMin: number;
  yellowMin: number;
}

const DEFAULT_THRESHOLDS: AnalyticsThresholds = {
  minK: 5,
  greenMin: 70.0,
  yellowMin: 50.0
};

async function getTenantThresholds(client: any, tenantId: string): Promise<AnalyticsThresholds> {
  try {
    const res = await client.query(
      `SELECT min_k_anonymity, green_min_percentage, yellow_min_percentage
       FROM tenant_analytics_thresholds
       WHERE tenant_id = $1;`,
      [tenantId]
    );
    if (res.rows && res.rows.length > 0) {
      const row = res.rows[0];
      return {
        minK: Number(row.min_k_anonymity) || DEFAULT_THRESHOLDS.minK,
        greenMin: Number(row.green_min_percentage) || DEFAULT_THRESHOLDS.greenMin,
        yellowMin: Number(row.yellow_min_percentage) || DEFAULT_THRESHOLDS.yellowMin
      };
    }
  } catch (_e) {}
  return DEFAULT_THRESHOLDS;
}

function calculateTrafficLight(percentage: number, thresholds: AnalyticsThresholds): 'GREEN' | 'YELLOW' | 'RED' {
  if (percentage >= thresholds.greenMin) return 'GREEN';
  if (percentage >= thresholds.yellowMin) return 'YELLOW';
  return 'RED';
}

/**
 * 1. GET /section/:id
 * Retorna las analíticas agregadas de una sección por competencia respetando k-anonimato (k >= 5 o configurable).
 * Si enrolled_count < k, los datos individuales y distribuciones se suprimen.
 */
defineRoute(analyticsRouter, {
  method: 'get',
  path: '/section/:id',
  fullPath: '/api/v1/analytics/section/:id',
  summary: 'Consultar analítica agregada por sección y competencias con k-anonimato',
  permission: 'insight:read',
  handler: async (req, res, next) => {
    try {
      const sectionId = req.params.id;
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();
      const principal = req.principal;
      const institutionalAdmin = principal?.role === 'admin' || principal?.isSuperAdmin === true;
      if (!principal || (!institutionalAdmin && principal.role !== 'docente')) {
        res.status(404).json({ error: 'Sección no encontrada.' });
        return;
      }
      if (!institutionalAdmin) {
        // Learning profiles are cumulative and are not yet event-snapshotted by interval.
        // A former teacher's historical grant is therefore insufficient for a current aggregate.
        const ranges = await withTenant(pool, tenantId, client =>
          new AcademicOfferingAccessService(pool).teacherReadRangesInTransaction(client, tenantId, principal.userId, sectionId));
        const currentlyAssigned = ranges.some(range => range.grantKind === 'CURRENT_ASSIGNMENT'
          && range.validTo === null && range.validFrom <= Date.now());
        if (!currentlyAssigned) {
          res.status(404).json({ error: 'Sección no encontrada.' });
          return;
        }
      }

      await withTenant(pool, tenantId, async (client) => {
        const thresholds = await getTenantThresholds(client, tenantId);

        // 1. Obtener información de la sección y conteo de matriculados
        const secRes = await client.query(
          `SELECT cs.id, cs.group_name, cs.subject_id, s.name as subject_name,
                  COUNT(DISTINCT e.student_id)::int as enrolled_count
           FROM class_sections cs
           JOIN subjects s ON s.id = cs.subject_id AND s.tenant_id = cs.tenant_id
           LEFT JOIN enrollments e ON e.section_id = cs.id AND e.tenant_id = cs.tenant_id
           WHERE cs.tenant_id = $1 AND cs.id = $2
           GROUP BY cs.id, cs.group_name, cs.subject_id, s.name;`,
          [tenantId, sectionId]
        );

        if (!secRes.rows || secRes.rows.length === 0) {
          res.status(404).json({ error: 'Sección no encontrada.' });
          return;
        }

        const secRow = secRes.rows[0];
        const enrolledCount = Number(secRow.enrolled_count) || 0;

        // k-anonimato: Si el grupo es menor a k, se suprime para evitar re-identificación
        if (enrolledCount < thresholds.minK) {
          res.status(200).json({
            success: true,
            sectionId,
            groupName: secRow.group_name,
            subjectId: secRow.subject_id,
            subjectName: secRow.subject_name,
            isSuppressed: true,
            kAnonymityPassed: false,
            enrolledCount,
            minKThreshold: thresholds.minK,
            message: `Reporte suprimido por umbral de privacidad diferencial (k < ${thresholds.minK} alumnos matriculados).`
          });
          return;
        }

        // 2. Obtener competencias de la materia
        const compRes = await client.query(
          `SELECT id, code, name FROM competencies
           WHERE tenant_id = $1 AND subject_id = $2
           ORDER BY name ASC;`,
          [tenantId, secRow.subject_id]
        );

        // Mantener la agregación en PostgreSQL evita una conexión anidada y
        // cargar el historial completo de cada perfil sólo para calcular promedios.
        const profileRes = await client.query(
          `SELECT COUNT(*)::int AS evaluated_count,
                  ROUND(COALESCE(AVG(overall_mastery_percentage), 0))::int AS average_mastery
           FROM learning_profiles WHERE tenant_id = $1 AND section_id = $2;`,
          [tenantId, sectionId]
        );
        const evaluatedCount = Number(profileRes.rows[0]?.evaluated_count) || 0;
        const avgSectionMastery = Number(profileRes.rows[0]?.average_mastery) || 0;
        const competencyRes = await client.query(
          `SELECT cmr.competency_id,
                  COUNT(*)::int AS evaluated_students,
                  ROUND(AVG(CASE WHEN cmr.current_level >= 0
                    THEN ROUND((cmr.current_level::numeric / 3) * 100) ELSE 0 END))::int AS average_mastery
           FROM competency_mastery_records cmr
           JOIN learning_profiles lp ON lp.tenant_id = cmr.tenant_id AND lp.id = cmr.profile_id
           JOIN competencies c ON c.tenant_id = cmr.tenant_id AND c.id = cmr.competency_id
           WHERE cmr.tenant_id = $1 AND lp.section_id = $2 AND c.subject_id = $3
           GROUP BY cmr.competency_id;`,
          [tenantId, sectionId, secRow.subject_id]
        );
        const competencyMetrics = new Map(competencyRes.rows.map((row: any) => [row.competency_id, row]));
        const competenciesAnalytics = compRes.rows.map((comp: any) => {
          const metric: any = competencyMetrics.get(comp.id);
          const average = Number(metric?.average_mastery) || 0;
          return {
            competencyId: comp.id,
            code: comp.code,
            name: comp.name,
            evaluatedStudents: Number(metric?.evaluated_students) || 0,
            averageMasteryPercentage: average,
            trafficLight: calculateTrafficLight(average, thresholds)
          };
        });

        res.status(200).json({
          success: true,
          sectionId,
          groupName: secRow.group_name,
          subjectId: secRow.subject_id,
          subjectName: secRow.subject_name,
          isSuppressed: false,
          kAnonymityPassed: true,
          enrolledCount,
          evaluatedCount,
          overallAveragePercentage: avgSectionMastery,
          trafficLight: calculateTrafficLight(avgSectionMastery, thresholds),
          thresholds,
          competencies: competenciesAnalytics
        });
      });
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 2. GET /tenant
 * Retorna las métricas agregadas a nivel institucional (tenant) consolidando cohortes con k >= 5.
 */
defineRoute(analyticsRouter, {
  method: 'get',
  path: '/tenant',
  fullPath: '/api/v1/analytics/tenant',
  summary: 'Consultar analíticas institucionales agregadas a nivel de tenant',
  permission: 'insight:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();

      await withTenant(pool, tenantId, async (client) => {
        const thresholds = await getTenantThresholds(client, tenantId);

        // Conteo total de matriculados
        const totalEnrolledRes = await client.query(
          `SELECT COUNT(DISTINCT student_id)::int as total_students
           FROM enrollments
           WHERE tenant_id = $1;`,
          [tenantId]
        );
        const totalStudents = Number(totalEnrolledRes.rows[0]?.total_students) || 0;

        // Si el total institucional fuese menor a k, suprimir
        if (totalStudents < thresholds.minK) {
          res.status(200).json({
            success: true,
            tenantId,
            isSuppressed: true,
            kAnonymityPassed: false,
            totalStudents,
            minKThreshold: thresholds.minK,
            message: `Reporte suprimido por umbral de privacidad diferencial (k < ${thresholds.minK}).`
          });
          return;
        }

        // Secciones del tenant
        const sectionsRes = await client.query(
          `SELECT cs.id, cs.group_name, cs.subject_id, s.name as subject_name,
                  COUNT(DISTINCT e.student_id)::int as enrolled_count
           FROM class_sections cs
           JOIN subjects s ON s.id = cs.subject_id AND s.tenant_id = cs.tenant_id
           LEFT JOIN enrollments e ON e.section_id = cs.id AND e.tenant_id = cs.tenant_id
           WHERE cs.tenant_id = $1
           GROUP BY cs.id, cs.group_name, cs.subject_id, s.name;`,
          [tenantId]
        );

        const profileAveragesRes = await client.query(
          `SELECT section_id,
                  ROUND(COALESCE(AVG(overall_mastery_percentage), 0))::int AS average_mastery
           FROM learning_profiles WHERE tenant_id = $1 GROUP BY section_id;`,
          [tenantId]
        );
        const profileAverages = new Map(profileAveragesRes.rows.map((row: any) => [row.section_id, Number(row.average_mastery) || 0]));

        let validSectionsCount = 0;
        let suppressedSectionsCount = 0;
        let sumAverages = 0;

        const sectionsSummary = [];
        for (const row of sectionsRes.rows) {
          const count = Number(row.enrolled_count) || 0;
          if (count < thresholds.minK) {
            suppressedSectionsCount++;
            sectionsSummary.push({
              sectionId: row.id,
              groupName: row.group_name,
              subjectName: row.subject_name,
              enrolledCount: count,
              isSuppressed: true
            });
          } else {
            validSectionsCount++;
            const avg = profileAverages.get(row.id) || 0;
            sumAverages += avg;
            sectionsSummary.push({
              sectionId: row.id,
              groupName: row.group_name,
              subjectName: row.subject_name,
              enrolledCount: count,
              isSuppressed: false,
              averageMasteryPercentage: avg,
              trafficLight: calculateTrafficLight(avg, thresholds)
            });
          }
        }

        const overallTenantAverage = validSectionsCount > 0 ? Math.round(sumAverages / validSectionsCount) : 0;

        res.status(200).json({
          success: true,
          tenantId,
          isSuppressed: false,
          kAnonymityPassed: true,
          totalStudents,
          totalSections: sectionsRes.rows.length,
          validSectionsCount,
          suppressedSectionsCount,
          overallAveragePercentage: overallTenantAverage,
          trafficLight: calculateTrafficLight(overallTenantAverage, thresholds),
          thresholds,
          sections: sectionsSummary
        });
      });
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 3. GET /evidence/:studentId
 * Intentar pedir evidencia individual como admin (o cualquier usuario sin derecho pedagógico directo)
 * Debe ser bloqueado con 403 FORBIDDEN para garantizar k-anonimato y privacidad estricta.
 */
defineRoute(analyticsRouter, {
  method: 'get',
  path: '/evidence/:studentId',
  fullPath: '/api/v1/analytics/evidence/:studentId',
  summary: 'Consulta de evidencia individual (protegida por k-anonimato)',
  permission: 'insight:read',
  handler: async (req, res, _next) => {
    const userRole = (req.principal?.role || '').toLowerCase();
    const isSuperAdmin = !!req.principal?.isSuperAdmin;

    // "admin pidiendo evidencia individual => 403"
    if (userRole === 'admin' && !isSuperAdmin) {
      res.status(403).json({
        error: 'Acceso denegado: administradores solo pueden consultar métricas agregadas de cohorte (k ≥ 5).'
      });
      return;
    }

    res.status(403).json({
      error: 'Acceso denegado a evidencias individuales.'
    });
  }
});

/**
 * 4. GET /audit-events
 * Lista los eventos de auditoría institucional (audit_events) directamente desde PostgreSQL.
 */
defineRoute(analyticsRouter, {
  method: 'get',
  path: '/audit-events',
  fullPath: '/api/v1/analytics/audit-events',
  summary: 'Consultar registro de auditoría institucional desde base de datos',
  permission: 'insight:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();
      const auditRepo = new PgAuditRepository(pool);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
      const events = await auditRepo.listByTenant(tenantId, limit);
      res.json({ success: true, events });
    } catch (err) {
      next(err);
    }
  }
});

/**
 * 5. GET /ai-metrics
 * Retorna las métricas y registro de ai_calls reales del servidor.
 */
defineRoute(analyticsRouter, {
  method: 'get',
  path: '/ai-metrics',
  fullPath: '/api/v1/analytics/ai-metrics',
  summary: 'Consultar métricas y registros reales de consumo de IA (ai_calls)',
  permission: 'insight:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const pool = getDbPool();
      const aiCallRepo = new PgAiCallRepository(pool);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
      const recentCalls = await aiCallRepo.listRecentCalls(tenantId, limit);
      const now = Date.now();
      const thirtyDaysAgo = now - 30 * 24 * 3600 * 1000;
      const usage = await aiCallRepo.getTenantUsage(tenantId, thirtyDaysAgo, now);

      res.json({
        success: true,
        usage,
        calls: recentCalls.map(call => ({
          ...call,
          usageDimensions: classifyAiUsageDimensions(call)
        }))
      });
    } catch (err) {
      next(err);
    }
  }
});
