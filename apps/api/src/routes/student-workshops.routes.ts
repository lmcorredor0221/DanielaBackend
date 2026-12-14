import { Router } from 'express';
import { toStudentView } from '@plataforma/domain';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { PgItemResultRepository } from '../infrastructure/pg/item-result.repo.js';
import { AcademicOfferingAccessService } from '../application/academic/subject-offering-access.service.js';
import { z } from 'zod';

export const studentRouter = Router();

defineRoute(studentRouter, {
  method: 'get',
  path: '/assignments',
  fullPath: '/api/v1/student/assignments',
  summary: 'Listar asignaciones de talleres publicadas para el estudiante',
  permission: 'workshop:read',
  schema: { query: z.object({
    sectionId: z.string().trim().min(1).max(64).optional(),
    assignmentId: z.string().trim().min(1).max(128).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().trim().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional()
  }).strict().refine((query) => !query.cursor || query.limit !== undefined, { message: 'cursor requiere limit.' }) },
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const studentId = req.principal?.userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const pool = getDbPool();
      const sectionFilter = typeof req.query.sectionId === 'string' ? req.query.sectionId : undefined;
      const assignmentFilter = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined;
      const pageLimit = typeof req.query.limit === 'number' ? req.query.limit : undefined;
      let cursorValue: { dueDate: string; id: string } | undefined;
      if (typeof req.query.cursor === 'string') {
        try {
          const decoded = JSON.parse(Buffer.from(req.query.cursor, 'base64url').toString('utf8'));
          const parsed = z.object({ dueDate: z.string().regex(/^\d+$/), id: z.string().min(1).max(128), tenantId: z.string().min(1).max(64), studentId: z.string().min(1).max(64), sectionId: z.string().max(64).nullable(), assignmentId: z.string().max(128).nullable() }).strict().parse(decoded);
          if (parsed.tenantId !== tenantId || parsed.studentId !== studentId || parsed.sectionId !== (sectionFilter || null) || parsed.assignmentId !== (assignmentFilter || null)) throw new Error('El cursor no corresponde a este contexto.');
          cursorValue = { dueDate: parsed.dueDate, id: parsed.id };
        } catch {
          res.status(400).json({ error: 'Cursor de asignaciones inválido.' });
          return;
        }
      }
      let page: { limit: number; nextCursor: string | null; hasMore: boolean } | undefined;

      const result = await withTenant(pool, tenantId, async (client) => {
        if (userRole === 'estudiante') {
          const queryParams: any[] = [tenantId, studentId];
          let sectionParamIndex = 0, assignmentParamIndex = 0, cursorDateParamIndex = 0, cursorIdParamIndex = 0, limitParamIndex = 0;
          if (sectionFilter) {
            queryParams.push(sectionFilter);
            sectionParamIndex = queryParams.length;
          }
          if (assignmentFilter) {
            queryParams.push(assignmentFilter);
            assignmentParamIndex = queryParams.length;
          }
          if (cursorValue) {
            queryParams.push(cursorValue.dueDate);
            cursorDateParamIndex = queryParams.length;
            queryParams.push(cursorValue.id);
            cursorIdParamIndex = queryParams.length;
          }
          if (pageLimit !== undefined) {
            queryParams.push(pageLimit + 1);
            limitParamIndex = queryParams.length;
          }
          const query = `
            SELECT DISTINCT
              a.id AS assignment_id,
              a.workshop_id,
              a.section_id,
              a.published_version_number,
              a.due_date,
              a.weight::float AS weight,
              a.is_graded,
              a.eval_mode,
              w.title,
              w.subject_id,
              s.name AS subject_name,
              cs.group_name,
              cs.period_id,
              cs.offering_id,
              e.id AS enrollment_id,
              e.status AS enrollment_status,
              ap.name AS period_name,
              ap.lifecycle_status AS period_status,
              so.status AS offering_status,
              ls.id AS session_id,
              ls.status AS session_status,
              ls.current_phase_index,
              ls.current_item_index,
              rec.remediation_plan_id,
              (rec.remediation_plan_id IS NOT NULL) AS is_remediation
            FROM workshop_assignments a
            JOIN class_sections cs ON cs.tenant_id = a.tenant_id AND cs.id = a.section_id
            JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
            JOIN subjects s ON s.tenant_id = w.tenant_id AND s.id = w.subject_id
            LEFT JOIN academic_tenant_settings ats ON ats.tenant_id=a.tenant_id
            LEFT JOIN subject_offerings so ON so.tenant_id=cs.tenant_id AND so.id=cs.offering_id
            LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
            LEFT JOIN enrollments e ON e.tenant_id=a.tenant_id AND e.student_id=$2 AND e.section_id=cs.id
              AND e.subject_id=cs.subject_id
              AND e.offering_id IS NOT DISTINCT FROM cs.offering_id
              AND e.scope_resolution=cs.scope_resolution
            LEFT JOIN workshop_assignment_recipients rec ON rec.tenant_id = a.tenant_id
                                                        AND rec.assignment_id = a.id
                                                        AND rec.student_id = $2
            LEFT JOIN LATERAL (
              SELECT ls.id,ls.status,ls.current_phase_index,ls.current_item_index
              FROM learning_sessions ls
              WHERE ls.tenant_id=a.tenant_id AND ls.assignment_id=a.id AND ls.student_id=$2
                AND EXISTS (SELECT 1 FROM workshop_versions wv WHERE wv.tenant_id=ls.tenant_id
                  AND wv.workshop_id=a.workshop_id AND wv.version_number=ls.workshop_version_number)
              ORDER BY ls.started_at DESC LIMIT 1
            ) ls ON true
            WHERE a.tenant_id = $1
              AND a.status = 'PUBLISHED'
              AND ((e.id IS NOT NULL AND e.status='ACTIVE') OR ls.id IS NOT NULL)
              AND (
                (COALESCE(ats.offering_mode,'LEGACY') IN ('LEGACY','PREPARING')
                  AND cs.scope_resolution='LEGACY_TEMPLATE' AND cs.offering_id IS NULL)
                OR (ats.offering_mode='ACTIVE' AND cs.scope_resolution='RESOLVED' AND so.id IS NOT NULL
                  AND so.subject_id=cs.subject_id AND so.period_id=cs.period_id
                  AND so.status IN ('ACTIVE','CLOSED','ARCHIVED')
                  AND ap.lifecycle_status IN ('ACTIVE','CLOSED','ARCHIVED')
                  AND (
                    (so.status='ACTIVE' AND ap.lifecycle_status='ACTIVE')
                    OR ((so.status IN ('CLOSED','ARCHIVED') OR ap.lifecycle_status IN ('CLOSED','ARCHIVED')) AND ls.id IS NOT NULL)
                  ))
                OR (ats.offering_mode='ACTIVE' AND cs.scope_resolution='LEGACY_TEMPLATE'
                  AND cs.offering_id IS NULL AND ls.id IS NOT NULL)
              )
              AND (NOT EXISTS(SELECT 1 FROM workshop_assignment_recipients r WHERE r.tenant_id=a.tenant_id AND r.assignment_id=a.id)
                OR rec.student_id IS NOT NULL)
              ${sectionFilter ? `AND cs.id = $${sectionParamIndex}` : ''}
              ${assignmentFilter ? `AND a.id = $${assignmentParamIndex}` : ''}
              ${cursorValue ? `AND (a.due_date, a.id) > ($${cursorDateParamIndex}::bigint, $${cursorIdParamIndex}::varchar)` : ''}
            ORDER BY a.due_date ASC, a.id
            ${pageLimit !== undefined ? `LIMIT $${limitParamIndex}` : ''};
          `;
          const dbRes = await client.query(query, queryParams);
          if (pageLimit === undefined) return dbRes.rows;
          const hasMore = dbRes.rows.length > pageLimit;
          const rows = dbRes.rows.slice(0, pageLimit);
          const last = rows[rows.length - 1];
          page = {
            limit: pageLimit,
            hasMore,
            nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ dueDate: String(last.due_date), id: String(last.assignment_id), tenantId, studentId, sectionId: sectionFilter || null, assignmentId: assignmentFilter || null })).toString('base64url') : null
          };
          return rows;
        } else {
          // Admin / Docente: listar todas las asignaciones publicadas
          const query = `
            SELECT 
              a.id AS assignment_id,
              a.workshop_id,
              a.section_id,
              a.published_version_number,
              a.due_date,
              a.is_graded,
              a.eval_mode,
              w.title,
              w.subject_id,
              s.name AS subject_name,
              cs.group_name
            FROM workshop_assignments a
            JOIN class_sections cs ON cs.tenant_id = a.tenant_id AND cs.id = a.section_id
            JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
            JOIN subjects s ON s.tenant_id = w.tenant_id AND s.id = w.subject_id
            WHERE a.tenant_id = $1 AND a.status = 'PUBLISHED'
            ORDER BY a.due_date ASC;
          `;
          const dbRes = await client.query(query, [tenantId]);
          return dbRes.rows;
        }
      });

      res.json({ success: true, assignments: result, ...(page ? { page } : {}) });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(studentRouter, {
  method: 'get',
  path: '/enrollments',
  fullPath: '/api/v1/student/enrollments',
  summary: 'Listar las matrículas y ediciones propias del estudiante autenticado',
  permission: 'workshop:read',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal;
      if (!principal?.tenantId || !principal.userId) {
        res.status(401).json({ error: 'Usuario o tenant no autenticado' });
        return;
      }
      if (principal.role !== 'estudiante') {
        res.status(403).json({ error: 'Esta consulta está disponible para el estudiante autenticado.' });
        return;
      }
      const enrollments = await withTenant(getDbPool(), principal.tenantId, async client => {
        const result = await client.query(`
          SELECT e.id AS enrollment_id,e.subject_id,s.name AS subject_name,s.code AS subject_code,
            e.section_id,cs.group_name,cs.period_id,e.offering_id,e.status AS enrollment_status,
            e.scope_resolution,ap.name AS period_name,ap.lifecycle_status AS period_status,
            ap.start_date,ap.end_date,so.status AS offering_status,
            (e.status='ACTIVE' AND ((e.offering_id IS NULL AND COALESCE(ats.offering_mode,'LEGACY')<>'ACTIVE')
              OR (e.offering_id IS NOT NULL AND so.status='ACTIVE' AND ap.lifecycle_status='ACTIVE'))) AS is_current
          FROM enrollments e
          JOIN subjects s ON s.tenant_id=e.tenant_id AND s.id=e.subject_id
          LEFT JOIN class_sections cs ON cs.tenant_id=e.tenant_id AND cs.id=e.section_id
            AND cs.subject_id=e.subject_id AND cs.offering_id IS NOT DISTINCT FROM e.offering_id
            AND cs.scope_resolution=e.scope_resolution
          LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
          LEFT JOIN subject_offerings so ON so.tenant_id=e.tenant_id AND so.id=e.offering_id
            AND so.subject_id=e.subject_id
          LEFT JOIN academic_tenant_settings ats ON ats.tenant_id=e.tenant_id
          WHERE e.tenant_id=$1 AND e.student_id=$2
          ORDER BY (e.status='ACTIVE') DESC,ap.start_date DESC NULLS LAST,e.enrolled_at DESC,e.id;
        `, [principal.tenantId, principal.userId]);
        return result.rows;
      });
      res.json({ success: true, enrollments });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(studentRouter, {
  method: 'get',
  path: '/assignments/:id',
  fullPath: '/api/v1/student/assignments/:id',
  summary: 'Obtener vista de estudiante de un taller asignado (sin soluciones)',
  permission: 'workshop:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const studentId = req.principal?.userId || '';
      const userRole = req.principal?.role || 'estudiante';
      const assignmentId = req.params.id;
      const pool = getDbPool();
      const offeringAccess = new AcademicOfferingAccessService(pool);

      const studentView = await withTenant(pool, tenantId, async (client) => {
        // 1. Verificar asignación y que esté PUBLISHED
        const asgRes = await client.query(
          `SELECT a.*, w.title, w.subject_id
           FROM workshop_assignments a
           JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
           WHERE a.tenant_id = $1 AND a.id = $2 AND a.status = 'PUBLISHED';`,
          [tenantId, assignmentId]
        );

        if (asgRes.rows.length === 0) {
          return { status: 404, error: 'Asignación no encontrada o no publicada' };
        }

        const assignment = asgRes.rows[0];

        // 2. Student access is derived from this assignment's section/offering;
        // historical reads are authorized separately by an existing session.
        if (userRole === 'estudiante') {
          await offeringAccess.assertStudentAssignmentAllowedInTransaction(client, {
            tenantId, studentId, assignmentId, action: 'READ'
          });
        }

        // Use any valid historical session to pin the immutable workshop version.
        // Only an active/paused session (or the question-help lifecycle) supplies
        // resumable progress to the view.
        const sessionRows = studentId ? await client.query(
          `SELECT *
           FROM learning_sessions WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3
             AND EXISTS (SELECT 1 FROM workshop_versions wv WHERE wv.tenant_id=learning_sessions.tenant_id
               AND wv.workshop_id=(SELECT workshop_id FROM workshop_assignments WHERE tenant_id=$1 AND id=$2)
               AND wv.version_number=learning_sessions.workshop_version_number)
           ORDER BY started_at DESC LIMIT 1;`,
          [tenantId,assignmentId,studentId]
        ) : {rows:[]};
        const historicalSession = sessionRows.rows[0];
        const activeSession = historicalSession && (['ACTIVE','PAUSED'].includes(historicalSession.status)
          || historicalSession.scoring_policy === 'QUESTION_HELP_V1') ? historicalSession : undefined;
        const versionNumber = Number(historicalSession?.workshop_version_number ?? assignment.published_version_number);
        // 3. Cargar versión inmutable del taller
        const verRes = await client.query(
          `SELECT * FROM workshop_versions 
           WHERE workshop_id = $1 AND version_number = $2 AND tenant_id=$3;`,
          [assignment.workshop_id, versionNumber,tenantId]
        );

        if (verRes.rows.length === 0) {
          return { status: 404, error: 'Versión publicada del taller no encontrada' };
        }

        const versionRow = verRes.rows[0];
        const config = typeof versionRow.config === 'string' ? JSON.parse(versionRow.config) : versionRow.config;

        // 4. Cargar sesión activa si existe
        const progress=activeSession?.scoring_policy==='QUESTION_HELP_V1'
          ? await PgItemResultRepository.publicState(client,tenantId,activeSession):undefined;
        const sessionInfo = activeSession ? {
          requestedGraph:activeSession.status==='ACTIVE'&&String(req.query.graphSession||'')===activeSession.id&&typeof req.query.graphItem==='string'?req.query.graphItem:undefined,
          struggling:progress?.currentItemResult?.diagnosis?.requirements?.some((r:any)=>r.status!=='MET')??Number(activeSession.attempts_count)>0,
          currentPhaseIndex: Number(activeSession.current_phase_index || 0),
          currentItemIndex: Number(activeSession.current_item_index || 0),
          hintsCount: activeSession.scoring_policy==='QUESTION_HELP_V1'?0:Number(activeSession.hints_count || 0)
        } : null;

        // 5. Transformar a vista anti-spoiler
        const view = toStudentView(
          {
            id: assignment.workshop_id,
            title: assignment.title,
            subjectId: assignment.subject_id,
            config
          },
          {
            id: assignment.id,
            publishedVersionNumber: versionNumber,
            dueDate: Number(assignment.due_date),
            isGraded: Boolean(assignment.is_graded),
            evalMode: assignment.eval_mode
          },
          sessionInfo
        );

        if(activeSession?.scoring_policy==='QUESTION_HELP_V1') {
          const helps=await client.query('SELECT item_id,content FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 ORDER BY cycle_index',
            [tenantId,activeSession.id]);
          for(const phase of view.phases) for(const item of phase.items) {
            item.unlockedHints=helps.rows.filter(row=>row.item_id===item.id).map(row=>row.content);
            item.totalHintsAvailable=3;
          }
          return {status:200,workshop:{...view,...progress}};
        }

        return { status: 200, workshop: view };
      });

      if (studentView.status !== 200) {
        res.status(studentView.status).json({
          error: studentView.error,
          code: ('code' in studentView ? studentView.code : undefined) || (studentView.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN')
        });
        return;
      }

      res.set('Cache-Control','private, no-store');
      res.json({ success: true, workshop: studentView.workshop });
    } catch (err) {
      next(err);
    }
  }
});
