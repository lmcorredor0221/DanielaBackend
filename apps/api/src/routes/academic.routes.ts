import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AcademicPeriod,
  Subject,
  ClassSection,
  Enrollment,
  Competency,
  User,
  type SecurityPrincipal
} from '@plataforma/domain';
import {
  DEFAULT_MAX_ATTEMPTS_PER_ITEM,
  SectionGradingSchemeSchema,
  SectionGradingSchemeUpdateSchema,
  PeriodCreateSchema,
  SubjectCreateSchema,
  SectionCreateSchema,
  SectionAssignTeacherSchema,
  EnrollmentCreateSchema,
  EnrollmentAssignSectionSchema,
  CompetencyCreateSchema,
  UserCreateSchema,
  UserUpdateRoleSchema,
  CurriculumEntrySchema,
  FacultyCreateSchema,
  FacultyUpdateSchema,
  SubjectUpdateSchema,
  SectionUpdateSchema,
  SectionDeleteSchema,
  HistoricalSectionAccessSchema,
  HistoricalSectionAccessRevokeSchema,
  CurriculumCompetencyCreateSchema,
  CurriculumCompetencyUpdateSchema,
  CurriculumEntryUpdateSchema,
  CurriculumEntryDeleteSchema,
  CurriculumCatalogImportSchema,
  CurriculumScopeQuerySchema,
  SubjectOfferingCreateSchema,
  SubjectOfferingPatchSchema,
  SubjectOfferingListSchema,
  AccessInvitationIssueSchema,
  RosterImportPreviewRequestSchema,
  RosterImportApplyRequestSchema,
  RosterImportCancelRequestSchema,
  RosterImportRetryRequestSchema,
  RosterImportOperationResponseSchema,
  RolloverPreviewSchema,
  RolloverPreviewResponseSchema,
  RolloverCommandSchema,
  RolloverCommandResponseSchema,
  RolloverCancelSchema,
  type AuditEventDto
} from '@plataforma/contracts';
import {previewMastery} from '../application/evaluation/mastery-preview.js';
import {manageMastery,masteryQuery,masteryChange,masterySimulation} from '../application/evaluation/mastery-policy.js';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { withTenant } from '../db/tenant-context.js';
import { PgAcademicRepository, PgUserRepository, PgAuditRepository, PgUserAdministrationRepository } from '../infrastructure/pg/index.js';
import { sendProblem } from '../http/problem.js';
import { AssignmentWeightsService } from '../application/assignment-weights.js';
import { AcademicOfferingAccessService } from '../application/academic/subject-offering-access.service.js';
import { applyCurriculumRelations, listCurriculumCatalog } from '../application/curriculum-catalog.service.js';
import { PedagogicalPolicySchema, PedagogicalPolicyService } from '../application/pedagogical-policy.service.js';
import { UserAccessInvitationService } from '../application/user-access-invitation.service.js';
import { loadAuthAccessConfig } from '../config/auth-access-config.js';
import { config } from '../config.js';
import { registerPilotGrantAdministration } from './pilot-access.routes.js';
import { RosterImportService, RosterImportServiceError } from '../application/roster-import.service.js';
import { RosterImportRepositoryError, type RosterImportOperationResult } from '../infrastructure/pg/roster-import.repo.js';
import { PgSubjectOfferingRepository } from '../infrastructure/pg/subject-offering.repo.js';
import { AcademicRolloverService } from '../application/academic/rollover.service.js';

export const academicRouter = Router();
registerPilotGrantAdministration(academicRouter);

defineRoute(academicRouter, {
  method: 'get', path: '/dashboard-summary', fullPath: '/api/v1/academic/dashboard-summary',
  summary: 'Consultar conteos compactos para el inicio administrativo', permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const summary = await withTenant(getDbPool(), tenantId, async (client) => {
        const result = await client.query(`
          SELECT
            (SELECT COUNT(*) FROM faculties WHERE tenant_id=$1)::int AS faculties,
            (SELECT COUNT(*) FROM academic_periods WHERE tenant_id=$1)::int AS periods,
            (SELECT COUNT(*) FROM subjects WHERE tenant_id=$1)::int AS subjects,
            (SELECT COUNT(*) FROM class_sections WHERE tenant_id=$1)::int AS sections,
            (SELECT COUNT(*) FROM class_sections WHERE tenant_id=$1 AND teacher_id IS NULL)::int AS unassigned_sections,
            (SELECT COUNT(*) FROM users WHERE tenant_id=$1 AND role='estudiante')::int AS students,
            (SELECT COUNT(*) FROM enrollments WHERE tenant_id=$1)::int AS enrollments,
            (SELECT COUNT(*) FROM enrollments WHERE tenant_id=$1 AND section_id IS NULL)::int AS unassigned_enrollments,
            (SELECT name FROM academic_periods WHERE tenant_id=$1 AND current=TRUE ORDER BY start_date DESC,id LIMIT 1) AS current_period_name
        `, [tenantId]);
        const row = result.rows[0] || {};
        return {
          faculties: Number(row.faculties) || 0, subjects: Number(row.subjects) || 0,
          periods: Number(row.periods) || 0,
          sections: Number(row.sections) || 0, unassignedSections: Number(row.unassigned_sections) || 0,
          students: Number(row.students) || 0, enrollments: Number(row.enrollments) || 0,
          unassignedEnrollments: Number(row.unassigned_enrollments) || 0,
          currentPeriodName: row.current_period_name || null
        };
      });
      res.json({ success: true, summary });
    } catch (err) { next(err); }
  }
});

function noStoreSensitiveResponse(res: any): void {
  res.setHeader('Cache-Control', 'no-store, private, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function adminMutationOriginAllowed(req: any): boolean {
  const origin = String(req.get('origin') || '').trim();
  const allowed = config.ALLOWED_ORIGINS.split(',').map((value: string) => value.trim()).filter(Boolean);
  if (origin) return allowed.includes(origin);
  return Boolean(req.get('authorization'));
}

defineRoute(academicRouter,{method:'put',path:'/sections/:id/grading-scheme',fullPath:'/api/v1/academic/sections/:id/grading-scheme',
  permission:'workshop:create',summary:'Guardar cortes del período antes de asignar talleres',schema:SectionGradingSchemeUpdateSchema,
  handler:async(req,res,next)=>{try{res.json({success:true,...await new AssignmentWeightsService(getDbPool()).saveCuts(req.principal!,req.params.id,req.body)});}catch(error){next(error);}}
});

defineRoute(academicRouter,{method:'get',path:'/sections/:id/workshop-weights',fullPath:'/api/v1/academic/sections/:id/workshop-weights',
  permission:'workshop:create',summary:'Consultar pesos oficiales de talleres',handler:async(req,res,next)=>{
    try{res.json({success:true,...await new AssignmentWeightsService(getDbPool()).get(req.principal!,req.params.id)});}catch(error){next(error);}
  }});
defineRoute(academicRouter,{method:'put',path:'/sections/:id/workshop-weights',fullPath:'/api/v1/academic/sections/:id/workshop-weights',
  permission:'workshop:create',summary:'Guardar conjunto completo de pesos y política de asignatura',
  schema:{body:z.object({assignments:z.array(z.object({assignmentId:z.string().min(1).max(64),weight:z.number().finite().min(0).max(100)
    .refine(value=>Math.abs(value*10000-Math.round(value*10000))<0.000001,'Máximo cuatro decimales.'),isGraded:z.boolean()}).strict()).max(500),gradingScheme:SectionGradingSchemeSchema.nullable().optional(),expectedRevision:z.number().int().min(0).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await new AssignmentWeightsService(getDbPool()).save(req.principal!,req.params.id,req.body.assignments,req.body.gradingScheme,req.body.expectedRevision)});}catch(error){next(error);}}
});

async function assertCurriculumAccess(client:any, tenantId:string, subjectId:string, principal:SecurityPrincipal) {
  const accessible=await client.query(`SELECT s.id FROM subjects s WHERE s.tenant_id=$1 AND s.id=$2
    AND ($3='admin' OR EXISTS(SELECT 1 FROM class_sections c WHERE c.tenant_id=s.tenant_id AND c.subject_id=s.id AND c.teacher_id=$4))`,
    [tenantId,subjectId,principal.role,principal.userId]);
  if(!accessible.rowCount) throw Object.assign(new Error('No tienes acceso al catálogo de esta materia.'),{status:403,code:'FORBIDDEN'});
}

type CurriculumOfferingMode = 'LEGACY' | 'PREPARING' | 'ACTIVE';
type CurriculumScopeInput = { offeringId?: string; offeringMode?: CurriculumOfferingMode };

async function resolveCurriculumScope(principal:SecurityPrincipal, subjectId:string, input:CurriculumScopeInput, forWrite=false) {
  const access=offeringAccess();
  const capabilities=await access.capabilities(principal);
  const mode=(capabilities.offeringMode||'LEGACY') as CurriculumOfferingMode;
  if(input.offeringMode&&input.offeringMode!==mode) {
    throw Object.assign(new Error('El contexto académico cambió. Recarga el catálogo antes de continuar.'),{status:409,code:'ACADEMIC_CONTEXT_STALE'});
  }
  if(mode==='LEGACY') {
    if(input.offeringId) throw Object.assign(new Error('El catálogo LEGACY sólo admite la plantilla sin edición académica.'),{status:409,code:'ACADEMIC_CONTEXT_REQUIRED'});
    await withTenant(getDbPool(),principal.tenantId,client=>assertCurriculumAccess(client,principal.tenantId,subjectId,principal));
    return {offeringId:null as string|null,offeringMode:mode,scopeResolution:'LEGACY_TEMPLATE' as const};
  }
  if(!input.offeringId) throw Object.assign(new Error('Selecciona la edición de esta materia para consultar o editar el catálogo.'),{status:409,code:'ACADEMIC_CONTEXT_REQUIRED'});
  const context=forWrite
    ? await access.assertWriteAllowed(principal,{offeringId:input.offeringId,subjectId})
    : await access.resolve(principal,{offeringId:input.offeringId,subjectId});
  if(context.mode!==mode) throw Object.assign(new Error('El modo académico cambió. Recarga la página.'),{status:409,code:'ACADEMIC_CONTEXT_STALE'});
  const expectedStatus=mode==='PREPARING'?'PREPARING':'ACTIVE';
  if(context.offering?.status!==expectedStatus) throw Object.assign(new Error('La edición seleccionada no está habilitada para esta operación.'),{status:409,code:'OFFERING_NOT_ACTIVE'});
  return {offeringId:context.offering.id,offeringMode:mode,scopeResolution:'RESOLVED' as const};
}

function curriculumScopePredicate(alias:string, scope:{offeringId:string|null}, offeringParameter=3) {
  return scope.offeringId
    ? `${alias}.offering_id=$${offeringParameter} AND ${alias}.scope_resolution='RESOLVED'`
    : `${alias}.offering_id IS NULL AND ${alias}.scope_resolution='LEGACY_TEMPLATE'`;
}

function curriculumScopeParameters(tenantId:string, subjectId:string, scope:{offeringId:string|null}) {
  return scope.offeringId?[tenantId,subjectId,scope.offeringId]:[tenantId,subjectId];
}

defineRoute(academicRouter,{
  method:'get',path:'/subjects/:id/curriculum',fullPath:'/api/v1/academic/subjects/:id/curriculum',
  summary:'Consultar objetivos y conceptos autorizados de la materia',permission:'academic:read',
  schema:{params:z.object({id:z.string().trim().min(1).max(64)}),query:CurriculumScopeQuerySchema},
  handler:async(req,res,next)=>{
    try {
      const scope=await resolveCurriculumScope(req.principal!,req.params.id,req.query as CurriculumScopeInput);
      const result=await withTenant(getDbPool(),req.principal!.tenantId,client=>listCurriculumCatalog(client,{tenantId:req.principal!.tenantId,subjectId:req.params.id,scope}));
      res.json({success:true,...scope,...result});
    } catch(error) { next(error); }
  }
});

defineRoute(academicRouter,{
  method:'get',path:'/subjects/:id/pedagogical-policy',fullPath:'/api/v1/academic/subjects/:id/pedagogical-policy',
  summary:'Consultar políticas pedagógicas versionadas de la materia',permission:'academic:read',
  schema:{params:z.object({id:z.string().trim().min(1).max(64)}),query:CurriculumScopeQuerySchema},
  handler:async(req,res,next)=>{noStoreSensitiveResponse(res);try{
    const scope=await resolveCurriculumScope(req.principal!,req.params.id,req.query as CurriculumScopeInput);
    const result=await new PedagogicalPolicyService(getDbPool()).get(req.principal!.tenantId,{subjectId:req.params.id,offeringId:scope.offeringId,scopeResolution:scope.scopeResolution});
    res.json({success:true,...scope,...result});
  }catch(error){next(error)}}
});

