import { Router } from 'express';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { PgProfileRepository } from '../infrastructure/pg/profile.repo.js';
import { PgRemediationRepository } from '../infrastructure/pg/remediation.repo.js';
import {
  LearningProfile,
  LearningPathwayEngine,
  type PathwayAssignmentInput,
  type PathwayWorkshopInput,
  type StudentCompetencyMastery
} from '@plataforma/domain';
import type { MasteryLevel } from '@plataforma/contracts';
import { LearningInsightAgent } from '@plataforma/agents';
import { z } from 'zod';

export const insightRouter = Router();

async function listPathwayAssignments(client: any, tenantId: string, studentId: string, sectionId: string) {
  const result = await client.query(`
    SELECT a.id, a.workshop_id, a.is_graded, a.weight,
      w.title AS workshop_title, w.config AS workshop_config, wv.config AS version_config,
      EXISTS(SELECT 1 FROM grades g WHERE g.tenant_id=a.tenant_id AND g.assignment_id=a.id
        AND g.student_id=$3 AND g.is_published=TRUE) AS is_completed,
      r.remediation_plan_id
    FROM workshop_assignments a
    JOIN workshops w ON w.id=a.workshop_id AND w.tenant_id=a.tenant_id
    LEFT JOIN workshop_versions wv ON wv.workshop_id=a.workshop_id
      AND wv.version_number=a.published_version_number AND wv.tenant_id=a.tenant_id
    LEFT JOIN workshop_assignment_recipients r ON r.tenant_id=a.tenant_id
      AND r.assignment_id=a.id AND r.student_id=$3
    WHERE a.tenant_id=$1 AND a.section_id=$2
  `, [tenantId, sectionId, studentId]);
  return result.rows;
}

function computeStudentPathway(
  profile: { toDto(): { competencies: Array<{ competencyId: string; currentLevel: number | null; status?: string }> } },
  assignmentsRows: any[],
  activePlanSummaries: Array<{ id: string; status: string; competencyIds: string[] }>
) {
  const assignments: PathwayAssignmentInput[] = assignmentsRows.map((row) => {
    const rawCfg = row.version_config || row.workshop_config || {};
    const cfg = typeof rawCfg === 'string' ? JSON.parse(rawCfg) : rawCfg;
    return {
      id: row.id, workshopId: row.workshop_id, type: row.is_graded ? 'Calificable' : 'Formativo',
      isCompleted: Boolean(row.is_completed), pathwayConfig: cfg.pathwayConfig,
      remediationPlanId: row.remediation_plan_id || null
    };
  });
  const workshops: PathwayWorkshopInput[] = assignmentsRows.map((row) => {
    const rawCfg = row.version_config || row.workshop_config || {};
    return { id: row.workshop_id, title: row.workshop_title, config: typeof rawCfg === 'string' ? JSON.parse(rawCfg) : rawCfg };
  });
  const competencies: StudentCompetencyMastery[] = profile.toDto().competencies.map((item) => ({
    competencyId: item.competencyId, level: (item.currentLevel as MasteryLevel) || 0, status: item.status as any
  }));
  return LearningPathwayEngine.computeStudentPath(assignments, workshops, competencies, activePlanSummaries);
}

