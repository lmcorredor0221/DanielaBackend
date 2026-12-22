import type pg from 'pg';
import crypto from 'node:crypto';
import { PromptCompiler } from '@plataforma/agents';
import { normalizeWorkshopConfig, validateCanonicalWorkshop, requireQuestionHelpPolicy, resolveMathVerification } from '@plataforma/domain';
import { resolveAssessmentPolicy, resolveWorkshopLanguage } from '@plataforma/contracts';
import { PgAssessmentPolicyRepository } from '../infrastructure/pg/assessment-policy.repo.js';
import { validateAndNormalizeRecoveryBlueprint } from './remediation/generate-workshop.js';
import { reconcileSectionCuts } from './remediation/cut-links.js';
import { listCurriculumCatalog } from './curriculum-catalog.service.js';
import { withTenant } from '../db/tenant-context.js';

export class DomainValidationError extends Error {
  public readonly code: string;
  public readonly status = 422;
  constructor(message: string, code = 'UNPROCESSABLE_ENTITY', public readonly issues?: Array<{path:string;message:string}>) {
    super(message);
    this.code = code;
    this.name = 'DomainValidationError';
  }
}

export class SectionForbiddenError extends Error {
  public readonly code = 'FORBIDDEN';
  public readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'SectionForbiddenError';
  }
}

export class WorkshopNotFoundError extends Error {
  public readonly code = 'NOT_FOUND';
  public readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = 'WorkshopNotFoundError';
  }
}

/** Runtime prerequisites after applying teacher defaults and the server policy. */
export function validateQuestionWorkshopRuntimeConfig(config:any):void {
  const questionHelp=config.scoringPolicy==='QUESTION_HELP_V1'||config.responsePolicy?.version===2;
  if (!questionHelp) return;
  config.scoringPolicy='QUESTION_HELP_V1';
  if (config.schemaVersion !== 2) throw new DomainValidationError('QUESTION_HELP_V1 requiere configuración V2.');
  const policy = requireQuestionHelpPolicy(config.assessmentPolicySnapshot);
  if (config.maxHints != null && config.maxHints !== 3) throw new DomainValidationError('QUESTION_HELP_V1 requiere tres ciclos de ayuda.');
  const hintMode = config.hintGenerationMode || 'HYBRID';
  if (!['TEACHER','HYBRID','DANIELA_AI'].includes(hintMode)) throw new DomainValidationError('Modo de generación de ayudas inválido.');
  if (config.evalMode === 'Automática' && !policy.allowAutomaticEvaluation) {
    throw new DomainValidationError('La política institucional no permite seleccionar evaluación automática.');
  }
  for (const phase of config.phases || []) for (const item of phase.items || []) {
    if (item.helpLevels != null && (!Array.isArray(item.helpLevels) || item.helpLevels.length !== 3
      || item.helpLevels.some((level:any) => !Number.isInteger(level) || level < 1 || level > 3))) {
      throw new DomainValidationError(`El ítem ${item.id} requiere tres niveles de ayuda válidos.`);
    }
    if (hintMode === 'TEACHER' && (!Array.isArray(item.hints) || item.hints.length !== 3
      || item.hints.some((hint:any) => typeof hint !== 'string' || !hint.trim() || hint.length > 4000))) {
      throw new DomainValidationError(`Configura tres ayudas docentes completas para el ítem ${item.id}.`);
    }
  }
  config.maxHints=3;
}

export interface PublishWorkshopCommand {
  tenantId: string;
  teacherId: string;
  userRole?: string;
  workshopId?: string;
  draftId?: string;
  /** Academic edition fixed by the approved draft; omitted only for legacy callers. */
  offeringId?: string | null;
  scopeResolution?: 'RESOLVED' | 'LEGACY_TEMPLATE' | 'UNRESOLVED';
  subjectId: string;
  title: string;
  config: any;
  targetSectionIds: string[];
  evalMode?: string;
  changeNote?: string;
  dueDate?: number;
  weight?:number;
  isGraded?:boolean;
  expectedRevision?:number;
  recipientStudentIds?:string[];
  notify?:boolean;
  remediationPlanId?:string;
  recoveryBlueprint?:any;
  correlationId?: string;
}

export interface PublishWorkshopResult {
  workshopId: string;
  publishedVersionNumber: number;
  contentHash: string;
  assignedSectionsCount: number;
  status: string;
}

export class PublishWorkshopUseCase {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async execute(command: PublishWorkshopCommand): Promise<PublishWorkshopResult> {
    if(command.draftId && Number.isInteger(command.expectedRevision)) {
      const {AuthoringDraftService}=await import('./authoring/draft-service.js');
      return new AuthoringDraftService(this.pool).publish({tenantId:command.tenantId,userId:command.teacherId,role:command.userRole||'docente'},command.draftId,command.expectedRevision!);
    }
    // Backward compatibility for direct publishing tests/scripts without drafts
    // Validate domain assertions before connecting to database
    await this.run(null as any, command, true);
    const client = await this.pool.connect();
    try {
      return await this.run(client, command, false);
    } finally {
      client.release();
    }
  }