defineRoute(academicRouter,{
  method:'post',path:'/mastery/read',fullPath:'/api/v1/academic/mastery/read',
  summary:'Consultar parámetros y revisiones de la matriz de dominio',permission:'academic:read',schema:{body:masteryQuery},
  handler:async(req,res,next)=>{noStoreSensitiveResponse(res);try{
    const p=req.principal!;
    const result=await withTenant(getDbPool(),p.tenantId,c=>manageMastery(c,p,req.body.scope),{isolationLevel:'REPEATABLE READ'});
    res.json({success:true,...result});
  }catch(error){next(error)}}
});
defineRoute(academicRouter,{
  method:'post',path:'/mastery/save',fullPath:'/api/v1/academic/mastery/save',
  summary:'Registrar borrador o publicar la matriz en el ámbito autorizado',permission:'academic:read',schema:{body:masteryChange},
  handler:async(req,res,next)=>{noStoreSensitiveResponse(res);try{
    const p=req.principal!;
    const result=await withTenant(getDbPool(),p.tenantId,c=>manageMastery(c,p,req.body.scope,req.body));
    res.status(201).json({success:true,...result});
  }catch(error){next(error)}}
});

defineRoute(academicRouter,{
  method:'post',path:'/mastery/preview',fullPath:'/api/v1/academic/mastery/preview',
  summary:'Simular una secuencia y estimar cobertura de dominio sin entregas',permission:'academic:read',schema:{body:masterySimulation},
  handler:async(req,res,next)=>{noStoreSensitiveResponse(res);try{
    res.json({success:true,...await previewMastery(getDbPool(),req.principal!,req.body)});
  }catch(error){next(error)}}
});

const PedagogicalPolicyWriteSchema={body:z.object({
  offeringId:z.string().trim().min(1).max(80).optional(),offeringMode:z.enum(['LEGACY','PREPARING','ACTIVE']).optional(),
  expectedRevision:z.number().int().min(0),policy:PedagogicalPolicySchema
}).strict()};
defineRoute(academicRouter,{
  method:'put',path:'/subjects/:id/pedagogical-policy',fullPath:'/api/v1/academic/subjects/:id/pedagogical-policy',
  summary:'Guardar un borrador versionado de política pedagógica',permission:'academic:offering:manage',schema:{
    params:z.object({id:z.string().trim().min(1).max(64)}),...PedagogicalPolicyWriteSchema
  },
  handler:async(req,res,next)=>{noStoreSensitiveResponse(res);try{
    if(req.principal?.isSuperAdmin||String(req.principal?.role).toLowerCase()!=='admin')throw Object.assign(new Error('Sólo administración institucional puede cambiar políticas pedagógicas.'),{status:403,code:'FORBIDDEN'});
    const tenantId=req.principal!.tenantId,scope=await resolveCurriculumScope(req.principal!,req.params.id,req.body,true);
    const result=await new PedagogicalPolicyService(getDbPool()).saveDraft({tenantId,actorId:req.principal!.userId,
      scope:{subjectId:req.params.id,offeringId:scope.offeringId,scopeResolution:scope.scopeResolution},expectedRevision:req.body.expectedRevision,policy:req.body.policy});
    await logAudit(getRepos().auditRepo,tenantId,req.principal,'GUARDAR_BORRADOR_POLITICA_PEDAGOGICA','pedagogical_policy',result.policy.id,(req as any).correlationId,
      {subjectId:req.params.id,offeringId:scope.offeringId,revision:result.policy.revision,catalogRevision:result.revision});
    res.status(201).json({success:true,...scope,...result});
  }catch(error){handleAcademicWriteError(error,res,next)}}
});

defineRoute(academicRouter,{
  method:'post',path:'/subjects/:id/pedagogical-policy/:policyId/publish',fullPath:'/api/v1/academic/subjects/:id/pedagogical-policy/:policyId/publish',
  summary:'Aprobar una política pedagógica y hacerla efectiva para publicaciones nuevas',permission:'academic:offering:manage',schema:{
    params:z.object({id:z.string().trim().min(1).max(64),policyId:z.string().trim().min(1).max(64)}),
    body:z.object({offeringId:z.string().trim().min(1).max(80).optional(),offeringMode:z.enum(['LEGACY','PREPARING','ACTIVE']).optional(),expectedRevision:z.number().int().min(0)}).strict()
  },
  handler:async(req,res,next)=>{noStoreSensitiveResponse(res);try{
    if(req.principal?.isSuperAdmin||String(req.principal?.role).toLowerCase()!=='admin')throw Object.assign(new Error('Sólo administración institucional puede aprobar políticas pedagógicas.'),{status:403,code:'FORBIDDEN'});
    const tenantId=req.principal!.tenantId,scope=await resolveCurriculumScope(req.principal!,req.params.id,req.body,true);
    const result=await new PedagogicalPolicyService(getDbPool()).publish({tenantId,actorId:req.principal!.userId,policyId:req.params.policyId,
      scope:{subjectId:req.params.id,offeringId:scope.offeringId,scopeResolution:scope.scopeResolution},expectedRevision:req.body.expectedRevision});
    await logAudit(getRepos().auditRepo,tenantId,req.principal,'APROBAR_POLITICA_PEDAGOGICA','pedagogical_policy',result.policy.id,(req as any).correlationId,
      {subjectId:req.params.id,offeringId:scope.offeringId,revision:result.policy.revision,catalogRevision:result.revision});
    res.json({success:true,...scope,...result});
  }catch(error){handleAcademicWriteError(error,res,next)}}
});