// 1. GET /student/:id - Consultar analíticas de progreso formativo y ruta adaptativa del estudiante
defineRoute(insightRouter, {
  method: 'get',
  path: '/student/:id',
  fullPath: '/api/v1/insight/student/:id',
  summary: 'Consultar analíticas y progreso formativo del estudiante desde BD',
  permission: 'insight:read',
  schema: { query: z.object({ sectionId: z.string().trim().min(1).max(64).optional(), subjectId: z.string().trim().min(1).max(64).optional(), view: z.enum(['summary', 'full']).optional() }).strict() },
  handler: async (req, res, next) => {
    try {
      const studentId = req.params.id;
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const userRole = (req.principal?.role || '').toLowerCase();
      const currentUserId = req.principal?.userId;
      const isSuperAdmin = !!req.principal?.isSuperAdmin;
      const pool = getDbPool();

      // Control estricto de privacidad y acceso:
      // - Si es admin (no superadmin): prohibido pedir perfil individual => 403
      // - Si es estudiante: solo puede consultar su propio perfil => 404 anti-IDOR
      // - Si es docente: debe ser docente de una sección donde esté matriculado el estudiante => 404 anti-IDOR
      if (userRole === 'admin' && !isSuperAdmin) {
        res.status(403).json({
          error: 'Acceso denegado: administradores solo pueden consultar métricas agregadas de cohorte (k ≥ 5).'
        });
        return;
      }

      if (userRole === 'estudiante' && currentUserId && currentUserId !== studentId && !isSuperAdmin) {
        res.status(404).json({ error: 'Estudiante o sección no encontrados.' });
        return;
      }

      // 1. Verificar matrícula y sección del estudiante
      const requestedSectionId = typeof req.query.sectionId === 'string' ? req.query.sectionId : undefined;
      const requestedSubjectId = typeof req.query.subjectId === 'string' ? req.query.subjectId : undefined;
      const summaryOnly = req.query.view === 'summary';
      const enrollData = await withTenant(pool, tenantId, async (client) => {
        const enrollQuery = `
          SELECT e.id AS enrollment_id,e.section_id,e.subject_id,cs.teacher_id,cs.group_name,
            e.offering_id,cs.period_id,e.status AS enrollment_status,ap.lifecycle_status AS period_status,
            ap.name AS period_name,so.status AS offering_status
          FROM enrollments e
          JOIN class_sections cs ON cs.id = e.section_id AND cs.tenant_id = e.tenant_id
            AND cs.subject_id=e.subject_id AND cs.offering_id IS NOT DISTINCT FROM e.offering_id
            AND cs.scope_resolution=e.scope_resolution
          LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
          LEFT JOIN subject_offerings so ON so.tenant_id=e.tenant_id AND so.subject_id=e.subject_id AND so.id=e.offering_id
          WHERE e.tenant_id = $1 AND e.student_id = $2 AND e.section_id IS NOT NULL
            AND ($3::varchar IS NULL OR e.section_id=$3)
            AND ($6::varchar IS NULL OR e.subject_id=$6)
            AND ($4::varchar <> 'docente' OR cs.teacher_id=$5)
          ORDER BY (e.status='ACTIVE') DESC,(ap.lifecycle_status='ACTIVE') DESC,ap.start_date DESC NULLS LAST,e.enrolled_at DESC,e.id
        `;
        const enrollRes = await client.query(enrollQuery, [tenantId, studentId, requestedSectionId || null, userRole, currentUserId || null, requestedSubjectId || null]);
        let chosen:any=null;
        if(requestedSectionId) chosen=enrollRes.rows[0]||null;
        else if(userRole==='estudiante'){
          const current=enrollRes.rows.filter(row=>row.enrollment_status==='ACTIVE'&&
            (row.offering_id==null||(row.offering_status==='ACTIVE'&&row.period_status==='ACTIVE')));
          chosen=current.length===1?current[0]:current.length===0&&enrollRes.rows.length===1?enrollRes.rows[0]:null;
        }else chosen=enrollRes.rows[0]||null;
        if (chosen) {
          return {
            sectionId: chosen.section_id,
            subjectId: chosen.subject_id,
            offeringId: chosen.offering_id,
            sectionTeacherId: chosen.teacher_id,
            selectionRequired:false
          };
        }
        return {selectionRequired:userRole==='estudiante'&&!requestedSectionId&&enrollRes.rows.length>1,choices:enrollRes.rows.map(row=>({sectionId:row.section_id,subjectId:row.subject_id,periodName:row.period_name,groupName:row.group_name}))};
      });

      const sectionId = enrollData?.sectionId || '';
      const subjectId = enrollData?.subjectId || '';
      const offeringId = enrollData?.offeringId || null;
      const sectionTeacherId = enrollData?.sectionTeacherId || '';

      if(enrollData?.selectionRequired){
        res.status(409).json({error:'Selecciona la materia y el período que quieres consultar.',code:'ACADEMIC_CONTEXT_REQUIRED',choices:enrollData.choices});
        return;
      }
      if (!enrollData || !sectionId || (requestedSubjectId && requestedSubjectId !== subjectId)) {
        res.status(404).json({ error: 'Estudiante o sección no encontrados.' });
        return;
      }

      // Si es docente (no superadmin), debe ser titular de la sección donde está matriculado el estudiante
      if (userRole === 'docente' && !isSuperAdmin && sectionTeacherId && sectionTeacherId !== currentUserId) {
        res.status(404).json({ error: 'Estudiante o sección no encontrados.' });
        return;
      }

      // 2. Cargar perfil desde BD (PgProfileRepository gestiona su propio withTenant)
      const profileRepo = new PgProfileRepository(pool);
      let profile = sectionId
        ? await profileRepo.findByStudentAndSection(tenantId, studentId, sectionId, !summaryOnly)
        : null;

      if (!profile) {
        // Consultar competencias para inicializar perfil vacío si no existe
        const comps = await withTenant(pool, tenantId, async (client) => {
          const compRes = await client.query(
            `SELECT id, code, name FROM competencies WHERE tenant_id = $1 AND subject_id=$2
               AND (($3::varchar IS NULL AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE')
                 OR ($3::varchar IS NOT NULL AND offering_id=$3 AND scope_resolution='RESOLVED'))
             ORDER BY id LIMIT 5;`,
            [tenantId, subjectId, offeringId]
          );
          return compRes.rows.map((r) => ({
            id: r.id,
            code: r.code || 'COMP',
            name: r.name || 'Competencia'
          }));
        });

        profile = LearningProfile.create({
          id: `prof_${studentId}_${sectionId || 'default'}`,
          tenantId,
          studentId,
          subjectId: subjectId || 'general',
          sectionId: sectionId || 'general',
          competencies: comps
        });
      }

      // 3. Cargar métricas de sesiones reales y asignaciones de la sección
      const { totalSessions, averageHintsPerSession, lastActivityAt, totalAttempts, totalHints, assignmentsRows } = await withTenant(
        pool,
        tenantId,
        async (client) => {
          const sesRes = await client.query(
            `SELECT COUNT(*)::int as total_sessions,
                    COALESCE(AVG(hints_count), 0)::float as avg_hints,
                    MAX(last_activity_at) as last_activity,
                    COALESCE(SUM(total_attempts), 0)::bigint AS total_attempts,
                    COALESCE(SUM(total_hints), 0)::bigint AS total_hints
             FROM learning_sessions ls
             WHERE ls.tenant_id = $1 AND ls.student_id = $2
               AND EXISTS(SELECT 1 FROM workshop_assignments a WHERE a.tenant_id=ls.tenant_id
                 AND a.id=ls.assignment_id AND a.section_id=$3);`,
            [tenantId, studentId, sectionId]
          );

          const asgRows = sectionId && !summaryOnly
            ? await listPathwayAssignments(client, tenantId, studentId, sectionId)
            : [];

          return {
            totalSessions: sesRes.rows[0]?.total_sessions || 0,
            averageHintsPerSession: sesRes.rows[0]?.avg_hints || 0,
            lastActivityAt: sesRes.rows[0]?.last_activity,
            totalAttempts: Number(sesRes.rows[0]?.total_attempts) || 0,
            totalHints: Number(sesRes.rows[0]?.total_hints) || 0,
            assignmentsRows: asgRows
          };
        }
      );

      const defaultInactivity = req.query.inactivityDays !== undefined
        ? Number(req.query.inactivityDays)
        : lastActivityAt
        ? Math.max(0, Math.floor((Date.now() - Number(lastActivityAt)) / (24 * 3600 * 1000)))
        : 0;

      // 4. Ejecutar LearningInsightAgent con el perfil de BD y métricas reales
      const insight = LearningInsightAgent.analyzeStudent({
        tenantId,
        sectionId: profile.sectionId,
        studentId,
        profile: profile.toDto(),
        recentSessionsCount: totalSessions,
        averageHintsPerSession,
        inactivityDays: defaultInactivity
      });

      const remediationRepo = new PgRemediationRepository(pool);
      const remediationPlans = summaryOnly ? [] : (await remediationRepo.listByStudent(
        tenantId,
        studentId,
        subjectId || undefined,
        sectionId,
        true
      )).map((plan) => ({
        id: plan.id,
        subjectId: plan.subjectId,
        sourceSessionId: plan.sourceSessionId,
        sourceRevision: plan.sourceRevision,
        status: plan.status,
        gaps: plan.gaps,
        pendingItems: plan.pendingItems,
        tutorHistory: plan.tutorHistory,
        learningStates: [] as Array<{objectiveId:string;stage:string;comprehensionBps:number;independentChecks:number;transferPassed:boolean;readinessRevision:number}>
      }));
      if(remediationPlans.length){
        const planIds=remediationPlans.map(plan=>plan.id);
        const states=await withTenant(pool,tenantId,client=>client.query(`
          SELECT a.source_plan_id AS "planId",s.objective_id AS "objectiveId",s.stage,
            s.comprehension_bps AS "comprehensionBps",s.independent_checks AS "independentChecks",
            s.transfer_passed AS "transferPassed",s.readiness_revision AS "readinessRevision"
          FROM subject_tutor_assignments a
          JOIN subject_tutor_learning_states s ON s.tenant_id=a.tenant_id AND s.assignment_id=a.id
          WHERE a.tenant_id=$1 AND a.student_id=$2 AND a.source_plan_id=ANY($3::varchar[])
            AND a.source_revision=(SELECT MAX(a2.source_revision) FROM subject_tutor_assignments a2
              WHERE a2.tenant_id=a.tenant_id AND a2.student_id=a.student_id AND a2.source_plan_id=a.source_plan_id)
          ORDER BY a.source_plan_id,s.objective_id`,[tenantId,studentId,planIds]));
        const statesByPlan=new Map<string,any[]>();
        for(const state of states.rows){const list=statesByPlan.get(state.planId)||[];list.push({...state,
          comprehensionBps:Number(state.comprehensionBps||0),independentChecks:Number(state.independentChecks||0),readinessRevision:Number(state.readinessRevision||0)});statesByPlan.set(state.planId,list)}
        for(const plan of remediationPlans)plan.learningStates=statesByPlan.get(plan.id)||[];
      }
      const activePlanSummaries = remediationPlans.map((pl) => ({
        id: pl.id,
        status: pl.status,
        competencyIds: [...new Set(pl.gaps.flatMap((g) => g.competencyIds || []))]
      }));

      // 5. Calcular Ruta Adaptativa con LearningPathwayEngine si hay asignaciones en la sección
      let pathway: any[] = [];
      if (assignmentsRows.length > 0) {
        pathway = computeStudentPathway(profile, assignmentsRows, activePlanSummaries);
      }

      res.json({
        success: true,
        profile: {
          ...profile.toDto(),
          summary: {
            totalSessions: Number(totalSessions) || 0,
            totalAttempts,
            totalHints,
            averageHintsPerSession: Number(averageHintsPerSession) || 0,
            lastActivityAt: lastActivityAt == null ? null : Number(lastActivityAt)
          }
        },
        insight,
        ...(!summaryOnly ? { pathway } : {}),
        ...(!summaryOnly ? { remediationPlans } : {})
      });
    } catch (err) {
      next(err);
    }
  }
});

