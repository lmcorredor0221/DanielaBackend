import { Router } from 'express';
import { z } from 'zod';
import crypto from 'node:crypto';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { PgRemediationRepository } from '../infrastructure/pg/remediation.repo.js';
import {
  RemediationTutorService,
  deriveRemediationTutorConfig
} from '../application/remediation/context.js';
import { CreateRemediationPlanUseCase } from '../application/remediation/create-plan.js';
import { GenerateRemediationWorkshopUseCase } from '../application/remediation/generate-workshop.js';
import { TutorRuntimeError } from '../application/tutor-runtime.js';

export const remediationRouter = Router();

async function mayReadStudentPlans(principal: NonNullable<any>, studentId: string): Promise<boolean> {
  if (principal.isSuperAdmin || principal.role === 'admin') return true;
  if (principal.role === 'estudiante') return principal.userId === studentId;
  if (principal.role !== 'docente') return false;
  return withTenant(getDbPool(), principal.tenantId, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM enrollments e JOIN class_sections c
         ON c.tenant_id=e.tenant_id AND c.id=e.section_id
       WHERE e.tenant_id=$1 AND e.student_id=$2 AND c.teacher_id=$3 LIMIT 1`,
      [principal.tenantId, studentId, principal.userId]
    );
    return Boolean(result.rowCount);
  });
}

async function mayReadPlan(principal: NonNullable<any>, plan: { studentId: string; sourceSessionId: string }): Promise<boolean> {
  if (principal.isSuperAdmin || principal.role === 'admin') return true;
  if (principal.role === 'estudiante') return principal.userId === plan.studentId;
  if (principal.role !== 'docente') return false;
  return withTenant(getDbPool(), principal.tenantId, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM learning_sessions s
       JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
       JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
       WHERE s.tenant_id=$1 AND s.id=$2 AND s.student_id=$3 AND c.teacher_id=$4 LIMIT 1`,
      [principal.tenantId, plan.sourceSessionId, plan.studentId, principal.userId]
    );
    return Boolean(result.rowCount);
  });
}

async function mayManageSession(principal: NonNullable<any>, sessionId: string): Promise<boolean> {
  if (principal.isSuperAdmin || principal.role === 'admin') return true;
  return withTenant(getDbPool(), principal.tenantId, async (client) => {
    const result = await client.query(
      `SELECT s.student_id,c.teacher_id FROM learning_sessions s
       JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
       JOIN class_sections c ON c.tenant_id=a.tenant_id AND c.id=a.section_id
       WHERE s.tenant_id=$1 AND s.id=$2 LIMIT 1`,
      [principal.tenantId, sessionId]
    );
    const session = result.rows[0];
    if (!session) return false;
    return principal.role === 'estudiante'
      ? session.student_id === principal.userId
      : principal.role === 'docente' && session.teacher_id === principal.userId;
  });
}

function handleRemediationError(err: any, res: any, next: any) {
  if (err instanceof TutorRuntimeError || typeof err?.status === 'number') {
    const status = err.status || 400;
    res.status(status).json({
      error: err.message,
      code: err.code || 'REMEDIATION_ERROR'
    });
    return;
  }
  next(err);
}

defineRoute(remediationRouter, {
  method: 'get',
  path: '/plans',
  fullPath: '/api/v1/remediation/plans',
  summary: 'Listar planes de diagnóstico y refuerzo individual del estudiante (TT07)',
  permission: 'session:read',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      const targetStudentId =
        principal.role === 'estudiante'
          ? principal.userId
          : (req.query.studentId as string) || principal.userId;
      if (!(await mayReadStudentPlans(principal, targetStudentId))) {
        res.status(404).json({ error: 'Planes de refuerzo no encontrados.', code: 'NOT_FOUND' });
        return;
      }
      const subjectId = (req.query.subjectId as string) || undefined;
      const repo = new PgRemediationRepository(getDbPool());
      const plans = await repo.listByStudent(principal.tenantId, targetStudentId, subjectId);
      res.json({
        success: true,
        plans: plans.map((pl) => ({
          id: pl.id,
          subjectId: pl.subjectId,
          sourceSessionId: pl.sourceSessionId,
          sourceRevision: pl.sourceRevision,
          status: pl.status,
          gaps: pl.gaps,
          pendingItems: pl.pendingItems,
          remediationWorkshop: pl.policySnapshot?.remediationWorkshop ? {
            status: pl.policySnapshot.remediationWorkshop.status,
            draftId: pl.policySnapshot.remediationWorkshop.draftId || null,
            publishedWorkshopId: pl.policySnapshot.remediationWorkshop.publishedWorkshopId || null,
            publishedAssignmentId: pl.policySnapshot.remediationWorkshop.publishedAssignmentId || null,
            usedApprovedBankOnly: Boolean(pl.policySnapshot.remediationWorkshop.usedApprovedBankOnly)
          } : null
        }))
      });
    } catch (err) {
      handleRemediationError(err, res, next);
    }
  }
});