defineRoute(academicRouter,{
  method:'get',path:'/capacity-policy',fullPath:'/api/v1/academic/capacity-policy',
  summary:'Consultar el cupo predeterminado institucional para nuevas secciones',permission:'academic:read',
  handler:async(req,res,next)=>{try{
    const result=await withTenant(getDbPool(),req.principal!.tenantId,async client=>{
      const row=(await client.query('SELECT default_section_capacity,updated_at FROM academic_tenant_settings WHERE tenant_id=$1',[req.principal!.tenantId])).rows[0];
      return {defaultSectionCapacity:Number(row?.default_section_capacity??30),updatedAt:row?Number(row.updated_at):null};
    });res.json({success:true,...result});
  }catch(error){next(error)}}
});
defineRoute(academicRouter,{
  method:'put',path:'/capacity-policy',fullPath:'/api/v1/academic/capacity-policy',
  summary:'Actualizar el cupo predeterminado institucional para nuevas secciones',permission:'academic:section:manage',
  schema:{body:z.object({defaultSectionCapacity:z.number().int().min(1).max(1000)}).strict()},
  handler:async(req,res,next)=>{try{
    const tenantId=req.principal!.tenantId,now=Date.now();
    const result=await withTenant(getDbPool(),tenantId,async client=>(await client.query(`INSERT INTO academic_tenant_settings(tenant_id,default_section_capacity,updated_at)
      VALUES($1,$2,$3) ON CONFLICT(tenant_id) DO UPDATE SET default_section_capacity=EXCLUDED.default_section_capacity,updated_at=EXCLUDED.updated_at
      RETURNING default_section_capacity,updated_at`,[tenantId,req.body.defaultSectionCapacity,now])).rows[0]);
    await logAudit(getRepos().auditRepo,tenantId,req.principal,'ACTUALIZAR_CUPO_PREDETERMINADO','tenant',tenantId,(req as any).correlationId,
      {defaultSectionCapacity:Number(result.default_section_capacity)});
    res.json({success:true,defaultSectionCapacity:Number(result.default_section_capacity),updatedAt:Number(result.updated_at)});
  }catch(error){next(error)}}
});
defineRoute(academicRouter,{
  method:'get',path:'/response-policy-defaults',fullPath:'/api/v1/academic/response-policy-defaults',
  summary:'Consultar intentos predeterminados para nuevas versiones de talleres',permission:'academic:read',
  handler:async(req,res,next)=>{try{
    const result=await withTenant(getDbPool(),req.principal!.tenantId,async client=>{
      const row=(await client.query('SELECT default_max_attempts_per_item,updated_at FROM academic_tenant_settings WHERE tenant_id=$1',[req.principal!.tenantId])).rows[0];
      return {defaultMaxAttemptsPerItem:Number(row?.default_max_attempts_per_item??DEFAULT_MAX_ATTEMPTS_PER_ITEM),updatedAt:row?Number(row.updated_at):null};
    });res.json({success:true,...result});
  }catch(error){next(error)} }
});
defineRoute(academicRouter,{
  method:'put',path:'/response-policy-defaults',fullPath:'/api/v1/academic/response-policy-defaults',
  summary:'Actualizar el intento predeterminado institucional para nuevas versiones',permission:'academic:section:manage',
  schema:{body:z.object({defaultMaxAttemptsPerItem:z.number().int().min(2).max(20)}).strict()},
  handler:async(req,res,next)=>{try{
    if(req.principal!.role!=='admin'&&!req.principal!.isSuperAdmin)throw Object.assign(new Error('Sólo administración puede cambiar este predeterminado.'),{status:403,code:'FORBIDDEN'});
    const tenantId=req.principal!.tenantId,now=Date.now();
    const result=await withTenant(getDbPool(),tenantId,async client=>(await client.query(`INSERT INTO academic_tenant_settings(tenant_id,default_max_attempts_per_item,updated_at)
      VALUES($1,$2,$3) ON CONFLICT(tenant_id) DO UPDATE SET default_max_attempts_per_item=EXCLUDED.default_max_attempts_per_item,updated_at=EXCLUDED.updated_at
      RETURNING default_max_attempts_per_item,updated_at`,[tenantId,req.body.defaultMaxAttemptsPerItem,now])).rows[0]);
    await logAudit(getRepos().auditRepo,tenantId,req.principal,'ACTUALIZAR_INTENTOS_PREDETERMINADOS','tenant',tenantId,(req as any).correlationId,
      {defaultMaxAttemptsPerItem:Number(result.default_max_attempts_per_item)});
    res.json({success:true,defaultMaxAttemptsPerItem:Number(result.default_max_attempts_per_item),updatedAt:Number(result.updated_at)});
  }catch(error){next(error)} }
});
defineRoute(academicRouter,{
  method:'post',path:'/subjects/:id/curriculum/competencies',fullPath:'/api/v1/academic/subjects/:id/curriculum/competencies',
  summary:'Crear competencia para una materia asignada al docente',permission:'workshop:create',schema:CurriculumCompetencyCreateSchema,
  handler:async(req,res,next)=>{
    try {
      const tenantId=req.principal!.tenantId,subjectId=req.params.id;
      const scope=await resolveCurriculumScope(req.principal!,subjectId,req.body,true);
      const {academicRepo,auditRepo}=getRepos(),id=req.body.id||`comp_${randomUUID()}`;
      const competency=new Competency(id,tenantId,subjectId,req.body.name,req.body.description,scope.offeringId,scope.scopeResolution);
      await academicRepo.saveCompetency(competency);
      await logAudit(auditRepo,tenantId,req.principal,'CREAR_COMPETENCIA','competency',id,(req as any).correlationId,{subjectId,offeringId:scope.offeringId,offeringMode:scope.offeringMode,name:req.body.name});
      res.status(201).json({success:true,competency});
    } catch(error) { handleAcademicWriteError(error,res,next); }
  }
});
defineRoute(academicRouter,{
  method:'post',path:'/subjects/:id/curriculum/:kind',fullPath:'/api/v1/academic/subjects/:id/curriculum/:kind',
  summary:'Crear objetivo o concepto en materia del docente',permission:'workshop:create',schema:CurriculumEntrySchema,
  handler:async(req,res,next)=>{
    try {
      const scope=await resolveCurriculumScope(req.principal!,req.params.id,req.body,true);
      const result=await withTenant(getDbPool(),req.principal!.tenantId,async client=>{
        const tenantId=req.principal!.tenantId, subjectId=req.params.id;
        const {text,description=''}=req.body;
        if(req.params.kind==='concepts'&&text.length>255) throw Object.assign(new Error('El nombre del concepto admite hasta 255 caracteres.'),{status:422,code:'INVALID_CURRICULUM'});
        const id=req.body.id || `cur_${randomUUID()}`;
        if(req.params.kind==='concepts') await client.query('INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,tenantId,subjectId,text,description,scope.offeringId,scope.scopeResolution]);
        else if(req.params.kind==='objectives') await client.query('INSERT INTO learning_objectives(id,tenant_id,subject_id,text,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6)',[id,tenantId,subjectId,text,scope.offeringId,scope.scopeResolution]);
        else await client.query('INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6)',[id,tenantId,subjectId,text,scope.offeringId,scope.scopeResolution]);
        const revision=await applyCurriculumRelations(client,{tenantId,subjectId,scope,kind:req.params.kind as 'concepts'|'objectives'|'criteria',entryId:id,actorId:req.principal!.userId,relations:req.body});
        return {id,subjectId,text,description,offeringId:scope.offeringId,scopeResolution:scope.scopeResolution,revision,
          competencyIds:req.body.competencyIds||[],conceptIds:req.body.conceptIds||[],objectiveIds:req.body.objectiveIds||[],contextConceptIds:req.body.contextConceptIds||[]};
      });
      res.status(201).json({success:true,entry:result});
    } catch(error) { next(error); }
  }
});
defineRoute(academicRouter,{
  method:'put',path:'/subjects/:id/curriculum/competencies/:entryId',fullPath:'/api/v1/academic/subjects/:id/curriculum/competencies/:entryId',
  summary:'Editar una competencia conservando su identidad y asociaciones',permission:'workshop:create',schema:CurriculumCompetencyUpdateSchema,
  handler:async(req,res,next)=>{
    try {
      const tenantId=req.principal!.tenantId,subjectId=req.params.id;
      const scope=await resolveCurriculumScope(req.principal!,subjectId,req.body,true);
      const base=curriculumScopeParameters(tenantId,subjectId,scope),index=base.length+1;
      const competency=await withTenant(getDbPool(),tenantId,async client=>{
        const result=await client.query(`UPDATE competencies c SET name=$${index+1},description=$${index+2}
          WHERE c.tenant_id=$1 AND c.subject_id=$2 AND ${curriculumScopePredicate('c',scope)}
            AND c.id=$${index} AND c.retired_at IS NULL
          RETURNING c.id,c.tenant_id AS "tenantId",c.subject_id AS "subjectId",c.name,c.description,
            c.offering_id AS "offeringId",c.scope_resolution AS "scopeResolution"`,
          [...base,req.params.entryId,req.body.name,req.body.description??'']);
        if(!result.rowCount)throw Object.assign(new Error('La competencia activa no existe en esta materia y edición.'),{status:404,code:'NOT_FOUND'});
        return result.rows[0];
      });
      await logAudit(getRepos().auditRepo,tenantId,req.principal,'EDITAR_COMPETENCIA','competency',req.params.entryId,(req as any).correlationId,
        {subjectId,offeringId:scope.offeringId,offeringMode:scope.offeringMode,name:competency.name});
      res.json({success:true,competency});
    }catch(error){handleAcademicWriteError(error,res,next);}
  }
});

defineRoute(academicRouter,{
  method:'put',path:'/subjects/:id/curriculum/:kind/:entryId',fullPath:'/api/v1/academic/subjects/:id/curriculum/:kind/:entryId',
  summary:'Editar un elemento curricular y su competencia dentro de la misma materia y edición',permission:'workshop:create',schema:CurriculumEntryUpdateSchema,
  handler:async(req,res,next)=>{
    try {
      const tenantId=req.principal!.tenantId,subjectId=req.params.id,kind=req.params.kind;
      const scope=await resolveCurriculumScope(req.principal!,subjectId,req.body,true);
      const {text,description=''}=req.body;
      if(kind==='concepts'&&text.length>255)throw Object.assign(new Error('El nombre del concepto admite hasta 255 caracteres.'),{status:422,code:'INVALID_CURRICULUM'});
      const base=curriculumScopeParameters(tenantId,subjectId,scope),index=base.length+1;
      const entry=await withTenant(getDbPool(),tenantId,async client=>{
        const table={concepts:'concepts',objectives:'learning_objectives',criteria:'curriculum_criteria'}[kind];
        const result=await client.query(`UPDATE ${table} c SET ${kind==='concepts'?'name':'text'}=$${index+1}${kind==='concepts'?',description=$'+(index+2):''}
          WHERE c.tenant_id=$1 AND c.subject_id=$2 AND ${curriculumScopePredicate('c',scope)}
            AND c.id=$${index} AND c.retired_at IS NULL
          RETURNING c.id,c.subject_id AS "subjectId",${kind==='concepts'?'c.name AS text,c.description':'c.text'},
            c.offering_id AS "offeringId",c.scope_resolution AS "scopeResolution"`,
          [...base,req.params.entryId,text,...(kind==='concepts'?[description]:[])]);
        if(!result.rowCount)throw Object.assign(new Error('El elemento curricular activo no existe en esta materia y edición.'),{status:404,code:'NOT_FOUND'});
        const revision=await applyCurriculumRelations(client,{tenantId,subjectId,scope,kind:kind as 'concepts'|'objectives'|'criteria',entryId:req.params.entryId,actorId:req.principal!.userId,expectedRevision:req.body.expectedRevision,relations:req.body});
        return {...result.rows[0],revision,competencyIds:req.body.competencyIds,conceptIds:req.body.conceptIds,objectiveIds:req.body.objectiveIds,contextConceptIds:req.body.contextConceptIds};
      });
      await logAudit(getRepos().auditRepo,tenantId,req.principal,'EDITAR_ELEMENTO_CURRICULAR',kind,req.params.entryId,(req as any).correlationId,
        {subjectId,offeringId:scope.offeringId,offeringMode:scope.offeringMode,revision:entry.revision});
      res.json({success:true,entry});
    }catch(error){handleAcademicWriteError(error,res,next);}
  }
});

defineRoute(academicRouter,{
  method:'post',path:'/subjects/:id/curriculum/import/proposals',fullPath:'/api/v1/academic/subjects/:id/curriculum/import/proposals',
  summary:'Incorporar de forma atómica una propuesta curricular revisada por el docente',permission:'workshop:create',schema:CurriculumCatalogImportSchema,
  handler:async(req,res,next)=>{
    try {
      const tenantId=req.principal!.tenantId,subjectId=req.params.id;
      const scope=await resolveCurriculumScope(req.principal!,subjectId,req.body,true);
      const result=await withTenant(getDbPool(),tenantId,async client=>{
        let sourceFileId=req.body.sourceFileId||null;
        if(req.body.sources.length&&!sourceFileId)throw Object.assign(new Error('El documento fuente no está asociado a esta propuesta.'),{status:422,code:'CURRICULUM_SOURCE_FILE_REQUIRED'});
        if(sourceFileId){
          const file=await client.query(`SELECT id FROM files WHERE tenant_id=$1 AND id=$2
            AND (course_subject_id=$3 OR (course_subject_id IS NULL AND uploaded_by=$4))`,[tenantId,sourceFileId,subjectId,req.principal!.userId]);
          if(!file.rowCount)throw Object.assign(new Error('El documento fuente no pertenece a esta institución, usuario y materia.'),{status:404,code:'CURRICULUM_SOURCE_FILE_NOT_FOUND'});
        }
        const offer=scope.offeringId?"AND offering_id=$3 AND scope_resolution='RESOLVED'":"AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'";
        const baseParams=curriculumScopeParameters(tenantId,subjectId,scope);
        const known=await client.query(`SELECT id,name FROM competencies WHERE tenant_id=$1 AND subject_id=$2 ${offer} AND retired_at IS NULL`,baseParams);
        const knownConcepts=await client.query(`SELECT id,name AS label FROM concepts WHERE tenant_id=$1 AND subject_id=$2 ${offer} AND retired_at IS NULL`,baseParams);
        const knownObjectives=await client.query(`SELECT id,text AS label FROM learning_objectives WHERE tenant_id=$1 AND subject_id=$2 ${offer} AND retired_at IS NULL`,baseParams);
        const competencyByClientKey=new Map<string,string>(),conceptByClientKey=new Map<string,string>(),objectiveByClientKey=new Map<string,string>();
        const competencyById=new Set(known.rows.map((row:any)=>String(row.id))),conceptById=new Set(knownConcepts.rows.map((row:any)=>String(row.id))),objectiveById=new Set(knownObjectives.rows.map((row:any)=>String(row.id)));
        const assertUniqueKeys=(items:any[],label:string)=>{const keys=items.map(item=>item.clientKey);if(new Set(keys).size!==keys.length)throw Object.assign(new Error(`La propuesta contiene claves duplicadas en ${label}.`),{status:422,code:'INVALID_CURRICULUM'});};
        assertUniqueKeys(req.body.competencies,'competencias');assertUniqueKeys(req.body.concepts,'conceptos');assertUniqueKeys(req.body.objectives,'objetivos');assertUniqueKeys(req.body.criteria,'criterios');
        let reusedCompetencies=0;
        for(const item of req.body.competencies){
          const id=`comp_${randomUUID()}`;
          await client.query('INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,tenantId,subjectId,item.name,item.description||'',scope.offeringId,scope.scopeResolution]);
          competencyByClientKey.set(item.clientKey,id);
        }
        const resolveRefs=(refs:string[]|undefined,existing:Set<string>,created:Map<string,string>,label:string)=>{
          const resolved:string[]=[];
          for(const ref of refs||[]){
            let id='';
            if(ref.startsWith('existing:')){id=ref.slice('existing:'.length);if(!existing.has(id))throw Object.assign(new Error(`Una referencia de ${label} no pertenece a este catálogo y edición.`),{status:422,code:'INVALID_CURRICULUM'});}
            else if(ref.startsWith('new:')){id=created.get(ref.slice('new:'.length))||'';if(!id)throw Object.assign(new Error(`Una referencia nueva de ${label} no existe en esta propuesta.`),{status:422,code:'INVALID_CURRICULUM'});}
            else throw Object.assign(new Error(`Usa existing:<id> o new:<clave> para las relaciones de ${label}.`),{status:422,code:'INVALID_CURRICULUM'});
            if(!resolved.includes(id))resolved.push(id);
          }
          return resolved;
        };
        const concepts=[] as any[],objectives=[] as any[],criteria=[] as any[];
        for(const item of req.body.concepts){
          const id=`cur_${randomUUID()}`,competencyIds=resolveRefs(item.competencyRefs,competencyById,competencyByClientKey,'competencias');
          await client.query('INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,tenantId,subjectId,item.text,item.description||'',scope.offeringId,scope.scopeResolution]);
          conceptByClientKey.set(item.clientKey,id);
          await applyCurriculumRelations(client,{tenantId,subjectId,scope,kind:'concepts',entryId:id,actorId:req.principal!.userId,relations:{competencyIds}});
          concepts.push({id,clientKey:item.clientKey,subjectId,competencyIds,text:item.text,description:item.description||'',offeringId:scope.offeringId,scopeResolution:scope.scopeResolution});
        }
        for(const item of req.body.objectives){
          const id=`cur_${randomUUID()}`,competencyIds=resolveRefs(item.competencyRefs,competencyById,competencyByClientKey,'competencias'),conceptIds=resolveRefs(item.conceptRefs,conceptById,conceptByClientKey,'conceptos');
          await client.query('INSERT INTO learning_objectives(id,tenant_id,subject_id,text,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6)',[id,tenantId,subjectId,item.text,scope.offeringId,scope.scopeResolution]);
          objectiveByClientKey.set(item.clientKey,id);
          await applyCurriculumRelations(client,{tenantId,subjectId,scope,kind:'objectives',entryId:id,actorId:req.principal!.userId,relations:{competencyIds,conceptIds}});
          objectives.push({id,clientKey:item.clientKey,subjectId,competencyIds,conceptIds,text:item.text,offeringId:scope.offeringId,scopeResolution:scope.scopeResolution});
        }
        for(const item of req.body.criteria){
          const id=`cur_${randomUUID()}`,competencyIds=resolveRefs(item.competencyRefs,competencyById,competencyByClientKey,'competencias'),objectiveIds=resolveRefs(item.objectiveRefs,objectiveById,objectiveByClientKey,'objetivos'),conceptIds=resolveRefs(item.conceptRefs,conceptById,conceptByClientKey,'conceptos'),contextConceptIds=resolveRefs(item.contextConceptRefs,conceptById,conceptByClientKey,'conceptos de contexto');
          await client.query('INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text,offering_id,scope_resolution) VALUES($1,$2,$3,$4,$5,$6)',[id,tenantId,subjectId,item.text,scope.offeringId,scope.scopeResolution]);
          await applyCurriculumRelations(client,{tenantId,subjectId,scope,kind:'criteria',entryId:id,actorId:req.principal!.userId,relations:{competencyIds,objectiveIds,conceptIds,contextConceptIds}});
          criteria.push({id,clientKey:item.clientKey,subjectId,competencyIds,objectiveIds,conceptIds,contextConceptIds,text:item.text,offeringId:scope.offeringId,scopeResolution:scope.scopeResolution});
        }
        const sources=[] as any[];let createdSources=0;
        for(const item of req.body.sources){
          const existing=await client.query(`SELECT id FROM curriculum_catalog_sources WHERE tenant_id=$1 AND subject_id=$2
            AND offering_id IS NOT DISTINCT FROM $3 AND kind=$4
            AND lower(regexp_replace(btrim(citation),'[[:space:]]+',' ','g'))=lower(regexp_replace(btrim($5),'[[:space:]]+',' ','g'))
            AND retired_at IS NULL LIMIT 1`,[tenantId,subjectId,scope.offeringId,item.kind,item.citation]);
          let id=existing.rows[0]?.id;
          if(!id){
            id=`ccs_${randomUUID()}`;
            const inserted=await client.query(`INSERT INTO curriculum_catalog_sources(tenant_id,id,subject_id,offering_id,source_file_id,kind,citation,evidence,confidence,created_by,created_at)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
              [tenantId,id,subjectId,scope.offeringId,sourceFileId,item.kind,item.citation,item.evidence,item.confidence,req.principal!.userId,Date.now()]);
            if(inserted.rowCount){createdSources++;id=inserted.rows[0].id;}
            else id=(await client.query(`SELECT id FROM curriculum_catalog_sources WHERE tenant_id=$1 AND subject_id=$2
              AND offering_id IS NOT DISTINCT FROM $3 AND kind=$4
              AND lower(regexp_replace(btrim(citation),'[[:space:]]+',' ','g'))=lower(regexp_replace(btrim($5),'[[:space:]]+',' ','g'))
              AND retired_at IS NULL LIMIT 1`,[tenantId,subjectId,scope.offeringId,item.kind,item.citation])).rows[0]?.id;
          }
          if(id)sources.push({id,kind:item.kind,citation:item.citation,evidence:item.evidence,confidence:item.confidence,offeringId:scope.offeringId});
        }
        return {competencies:[...competencyByClientKey.entries()].map(([clientKey,id])=>({clientKey,id})),concepts,objectives,criteria,reusedCompetencies,
          sources,createdCounts:{competencies:competencyByClientKey.size,concepts:concepts.length,objectives:objectives.length,criteria:criteria.length,sources:createdSources}};
      });
      const {auditRepo}=getRepos();
      await logAudit(auditRepo,tenantId,req.principal,'IMPORTAR_CATALOGO_CURRICULAR','subject',subjectId,(req as any).correlationId,{...result.createdCounts,offeringId:scope.offeringId,offeringMode:scope.offeringMode});
      res.status(201).json({success:true,...result});
    } catch(error) { handleAcademicWriteError(error,res,next); }
  }
});

defineRoute(academicRouter,{
  method:'delete',path:'/subjects/:id/curriculum/:kind/:entryId',fullPath:'/api/v1/academic/subjects/:id/curriculum/:kind/:entryId',
  summary:'Retirar objetivo, concepto o criterio de logro de la materia',permission:'workshop:create',schema:CurriculumEntryDeleteSchema,
  handler:async(req,res,next)=>{
    try {
      const tenantId=req.principal!.tenantId,subjectId=req.params.id;
      const scope=await resolveCurriculumScope(req.principal!,subjectId,req.query as CurriculumScopeInput,true);
      const table={competencies:'competencies',concepts:'concepts',objectives:'learning_objectives',criteria:'curriculum_criteria'}[req.params.kind];
      const scopeSql=curriculumScopePredicate('x',scope),params=scope.offeringId?[tenantId,subjectId,scope.offeringId,req.params.entryId]:[tenantId,subjectId,req.params.entryId];
      const targetParam=scope.offeringId?4:3,now=Date.now();
      const retired=await withTenant(getDbPool(),tenantId,async client=>{
        if(req.params.kind==='competencies'){
          const result=await client.query(`UPDATE competencies x SET retired_at=COALESCE(x.retired_at,$${targetParam+1}) WHERE x.tenant_id=$1 AND x.subject_id=$2 AND ${scopeSql} AND x.id=$${targetParam} AND x.retired_at IS NULL RETURNING x.id`,[...params,now]);
          if(!result.rowCount)return result;
          for(const relationTable of ['competency_concepts','objective_competencies','criterion_competencies']) await client.query(`UPDATE ${relationTable} SET status='RETIRED' WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND competency_id=$4 AND status='ACTIVE'`,[tenantId,subjectId,scope.offeringId?`OFFER:${scope.offeringId}`:`NULL:${scope.scopeResolution}`,req.params.entryId]);
          return result;
        }
        const result=await client.query(`UPDATE ${table} x SET retired_at=COALESCE(x.retired_at,$${targetParam+1}) WHERE x.tenant_id=$1 AND x.subject_id=$2 AND ${scopeSql} AND x.id=$${targetParam} AND x.retired_at IS NULL RETURNING x.id`,[...params,now]);
        if(!result.rowCount)return result;
        const scopeKey=scope.offeringId?`OFFER:${scope.offeringId}`:`NULL:${scope.scopeResolution}`;
        const targets=req.params.kind==='concepts'
          ?[['competency_concepts','concept_id'],['objective_concepts','concept_id'],['criterion_concepts','concept_id']]
          :req.params.kind==='objectives'
            ?[['objective_concepts','objective_id'],['criterion_objectives','objective_id']]
            :[['criterion_competencies','criterion_id'],['criterion_objectives','criterion_id'],['criterion_concepts','criterion_id']];
        for(const [relationTable,sourceColumn] of targets) await client.query(`UPDATE ${relationTable} SET status='RETIRED' WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND ${sourceColumn}=$4 AND status='ACTIVE'`,[tenantId,subjectId,scopeKey,req.params.entryId]);
        return result;
      });
      if(!retired.rowCount){sendProblem(res,404,'NOT_FOUND','El elemento curricular activo no existe en esta materia y edición.');return;}
      await logAudit(getRepos().auditRepo,tenantId,req.principal,'RETIRAR_ELEMENTO_CURRICULAR',req.params.kind,req.params.entryId,(req as any).correlationId,{subjectId,offeringId:scope.offeringId,offeringMode:scope.offeringMode});
      res.json({success:true,id:req.params.entryId,retired:true,offeringId:scope.offeringId});
    } catch(error) { next(error); }
  }
});

function getRepos() {
  const pool = getDbPool();
  const auditRepo = new PgAuditRepository(pool);
  return {
    pool,
    academicRepo: new PgAcademicRepository(pool, auditRepo),
    userRepo: new PgUserRepository(pool),
    auditRepo,
    userAdministrationRepo: new PgUserAdministrationRepository(pool, auditRepo)
  };
}

function academicAuditEvent(
  tenantId: string,
  principal: SecurityPrincipal | undefined,
  action: string,
  entity: string,
  entityId: string,
  correlationId: string | undefined,
  metadata: Record<string, unknown> = {}
): AuditEventDto {
  return {
    id: `aud_${Date.now()}_${randomUUID()}`,
    tenantId,
    actorId: principal?.userId || 'system',
    actorRole: principal?.role || 'admin',
    action,
    entity,
    entityId,
    correlationId: correlationId || `cor_${randomUUID()}`,
    timestamp: Date.now(),
    metadata
  };
}

async function logAudit(
  auditRepo: PgAuditRepository,
  tenantId: string,
  principal: SecurityPrincipal | undefined,
  action: string,
  entity: string,
  entityId: string,
  correlationId?: string,
  metadata: Record<string, any> = {}
) {
  await auditRepo
    .append({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      tenantId,
      actorId: principal?.userId || 'system',
      actorRole: principal?.role || 'admin',
      action,
      entity,
      entityId,
      correlationId: correlationId || `cor_${Date.now()}`,
      timestamp: Date.now(),
      metadata
    })
    .catch((err) => {
      console.error('[academic] Error registrando auditoría:', err.message);
    });
}

const offeringAccess = () => new AcademicOfferingAccessService(getDbPool());

defineRoute(academicRouter, {
  method: 'post', path: '/rollovers/preview', fullPath: '/api/v1/academic/rollovers/preview',
  summary: 'Crear una vista previa versionada de herencia académica', permission: 'academic:rollover:manage',
  schema: { body: RolloverPreviewSchema, response: RolloverPreviewResponseSchema },
  handler: async (req, res, next) => {
    noStoreSensitiveResponse(res);
    try {
      if (req.principal?.isSuperAdmin || String(req.principal?.role).toLowerCase() !== 'admin') {
        throw Object.assign(new Error('Esta acción requiere una cuenta administradora de la institución.'), { status: 403, code: 'FORBIDDEN' });
      }
      const preview = await new AcademicRolloverService(getDbPool()).preview(req.principal!, req.body);
      res.status(201).json({ success: true, preview });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/rollovers/:id', fullPath: '/api/v1/academic/rollovers/:id',
  summary: 'Consultar y revalidar una vista previa de herencia académica', permission: 'academic:rollover:manage',
  schema: { params: z.object({ id: z.string().trim().min(1).max(64) }) },
  handler: async (req, res, next) => {
    noStoreSensitiveResponse(res);
    try {
      if (req.principal?.isSuperAdmin || String(req.principal?.role).toLowerCase() !== 'admin') {
        throw Object.assign(new Error('Esta acción requiere una cuenta administradora de la institución.'), { status: 403, code: 'FORBIDDEN' });
      }
      const preview = await new AcademicRolloverService(getDbPool()).get(req.principal!, req.params.id);
      res.json({ success: true, preview });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'post', path: '/rollovers/:id/execute', fullPath: '/api/v1/academic/rollovers/:id/execute',
  summary: 'Confirmar la copia de recursos a una edición académica', permission: 'academic:rollover:manage',
  schema: { params: z.object({id:z.string().trim().min(1).max(64)}), body:RolloverCommandSchema, response:RolloverCommandResponseSchema },
  handler: async (req,res,next) => {
    noStoreSensitiveResponse(res);
    try {
      if(req.principal?.isSuperAdmin||String(req.principal?.role).toLowerCase()!=='admin')
        throw Object.assign(new Error('Esta acción requiere una cuenta administradora de la institución.'),{status:403,code:'FORBIDDEN'});
      const operation=await new AcademicRolloverService(getDbPool()).execute(req.principal!,req.params.id,req.body);
      res.status(operation.status==='PREVIEWED'?201:202).json({success:true,operation});
    } catch(error) { handleAcademicWriteError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'post', path: '/rollovers/:id/retry', fullPath: '/api/v1/academic/rollovers/:id/retry',
  summary: 'Reanudar sólo los componentes fallidos de una herencia', permission: 'academic:rollover:manage',
  schema: { params: z.object({id:z.string().trim().min(1).max(64)}), body:RolloverCommandSchema, response:RolloverCommandResponseSchema },
  handler: async (req,res,next) => {
    noStoreSensitiveResponse(res);
    try {
      if(req.principal?.isSuperAdmin||String(req.principal?.role).toLowerCase()!=='admin')
        throw Object.assign(new Error('Esta acción requiere una cuenta administradora de la institución.'),{status:403,code:'FORBIDDEN'});
      const operation=await new AcademicRolloverService(getDbPool()).retry(req.principal!,req.params.id,req.body);
      res.status(202).json({success:true,operation});
    } catch(error) { handleAcademicWriteError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'post', path: '/rollovers/:id/cancel', fullPath: '/api/v1/academic/rollovers/:id/cancel',
  summary: 'Detener los componentes pendientes de una herencia', permission: 'academic:rollover:manage',
  schema: { params: z.object({id:z.string().trim().min(1).max(64)}), body:RolloverCancelSchema, response:RolloverCommandResponseSchema },
  handler: async (req,res,next) => {
    noStoreSensitiveResponse(res);
    try {
      if(req.principal?.isSuperAdmin||String(req.principal?.role).toLowerCase()!=='admin')
        throw Object.assign(new Error('Esta acción requiere una cuenta administradora de la institución.'),{status:403,code:'FORBIDDEN'});
      const operation=await new AcademicRolloverService(getDbPool()).cancel(req.principal!,req.params.id,req.body);
      res.status(operation.status==='RUNNING'?202:200).json({success:true,operation});
    } catch(error) { handleAcademicWriteError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/offering-capabilities', fullPath: '/api/v1/academic/offering-capabilities',
  summary: 'Consultar el gate institucional de ediciones académicas', permission: 'academic:read',
  handler: async (req, res, next) => {
    try { res.json({ success: true, ...(await offeringAccess().capabilities(req.principal!)) }); }
    catch (error) { next(error); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/subject-offerings', fullPath: '/api/v1/academic/subject-offerings',
  summary: 'Listar ediciones académicas visibles en el tenant', permission: 'academic:read', schema: SubjectOfferingListSchema,
  handler: async (req, res, next) => {
    try { res.json({ success: true, offerings: await offeringAccess().list(req.principal!, req.query as any) }); }
    catch (error) { next(error); }
  }
});

defineRoute(academicRouter, {
  method: 'post', path: '/subject-offerings', fullPath: '/api/v1/academic/subject-offerings',
  summary: 'Preparar una edición académica sin activar el gate', permission: 'academic:offering:manage', schema: SubjectOfferingCreateSchema,
  handler: async (req, res, next) => {
    try {
      const offering = await offeringAccess().create(req.principal!, req.body);
      await logAudit(getRepos().auditRepo, req.principal!.tenantId, req.principal, 'CREAR_EDICION_ACADEMICA', 'subject_offering', offering.id, (req as any).correlationId,
        { subjectId: offering.subjectId, periodId: offering.periodId, status: offering.status, revision: offering.revision });
      res.status(201).json({ success: true, offering });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'patch', path: '/subject-offerings/:id', fullPath: '/api/v1/academic/subject-offerings/:id',
  summary: 'Cambiar estado preparatorio con control de revisión', permission: 'academic:offering:manage', schema: SubjectOfferingPatchSchema,
  handler: async (req, res, next) => {
    try {
      const before = await offeringAccess().resolve(req.principal!, { offeringId: req.params.id });
      const offering = await offeringAccess().updateStatus(req.principal!, req.params.id, req.body);
      await logAudit(getRepos().auditRepo, req.principal!.tenantId, req.principal, 'ACTUALIZAR_EDICION_ACADEMICA', 'subject_offering', offering.id, (req as any).correlationId,
        { beforeStatus: before.offering?.status, status: offering.status, previousRevision: req.body.expectedRevision, revision: offering.revision });
      res.json({ success: true, offering });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

function handleAcademicWriteError(error: any, res: any, next: any) {
  if (typeof error?.status === 'number' && typeof error?.code === 'string') {
    sendProblem(res, error.status, error.code, error.message);
    return;
  }
  if (error?.code === '23505') {
    sendProblem(res, 409, 'ACADEMIC_DUPLICATE', 'Ya existe un registro académico con ese código, identificador o grupo.');
    return;
  }
  if (error?.code === '23503' || error?.code === '23001') {
    sendProblem(res, 409, 'ACADEMIC_RELATION_CONFLICT', 'No se puede eliminar o modificar el registro porque tiene relaciones académicas activas.');
    return;
  }
  next(error);
}

/* ========================================================================= */
/* 0. Facultades                                                             */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get', path: '/faculties', fullPath: '/api/v1/academic/faculties',
  summary: 'Listar facultades de la institución', permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const faculties = await getRepos().academicRepo.listFaculties(req.principal!.tenantId);
      res.json({ success: true, faculties });
    } catch (error) { next(error); }
  }
});

defineRoute(academicRouter, {
  method: 'post', path: '/faculties', fullPath: '/api/v1/academic/faculties',
  summary: 'Crear facultad institucional', permission: 'academic:faculty:manage', schema: FacultyCreateSchema,
  handler: async (req, res, next) => {
    try {
      const faculty = await getRepos().academicRepo.createFaculty({
        id: req.body.id || `fac_${randomUUID()}`,
        tenantId: req.principal!.tenantId,
        code: req.body.code.trim().toUpperCase(),
        name: req.body.name.trim()
      });
      await logAudit(getRepos().auditRepo, req.principal!.tenantId, req.principal, 'CREAR_FACULTAD', 'faculty', faculty.id, (req as any).correlationId, { code: faculty.code });
      res.status(201).json({ success: true, faculty });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'put', path: '/faculties/:id', fullPath: '/api/v1/academic/faculties/:id',
  summary: 'Actualizar facultad institucional', permission: 'academic:faculty:manage', schema: FacultyUpdateSchema,
  handler: async (req, res, next) => {
    try {
      const { academicRepo, auditRepo } = getRepos();
      const faculty = await academicRepo.updateFaculty(req.principal!.tenantId, req.params.id, req.body.code.trim().toUpperCase(), req.body.name.trim());
      if (!faculty) { sendProblem(res, 404, 'NOT_FOUND', 'Facultad no encontrada.'); return; }
      await logAudit(auditRepo, req.principal!.tenantId, req.principal, 'ACTUALIZAR_FACULTAD', 'faculty', faculty.id, (req as any).correlationId, { code: faculty.code });
      res.json({ success: true, faculty });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'delete', path: '/faculties/:id', fullPath: '/api/v1/academic/faculties/:id',
  summary: 'Eliminar facultad sin materias asociadas', permission: 'academic:faculty:manage',
  handler: async (req, res, next) => {
    try {
      const { academicRepo, auditRepo } = getRepos();
      const faculty = await academicRepo.findFacultyById(req.principal!.tenantId, req.params.id);
      if (!faculty) { sendProblem(res, 404, 'NOT_FOUND', 'Facultad no encontrada.'); return; }
      const deleted = await academicRepo.deleteFaculty(req.principal!.tenantId, req.params.id);
      if (!deleted) { sendProblem(res, 404, 'NOT_FOUND', 'Facultad no encontrada.'); return; }
      await logAudit(auditRepo, req.principal!.tenantId, req.principal, 'ELIMINAR_FACULTAD', 'faculty', req.params.id, (req as any).correlationId);
      res.json({ success: true, message: 'Facultad eliminada.' });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

/* ========================================================================= */
/* 1. Periodos Académicos                                                    */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get',
  path: '/periods',
  fullPath: '/api/v1/academic/periods',
  summary: 'Listar periodos académicos de la institución',
  permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const periods = await academicRepo.listPeriods(tenantId);
      res.json({ success: true, periods });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/periods',
  fullPath: '/api/v1/academic/periods',
  summary: 'Crear periodo académico',
  permission: 'academic:period:manage',
  schema: PeriodCreateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo, auditRepo } = getRepos();
      const { id, name, current = false, startDate = Date.now(), endDate = Date.now() + 180 * 86400000 } = req.body;

      const periodId = id || `per_${name.replace(/\s+/g, '_')}`;
      const period = new AcademicPeriod(periodId, tenantId, name, current, startDate, endDate);
      await academicRepo.savePeriod(period);

      await logAudit(auditRepo, tenantId, req.principal, 'CREAR_PERIODO', 'academic_period', period.id, (req as any).correlationId, { name });

      res.status(201).json({ success: true, period });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'put',
  path: '/periods/:id/current',
  fullPath: '/api/v1/academic/periods/:id/current',
  summary: 'Establecer periodo académico como vigente',
  permission: 'academic:period:manage',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { pool, academicRepo, auditRepo } = getRepos();
      const periodId = req.params.id;

      const period = await academicRepo.findPeriodById(tenantId, periodId);
      if (!period) {
        sendProblem(res, 404, 'NOT_FOUND', 'Periodo académico no encontrado.');
        return;
      }

      await withTenant(pool, tenantId, async (client) => {
        await client.query('SELECT id FROM academic_periods WHERE tenant_id = $1 FOR UPDATE;', [tenantId]);
        await client.query('UPDATE academic_periods SET current = FALSE WHERE tenant_id = $1;', [tenantId]);
        await client.query('UPDATE academic_periods SET current = TRUE WHERE tenant_id = $1 AND id = $2;', [tenantId, periodId]);
      });

      await logAudit(auditRepo, tenantId, req.principal, 'CAMBIAR_PERIODO_VIGENTE', 'academic_period', periodId, (req as any).correlationId);

      res.json({ success: true, message: 'Periodo marcado como vigente.' });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'patch',
  path: '/periods/:id/lifecycle',
  fullPath: '/api/v1/academic/periods/:id/lifecycle',
  summary: 'Cerrar, reabrir o archivar un período académico con control de revisión',
  permission: 'academic:period:manage',
  schema: {
    params: z.object({id:z.string().trim().min(1).max(64)}),
    body: z.object({status:z.enum(['CLOSED','ACTIVE','ARCHIVED']),expectedRevision:z.number().int().min(1),reason:z.string().trim().min(10).max(500)}).strict()
  },
  handler: async (req,res,next) => {
    try {
      if(String(req.principal?.role||'').toLowerCase()!=='admin'||req.principal?.isSuperAdmin)
        return sendProblem(res,403,'FORBIDDEN','Solo un administrador institucional puede cambiar el estado del período.');
      const period=await offeringAccess().changePeriodLifecycle(req.principal!,req.params.id,req.body);
      const event=req.body.status==='CLOSED'?'CERRAR_PERIODO_ACADEMICO':req.body.status==='ARCHIVED'?'ARCHIVAR_PERIODO_ACADEMICO':'REABRIR_PERIODO_ACADEMICO';
      await logAudit(getRepos().auditRepo,req.principal!.tenantId,req.principal,event,'academic_period',period.id,(req as any).correlationId,
        {status:period.lifecycleStatus,revision:period.lifecycleRevision,reason:req.body.reason});
      res.json({success:true,period});
    } catch(error) { handleAcademicWriteError(error,res,next); }
  }
});

/* ========================================================================= */
/* 2. Materias (Subjects)                                                    */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get',
  path: '/subjects',
  fullPath: '/api/v1/academic/subjects',
  summary: 'Listar materias de la institución',
  permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const subjects = await academicRepo.listSubjects(tenantId);
      res.json({ success: true, subjects });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/subjects',
  fullPath: '/api/v1/academic/subjects',
  summary: 'Crear nueva materia',
  permission: 'academic:subject:manage',
  schema: SubjectCreateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo, auditRepo } = getRepos();
      const { id, code, name, facultyId, credits = 3, gradeLevel = null,defaultSectionCapacity=null } = req.body;

      const subjectId = id || `sub_${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      const targetFacultyId = facultyId || `fac_${tenantId}_gen`;
      const subject = new Subject(subjectId, tenantId, targetFacultyId, code, name, credits, gradeLevel,defaultSectionCapacity);
      await academicRepo.saveSubject(subject);

      await logAudit(auditRepo, tenantId, req.principal, 'CREAR_MATERIA', 'subject', subject.id, (req as any).correlationId, { code, name });

      res.status(201).json({ success: true, subject });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'put',
  path: '/subjects/:id',
  fullPath: '/api/v1/academic/subjects/:id',
  summary: 'Actualizar materia conservando su identificador',
  permission: 'academic:subject:manage',
  schema: SubjectUpdateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo, auditRepo } = getRepos();
      const subject = new Subject(req.params.id, tenantId, req.body.facultyId, req.body.code, req.body.name, req.body.credits, req.body.gradeLevel ?? null,req.body.defaultSectionCapacity??null);
      const updated = await academicRepo.updateSubject(subject, {preserveGradeLevel:req.body.gradeLevel === undefined,preserveDefaultSectionCapacity:req.body.defaultSectionCapacity===undefined});
      if (!updated) { sendProblem(res, 404, 'NOT_FOUND', 'Materia no encontrada.'); return; }
      await logAudit(auditRepo, tenantId, req.principal, 'ACTUALIZAR_MATERIA', 'subject', subject.id, (req as any).correlationId, { code: subject.code });
      res.json({ success: true, subject: await academicRepo.findSubjectById(tenantId, subject.id) });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'get',
  path: '/subjects/:id',
  fullPath: '/api/v1/academic/subjects/:id',
  summary: 'Consultar materia por identificador',
  permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const subject = await academicRepo.findSubjectById(tenantId, req.params.id);
      if (!subject) {
        sendProblem(res, 404, 'NOT_FOUND', 'Materia no encontrada.');
        return;
      }
      res.json({ success: true, subject });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'delete',
  path: '/subjects/:id',
  fullPath: '/api/v1/academic/subjects/:id',
  summary: 'Eliminar materia por identificador',
  permission: 'academic:subject:manage',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo, auditRepo } = getRepos();
      const subject = await academicRepo.findSubjectById(tenantId, req.params.id);
      if (!subject) {
        sendProblem(res, 404, 'NOT_FOUND', 'Materia no encontrada.');
        return;
      }
      const retired = await academicRepo.withWriteTransaction(tenantId, async tx => {
        const result = await tx.deleteSubject(req.params.id);
        if (result) await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'RETIRAR_MATERIA', 'subject', req.params.id,
          (req as any).correlationId, { retirement: 'LOGICAL' }));
        return result;
      });
      if (!retired) { sendProblem(res, 404, 'NOT_FOUND', 'Materia no encontrada.'); return; }
      res.json({ success: true, message: 'Materia retirada; sus registros académicos se conservaron.' });
    } catch (err) {
      next(err);
    }
  }
});

/* ========================================================================= */
/* 3. Secciones (Class Sections)                                             */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get',
  path: '/sections',
  fullPath: '/api/v1/academic/sections',
  summary: 'Listar secciones por materia o institucionales',
  permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { pool, academicRepo } = getRepos();
      const subjectId = req.query.subjectId as string | undefined;

      if (subjectId) {
        const sections = await academicRepo.listSectionsBySubject(tenantId, subjectId);
        res.json({ success: true, sections });
        return;
      }

      const all = await withTenant(pool, tenantId, async (client) => {
        const queryRes = await client.query(`SELECT c.* FROM class_sections c JOIN subjects s ON s.tenant_id=c.tenant_id AND s.id=c.subject_id
          WHERE c.tenant_id=$1 AND c.retired_at IS NULL AND s.retired_at IS NULL ORDER BY c.group_name ASC;`, [tenantId]);
        return queryRes.rows;
      });
      res.json({ success: true, sections: all });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/sections',
  fullPath: '/api/v1/academic/sections',
  summary: 'Crear nueva sección académica',
  permission: 'academic:section:manage',
  schema: SectionCreateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const { id, subjectId, groupName, teacherId = null, schedule = {}, offeringId = null, expectedOfferingRevision } = req.body;
      const capacity = req.body.capacity === undefined ? await academicRepo.defaultSectionCapacity(tenantId,subjectId) : req.body.capacity;
      let periodId = req.body.periodId as string | undefined;
      if (!periodId) periodId = (await academicRepo.listPeriods(tenantId)).find((period) => period.current)?.id;
      if (!periodId) { sendProblem(res, 422, 'ACADEMIC_REFERENCE_INVALID', 'No hay un período vigente para crear la sección.'); return; }

      const sectionId = id || `sec_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const section = new ClassSection(sectionId, tenantId, subjectId, groupName, periodId, schedule, teacherId, capacity, 0,
        offeringId, offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE');
      await academicRepo.withWriteTransaction(tenantId, async tx => {
        await tx.saveSection(section, { expectedOfferingRevision });
        await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'CREAR_SECCION', 'class_section', section.id, (req as any).correlationId, { subjectId, groupName, offeringId }));
      });

      res.status(201).json({ success: true, section });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'put',
  path: '/sections/:id',
  fullPath: '/api/v1/academic/sections/:id',
  summary: 'Actualizar grupo conservando matrícula e identificador',
  permission: 'academic:section:manage',
  schema: SectionUpdateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const section = new ClassSection(req.params.id, tenantId, req.body.subjectId, req.body.groupName, req.body.periodId, req.body.schedule, req.body.teacherId, req.body.capacity, 0,
        req.body.offeringId ?? null, req.body.offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE');
      const updatedSection = await academicRepo.withWriteTransaction(tenantId, async tx => {
        const updated = await tx.updateSection(section, { preserveOffering: req.body.offeringId === undefined, expectedOfferingRevision: req.body.expectedOfferingRevision });
        if (!updated) return null;
        await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'ACTUALIZAR_SECCION', 'class_section', section.id, (req as any).correlationId, { groupName: section.groupName, offeringId: req.body.offeringId }));
        return tx.findSectionById(section.id);
      });
      if (!updatedSection) { sendProblem(res, 404, 'NOT_FOUND', 'Sección no encontrada.'); return; }
      res.json({ success: true, section: updatedSection });
    } catch (error) { handleAcademicWriteError(error, res, next); }
  }
});

defineRoute(academicRouter, {
  method: 'get',
  path: '/sections/:id',
  fullPath: '/api/v1/academic/sections/:id',
  summary: 'Consultar sección por identificador',
  permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const section = await academicRepo.findSectionById(tenantId, req.params.id);
      if (!section) {
        sendProblem(res, 404, 'NOT_FOUND', 'Sección académica no encontrada.');
        return;
      }
      res.json({ success: true, section });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'delete',
  path: '/sections/:id',
  fullPath: '/api/v1/academic/sections/:id',
  summary: 'Eliminar sección académica por identificador',
  permission: 'academic:section:manage',
  schema: SectionDeleteSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const deleted = await academicRepo.withWriteTransaction(tenantId, async tx => {
        const result = await tx.deleteSection(req.params.id, { expectedOfferingRevision: req.body?.expectedOfferingRevision });
        if (result) await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'ELIMINAR_SECCION', 'class_section', req.params.id, (req as any).correlationId));
        return result;
      });
      if (!deleted) { sendProblem(res, 404, 'NOT_FOUND', 'Sección no encontrada.'); return; }
      res.json({ success: true, message: 'Sección retirada; sus registros académicos se conservaron.' });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'put',
  path: '/sections/:id/teacher',
  fullPath: '/api/v1/academic/sections/:id/teacher',
  summary: 'Asignar docente responsable de sección',
  permission: 'academic:section:manage',
  schema: SectionAssignTeacherSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const sectionId = req.params.id;
      const { teacherId } = req.body;
      const section = await academicRepo.withWriteTransaction(tenantId, async tx => {
        const current = await tx.findSectionById(sectionId);
        if (!current) return null;
        current.teacherId = teacherId;
        await tx.updateSection(current, { preserveOffering: true, expectedOfferingRevision: req.body.expectedOfferingRevision });
        await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'ASIGNAR_DOCENTE', 'class_section', sectionId, (req as any).correlationId, { teacherId }));
        return tx.findSectionById(sectionId);
      });
      if (!section) { sendProblem(res, 404, 'NOT_FOUND', 'Sección no encontrada.'); return; }
      res.json({ success: true, section });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/sections/:id/historical-access',
  fullPath: '/api/v1/academic/sections/:id/historical-access',
  summary: 'Conceder acceso histórico de notas a un docente',
  permission: 'academic:section:manage',
  schema: HistoricalSectionAccessSchema,
  handler: async (req,res,next) => {
    try {
      const principal=req.principal!;
      if(String(principal.role).toLowerCase()!=='admin'||principal.isSuperAdmin){
        sendProblem(res,403,'FORBIDDEN','Sólo el administrador institucional puede conceder acceso histórico.');return;
      }
      const {teacherId,validFrom,validTo,reason,expectedRevision}=req.body;
      if(validTo>Date.now()){sendProblem(res,422,'INVALID_HISTORICAL_RANGE','El acceso histórico debe terminar en el pasado.');return;}
      const {auditRepo}=getRepos();
      const result=await withTenant(getDbPool(),principal.tenantId,async client=>{
        const section=(await client.query(`SELECT id,historical_access_revision AS revision FROM class_sections
          WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[principal.tenantId,req.params.id])).rows[0];
        if(!section)return null;
        if(Number(section.revision)!==expectedRevision)throw Object.assign(new Error('La sección cambió. Actualiza antes de conceder acceso.'),{status:409,code:'HISTORICAL_ACCESS_REVISION_CONFLICT'});
        const teacher=(await client.query(`SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND role='docente'`,[principal.tenantId,teacherId])).rows[0];
        if(!teacher)throw Object.assign(new Error('El docente no pertenece a esta institución.'),{status:422,code:'ACADEMIC_REFERENCE_INVALID'});
        const duplicate=await client.query(`SELECT 1 FROM section_teacher_assignments WHERE tenant_id=$1 AND section_id=$2 AND teacher_id=$3
          AND grant_kind='HISTORICAL_ACCESS' AND valid_from=$4 AND valid_to=$5 AND revoked_at IS NULL`,
        [principal.tenantId,req.params.id,teacherId,validFrom,validTo]);
        if(duplicate.rowCount)throw Object.assign(new Error('Ya existe una concesión activa con ese rango.'),{status:409,code:'HISTORICAL_ACCESS_EXISTS'});
        const grantId=`hta_${randomUUID()}`;
        await client.query(`INSERT INTO section_teacher_assignments
          (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,valid_to,reason,created_by,created_at)
          VALUES($1,$2,$3,$4,'HISTORICAL_ACCESS','ADMIN_APPROVED',$5,$6,$7,$8,$9)`,
        [principal.tenantId,grantId,req.params.id,teacherId,validFrom,validTo,reason,principal.userId,Date.now()]);
        const updated=(await client.query(`UPDATE class_sections SET historical_access_revision=historical_access_revision+1
          WHERE tenant_id=$1 AND id=$2 AND historical_access_revision=$3 RETURNING historical_access_revision AS revision`,
        [principal.tenantId,req.params.id,expectedRevision])).rows[0];
        if(!updated)throw Object.assign(new Error('La sección cambió. Actualiza antes de conceder acceso.'),{status:409,code:'HISTORICAL_ACCESS_REVISION_CONFLICT'});
        await auditRepo.appendWithinTransaction(client,academicAuditEvent(principal.tenantId,principal,'CONCEDER_ACCESO_HISTORICO','section_teacher_assignment',grantId,
          (req as any).correlationId,{sectionId:req.params.id,teacherId,validFrom,validTo,reason,revision:updated.revision}));
        return {id:grantId,sectionId:req.params.id,teacherId,validFrom,validTo,revision:Number(updated.revision)};
      });
      if(!result){sendProblem(res,404,'NOT_FOUND','Sección no encontrada.');return;}
      res.status(201).json({success:true,grant:result});
    } catch(err){next(err);}
  }
});