  async validateForReview(client:pg.PoolClient,command:PublishWorkshopCommand):Promise<any> {
    return this.run(client,command,true);
  }

  async publishApproved(client:pg.PoolClient,command:PublishWorkshopCommand):Promise<PublishWorkshopResult> {
    const approved=await client.query(`SELECT d.id FROM workshop_drafts d JOIN workshop_approvals a ON a.tenant_id=d.tenant_id AND a.draft_id=d.id
      AND a.draft_revision=d.version AND a.content_hash=d.content_hash WHERE d.tenant_id=$1 AND d.id=$2 AND d.version=$3 AND d.status='APPROVED'`,
      [command.tenantId,command.draftId,command.expectedRevision]);
    if(!approved.rowCount) throw Object.assign(new Error('La revisión del borrador no tiene aprobación vigente.'),{status:409,code:'DRAFT_APPROVAL_REQUIRED'});
    return this.run(client,command,false);
  }

  private async run(client:pg.PoolClient,command:PublishWorkshopCommand,validateOnly:boolean):Promise<any> {
    const {
      tenantId,
      teacherId,
      userRole = 'docente',
      subjectId,
      title,
      config: submittedConfig,
      targetSectionIds,
      evalMode = 'Híbrida',
      changeNote = 'Publicación de versión',
      dueDate = Date.now() + 7 * 24 * 60 * 60 * 1000,
      correlationId
    } = command;
    if (!submittedConfig || typeof submittedConfig !== 'object' || Array.isArray(submittedConfig)) throw new DomainValidationError('La configuración del taller es obligatoria.');
    let config:any;
    try {
      config = normalizeWorkshopConfig(submittedConfig);
      validateCanonicalWorkshop(config);
    } catch(error) { throw new DomainValidationError((error as Error).message); }
    if(config.schemaVersion===2&&(command.isGraded==null||command.weight==null)) {
      throw new DomainValidationError('Los talleres V2 requieren condición calificable y peso de asignación explícitos.');
    }
    const isGraded=command.isGraded??true;
    // Legacy snapshots keep their historical defaults; canonical V2 reached this point with explicit values.
    const weight=command.weight??(isGraded?100:0);
    if(typeof isGraded!=='boolean'||typeof weight!=='number'||!Number.isFinite(weight)||weight<0||weight>100
      ||Math.abs(weight*10000-Math.round(weight*10000))>0.000001||(!isGraded&&weight!==0)) {
      throw new DomainValidationError('Configura un peso entre 0 y 100; un taller formativo debe pesar cero.');
    }
    const minConfidence = config.minConfidence ?? 75;
    if (typeof minConfidence !== 'number' || !Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 100) {
      throw new DomainValidationError('La confianza mínima debe ser un número entre 0 y 100.');
    }

    // 1. Validaciones de Dominio Previas a la Transacción
    if(config.responsePolicy?.version===2&&config.phases?.some((phase:any)=>phase.items?.some((item:any)=>!item.assessmentSpec)))
      throw new DomainValidationError('Completa y revisa los requisitos de evaluación de cada pregunta antes de publicar. Puedes conservar el borrador.');
    if (!title || !title.trim()) {
      throw new DomainValidationError('El título del taller es obligatorio.');
    }
    if (!subjectId || !subjectId.trim()) {
      throw new DomainValidationError('La materia (subjectId) es obligatoria.');
    }
    if (!targetSectionIds || !Array.isArray(targetSectionIds) || targetSectionIds.length === 0) {
      throw new DomainValidationError('Debe asignar el taller al menos a una sección activa.');
    }

    // 2. Validación de Rúbrica: Suma exacta de 100 y al menos 1 criterio
    const criteria =
      config.rubricCriteria ||
      config.rubric?.criteria ||
      (Array.isArray(config.phases) && config.phases[0]?.rubricCriteria) ||
      [];

    if (!Array.isArray(criteria) || criteria.length === 0) {
      throw new DomainValidationError('La rúbrica de evaluación debe contener al menos 1 criterio.');
    }

    const totalRubricWeight = criteria.reduce((sum: number, c: any) => sum + Number(c.weight || c.points || 0), 0);
    if (!Number.isFinite(totalRubricWeight) || Math.abs(totalRubricWeight - 100) > 1e-9) {
      throw new DomainValidationError(
        `La suma ponderada de la rúbrica debe ser exactamente 100 puntos (actual: ${totalRubricWeight}).`
      );
    }

    // 3. Validación de Política de Pistas
    const hintsPolicy = config.hintsPolicy || config.hints?.policy || 'progressive';
    if (typeof hintsPolicy !== 'string' || !hintsPolicy.trim() || hintsPolicy.length > 4000) {
      throw new DomainValidationError('La política de pistas debe contener hasta 4000 caracteres.');
    }

    // 4. Validación de Modo de Evaluación
    const validEvalModes = ['Híbrida', 'Automática', 'Manual'];
    if (!validEvalModes.includes(evalMode)) {
      throw new DomainValidationError(`Modo de evaluación no válido: ${evalMode}.`);
    }
    config.evalMode = evalMode;
    config.minConfidence = minConfidence;
    config.title = title;

    for (const [pi, phase] of (config.phases || []).entries()) {
      for (const [ii, item] of (phase.items || []).entries()) {
        if (item.expectedSolution != null && (typeof item.expectedSolution !== 'string' || item.expectedSolution.length > 12000)) {
          throw new DomainValidationError(`La solución de la fase ${pi + 1}, ejercicio ${ii + 1}, debe ser texto de hasta 12000 caracteres.`);
        }
        const resolution = resolveMathVerification({ policy:item.mathVerificationPolicy, spec:item.mathVerification, expectedSolution:item.expectedSolution });
        if (resolution.capability === 'DISABLED') continue;
        if (resolution.capability === 'INVALID_POLICY') throw new DomainValidationError(`La política matemática de la fase ${pi + 1}, ejercicio ${ii + 1}, no es válida.`);
        if (resolution.capability === 'MISSING_REFERENCE') throw new DomainValidationError(`La fase ${pi + 1}, ejercicio ${ii + 1}, selecciona verificación matemática pero no tiene una referencia verificable.`);
        if (resolution.capability === 'INVALID_REFERENCE') throw new DomainValidationError(`Referencia matemática inválida en la fase ${pi + 1}, ejercicio ${ii + 1}; es incoherente o inválida.`);
        if (resolution.capability === 'UNSUPPORTED_REFERENCE' && resolution.source === 'EXPLICIT_POLICY') throw new DomainValidationError(`La referencia matemática de la fase ${pi + 1}, ejercicio ${ii + 1}, no está soportada; cambia el tipo de verificación o solicita revisión docente.`);
        if(resolution.verificationMode==='DETERMINISTIC'&&item.semanticVerificationRequired===true&&item.assessmentSpec?.version===4){
          const components=item.assessmentSpec.componentScoring.components,roles=components.map((component:any)=>component.mathRole);
          if(roles.some(Boolean)&&(roles.some((role:any)=>!role)||!roles.includes('RESULT')))
            throw new DomainValidationError(`La fase ${pi+1}, ejercicio ${ii+1}, debe asignar explícitamente el rol de cada componente y al menos uno debe ser Resultado matemático.`,'MATH_COMPONENT_MAPPING_INVALID');
        }
      }
    }

    // 5. Ejecución Atómica en Base de Datos
    if (!client) {
      if (validateOnly) return { config, publication: { targetSectionIds, dueDate, weight, isGraded, evalMode, recipientStudentIds: command.recipientStudentIds || [], ...(command.notify!==undefined?{notify:command.notify}:{}) } };
      return;
    }
      // 5.1 Verificar existencia de la materia
      const subjRes = await client.query(
        'SELECT id, name, tutor_config, grade_level FROM subjects WHERE tenant_id = $1 AND id = $2;',
        [tenantId, subjectId]
      );
      if (subjRes.rows.length === 0) {
        throw new WorkshopNotFoundError(`La materia ${subjectId} no existe en la institución.`);
      }
      // Capture teacher defaults in the new immutable version; explicit workshop settings win.
      const defaults = subjRes.rows[0].tutor_config || {};
      config.language=resolveWorkshopLanguage(config.language ?? config.lang);
      delete config.lang;
      for (const key of ['knowledgeMode', 'knowledgeSourceIds', 'tutorRules', 'hintGenerationMode', 'interactionPolicy', 'outOfScope', 'hintsPolicy']) {
        if (config[key] == null && defaults[key] != null) config[key] = structuredClone(defaults[key]);
      }
      // The snapshot is authoritative server data; never accept a client policy snapshot.
      config.assessmentPolicySnapshot={kind:'RUBRIC_LEGACY'};
      if(config.scoringPolicy && !['RUBRIC_LEGACY','QUESTION_HELP_V1'].includes(config.scoringPolicy)) {
        throw new DomainValidationError('Política de puntuación no reconocida.');
      }
      if(config.scoringPolicy==='QUESTION_HELP_V1'||config.responsePolicy?.version===2) {
        config.scoringPolicy='QUESTION_HELP_V1';
        if(config.schemaVersion!==2) throw new DomainValidationError('QUESTION_HELP_V1 requiere configuración V2.');
        const snapshot=await PgAssessmentPolicyRepository.latest(client,tenantId);
        if(!snapshot) throw new DomainValidationError('Configura primero los factores de ayuda y la política institucional.');
        try { config.assessmentPolicySnapshot=resolveAssessmentPolicy(snapshot,config.assessmentPolicyOverride); }
        catch(error) { throw new DomainValidationError((error as Error).message); }
        validateQuestionWorkshopRuntimeConfig(config);
      }
      const offeringScopeKey=command.offeringId?`OFFER:${command.offeringId}`:'NULL:LEGACY_TEMPLATE';
      const curriculumByItem=new Map<string,{competencyIds:string[];objectiveIds:string[];conceptIds:string[];criterionIds:string[]}>();
      let curriculumRevision=0;
      let curriculumSnapshot:any={schemaVersion:1,offeringScopeKey,revision:0,items:[]};
      let pedagogicalPolicySnapshot:any={schemaVersion:1,source:'PLATFORM_DEFAULT',revision:0,policy:{
        publication:{requireObservableCriterion:false,requireObjectiveOrCompetencyAlignment:false,requireApprovedInferredRelations:true},
        drafts:{allowIncomplete:true},evaluation:{masteryRequiresExplicitEvidence:true}
      }};
      if(config.schemaVersion===2) {
        const catalogLevel = subjRes.rows[0].grade_level?.trim();
        if (!catalogLevel) throw new DomainValidationError(
          `La asignatura «${subjRes.rows[0].name}» no tiene nivel académico registrado. Configúralo en el catálogo académico antes de revisar o publicar.`,
          'ACADEMIC_LEVEL_REQUIRED', [{path:'subject.gradeLevel',message:'Falta el nivel académico de la asignatura.'}]);
        if(config.academicContext.subjectId!==subjectId) throw new DomainValidationError(
          'La asignatura del borrador no coincide con la sección elegida. Revisa su asociación antes de publicar.',
          'ACADEMIC_SUBJECT_MISMATCH', [{path:'config.academicContext.subjectId',message:'La asignatura del borrador no coincide con la seleccionada.'}]);
        if(config.academicContext.gradeLevel.trim()!==catalogLevel) throw new DomainValidationError(
          `El borrador está diseñado para «${config.academicContext.gradeLevel}» y el catálogo indica «${catalogLevel}». Revisa el nivel y el contenido del taller antes de publicarlo.`,
          'ACADEMIC_LEVEL_MISMATCH', [{path:'config.academicContext.gradeLevel',message:`El nivel del catálogo es «${catalogLevel}».`}]);
        for(const phase of config.phases) for(const item of phase.items) {
          // Publication validates only the links provided. Rubric criterionIds remain mandatory.
          const m = {
            competencyIds: item.curriculum.competencyIds ?? [],
            conceptIds: item.curriculum.conceptIds ?? [],
            learningObjectiveIds: item.curriculum.learningObjectiveIds ?? [],
            curriculumCriterionIds: item.curriculum.curriculumCriterionIds ?? []
          };
          const competencies=await client.query('SELECT id FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND retired_at IS NULL AND id=ANY($4::varchar[])',[tenantId,subjectId,offeringScopeKey,m.competencyIds]);
          const concepts=await client.query('SELECT id FROM concepts WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND retired_at IS NULL AND id=ANY($4::varchar[])',[tenantId,subjectId,offeringScopeKey,m.conceptIds]);
          const objectives=await client.query('SELECT id FROM learning_objectives WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND retired_at IS NULL AND id=ANY($4::varchar[])',[tenantId,subjectId,offeringScopeKey,m.learningObjectiveIds]);
          const criteria=await client.query('SELECT id FROM curriculum_criteria WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND retired_at IS NULL AND id=ANY($4::varchar[])',[tenantId,subjectId,offeringScopeKey,m.curriculumCriterionIds]);
          if(competencies.rowCount!==m.competencyIds.length || concepts.rowCount!==m.conceptIds.length || objectives.rowCount!==m.learningObjectiveIds.length
            || criteria.rowCount!==m.curriculumCriterionIds.length) {
            throw new DomainValidationError(`El mapeo curricular de ${item.id} debe pertenecer al catálogo activo de esta institución, materia y edición.`);
          }
          curriculumByItem.set(item.id,{competencyIds:m.competencyIds,objectiveIds:m.learningObjectiveIds,conceptIds:m.conceptIds,criterionIds:m.curriculumCriterionIds});
        }
        const scope={offeringId:command.offeringId||null,scopeResolution:command.offeringId?'RESOLVED' as const:'LEGACY_TEMPLATE' as const};
        const catalog=await listCurriculumCatalog(client,{tenantId,subjectId,scope});
        curriculumRevision=catalog.revision;
        const used={competencies:new Set<string>(),concepts:new Set<string>(),objectives:new Set<string>(),criteria:new Set<string>()};
        for(const mapping of curriculumByItem.values()) {
          mapping.competencyIds.forEach(id=>used.competencies.add(id));mapping.conceptIds.forEach(id=>used.concepts.add(id));
          mapping.objectiveIds.forEach(id=>used.objectives.add(id));mapping.criterionIds.forEach(id=>used.criteria.add(id));
        }
        const selected=(rows:any[],ids:Set<string>)=>rows.filter(row=>ids.has(String(row.id)));
        curriculumSnapshot={schemaVersion:1,offeringScopeKey,revision:curriculumRevision,
          competencies:selected(catalog.competencies,used.competencies),concepts:selected(catalog.concepts,used.concepts),
          objectives:selected(catalog.objectives,used.objectives),criteria:selected(catalog.curriculumCriteria,used.criteria),
          items:[...curriculumByItem.entries()].map(([itemId,mapping])=>({itemId,...mapping}))};
        const policy=(await client.query(`SELECT id,revision,policy FROM pedagogical_policy_versions WHERE tenant_id=$1 AND status='PUBLISHED'
          AND ((subject_id=$2 AND offering_scope_key=$3) OR (subject_id IS NULL AND offering_scope_key IS NULL))
          ORDER BY (subject_id IS NOT NULL) DESC,revision DESC,id LIMIT 1`,[tenantId,subjectId,offeringScopeKey])).rows[0];
        if(policy) pedagogicalPolicySnapshot={schemaVersion:1,source:'PUBLISHED',id:policy.id,revision:Number(policy.revision),policy:policy.policy};
        const publicationPolicy=pedagogicalPolicySnapshot.policy?.publication||{};
        for(const [itemId,mapping] of curriculumByItem) {
          if(publicationPolicy.requireObservableCriterion&&mapping.criterionIds.length===0)
            throw new DomainValidationError(`El ítem ${itemId} requiere al menos un criterio curricular según la política vigente.`,'CURRICULUM_POLICY_REQUIREMENT');
          if(publicationPolicy.requireObjectiveOrCompetencyAlignment&&mapping.objectiveIds.length+mapping.competencyIds.length===0)
            throw new DomainValidationError(`El ítem ${itemId} requiere un objetivo o una competencia según la política vigente.`,'CURRICULUM_POLICY_REQUIREMENT');
        }
        if(publicationPolicy.requireApprovedInferredRelations) {
          const pending=(await client.query(`SELECT 1 FROM competency_concepts WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE' AND origin='INFERRED' AND approved_by_id IS NULL AND (competency_id=ANY($4::varchar[]) OR concept_id=ANY($5::varchar[]))
            UNION ALL SELECT 1 FROM objective_competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE' AND origin='INFERRED' AND approved_by_id IS NULL AND (objective_id=ANY($6::varchar[]) OR competency_id=ANY($4::varchar[]))
            UNION ALL SELECT 1 FROM objective_concepts WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE' AND origin='INFERRED' AND approved_by_id IS NULL AND (objective_id=ANY($6::varchar[]) OR concept_id=ANY($5::varchar[]))
            UNION ALL SELECT 1 FROM criterion_competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE' AND origin='INFERRED' AND approved_by_id IS NULL AND (criterion_id=ANY($7::varchar[]) OR competency_id=ANY($4::varchar[]))
            UNION ALL SELECT 1 FROM criterion_objectives WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE' AND origin='INFERRED' AND approved_by_id IS NULL AND (criterion_id=ANY($7::varchar[]) OR objective_id=ANY($6::varchar[]))
            UNION ALL SELECT 1 FROM criterion_concepts WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE' AND origin='INFERRED' AND approved_by_id IS NULL AND (criterion_id=ANY($7::varchar[]) OR concept_id=ANY($5::varchar[])) LIMIT 1`,
            [tenantId,subjectId,offeringScopeKey,[...used.competencies],[...used.concepts],[...used.objectives],[...used.criteria]])).rowCount;
          if(pending) throw new DomainValidationError('Aprueba las relaciones curriculares inferidas usadas por el taller antes de publicarlo.','CURRICULUM_RELATION_APPROVAL_REQUIRED');
        }
      }
      if (config.knowledgeMode && !['STRICT_DOCS','HYBRID','AI_ONLY'].includes(config.knowledgeMode)) throw new DomainValidationError('Modo de conocimiento no válido.');
      if (config.knowledgeSourceIds != null) {
        if (!Array.isArray(config.knowledgeSourceIds) || config.knowledgeSourceIds.some((id: unknown) => typeof id !== 'string')) throw new DomainValidationError('Las fuentes deben ser identificadores de la materia.');
        const ids = [...new Set<string>(config.knowledgeSourceIds as string[])];
        if (ids.length) {
          const privateSourceIds=ids.filter((id:string)=>config.knowledgeSourceRoles?.[id]==='PRIVATE_REFERENCE');
          const sources = await client.query(`SELECT s.id FROM knowledge_sources s
            JOIN knowledge_source_bindings b ON b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id AND b.source_id=s.id
              AND b.draft_id=$4 AND b.binding_type='REFERENCE'
            WHERE s.tenant_id=$1 AND s.subject_id=$2 AND s.verified=TRUE AND s.source_status='ACTIVE' AND s.id=ANY($3::varchar[])
              AND (s.id=ANY($5::varchar[]) OR NOT EXISTS(SELECT 1 FROM knowledge_source_bindings private_use
                WHERE private_use.tenant_id=s.tenant_id AND private_use.subject_id=s.subject_id AND private_use.source_id=s.id
                  AND private_use.binding_type='REFERENCE' AND private_use.use_purpose='PRIVATE_REFERENCE'));`, [tenantId,subjectId,ids,command.draftId,privateSourceIds]);
          if (sources.rowCount !== ids.length) throw new DomainValidationError('Cada fuente del taller debe estar verificada y asociada explícitamente al borrador vigente.');
        }
      }

      // 5.2 Validar que las secciones pertenezcan a la institución, a la materia y al docente
      const secRes = await client.query(
        'SELECT id, subject_id, teacher_id, period_id, offering_id, scope_resolution FROM class_sections WHERE tenant_id = $1 AND id = ANY($2::varchar[]);',
        [tenantId, targetSectionIds]
      );

      if (secRes.rows.length !== targetSectionIds.length) {
        throw new SectionForbiddenError('Una o más secciones no existen en la institución.');
      }

      if (command.offeringId) {
        const tenantState = (await client.query('SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1', [tenantId])).rows[0];
        const offering = (await client.query('SELECT id,subject_id,status FROM subject_offerings WHERE tenant_id=$1 AND id=$2', [tenantId, command.offeringId])).rows[0];
        if (tenantState?.offering_mode !== 'ACTIVE' || !offering || offering.status !== 'ACTIVE' || offering.subject_id !== subjectId) {
          throw Object.assign(new Error('La oferta de publicación no está activa para esta institución y materia.'), { status: 409, code: 'ACADEMIC_PUBLICATION_DISABLED' });
        }
        if (secRes.rows.some(section => section.offering_id !== command.offeringId)) {
          throw Object.assign(new Error('Todas las secciones deben pertenecer a la misma edición académica del borrador.'), { status: 422, code: 'ACADEMIC_SECTION_OFFERING_MISMATCH' });
        }
      }

      for (const sec of secRes.rows) {
        if (sec.subject_id !== subjectId) {
          throw new DomainValidationError(`La sección ${sec.id} no pertenece a la materia ${subjectId}.`);
        }
        if (userRole !== 'admin' && sec.teacher_id !== teacherId) {
          throw new SectionForbiddenError(
            `Acceso denegado: el docente ${teacherId} no es titular de la sección ${sec.id}.`
          );
        }
      }

      if(command.recipientStudentIds?.length) {
        if(targetSectionIds.length!==1) throw new DomainValidationError('La asignación individual requiere una sola sección.');
        const recipients=await client.query(`SELECT student_id FROM enrollments WHERE tenant_id=$1 AND section_id=$2 AND status='ACTIVE' AND student_id=ANY($3::varchar[])`,
          [tenantId,targetSectionIds[0],command.recipientStudentIds]);
        if(recipients.rowCount!==command.recipientStudentIds.length) throw new DomainValidationError('Los destinatarios deben estar matriculados en la sección.');
      }

      let validatedBlueprint:any=undefined;
      if(command.remediationPlanId) {
        if(weight!==0||isGraded!==false) {
          throw new DomainValidationError('El taller de refuerzo tiene peso académico independiente cero y no añade peso normal a la materia.');
        }
        const planRow=(await client.query(`SELECT p.* FROM remediation_plans p
          JOIN learning_sessions s ON s.tenant_id=p.tenant_id AND s.id=p.source_session_id
            AND s.student_id=p.student_id AND s.version=p.source_revision
          JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id AND a.section_id=$3
          JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id AND cs.subject_id=p.subject_id
          WHERE p.tenant_id=$1 AND p.id=$2 AND p.status IN ('ACTIVE','AWAITING_APPROVAL') FOR UPDATE OF cs,p`,
          [tenantId,command.remediationPlanId,targetSectionIds[0]])).rows[0];
        if(!planRow) throw new DomainValidationError('El plan de refuerzo asociado no existe.');
        if(!command.recipientStudentIds||command.recipientStudentIds.length!==1||command.recipientStudentIds[0]!==planRow.student_id) {
          throw new DomainValidationError('El taller de refuerzo debe asignarse exclusivamente al estudiante titular del plan.');
        }
        const planGaps=typeof planRow.gaps==='string'?JSON.parse(planRow.gaps):planRow.gaps||[];
        const flatItems=(config.phases||[]).flatMap((p:any)=>p.items||[]);
        validatedBlueprint=validateAndNormalizeRecoveryBlueprint({
          blueprint:command.recoveryBlueprint,
          gaps:planGaps,
          workshopItems:flatItems,
          planId:planRow.id,
          sourceSessionId:planRow.source_session_id,
          sourceRevision:Number(planRow.source_revision)
        });
      }

      if(validateOnly) {
        return {
          config,
          publication:{
            targetSectionIds,
            dueDate,
            weight,
            isGraded,
            evalMode,
            recipientStudentIds:command.recipientStudentIds||[],
            ...(command.notify!==undefined?{notify:command.notify}:{}),
            ...(command.remediationPlanId?{remediationPlanId:command.remediationPlanId,recoveryBlueprint:validatedBlueprint}:{})
          }
        };
      }

      // 5.3 Generar o recuperar identificador del taller
      const workshopId = command.workshopId || command.draftId || `w_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      // 5.4 Crear o actualizar el registro principal de workshops
      await client.query(
        `INSERT INTO workshops (
          id, tenant_id, subject_id, title, status, config
        ) VALUES ($1, $2, $3, $4, 'DRAFT', $5)
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          subject_id = EXCLUDED.subject_id,
          config = EXCLUDED.config;`,
        [workshopId, tenantId, subjectId, title, JSON.stringify(config)]
      );

      // 5.5 Obtener siguiente número de versión inmutable
      const verRes = await client.query(
        'SELECT COALESCE(MAX(version_number), 0) + 1 AS next_ver FROM workshop_versions WHERE workshop_id = $1;',
        [workshopId]
      );
      const nextVersionNumber = Number(verRes.rows[0].next_ver);

      // 5.6 Compilar prompts del tutor y evaluador
      const tutorPromptSpec = PromptCompiler.compileTutorPrompt(title, config);
      const evaluatorPromptSpec = PromptCompiler.compileEvaluatorPrompt(title, config);

      // 5.7 Calcular hash criptográfico inmutable de contenido (SHA-256)
      const canonicalPayload = JSON.stringify({
        title,
        subjectId,
        config,
        curriculumRevision,
        curriculumSnapshot,
        pedagogicalPolicySnapshot,
        tutorPromptSpec,
        evaluatorPromptSpec,
        versionNumber: nextVersionNumber
      });
      const contentHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

      // 5.8 Insertar versión inmutable en workshop_versions
      const versionId = `wv_${workshopId}_v${nextVersionNumber}`;
      await client.query(
        `INSERT INTO workshop_versions (
          id, workshop_id, version_number, created_at, created_by_id,
          change_note, config, tutor_prompt_spec, evaluator_prompt_spec,
          tenant_id, content_hash,curriculum_revision,curriculum_snapshot,pedagogical_policy_snapshot
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,$12,$13::jsonb,$14::jsonb);`,
        [
          versionId,
          workshopId,
          nextVersionNumber,
          Date.now(),
          teacherId,
          changeNote,
          JSON.stringify(config),
          tutorPromptSpec,
          evaluatorPromptSpec,
          tenantId,
          contentHash,
          curriculumRevision,
          JSON.stringify(curriculumSnapshot),
          JSON.stringify(pedagogicalPolicySnapshot)
        ]
      );

      if(config.schemaVersion===2) {
        for(const [pi,phase] of config.phases.entries()) for(const [ii,item] of phase.items.entries()) {
          await client.query(`INSERT INTO workshop_version_items(tenant_id,workshop_id,version_number,item_id,subject_id,phase_index,item_index,max_points,config,offering_scope_key)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[tenantId,workshopId,nextVersionNumber,item.id,subjectId,pi,ii,item.maxPoints,JSON.stringify(item),offeringScopeKey]);
          const mapping=curriculumByItem.get(item.id)!;
          for(const competencyId of mapping.competencyIds) await client.query(`INSERT INTO workshop_item_competencies(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,competency_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,workshopId,nextVersionNumber,item.id,subjectId,offeringScopeKey,competencyId]);
          for(const objectiveId of mapping.objectiveIds) await client.query(`INSERT INTO workshop_item_objectives(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,objective_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,workshopId,nextVersionNumber,item.id,subjectId,offeringScopeKey,objectiveId]);
          for(const conceptId of mapping.conceptIds) await client.query(`INSERT INTO workshop_item_concepts(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,concept_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,workshopId,nextVersionNumber,item.id,subjectId,offeringScopeKey,conceptId]);
          for(const criterionId of mapping.criterionIds) await client.query(`INSERT INTO workshop_item_curriculum_criteria(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,criterion_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,workshopId,nextVersionNumber,item.id,subjectId,offeringScopeKey,criterionId]);
        }
      }

      // 5.9 Marcar taller como publicado con versión vigente
      await client.query(
        `UPDATE workshops 
         SET status = 'PUBLISHED', 
             published_version_number = $1, 
             config = $2 
         WHERE tenant_id = $3 AND id = $4;`,
        [nextVersionNumber, JSON.stringify(config), tenantId, workshopId]
      );

      const createdAssignments: Array<{ id: string; sectionId: string }> = [];
      for (const sectionId of targetSectionIds) {
        const proposedAssignmentId = `asg_${crypto.createHash('sha256').update(`${tenantId}:${workshopId}:${sectionId}`).digest('hex').slice(0,40)}`;
        const assignmentSaved=await client.query(
          `INSERT INTO workshop_assignments (
            id, tenant_id, workshop_id, section_id, published_version_number,
            weight, is_graded, eval_mode, min_confidence, due_date, status
          ) VALUES ($1, $2, $3, $4, $5, $9, $10, $6, $7, $8, 'PUBLISHED')
          ON CONFLICT (tenant_id, workshop_id, section_id) DO UPDATE SET
            published_version_number = EXCLUDED.published_version_number,
            weight = EXCLUDED.weight,
            is_graded = EXCLUDED.is_graded,
            eval_mode = EXCLUDED.eval_mode,
            min_confidence = EXCLUDED.min_confidence,
            due_date = EXCLUDED.due_date,
            status = 'PUBLISHED' RETURNING id;`,
          [
            proposedAssignmentId,
            tenantId,
            workshopId,
            sectionId,
            nextVersionNumber,
            evalMode,
            minConfidence,
            dueDate,
            weight,
            isGraded
          ]
        );
        const assignmentId=assignmentSaved.rows[0].id;
        createdAssignments.push({ id: assignmentId, sectionId });
        if(command.remediationPlanId) {
          const studentId=command.recipientStudentIds![0];
          await client.query(
            `INSERT INTO workshop_assignment_recipients(tenant_id,assignment_id,student_id,remediation_plan_id,recovery_blueprint)
             VALUES($1,$2,$3,$4,$5)
             ON CONFLICT(tenant_id,remediation_plan_id) DO UPDATE SET
               assignment_id=EXCLUDED.assignment_id,
               student_id=EXCLUDED.student_id,
               recovery_blueprint=EXCLUDED.recovery_blueprint`,
            [tenantId,assignmentId,studentId,command.remediationPlanId,JSON.stringify(validatedBlueprint)]
          );
          await client.query(
            `UPDATE remediation_plans
             SET status='ACTIVE',
                 policy_snapshot=COALESCE(policy_snapshot,'{}'::jsonb)||jsonb_build_object(
                   'remediationWorkshop',
                   COALESCE(policy_snapshot->'remediationWorkshop','{}'::jsonb)||jsonb_build_object(
                     'status','PUBLISHED',
                     'publishedWorkshopId',$3::text,
                     'publishedAssignmentId',$4::text,
                     'publishedVersionNumber',$5::int,
                     'recoveryBlueprint',$6::jsonb
                   )
                 )
             WHERE tenant_id=$1 AND id=$2`,
            [tenantId,command.remediationPlanId,workshopId,assignmentId,nextVersionNumber,JSON.stringify(validatedBlueprint)]
          );
          await reconcileSectionCuts(client,tenantId,sectionId);
        } else {
          // Remediation assignments are managed by their dedicated service and cannot be repurposed here.
          const restricted=await client.query('SELECT 1 FROM workshop_assignment_recipients WHERE tenant_id=$1 AND assignment_id=$2 AND remediation_plan_id IS NOT NULL LIMIT 1',[tenantId,assignmentId]);
          if(restricted.rowCount) throw new DomainValidationError('Esta asignación pertenece a un plan de refuerzo y requiere su servicio de revisión.');
          await client.query('DELETE FROM workshop_assignment_recipients WHERE tenant_id=$1 AND assignment_id=$2 AND remediation_plan_id IS NULL',[tenantId,assignmentId]);
          for(const studentId of command.recipientStudentIds||[]) await client.query(`INSERT INTO workshop_assignment_recipients(tenant_id,assignment_id,student_id,remediation_plan_id,recovery_blueprint)
            VALUES($1,$2,$3,NULL,NULL)`,[tenantId,assignmentId,studentId]);
        }
      }

      // 5.11 Registrar evento de auditoría
      const now = Date.now();
      await client.query(
        `INSERT INTO audit_events (
          id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
        [
          `aud_${crypto.randomUUID()}`,
          tenantId,
          teacherId,
          userRole,
          'PUBLICAR_TALLER',
          'workshop',
          workshopId,
          correlationId || `corr_${crypto.randomUUID()}`,
          now,
          JSON.stringify({
            versionNumber: nextVersionNumber,
            contentHash,
            sections: targetSectionIds,
            title
          })
        ]
      );

      // Send only on an explicit, approved draft decision. A learner in two target
      // sections gets a single event. Restricted assignments never fan out to the class.
      if(command.draftId && command.notify===true) {
        await client.query(`
          INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at)
          SELECT 'out_student_' || md5(json_build_array($1::text,$2::text,$3::int,a.student_id)::text),
                 $1,'notify',
                 jsonb_build_object('recipient',a.student_id,'title','Nuevo taller disponible',
                   'message',$4::text,'workshopId',$2::text,'versionNumber',$3::int),
                 'PENDING',$5::bigint
          FROM (
            SELECT DISTINCT e.student_id FROM enrollments e
            JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id
            WHERE e.tenant_id=$1 AND e.subject_id=$6 AND e.status='ACTIVE' AND u.status='ACTIVE'
              AND e.section_id=ANY($7::varchar[])
              AND (cardinality($8::varchar[])=0 OR e.student_id=ANY($8::varchar[]))
          ) a
          ON CONFLICT(tenant_id,id) DO NOTHING`,
          [tenantId,workshopId,nextVersionNumber,`Ya puedes consultar «${title}» en Mis materias.`,
           now,subjectId,targetSectionIds,command.recipientStudentIds||[]]);
      }

      // 5.12 Encolar notificación en outbox_events
      await client.query(
        `INSERT INTO outbox_events (
          id, tenant_id, event_type, payload, status, created_at
        ) VALUES ($1, $2, 'notify', $3, 'PENDING', $4);`,
        [
          `out_${crypto.randomUUID()}`,
          tenantId,
          JSON.stringify({
            recipient: teacherId,
            title: 'Taller Publicado',
            message: `El taller "${title}" ha sido publicado en la versión ${nextVersionNumber}.`,
            workshopId,
            versionNumber: nextVersionNumber,
            sectionsCount: targetSectionIds.length
          }),
          now
        ]
      );

      return {
        workshopId,
        publishedVersionNumber: nextVersionNumber,
        contentHash,
        assignedSectionsCount: targetSectionIds.length,
        assignments: createdAssignments,
        status: 'PUBLISHED'
      };
  }
}