// 2. GET /pathway/:studentId - Ruta de aprendizaje adaptativa dedicada (LearningPathwayEngine)
defineRoute(insightRouter, {
  method: 'get',
  path: '/pathway/:studentId',
  fullPath: '/api/v1/insight/pathway/:studentId',
  summary: 'Consultar mapa y ruta adaptativa de aprendizaje del estudiante',
  permission: 'insight:read',
  schema: { query: z.object({ sectionId: z.string().trim().min(1).max(64).optional() }).strict() },
  handler: async (req, res, next) => {
    try {
      const studentId = req.params.studentId;
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const userRole = (req.principal?.role || '').toLowerCase();
      const currentUserId = req.principal?.userId;
      const isSuperAdmin = !!req.principal?.isSuperAdmin;
      const pool = getDbPool();

      if (userRole === 'admin' && !isSuperAdmin) {
        res.status(403).json({
          error: 'Acceso denegado: administradores solo pueden consultar métricas agregadas de cohorte (k ≥ 5).'
        });
        return;
      }

      if (userRole === 'estudiante' && currentUserId && currentUserId !== studentId && !isSuperAdmin) {
        res.status(404).json({ error: 'Estudiante no encontrado.' });
        return;
      }

      const requestedSectionId = typeof req.query.sectionId === 'string' ? req.query.sectionId : undefined;
      const enrollData = await withTenant(pool, tenantId, async (client) => {
        const enrollQuery = `
          SELECT e.id AS enrollment_id,e.section_id,e.subject_id,cs.teacher_id,e.offering_id,
            cs.period_id,e.status AS enrollment_status,ap.lifecycle_status AS period_status,
            ap.name AS period_name,so.status AS offering_status
          FROM enrollments e
          JOIN class_sections cs ON cs.id = e.section_id AND cs.tenant_id = e.tenant_id
            AND cs.subject_id=e.subject_id AND cs.offering_id IS NOT DISTINCT FROM e.offering_id
            AND cs.scope_resolution=e.scope_resolution
          LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
          LEFT JOIN subject_offerings so ON so.tenant_id=e.tenant_id AND so.subject_id=e.subject_id AND so.id=e.offering_id
          WHERE e.tenant_id = $1 AND e.student_id = $2 AND e.section_id IS NOT NULL
            AND ($3::varchar IS NULL OR e.section_id=$3)
            AND ($4::varchar <> 'docente' OR cs.teacher_id=$5)
          ORDER BY (e.status='ACTIVE') DESC,(ap.lifecycle_status='ACTIVE') DESC,ap.start_date DESC NULLS LAST,e.enrolled_at DESC,e.id
        `;
        const enrollRes = await client.query(enrollQuery, [tenantId, studentId, requestedSectionId || null, userRole, currentUserId || null]);
        let chosen:any=null;
        if(requestedSectionId) chosen=enrollRes.rows[0]||null;
        else if(userRole==='estudiante'){
          const current=enrollRes.rows.filter(row=>row.enrollment_status==='ACTIVE'&&
            (row.offering_id==null||(row.offering_status==='ACTIVE'&&row.period_status==='ACTIVE')));
          chosen=current.length===1?current[0]:current.length===0&&enrollRes.rows.length===1?enrollRes.rows[0]:null;
        }else chosen=enrollRes.rows[0]||null;
        if(!chosen)return {selectionRequired:userRole==='estudiante'&&!requestedSectionId&&enrollRes.rows.length>1,choices:enrollRes.rows.map(row=>({sectionId:row.section_id,subjectId:row.subject_id,periodName:row.period_name,groupName:row.group_name}))};

        return {
          sectionId: chosen.section_id,
          sectionTeacherId: chosen.teacher_id,
          selectionRequired:false
        };
      });

      if(enrollData?.selectionRequired){
        res.status(409).json({error:'Selecciona la materia y el período para consultar tu ruta.',code:'ACADEMIC_CONTEXT_REQUIRED',choices:enrollData.choices});
        return;
      }

      if (!enrollData?.sectionId) {
        res.status(404).json({ error: 'Ruta no encontrada para el estudiante.' });
        return;
      }

      if (userRole === 'docente' && !isSuperAdmin && enrollData.sectionTeacherId && enrollData.sectionTeacherId !== currentUserId) {
        res.status(404).json({ error: 'Ruta no encontrada para el estudiante.' });
        return;
      }

      const sectionId = enrollData.sectionId;
      const profileRepo = new PgProfileRepository(pool);
      const profile = await profileRepo.findByStudentAndSection(tenantId, studentId, sectionId);

      const { assignmentsRows, activePlanSummaries } = await withTenant(pool, tenantId, async (client) => {
        const assignmentsRows = await listPathwayAssignments(client, tenantId, studentId, sectionId);
        const plans = await client.query(`
          SELECT rp.id,rp.status,rp.gaps FROM remediation_plans rp
          WHERE rp.tenant_id=$1 AND rp.student_id=$2 AND rp.status='ACTIVE'
            AND EXISTS(
              SELECT 1 FROM learning_sessions ls
              JOIN workshop_assignments a ON a.tenant_id=ls.tenant_id AND a.id=ls.assignment_id
              WHERE ls.tenant_id=rp.tenant_id AND ls.id=rp.source_session_id
                AND ls.student_id=rp.student_id AND a.section_id=$3
            )
        `, [tenantId, studentId, sectionId]);
        const activePlanSummaries = plans.rows.map((row) => {
          const gaps = typeof row.gaps === 'string' ? JSON.parse(row.gaps) : row.gaps || [];
          return { id: row.id, status: row.status, competencyIds: [...new Set((Array.isArray(gaps) ? gaps : []).flatMap((gap: any) => gap.competencyIds || []))] };
        });
        return { assignmentsRows, activePlanSummaries };
      });

      const pathway = profile
        ? computeStudentPathway(profile, assignmentsRows, activePlanSummaries)
        : [];

      res.json({
        success: true,
        studentId,
        pathway
      });
    } catch (err) {
      next(err);
    }
  }
});