defineRoute(academicRouter, {
  method: 'delete',
  path: '/sections/:id/historical-access/:grantId',
  fullPath: '/api/v1/academic/sections/:id/historical-access/:grantId',
  summary: 'Revocar acceso histórico de un docente',
  permission: 'academic:section:manage',
  schema: HistoricalSectionAccessRevokeSchema,
  handler: async (req,res,next) => {
    try {
      const principal=req.principal!;
      if(String(principal.role).toLowerCase()!=='admin'||principal.isSuperAdmin){
        sendProblem(res,403,'FORBIDDEN','Sólo el administrador institucional puede revocar acceso histórico.');return;
      }
      const {reason,expectedRevision}=req.body;
      const {auditRepo}=getRepos();
      const result=await withTenant(getDbPool(),principal.tenantId,async client=>{
        const section=(await client.query(`SELECT historical_access_revision AS revision FROM class_sections
          WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[principal.tenantId,req.params.id])).rows[0];
        if(!section)return null;
        if(Number(section.revision)!==expectedRevision)throw Object.assign(new Error('La sección cambió. Actualiza antes de revocar acceso.'),{status:409,code:'HISTORICAL_ACCESS_REVISION_CONFLICT'});
        const grant=(await client.query(`UPDATE section_teacher_assignments SET revoked_at=$4,revision=revision+1
          WHERE tenant_id=$1 AND section_id=$2 AND id=$3 AND grant_kind='HISTORICAL_ACCESS' AND revoked_at IS NULL
          RETURNING teacher_id AS "teacherId",valid_from AS "validFrom",valid_to AS "validTo",revision`,
        [principal.tenantId,req.params.id,req.params.grantId,Date.now()])).rows[0];
        if(!grant)return null;
        const updated=(await client.query(`UPDATE class_sections SET historical_access_revision=historical_access_revision+1
          WHERE tenant_id=$1 AND id=$2 AND historical_access_revision=$3 RETURNING historical_access_revision AS revision`,
        [principal.tenantId,req.params.id,expectedRevision])).rows[0];
        if(!updated)throw Object.assign(new Error('La sección cambió. Actualiza antes de revocar acceso.'),{status:409,code:'HISTORICAL_ACCESS_REVISION_CONFLICT'});
        await auditRepo.appendWithinTransaction(client,academicAuditEvent(principal.tenantId,principal,'REVOCAR_ACCESO_HISTORICO','section_teacher_assignment',req.params.grantId,
          (req as any).correlationId,{sectionId:req.params.id,teacherId:grant.teacherId,validFrom:Number(grant.validFrom),validTo:Number(grant.validTo),reason,revision:updated.revision}));
        return {id:req.params.grantId,sectionId:req.params.id,revision:Number(updated.revision),revokedAt:Date.now()};
      });
      if(!result){sendProblem(res,404,'NOT_FOUND','Concesión histórica no encontrada.');return;}
      res.json({success:true,grant:result});
    } catch(err){next(err);}
  }
});

/* ========================================================================= */
/* 4. Matrículas (Enrollments)                                               */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get',
  path: '/enrollments',
  fullPath: '/api/v1/academic/enrollments',
  summary: 'Listar matrículas de la institución',
  permission: 'academic:read',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { pool, academicRepo } = getRepos();
      const studentId = req.query.studentId as string | undefined;

      if (studentId) {
        const enrollments = await academicRepo.listEnrollmentsByStudent(tenantId, studentId);
        res.json({ success: true, enrollments });
        return;
      }

      const all = await withTenant(pool, tenantId, async (client) => {
        const queryRes = await client.query('SELECT * FROM enrollments WHERE tenant_id = $1 ORDER BY enrolled_at DESC;', [tenantId]);
        return queryRes.rows;
      });
      res.json({ success: true, enrollments: all });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/enrollments',
  fullPath: '/api/v1/academic/enrollments',
  summary: 'Matricular estudiante en una materia',
  permission: 'academic:enrollment:manage',
  schema: EnrollmentCreateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const { id, studentId, subjectId, sectionId = null, offeringId = null, expectedOfferingRevision } = req.body;
      const enrollmentId = id || `enr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const enrollment = new Enrollment(enrollmentId, tenantId, studentId, subjectId, sectionId, sectionId ? 'ACTIVE' : 'PENDING_GROUP', Date.now(), null,
        offeringId, offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE');
      await academicRepo.withWriteTransaction(tenantId, async tx => {
        await tx.saveEnrollment(enrollment, { expectedOfferingRevision });
        await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'INSCRIBIR_ESTUDIANTE', 'enrollment', enrollment.id, (req as any).correlationId, {
          studentId, subjectId, sectionId, offeringId
        }));
      });

      res.status(201).json({ success: true, enrollment });
    } catch (err: any) {
      if (err.code === '23505') {
        sendProblem(res, 409, 'ENROLLMENT_DUPLICATE', 'El estudiante ya se encuentra matriculado en esta materia.');
        return;
      }
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'put',
  path: '/enrollments/:id/section',
  fullPath: '/api/v1/academic/enrollments/:id/section',
  summary: 'Asignar grupo/sección a una matrícula',
  permission: 'academic:enrollment:manage',
  schema: EnrollmentAssignSectionSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo } = getRepos();
      const enrollmentId = req.params.id;
      const { sectionId } = req.body;
      const updated = await academicRepo.withWriteTransaction(tenantId, async tx => {
        const result = await tx.assignEnrollmentSection(enrollmentId, sectionId, { expectedOfferingRevision: req.body.expectedOfferingRevision });
        if (!result) return null;
        await tx.appendAudit(academicAuditEvent(tenantId, req.principal, 'ASIGNAR_GRUPO_MATRICULA', 'enrollment', enrollmentId, (req as any).correlationId, { sectionId }));
        return result;
      });
      if (!updated) {
        sendProblem(res, 404, 'NOT_FOUND', 'Matrícula no encontrada.');
        return;
      }

      res.json({ success: true, enrollment: updated });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

/* ========================================================================= */
/* 5. Competencias Pedagógicas                                               */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get',
  path: '/competencies',
  fullPath: '/api/v1/academic/competencies',
  summary: 'Listar competencias de la institución',
  permission: 'academic:read',
  schema:{query:z.object({subjectId:z.string().trim().min(1).max(64).optional(),offeringId:z.string().trim().min(1).max(80).optional(),offeringMode:z.enum(['LEGACY','PREPARING','ACTIVE']).optional()}).strict()},
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { pool, academicRepo } = getRepos();
      const subjectId = req.query.subjectId as string | undefined;

      if (subjectId) {
        const scope=await resolveCurriculumScope(req.principal!,subjectId,req.query as CurriculumScopeInput);
        const comps = await academicRepo.listCompetenciesBySubject(tenantId, subjectId,{offeringId:scope.offeringId});
        res.json({ success: true, ...scope, competencies: comps });
        return;
      }

      if(req.principal!.role!=='admin'&&!req.principal!.isSuperAdmin) {
        throw Object.assign(new Error('Selecciona una materia y edición para consultar el catálogo curricular.'),{status:409,code:'ACADEMIC_CONTEXT_REQUIRED'});
      }

      const all = await withTenant(pool, tenantId, async (client) => {
        const q = await client.query('SELECT * FROM competencies WHERE tenant_id = $1 AND retired_at IS NULL ORDER BY name ASC;', [tenantId]);
        return q.rows;
      });
      res.json({ success: true, competencies: all });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/competencies',
  fullPath: '/api/v1/academic/competencies',
  summary: 'Crear competencia pedagógica',
  permission: 'academic:competency:manage',
  schema: CompetencyCreateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { academicRepo, auditRepo } = getRepos();
      const { id, subjectId, name, description } = req.body;

      const subject = await academicRepo.findSubjectById(tenantId, subjectId);
      if (!subject) { sendProblem(res, 422, 'ACADEMIC_REFERENCE_INVALID', 'La competencia debe pertenecer a una materia de esta institución.'); return; }

      const compId = id || `comp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const competency = new Competency(compId, tenantId, subjectId, name, description);
      await academicRepo.saveCompetency(competency);

      await logAudit(auditRepo, tenantId, req.principal, 'CREAR_COMPETENCIA', 'competency', competency.id, (req as any).correlationId, {
        subjectId,
        name
      });

      res.status(201).json({ success: true, competency });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

/* ========================================================================= */
/* 6. Usuarios Institucionales (alta/baja/rol)                               */
/* ========================================================================= */
defineRoute(academicRouter, {
  method: 'get',
  path: '/users',
  fullPath: '/api/v1/academic/users',
  summary: 'Listar usuarios de la institución',
  permission: 'academic:user:manage',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { userRepo } = getRepos();
      const users = await userRepo.listByTenant(tenantId);
      const accessStates = await userRepo.getAccessStatesByUserIds(tenantId, users);
      const accessInvitations = await userRepo.getPendingAccessInvitationsByUserIds(tenantId, users);
      res.json({
        success: true,
        users: users.map((u) => ({ ...u.toDto(), accessState: accessStates[u.id], accessInvitations: accessInvitations[u.id] || [] }))
      });
    } catch (err) {
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/users',
  fullPath: '/api/v1/academic/users',
  summary: 'Crear o invitar usuario a la institución',
  permission: 'academic:user:manage',
  schema: UserCreateSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { userRepo, auditRepo } = getRepos();
      const { id, name, email, role, provider = 'institutional' } = req.body;
      const cleanEmail = email.trim();

      const existing = await userRepo.findByEmail(tenantId, cleanEmail);
      if (existing) {
        sendProblem(res, 409, 'USER_EXISTS', 'Ya existe un usuario con este correo en la institución.');
        return;
      }

      const normalizedRole = role.toLowerCase() === 'admin' ? 'admin' : role.toLowerCase() === 'docente' || role === 'TEACHER' ? 'docente' : 'estudiante';
      const userId = id || `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

      const user = new User(userId, tenantId, cleanEmail, name.trim(), normalizedRole as any, provider, 'ACTIVE', Date.now());
      await userRepo.save(user);

      await logAudit(auditRepo, tenantId, req.principal, 'CREAR_USUARIO', 'user', user.id, (req as any).correlationId, { email, role: normalizedRole });

      const accessStates = await userRepo.getAccessStatesByUserIds(tenantId, [user]);
      res.status(201).json({ success: true, user: { ...user.toDto(), accessState: accessStates[user.id] } });
    } catch (err) {
      const error = err as any;
      if (error?.code === '23505' &&
          ['uq_users_tenant_normalized_email', 'uq_user_tenant_email'].includes(error.constraint)) {
        sendProblem(res, 409, 'USER_EXISTS', 'Ya existe un usuario con este correo en la institución.');
        return;
      }
      next(err);
    }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/users/:id/access-invitations',
  fullPath: '/api/v1/academic/users/:id/access-invitations',
  summary: 'Emitir una invitación institucional de acceso de un solo uso',
  permission: 'academic:user:manage',
  schema: { params: AccessInvitationIssueSchema.params, body: AccessInvitationIssueSchema.body },
  handler: async (req, res, next) => {
    noStoreSensitiveResponse(res);
    if (!adminMutationOriginAllowed(req)) {
      sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'La solicitud de administración no proviene de un origen autorizado.');
      return;
    }
    try {
      const tenantId = req.principal!.tenantId;
      const authAccessConfig = loadAuthAccessConfig();
      const publicOrigin = authAccessConfig.publicAuthOrigins[0];
      if (!publicOrigin) {
        sendProblem(res, 503, 'ACCESS_INVITATION_UNAVAILABLE', 'El acceso institucional no está configurado.');
        return;
      }
      const pool = getDbPool();
      const tenant = await withTenant(pool, tenantId, async client => {
        const result = await client.query<{ slug: string; status: string }>(
          'SELECT slug,status FROM tenants WHERE id=$1', [tenantId]
        );
        return result.rows[0] || null;
      });
      if (!tenant || tenant.status !== 'ACTIVE') {
        sendProblem(res, 404, 'ACCESS_INVITATION_UNAVAILABLE', 'No fue posible emitir la invitación solicitada.');
        return;
      }
      const result = await new UserAccessInvitationService(pool).issue({
        tenantId,
        userId: req.params.id,
        actorId: req.principal!.userId,
        purpose: req.body.purpose
      });
      if (result.status !== 'ISSUED') {
        const known = new Set(['USER_NOT_FOUND', 'USER_INACTIVE', 'ACTOR_NOT_ALLOWED', 'AUTH_METHOD_NOT_ALLOWED',
          'LOCAL_ALREADY_CONFIGURED', 'TENANT_INACTIVE']);
        const status = result.status === 'ACTOR_NOT_ALLOWED' ? 403 :
          result.status === 'AUTH_METHOD_NOT_ALLOWED' || result.status === 'LOCAL_ALREADY_CONFIGURED' ||
          result.status === 'USER_INACTIVE' ? 409 : result.status === 'USER_NOT_FOUND' ? 404 : 503;
        const code = known.has(String(result.status)) ? `ACCESS_INVITATION_${result.status}` : 'ACCESS_INVITATION_UNAVAILABLE';
        sendProblem(res, status, code, 'No fue posible emitir la invitación solicitada.');
        return;
      }
      const accessUrl = new URL('/', publicOrigin);
      accessUrl.hash = `/login?tenant=${encodeURIComponent(tenant.slug)}&invitationId=${encodeURIComponent(String(result.invitationId))}&purpose=${encodeURIComponent(String(result.purpose))}`;
      const response = AccessInvitationIssueSchema.response.parse({
        success: true,
        invitation: {
          invitationId: result.invitationId,
          purpose: result.purpose,
          expiresAt: result.expiresAt,
          accessUrl: accessUrl.toString()
        },
        token: result.token
      });
      res.status(201).json(response);
    } catch (error) { next(error); }
  }
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/users/:id/access-invitations/:invitationId/revoke',
  fullPath: '/api/v1/academic/users/:id/access-invitations/:invitationId/revoke',
  summary: 'Revocar una invitación institucional pendiente',
  permission: 'academic:user:manage',
  noRequestBody: true,
  schema: { params: z.object({
    id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/),
    invitationId: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/)
  }).strict() },
  handler: async (req, res, next) => {
    noStoreSensitiveResponse(res);
    if (!adminMutationOriginAllowed(req)) {
      sendProblem(res, 403, 'ORIGIN_NOT_ALLOWED', 'La solicitud de administración no proviene de un origen autorizado.');
      return;
    }
    try {
      const result = await new UserAccessInvitationService(getDbPool()).revoke({
        tenantId: req.principal!.tenantId,
        invitationId: req.params.invitationId,
        actorId: req.principal!.userId
      });
      if (result.status !== 'REVOKED') {
        const status = result.status === 'ACTOR_NOT_ALLOWED' ? 403 : result.status === 'NOT_FOUND' ? 404 :
          result.status === 'TENANT_INACTIVE' ? 503 : 409;
        sendProblem(res, status, `ACCESS_INVITATION_${String(result.status || 'UNAVAILABLE')}`,
          'No fue posible revocar la invitación solicitada.');
        return;
      }
      res.json({ success: true, status: 'REVOKED' });
    } catch (error) { next(error); }
  }
});