defineRoute(remediationRouter, {
  method: 'get',
  path: '/plans/:id',
  fullPath: '/api/v1/remediation/plans/:id',
  summary: 'Consultar plan de refuerzo con brechas confirmadas, pendientes y alcance acotado del tutor',
  permission: 'session:read',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      const repo = new PgRemediationRepository(getDbPool());
      const plan = await repo.findById(principal.tenantId, req.params.id);
      if (!plan) {
        res.status(404).json({ error: 'Plan de refuerzo no encontrado.', code: 'NOT_FOUND' });
        return;
      }
      if (!(await mayReadPlan(principal, plan))) {
        res.status(404).json({ error: 'Plan de refuerzo no encontrado.', code: 'NOT_FOUND' });
        return;
      }
      res.json({
        success: true,
        plan: {
          ...plan,
          tutorScope: deriveRemediationTutorConfig(plan)
        }
      });
    } catch (err) {
      handleRemediationError(err, res, next);
    }
  }
});

defineRoute(remediationRouter, {
  method: 'post',
  path: '/sessions/:sessionId/diagnose',
  fullPath: '/api/v1/remediation/sessions/:sessionId/diagnose',
  summary: 'Generar o reconciliar diagnóstico de brechas y plan de refuerzo desde una sesión',
  permission: 'session:read',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (!(await mayManageSession(principal, req.params.sessionId))) {
        res.status(404).json({ error: 'Sesión no encontrada.', code: 'NOT_FOUND' });
        return;
      }
      const useCase = new CreateRemediationPlanUseCase(getDbPool());
      const plan = await useCase.execute(principal.tenantId, req.params.sessionId, {
        targetAutonomyFactorBps: req.body?.targetAutonomyFactorBps
      });
      if (!plan) {
        res.status(404).json({ error: 'Sesión no encontrada.', code: 'NOT_FOUND' });
        return;
      }
      res.json({
        success: true,
        plan: {
          ...plan,
          tutorScope: deriveRemediationTutorConfig(plan)
        }
      });
    } catch (err) {
      handleRemediationError(err, res, next);
    }
  }
});

defineRoute(remediationRouter, {
  method: 'post',
  path: '/plans/:id/tutor/turn',
  fullPath: '/api/v1/remediation/plans/:id/tutor/turn',
  summary: 'Ejecutar turno con el tutor individual de refuerzo acotado a las brechas confirmadas',
  permission: 'session:turn',
  schema: {
    body: z
      .object({
        studentMessage: z.string().min(1).max(4000),
        requestId: z.string().trim().min(8).max(128).optional(),
        competencyId: z.string().max(64).optional(),
        learningObjectiveId: z.string().max(64).optional(),
        conceptId: z.string().max(64).optional(),
        sourceId: z.string().max(64).optional(),
        sourceItemId: z.string().max(64).optional()
      })
      .strict()
  },
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      const repo = new PgRemediationRepository(getDbPool());
      const plan = await repo.findById(principal.tenantId, req.params.id);
      if (!plan || !(await mayReadPlan(principal, plan)) || principal.role !== 'estudiante') {
        res.status(404).json({ error: 'Plan de refuerzo no encontrado.', code: 'NOT_FOUND' });
        return;
      }
      const service = new RemediationTutorService(getDbPool());
      const result = await service.executeTurn(principal, req.params.id, req.body, req.body.requestId || `rem_${crypto.randomUUID()}`);
      res.json(result);
    } catch (err) {
      handleRemediationError(err, res, next);
    }
  }
});

defineRoute(remediationRouter, {
  method: 'get',
  path: '/plans/:id/tutor/turns/:requestId',
  fullPath: '/api/v1/remediation/plans/:id/tutor/turns/:requestId',
  summary: 'Consultar el estado de un turno de refuerzo sin volver a llamar al proveedor',
  permission: 'session:read',
  schema: { params: z.object({ id: z.string().min(1).max(64), requestId: z.string().trim().min(8).max(128) }).strict() },
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      if (principal.role !== 'estudiante') { res.status(404).json({error:'Plan de refuerzo no encontrado.',code:'NOT_FOUND'}); return; }
      const result = await new RemediationTutorService(getDbPool()).turnStatus(principal, req.params.id, req.params.requestId);
      res.json({success:true,...result});
    } catch (err) { handleRemediationError(err,res,next); }
  }
});

defineRoute(remediationRouter, {
  method: 'post',
  path: '/plans/:id/workshop',
  fullPath: '/api/v1/remediation/plans/:id/workshop',
  summary: 'Preparar o generar selectivamente taller individual de refuerzo con blueprint congelado (TT08)',
  permission: 'workshop:create',
  handler: async (req, res, next) => {
    try {
      const principal = req.principal!;
      const useCase = new GenerateRemediationWorkshopUseCase(getDbPool());
      const result = await useCase.execute(principal, req.params.id, req.body || {});
      res.status(200).json({ success: true, ...result });
    } catch (err) {
      handleRemediationError(err, res, next);
    }
  }
});