// 3. GET /cohort/section/:sectionId - Métricas agregadas de cohorte (respetando k ≥ 5 para privacidad diferencial)
defineRoute(insightRouter, {
  method: 'get',
  path: '/cohort/section/:sectionId',
  fullPath: '/api/v1/insight/cohort/section/:sectionId',
  summary: 'Consultar analíticas agregadas de cohorte protegidas por k-anonimato (k ≥ 5)',
  permission: 'insight:read',
  handler: async (req, res, next) => {
    try {
      const sectionId = req.params.sectionId;
      const tenantId = req.principal?.tenantId || (req as any).tenantId || '';
      if (!tenantId) {
        res.status(401).json({ error: 'Tenant no autenticado' });
        return;
      }
      const userRole = (req.principal?.role || '').toLowerCase();
      const currentUserId = req.principal?.userId;
      const isSuperAdmin = !!req.principal?.isSuperAdmin;

      // Alumnos no tienen acceso a analíticas de cohorte
      if (userRole === 'estudiante' && !isSuperAdmin) {
        res.status(403).json({ error: 'Acceso denegado: alumnos no tienen acceso a analíticas de cohorte.' });
        return;
      }

      const pool = getDbPool();

      // Docentes sólo pueden consultar sus propias secciones
      const sectionInfo = await withTenant(pool, tenantId, async (client) => {
        const sRes = await client.query(
          `SELECT id, teacher_id FROM class_sections WHERE tenant_id = $1 AND id = $2;`,
          [tenantId, sectionId]
        );
        return sRes.rows[0];
      });

      if (!sectionInfo) {
        res.status(404).json({ error: 'Sección no encontrada.' });
        return;
      }

      if (userRole === 'docente' && !isSuperAdmin && sectionInfo.teacher_id !== currentUserId) {
        res.status(404).json({ error: 'Sección no encontrada.' });
        return;
      }

      const enrolledCount = await withTenant(pool, tenantId, async (client) => {
        const countRes = await client.query(
          `SELECT COUNT(DISTINCT student_id)::int as enrolled_count
           FROM enrollments
           WHERE tenant_id = $1 AND section_id = $2;`,
          [tenantId, sectionId]
        );
        return countRes.rows[0]?.enrolled_count || 0;
      });

      // Regla k-anonimato: k >= 5 para reportes agregados
      if (enrolledCount < 5) {
        res.json({
          success: true,
          cohort: {
            isSuppressed: true,
            minKThreshold: 5,
            actualCount: enrolledCount,
            message: 'Reporte suprimido por umbral de privacidad diferencial (k < 5 alumnos matriculados).'
          }
        });
        return;
      }

      const cohortStats = await withTenant(pool, tenantId, async (client) => {
        const result = await client.query(
          `SELECT COUNT(*)::int AS profiles_evaluated,
                  ROUND(COALESCE(AVG(overall_mastery_percentage), 0))::int AS average_mastery
           FROM learning_profiles WHERE tenant_id = $1 AND section_id = $2;`,
          [tenantId, sectionId]
        );
        return result.rows[0] || {};
      });

      res.json({
        success: true,
        cohort: {
          isSuppressed: false,
          sectionId,
          enrolledCount,
          profilesEvaluated: Number(cohortStats.profiles_evaluated) || 0,
          averageMasteryPercentage: Number(cohortStats.average_mastery) || 0,
          kAnonymityPassed: true
        }
      });
    } catch (err) {
      next(err);
    }
  }
});