defineRoute(academicRouter, {
  method: 'put',
  path: '/users/:id/role',
  fullPath: '/api/v1/academic/users/:id/role',
  summary: 'Actualizar rol de un usuario institucional',
  permission: 'academic:user:manage',
  schema: UserUpdateRoleSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { userAdministrationRepo } = getRepos();
      const targetUserId = req.params.id;
      const { role } = req.body;

      const normalizedRole = role.toLowerCase() === 'admin' ? 'admin' : role.toLowerCase() === 'docente' || role === 'TEACHER' ? 'docente' : 'estudiante';
      const user = await userAdministrationRepo.changeRole({
        tenantId,
        userId: targetUserId,
        role: normalizedRole as any,
        audit: {
          id: `aud_${randomUUID()}`,
          tenantId,
          actorId: req.principal?.userId || 'system',
          actorRole: req.principal?.role || 'admin',
          action: 'CAMBIAR_ROL_USUARIO',
          entity: 'user',
          entityId: targetUserId,
          correlationId: (req as any).correlationId || `cor_${randomUUID()}`,
          timestamp: Date.now(),
          metadata: {}
        }
      });
      if (!user) { sendProblem(res, 404, 'NOT_FOUND', 'Usuario no encontrado en esta institución.'); return; }
      res.json({ success: true, user: user.toDto() });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

defineRoute(academicRouter, {
  method: 'delete',
  path: '/users/:id',
  fullPath: '/api/v1/academic/users/:id',
  summary: 'Dar de baja o inactivar usuario institucional',
  permission: 'academic:user:manage',
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { userAdministrationRepo } = getRepos();
      const targetUserId = req.params.id;

      const user = await userAdministrationRepo.deactivate({
        tenantId,
        userId: targetUserId,
        audit: {
          id: `aud_${randomUUID()}`,
          tenantId,
          actorId: req.principal?.userId || 'system',
          actorRole: req.principal?.role || 'admin',
          action: 'DAR_DE_BAJA_USUARIO',
          entity: 'user',
          entityId: targetUserId,
          correlationId: (req as any).correlationId || `cor_${randomUUID()}`,
          timestamp: Date.now(),
          metadata: {}
        }
      });
      if (!user) { sendProblem(res, 404, 'NOT_FOUND', 'Usuario no encontrado.'); return; }
      res.json({ success: true, message: 'Usuario inactivado exitosamente.' });
    } catch (err) {
      handleAcademicWriteError(err, res, next);
    }
  }
});

/* ========================================================================= */
/* 7. Importación por Lotes de Nómina / Matrículas (T095)                    */
/* ========================================================================= */
const RosterImportJobParams = z.object({ id: z.string().trim().min(1).max(64) }).strict();
const RosterImportRowsQuery = z.object({
  cursor: z.coerce.number().int().min(2).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50)
}).strict();
const RosterImportListQuery = z.object({
  cursor: z.string().trim().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50)
}).strict();

function handleRosterPreviewError(error: unknown, res: any, next: (error?: any) => void): void {
  if (error instanceof RosterImportServiceError) {
    sendProblem(res,error.status,error.code,error.message);
    return;
  }
  if (error instanceof RosterImportRepositoryError) {
    const status = error.code === 'NOT_FOUND' ? 404
      : error.code === 'ACTOR_FORBIDDEN' ? 403
      : error.code === 'REQUEST_ID_REUSED' || error.code === 'OFFERING_CHANGED' || error.code === 'JOB_NOT_APPLICABLE'
        || error.code === 'JOB_CHANGED' || error.code === 'IDEMPOTENCY_CONFLICT' || error.code === 'TENANT_INACTIVE' ? 409
      : error.code === 'INVALID_CURSOR' ? 400 : 410;
    const code = error.code === 'REQUEST_ID_REUSED' || error.code === 'IDEMPOTENCY_CONFLICT' ? 'IDEMPOTENCY_CONFLICT' : error.code;
    sendProblem(res,status,code,error.message);
    return;
  }
  next(error);
}

function sendRosterOperationResult(res: any, result: RosterImportOperationResult): void {
  if (result.replayed) res.setHeader('Idempotency-Replayed','true');
  res.status(result.statusCode).json(result.body);
}

defineRoute(academicRouter, {
  method: 'post', path: '/roster/imports/preview', fullPath: '/api/v1/academic/roster/imports/preview',
  summary: 'Crear vista previa durable de importación de usuarios', permission: 'academic:user:manage',
  schema: { body: RosterImportPreviewRequestSchema },
  handler: async (req,res,next) => {
    try {
      noStoreSensitiveResponse(res);
      const principal = req.principal!;
      const service = new RosterImportService(getDbPool());
      const receipt = await service.preview(req.body,principal.tenantId,principal.userId);
      res.status(201).json({ success:true, job:receipt });
    } catch (error) { handleRosterPreviewError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/roster/imports', fullPath: '/api/v1/academic/roster/imports',
  summary: 'Listar vistas previas recientes de importación', permission: 'academic:user:manage',
  schema: { query: RosterImportListQuery },
  handler: async (req,res,next) => {
    try {
      noStoreSensitiveResponse(res);
      const query = req.query as unknown as z.infer<typeof RosterImportListQuery>;
      const service = new RosterImportService(getDbPool());
      res.json({ success:true,...await service.list(req.principal!.tenantId,query.cursor,query.limit) });
    } catch (error) { handleRosterPreviewError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/roster/imports/:id', fullPath: '/api/v1/academic/roster/imports/:id',
  summary: 'Consultar el recibo de una vista previa', permission: 'academic:user:manage',
  schema: { params: RosterImportJobParams },
  handler: async (req,res,next) => {
    try {
      noStoreSensitiveResponse(res);
      const service = new RosterImportService(getDbPool());
      res.json({ success:true,job:await service.get(req.principal!.tenantId,req.params.id) });
    } catch (error) { handleRosterPreviewError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/roster/imports/:id/rows', fullPath: '/api/v1/academic/roster/imports/:id/rows',
  summary: 'Consultar una página de filas de la vista previa', permission: 'academic:user:manage',
  schema: { params: RosterImportJobParams, query: RosterImportRowsQuery },
  handler: async (req,res,next) => {
    try {
      noStoreSensitiveResponse(res);
      const query = req.query as unknown as z.infer<typeof RosterImportRowsQuery>;
      const service = new RosterImportService(getDbPool());
      res.json({ success:true,...await service.rows(req.principal!.tenantId,req.params.id,query.cursor,query.limit) });
    } catch (error) { handleRosterPreviewError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method: 'get', path: '/roster/imports/:id/errors', fullPath: '/api/v1/academic/roster/imports/:id/errors',
  summary: 'Descargar CSV seguro de conflictos de importación', permission: 'academic:user:manage',
  schema: { params: RosterImportJobParams },
  handler: async (req,res,next) => {
    try {
      noStoreSensitiveResponse(res);
      const service = new RosterImportService(getDbPool());
      const csv = await service.exportErrors(req.principal!.tenantId,req.params.id);
      res.setHeader('Content-Type','text/csv; charset=utf-8');
      res.setHeader('Content-Disposition',`attachment; filename="roster-import-errors-${req.params.id}.csv"`);
      res.status(200).send(csv);
    } catch (error) { handleRosterPreviewError(error,res,next); }
  }
});

defineRoute(academicRouter, {
  method:'post', path:'/roster/imports/:id/apply', fullPath:'/api/v1/academic/roster/imports/:id/apply',
  summary:'Aplicar el preview íntegro de una importación durable', permission:'academic:user:manage',
  schema:{ params:RosterImportJobParams, body:RosterImportApplyRequestSchema, response:RosterImportOperationResponseSchema },
  handler:async(req,res,next)=>{
    try{
      noStoreSensitiveResponse(res);
      const result=await new RosterImportService(getDbPool()).apply(
        req.principal!.tenantId,req.principal!.userId,req.params.id,req.body.expectedOfferingRevision,Date.now(),
        { idempotencyKey:req.body.idempotencyKey, correlationId:(req as any).correlationId }
      );
      if ('statusCode' in result) sendRosterOperationResult(res,result);
      else res.status(202).json({success:true,job:{id:result.jobId,status:result.status,leaseGeneration:result.leaseGeneration,
        nextRowNumber:result.nextRowNumber,totalRows:result.totalRows,failureCode:result.failureCode,retryable:false}});
    }catch(error){handleRosterPreviewError(error,res,next);}
  }
});

defineRoute(academicRouter, {
  method:'post', path:'/roster/imports/:id/cancel', fullPath:'/api/v1/academic/roster/imports/:id/cancel',
  summary:'Cancelar una importación durable preservando filas confirmadas', permission:'academic:user:manage',
  schema:{ params:RosterImportJobParams, body:RosterImportCancelRequestSchema, response:RosterImportOperationResponseSchema },
  handler:async(req,res,next)=>{
    try{
      noStoreSensitiveResponse(res);
      const result=await new RosterImportService(getDbPool()).cancel(
        req.principal!.tenantId,req.principal!.userId,req.params.id,Date.now(),
        { idempotencyKey:req.body.idempotencyKey, expectedLeaseGeneration:req.body.expectedLeaseGeneration,
          reason:req.body.reason, correlationId:(req as any).correlationId }
      );
      if ('statusCode' in result) sendRosterOperationResult(res,result);
      else res.status(202).json({success:true,job:{id:result.jobId,status:result.status,leaseGeneration:result.leaseGeneration,
        nextRowNumber:result.nextRowNumber,totalRows:result.totalRows,failureCode:result.failureCode,retryable:false}});
    }catch(error){handleRosterPreviewError(error,res,next);}
  }
});

defineRoute(academicRouter, {
  method:'post', path:'/roster/imports/:id/retry', fullPath:'/api/v1/academic/roster/imports/:id/retry',
  summary:'Reintentar un fallo transitorio recuperable de importación', permission:'academic:user:manage',
  schema:{ params:RosterImportJobParams, body:RosterImportRetryRequestSchema, response:RosterImportOperationResponseSchema },
  handler:async(req,res,next)=>{
    try{
      noStoreSensitiveResponse(res);
      const result=await new RosterImportService(getDbPool()).retry(
        req.principal!.tenantId,req.principal!.userId,req.params.id,Date.now(),
        { idempotencyKey:req.body.idempotencyKey, expectedLeaseGeneration:req.body.expectedLeaseGeneration,
          correlationId:(req as any).correlationId }
      );
      if ('statusCode' in result) sendRosterOperationResult(res,result);
      else res.status(202).json({success:true,job:{id:result.jobId,status:result.status,leaseGeneration:result.leaseGeneration,
        nextRowNumber:result.nextRowNumber,totalRows:result.totalRows,failureCode:result.failureCode,retryable:false}});
    }catch(error){handleRosterPreviewError(error,res,next);}
  }
});

const RosterImportRequestSchema = z.object({
  csvContent: z.string().min(1, 'El contenido CSV es requerido.'),
  dryRun: z.boolean().optional().default(false),
  groupRoleMappings: z.record(z.enum(['docente', 'estudiante'])).optional().default({}),
  defaultRole: z.enum(['docente', 'estudiante']).optional().default('estudiante')
});

defineRoute(academicRouter, {
  method: 'post',
  path: '/roster/import',
  fullPath: '/api/v1/academic/roster/import',
  summary: 'Importación masiva e idempotente de nómina de usuarios y matrículas desde CSV',
  permission: 'academic:user:manage',
  schema: RosterImportRequestSchema,
  handler: async (req, res, next) => {
    try {
      const tenantId = req.principal!.tenantId;
      const { pool, auditRepo } = getRepos();
      const { csvContent, dryRun = false, groupRoleMappings = {}, defaultRole = 'estudiante' } = req.body;

      const offeringState = await withTenant(pool, tenantId, client =>
        new PgSubjectOfferingRepository().capabilities(client, tenantId));
      if (offeringState.offeringMode === 'PREPARING') {
        throw new RosterImportServiceError(409, 'OFFERING_NOT_ACTIVE', 'La importación legacy está deshabilitada mientras se preparan las ediciones. Usa la vista previa asociada a una edición académica.');
      }
      if (offeringState.offeringMode === 'ACTIVE' && !dryRun) {
        throw new RosterImportServiceError(409, 'ROSTER_PREVIEW_REQUIRED', 'Confirma la importación desde la vista previa durable para mantener la edición y su revisión académica.');
      }

      const { RosterImportUseCase } = await import('../application/roster-import.js');
      const useCase = new RosterImportUseCase(pool);

      const result = await useCase.execute(csvContent, {
        tenantId,
        dryRun,
        groupRoleMappings,
        defaultRole,
        actorId: req.principal?.userId
      });

      if (!dryRun && result.successfulRows > 0) {
        await logAudit(
          auditRepo,
          tenantId,
          req.principal,
          'IMPORTAR_NOMINA_CSV',
          'roster',
          `rst_${Date.now()}`,
          (req as any).correlationId,
          {
            totalRows: result.totalRows,
            createdUsers: result.createdUsers,
            createdEnrollments: result.createdEnrollments,
            failedRows: result.failedRows
          }
        );
      }

      res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      next(err);
    }
  }
});
