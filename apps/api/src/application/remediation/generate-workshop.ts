import crypto from 'node:crypto';
import type pg from 'pg';
import type { RemediationGap } from '@plataforma/contracts';
import { ActivityPreparationSchema, ItemAssessmentSpecSchema, ResponseDemandSchema, resolveWorkshopLanguage } from '@plataforma/contracts';
import { activityDemandIssues, canonicalAuthoringJson } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { AuthoringDraftService, type DraftActor } from '../authoring/draft-service.js';
import { AuthoringGenerationService } from '../authoring/generation.service.js';
import { PedagogicalWelcomeService } from '../authoring/pedagogical-welcome.service.js';
import { PgRemediationRepository, type RemediationPlanRecord } from '../../infrastructure/pg/remediation.repo.js';
import { DomainValidationError, SectionForbiddenError } from '../publish-workshop.js';

export interface RecoverySubItemMapping {
  remediationItemId: string;
  weightBps: number; // 1..10000; suma por raíz = 10000 (1.0)
}

export interface RecoveryRootMapping {
  sourceItemId: string;
  eligibleLostPoints: number;
  recoveryRateBps: number; // 0..10000 (ej. 8000 = 80%)
  subItems: RecoverySubItemMapping[];
}

export interface RecoveryBlueprint {
  schemaVersion: 1;
  planId: string;
  sourceSessionId: string;
  sourceRevision: number;
  roots: RecoveryRootMapping[];
}

export interface GenerateRemediationWorkshopOptions {
  idempotencyKey?: string;
  recoveryRateBps?: number;
  autoPublishIfBankComplete?: boolean;
  dueDate?: number;
  maxGenerationsPerPlan?: number;
  knowledgeMode?: 'STRICT_DOCS' | 'HYBRID' | 'AI_ONLY';
  knowledgeSourceIds?: string[];
}

function makeError(message: string, code: string, status = 422): Error {
  const err = new DomainValidationError(message);
  (err as any).code = code;
  (err as any).status = status;
  return err;
}

export function normalizeQuestionText(q: unknown): string {
  return String(q || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Preserve the generated activity/evaluation contract; reject incomplete or duplicated candidates. */
export function mapGeneratedRemediationCandidates(gaps:RemediationGap[],candidates:any[],seenQuestions:Set<string>,operationId:string,model:string|null|undefined){
  if(candidates.length!==gaps.length)throw makeError(`El proveedor devolvió ${candidates.length} preguntas para ${gaps.length} brechas; no se aplicará un candidato incompleto.`,
    'REMEDIATION_CANDIDATE_COUNT_MISMATCH',503);
  const accepted:string[]=[];
  return gaps.map((gap,index)=>{
    const raw=candidates[index];
    if(!raw||typeof raw!=='object'||!String(raw.question||'').trim()||!String(raw.scenario||'').trim()||!String(raw.expectedSolution||'').trim())
      throw makeError(`La pregunta ${index+1} no incluye enunciado, caso visible y referencia esperada.`, 'REMEDIATION_CANDIDATE_INCOMPLETE',503);
    const question=String(raw.question).trim();
    const normalized=normalizeQuestionText(question);
    if(seenQuestions.has(normalized)||accepted.includes(normalized))
      throw makeError(`La pregunta ${index+1} repite contenido ya presentado; corrige el candidato antes de aplicar el refuerzo.`,
        'REMEDIATION_DUPLICATE_SEEN_QUESTION',422);
    if(!Array.isArray(raw.hints)||raw.hints.length!==3||raw.hints.some((hint:any)=>typeof hint!=='string'||hint.trim().length<12))
      throw makeError(`La pregunta ${index+1} no conserva tres pistas pedagógicas completas.`, 'REMEDIATION_CANDIDATE_INCOMPLETE',503);
    if(!raw.activityPlan?.activityId||!raw.activityPlan.responseDemand||!ActivityPreparationSchema.safeParse(raw.activityPlan.preparation).success)
      throw makeError(`La pregunta ${index+1} no conserva el plan pedagógico versionado.`, 'REMEDIATION_CANDIDATE_INCOMPLETE',503);
    if(!ResponseDemandSchema.safeParse(raw.activityPlan.responseDemand).success||!ItemAssessmentSpecSchema.safeParse(raw.assessmentSpec).success
      ||activityDemandIssues(raw).length)
      throw makeError(`La pregunta ${index+1} no conserva una evaluación coherente con su demanda pedagógica.`, 'REMEDIATION_CANDIDATE_INCOMPLETE',503);
    accepted.push(normalized);
    const curriculum={competencyIds:[...gap.competencyIds],learningObjectiveIds:[...gap.learningObjectiveIds],conceptIds:[...gap.conceptIds],
      curriculumCriterionIds:[...(raw.curriculum?.curriculumCriterionIds||[])],criterionIds:[...new Set(raw.assessmentSpec.requirements.map((requirement:any)=>requirement.criterionId))]};
    if((raw.activityPlan.scoringComponents||[]).some((component:any)=>!curriculum.criterionIds.includes(component.criterionId)))
      throw makeError(`La pregunta ${index+1} desalineó los componentes con los criterios de la evaluación.`, 'REMEDIATION_CANDIDATE_INCOMPLETE',503);
    const activityPlan={...raw.activityPlan,criterionIds:[...curriculum.criterionIds],curriculum:{competencyIds:[...curriculum.competencyIds],
      learningObjectiveIds:[...curriculum.learningObjectiveIds],conceptIds:[...curriculum.conceptIds],curriculumCriterionIds:[...curriculum.curriculumCriterionIds]},
      ...(Array.isArray(raw.activityPlan.scoringComponents)?{scoringComponents:raw.activityPlan.scoringComponents.map((component:any)=>({...component}))}:{})};
    const remItemId=`rem_gen_${gap.sourceItemId}_${index+1}`.slice(0,64);
    return {...structuredClone(raw),id:remItemId,question,activityPlan,curriculum,
      maxPoints:Number(raw.maxPoints??(gap as any).maxPoints??10),helpLevels:[1,2,3],
      provenance:{source:'AI',status:'GENERATED',operationId,model:model||'ai'}};
  });
}

/**
 * Valida y normaliza un recoveryBlueprint garantizando:
 * 1. Cobertura de 100% de las raíces confirmadas (gaps) con pesos positivos cuya suma por raíz sea 1.0 (10000 bps).
 * 2. Subítems disjuntos: ningún subítem acredita dos raíces distintas.
 * 3. Todos los ítems del taller pertenecen al alcance curricular confirmado del plan y no repiten preguntas ya vistas.
 */
export function validateAndNormalizeRecoveryBlueprint(params: {
  blueprint: any;
  gaps: RemediationGap[];
  workshopItems: Array<any>;
  planId: string;
  sourceSessionId: string;
  sourceRevision: number;
  seenItemIds?: Set<string>;
  seenQuestions?: Set<string>;
}): RecoveryBlueprint {
  const {
    blueprint,
    gaps,
    workshopItems,
    planId,
    sourceSessionId,
    sourceRevision,
    seenItemIds = new Set<string>(),
    seenQuestions = new Set<string>()
  } = params;

  if (!blueprint || typeof blueprint !== 'object' || !Array.isArray(blueprint.roots)) {
    throw makeError(
      'El taller de refuerzo requiere un recoveryBlueprint con raíces explícitas.',
      'REMEDIATION_BLUEPRINT_INCOMPLETE'
    );
  }

  const allowedCompetencyIds = new Set(gaps.flatMap((g) => g.competencyIds || []));
  const allowedObjectiveIds = new Set(gaps.flatMap((g) => g.learningObjectiveIds || []));
  const allowedConceptIds = new Set(gaps.flatMap((g) => g.conceptIds || []));

  const itemById = new Map<string, any>();
  for (const item of workshopItems) {
    if (!item || typeof item.id !== 'string') {
      throw makeError('Cada ítem de refuerzo requiere un identificador válido.', 'REMEDIATION_BLUEPRINT_INCOMPLETE');
    }
    if (seenItemIds.has(item.id) || seenQuestions.has(normalizeQuestionText(item.question))) {
      throw makeError(
        `El ítem ${item.id} repite una pregunta cuya solución o intento ya fue visto en la sesión origen.`,
        'REMEDIATION_DUPLICATE_SEEN_QUESTION'
      );
    }
    const curr = item.curriculum || {};
    const compIds: string[] = Array.isArray(curr.competencyIds) ? curr.competencyIds : [];
    const objIds: string[] = Array.isArray(curr.learningObjectiveIds) ? curr.learningObjectiveIds : [];
    const cptIds: string[] = Array.isArray(curr.conceptIds) ? curr.conceptIds : [];

    if (!compIds.length || !objIds.length || !cptIds.length) {
      throw makeError(
        `El ítem ${item.id} carece de mapeo curricular completo dentro del refuerzo.`,
        'REMEDIATION_SCOPE_VIOLATION'
      );
    }
    if (
      compIds.some((id) => !allowedCompetencyIds.has(id)) ||
      objIds.some((id) => !allowedObjectiveIds.has(id)) ||
      cptIds.some((id) => !allowedConceptIds.has(id))
    ) {
      throw makeError(
        `El ítem ${item.id} incluye competencias, objetivos o conceptos fuera de las brechas confirmadas del plan.`,
        'REMEDIATION_SCOPE_VIOLATION'
      );
    }
    itemById.set(item.id, item);
  }

  const gapBySourceItem = new Map<string, RemediationGap>();
  for (const g of gaps) {
    gapBySourceItem.set(g.sourceItemId, g);
  }

  if (blueprint.roots.length !== gapBySourceItem.size) {
    throw makeError(
      `El blueprint debe cubrir exactamente las ${gapBySourceItem.size} raíces confirmadas del plan (actual: ${blueprint.roots.length}).`,
      'REMEDIATION_BLUEPRINT_INCOMPLETE'
    );
  }

  const seenRoots = new Set<string>();
  const assignedSubItems = new Map<string, string>(); // remediationItemId -> sourceItemId
  const normalizedRoots: RecoveryRootMapping[] = [];

  for (const rawRoot of blueprint.roots) {
    const sourceItemId = String(rawRoot?.sourceItemId || '').trim();
    const gap = gapBySourceItem.get(sourceItemId);
    if (!gap) {
      throw makeError(
        `La raíz ${sourceItemId} no pertenece a las brechas confirmadas del plan.`,
        'REMEDIATION_SCOPE_VIOLATION'
      );
    }
    if (seenRoots.has(sourceItemId)) {
      throw makeError(
        `La raíz ${sourceItemId} está duplicada en el recoveryBlueprint.`,
        'REMEDIATION_BLUEPRINT_INCOMPLETE'
      );
    }
    seenRoots.add(sourceItemId);

    if (!Array.isArray(rawRoot.subItems) || rawRoot.subItems.length === 0) {
      throw makeError(
        `La raíz ${sourceItemId} no tiene subítems de refuerzo asignados.`,
        'REMEDIATION_BLUEPRINT_INCOMPLETE'
      );
    }

    let weightSumBps = 0;
    const normalizedSubItems: RecoverySubItemMapping[] = [];

    for (const rawSub of rawRoot.subItems) {
      const remediationItemId = String(rawSub?.remediationItemId || '').trim();
      const targetItem = itemById.get(remediationItemId);
      if (!targetItem) {
        throw makeError(
          `El subítem ${remediationItemId} referenciado en la raíz ${sourceItemId} no existe en el taller.`,
          'REMEDIATION_BLUEPRINT_INCOMPLETE'
        );
      }

      const previousRoot = assignedSubItems.get(remediationItemId);
      if (previousRoot) {
        throw makeError(
          `El subítem ${remediationItemId} intenta acreditar dos raíces (${previousRoot} y ${sourceItemId}); cada subítem solo puede acreditar una raíz.`,
          'REMEDIATION_SUBITEM_SHARED_ACROSS_ROOTS'
        );
      }
      assignedSubItems.set(remediationItemId, sourceItemId);

      // Validar que el subítem cubra al menos un objetivo y competencia de su raíz
      const itemCurr = targetItem.curriculum;
      const overlapsCompetency = (gap.competencyIds || []).some((cid: string) =>
        itemCurr.competencyIds.includes(cid)
      );
      const overlapsObjective = (gap.learningObjectiveIds || []).some((oid: string) =>
        itemCurr.learningObjectiveIds.includes(oid)
      );
      if (!overlapsCompetency || !overlapsObjective) {
        throw makeError(
          `El subítem ${remediationItemId} no cubre los objetivos/competencias de la raíz ${sourceItemId}.`,
          'REMEDIATION_SCOPE_VIOLATION'
        );
      }

      const rawBps =
        rawSub.weightBps !== undefined
          ? Number(rawSub.weightBps)
          : rawSub.weight !== undefined
            ? Math.round(Number(rawSub.weight) * 10000)
            : NaN;

      if (!Number.isInteger(rawBps) || rawBps <= 0 || rawBps > 10000) {
        throw makeError(
          `Peso inválido para el subítem ${remediationItemId} en la raíz ${sourceItemId}.`,
          'REMEDIATION_BLUEPRINT_INCOMPLETE'
        );
      }
      weightSumBps += rawBps;
      normalizedSubItems.push({ remediationItemId, weightBps: rawBps });
    }

    if (weightSumBps !== 10000) {
      throw makeError(
        `La suma de pesos de los subítems para la raíz ${sourceItemId} debe ser exactamente 10000 bps (1.0), actual: ${weightSumBps}.`,
        'REMEDIATION_BLUEPRINT_INCOMPLETE'
      );
    }

    const eligibleLostPoints = Math.max(0, Number((gap as any).maxPoints ?? 10) - Number((gap as any).points ?? 0));
    const recoveryRateBps =
      rawRoot.recoveryRateBps !== undefined
        ? Number(rawRoot.recoveryRateBps)
        : rawRoot.recoveryRate !== undefined
          ? Math.round(Number(rawRoot.recoveryRate) * 10000)
          : 8000;

    if (!Number.isInteger(recoveryRateBps) || recoveryRateBps < 0 || recoveryRateBps > 10000) {
      throw makeError(
        `Tasa de recuperación inválida para la raíz ${sourceItemId}.`,
        'REMEDIATION_BLUEPRINT_INCOMPLETE'
      );
    }

    normalizedRoots.push({
      sourceItemId,
      eligibleLostPoints,
      recoveryRateBps,
      subItems: normalizedSubItems
    });
  }

  return {
    schemaVersion: 1,
    planId,
    sourceSessionId,
    sourceRevision,
    roots: normalizedRoots
  };
}

/**
 * Selecciona preguntas aprobadas y versionadas del banco institucional (workshop_version_items de talleres PUBLISHED)
 * que cubran cada brecha sin repetir preguntas ya vistas por el estudiante.
 */
export async function selectApprovedBankItemsForGaps(
  client: pg.PoolClient,
  tenantId: string,
  plan: RemediationPlanRecord,
  sourceWorkshopId: string,
  sourceVersionNumber: number,
  offeringScopeKey: string,
  seenItemIds: Set<string>,
  seenQuestions: Set<string>
): Promise<{
  selectedByRoot: Map<string, any>;
  missingGaps: RemediationGap[];
}> {
  const allowedCompetencyIds = new Set(plan.gaps.flatMap((g) => g.competencyIds || []));
  const allowedObjectiveIds = new Set(plan.gaps.flatMap((g) => g.learningObjectiveIds || []));
  const allowedConceptIds = new Set(plan.gaps.flatMap((g) => g.conceptIds || []));

  const bankRes = await client.query(
    `SELECT wvi.workshop_id, wvi.version_number, wvi.item_id, wvi.max_points, wvi.config
     FROM workshop_version_items wvi
     JOIN workshops w ON w.tenant_id = wvi.tenant_id AND w.id = wvi.workshop_id
     WHERE wvi.tenant_id = $1
       AND wvi.subject_id = $2
       AND w.status = 'PUBLISHED'
       AND w.offering_scope_key = $5
       AND NOT (wvi.workshop_id = $3 AND wvi.version_number = $4)
     ORDER BY wvi.workshop_id ASC, wvi.version_number DESC, wvi.phase_index ASC, wvi.item_index ASC`,
    [tenantId, plan.subjectId, sourceWorkshopId, sourceVersionNumber, offeringScopeKey]
  );

  const usedBankKeys = new Set<string>();
  const usedQuestions = new Set<string>(seenQuestions);
  const selectedByRoot = new Map<string, any>();
  const missingGaps: RemediationGap[] = [];

  for (const gap of plan.gaps) {
    let matchedItem: any = null;

    for (const row of bankRes.rows) {
      const bankKey = `${row.workshop_id}:v${row.version_number}:${row.item_id}`;
      if (usedBankKeys.has(bankKey)) continue;
      if (seenItemIds.has(row.item_id)) continue;

      const cfg = typeof row.config === 'string' ? JSON.parse(row.config) : row.config || {};
      const normQ = normalizeQuestionText(cfg.question);
      if (!normQ || usedQuestions.has(normQ)) continue;

      const curr = cfg.curriculum || {};
      const compIds: string[] = Array.isArray(curr.competencyIds) ? curr.competencyIds : [];
      const objIds: string[] = Array.isArray(curr.learningObjectiveIds) ? curr.learningObjectiveIds : [];
      const cptIds: string[] = Array.isArray(curr.conceptIds) ? curr.conceptIds : [];

      if (!compIds.length || !objIds.length || !cptIds.length) continue;

      // Debe cubrir todos los objetivos y competencias de la brecha y mantenerse dentro del scope permitido
      const coversGapCompetencies = (gap.competencyIds || []).every((cid) => compIds.includes(cid));
      const coversGapObjectives = (gap.learningObjectiveIds || []).every((oid) => objIds.includes(oid));
      const coversGapConcepts = (gap.conceptIds || []).every((cpid) => cptIds.includes(cpid));
      const staysInScope =
        compIds.every((id) => allowedCompetencyIds.has(id)) &&
        objIds.every((id) => allowedObjectiveIds.has(id)) &&
        cptIds.every((id) => allowedConceptIds.has(id));

      if (coversGapCompetencies && coversGapObjectives && coversGapConcepts && staysInScope) {
        usedBankKeys.add(bankKey);
        usedQuestions.add(normQ);
        const remItemId = `rem_bank_${gap.sourceItemId}_${row.item_id}`.slice(0, 64);
        matchedItem = {
          ...structuredClone(cfg),
          id: remItemId,
          maxPoints: Number(row.max_points || cfg.maxPoints || (gap as any).maxPoints || 10),
          curriculum: {
            competencyIds: [...compIds],
            learningObjectiveIds: [...objIds],
            conceptIds: [...cptIds],
            curriculumCriterionIds: [...(curr.curriculumCriterionIds || [])],
            criterionIds: ['crit1']
          },
          provenance: {
            source: 'MANUAL',
            status: 'EXTRACTED',
            bankWorkshopId: row.workshop_id,
            bankVersionNumber: Number(row.version_number),
            bankItemId: row.item_id
          }
        };
        break;
      }
    }

    if (matchedItem) {
      selectedByRoot.set(gap.sourceItemId, matchedItem);
    } else {
      missingGaps.push(gap);
    }
  }

  return { selectedByRoot, missingGaps };
}

export class GenerateRemediationWorkshopUseCase {
  private readonly draftService: AuthoringDraftService;
  private readonly generationService: AuthoringGenerationService;
  private readonly remediationRepo: PgRemediationRepository;

  constructor(private readonly pool: pg.Pool) {
    this.draftService = new AuthoringDraftService(pool);
    this.generationService = new AuthoringGenerationService(pool);
    this.remediationRepo = new PgRemediationRepository(pool);
  }

  async execute(
    actor: DraftActor,
    planId: string,
    options: GenerateRemediationWorkshopOptions = {},
    internal: { allowConfirmedGapsWhilePendingReview?: boolean } = {}
  ) {
    const plan = await this.remediationRepo.findById(actor.tenantId, planId);
    if (!plan) {
      throw Object.assign(new Error('Plan de refuerzo no encontrado.'), { status: 404, code: 'NOT_FOUND' });
    }
    const group=plan.policySnapshot?.remediationWorkshop;
    if(group?.groupBatchId&&group.sourceRevision===plan.sourceRevision){
      return {status:group.status,usedApprovedBankOnly:false,llmCalls:0,replayed:true,
        draft:await this.draftService.get(actor,group.draftId),operationId:null,recoveryBlueprint:group.recoveryBlueprint};
    }
    if (plan.status === 'WAITING_REVIEW' && !internal.allowConfirmedGapsWhilePendingReview) {
      throw makeError(
        'El plan tiene ítems pendientes de revisión docente y aún no puede generar taller de refuerzo.',
        'REMEDIATION_PLAN_WAITING_REVIEW',
        409
      );
    }
    if (!plan.gaps.length) {
      throw makeError(
        'El plan no tiene brechas confirmadas que requieran taller de refuerzo.',
        'REMEDIATION_NO_CONFIRMED_GAPS',
        409
      );
    }

    // Cargar contexto de la sesión origen, asignación, sección y preguntas vistas
    const sourceCtx = await withTenant(this.pool, actor.tenantId, async (client) => {
      const sesRes = await client.query(
        `SELECT s.*, a.workshop_id, a.section_id, c.teacher_id, c.subject_id AS section_subject_id,
          c.offering_id AS section_offering_id,c.scope_resolution AS section_scope_resolution,
          w.subject_id AS workshop_subject_id,w.offering_id AS workshop_offering_id,w.scope_resolution AS workshop_scope_resolution,
          sub.tutor_config, sub.grade_level
         FROM learning_sessions s
         JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
         JOIN class_sections c ON c.tenant_id = a.tenant_id AND c.id = a.section_id
         JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
         JOIN subjects sub ON sub.tenant_id = c.tenant_id AND sub.id = c.subject_id
         WHERE s.tenant_id = $1 AND s.id = $2 AND s.student_id=$3`,
        [actor.tenantId, plan.sourceSessionId, plan.studentId]
      );
      const ses = sesRes.rows[0];
      if (!ses) {
        throw Object.assign(new Error('Sesión origen no encontrada.'), { status: 404, code: 'NOT_FOUND' });
      }
      if (ses.section_subject_id !== plan.subjectId || ses.workshop_subject_id !== plan.subjectId ||
          ses.section_offering_id !== ses.workshop_offering_id || ses.section_scope_resolution !== ses.workshop_scope_resolution ||
          ses.section_scope_resolution === 'UNRESOLVED') {
        throw makeError('La sesión origen no conserva un período verificable y coherente entre materia, sección y taller.',
          'REMEDIATION_SCOPE_MISMATCH', 409);
      }
      const snapshotScope=plan.policySnapshot?.tutorScope||{};
      if ((snapshotScope.offeringId !== undefined && snapshotScope.offeringId !== (ses.section_offering_id||null)) ||
          (snapshotScope.scopeResolution !== undefined && snapshotScope.scopeResolution !== ses.section_scope_resolution)) {
        throw makeError('El contexto académico del plan no coincide con su sesión origen.', 'REMEDIATION_SCOPE_MISMATCH', 409);
      }
      ses.offering_id=ses.section_offering_id||null;
      ses.scope_resolution=ses.section_scope_resolution;
      ses.period_id=ses.period_id||null;
      const versionConfigRow=(await client.query(
        `SELECT config FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3`,
        [actor.tenantId,ses.workshop_id,ses.workshop_version_number]
      )).rows[0];
      const sourceVersionConfig=typeof versionConfigRow?.config==='string'?JSON.parse(versionConfigRow.config):versionConfigRow?.config||{};
      const sourceWorkshopLanguage=resolveWorkshopLanguage(sourceVersionConfig.language??sourceVersionConfig.lang);
      const isAdmin = actor.role === 'admin' || actor.isSuperAdmin === true;
      if (!isAdmin && ses.teacher_id !== actor.userId) {
        throw new SectionForbiddenError('Solo el docente titular de la sección puede gestionar el taller de refuerzo.');
      }

      const seenRes = await client.query(
        `SELECT wvi.item_id, wvi.config
         FROM workshop_version_items wvi
         WHERE wvi.tenant_id = $1 AND wvi.workshop_id = $2 AND wvi.version_number = $3`,
        [actor.tenantId, ses.workshop_id, ses.workshop_version_number]
      );
      const seenItemIds = new Set<string>();
      const seenQuestions = new Set<string>();
      for (const r of seenRes.rows) {
        seenItemIds.add(r.item_id);
        const cfg = typeof r.config === 'string' ? JSON.parse(r.config) : r.config || {};
        if (cfg.question) seenQuestions.add(normalizeQuestionText(cfg.question));
      }

      const tutorCfg =
        typeof ses.tutor_config === 'string' ? JSON.parse(ses.tutor_config || '{}') : ses.tutor_config || {};
      const gradeLevel = ses.grade_level || tutorCfg.gradeLevel || 'Semestre 1';

      const bankCheck = await selectApprovedBankItemsForGaps(
        client,
        actor.tenantId,
        plan,
        ses.workshop_id,
        Number(ses.workshop_version_number),
        ses.offering_id?`OFFER:${ses.offering_id}`:'NULL:LEGACY_TEMPLATE',
        seenItemIds,
        seenQuestions
      );

      // Verificar disponibilidad de fuentes cuando se requiere STRICT_DOCS
      const scope = plan.policySnapshot?.tutorScope || {};
      const knowledgeMode = options.knowledgeMode || scope.knowledgeMode || 'HYBRID';
      const knowledgeSourceIds: string[] = Array.isArray(options.knowledgeSourceIds)
        ? [...options.knowledgeSourceIds].sort()
        : Array.isArray(scope.knowledgeSourceIds)
          ? [...scope.knowledgeSourceIds].sort()
          : [];

      let verifiedSourcesCount = 0;
      let verifiedChunksCount = 0;
      let sourcesHash = 'no_sources';
      if (knowledgeSourceIds.length > 0) {
        const srcRows = await client.query(
          `SELECT s.id, s.title, COUNT(kc.id)::int AS chunk_count
           FROM knowledge_sources s
           LEFT JOIN knowledge_chunks kc ON kc.tenant_id = s.tenant_id AND kc.source_id = s.id
           WHERE s.tenant_id = $1 AND s.subject_id = $2 AND s.verified = TRUE AND s.id = ANY($3::varchar[])
           GROUP BY s.id, s.title
           ORDER BY s.id`,
          [actor.tenantId, plan.subjectId, knowledgeSourceIds]
        );
        verifiedSourcesCount = srcRows.rowCount || 0;
        verifiedChunksCount = srcRows.rows.reduce((acc, r) => acc + Number(r.chunk_count || 0), 0);
        sourcesHash = crypto
          .createHash('sha256')
          .update(canonicalAuthoringJson(srcRows.rows))
          .digest('hex');
      }

      return {
        session: ses,
        language: sourceWorkshopLanguage,
        gradeLevel,
        seenItemIds,
        seenQuestions,
        bankCheck,
        knowledgeMode,
        knowledgeSourceIds,
        verifiedSourcesCount,
        verifiedChunksCount,
        sourcesHash
      };
    });

    const recoveryRateBps = options.recoveryRateBps ?? 8000;
    const dueDate = options.dueDate ?? Date.now() + 7 * 24 * 60 * 60 * 1000;
    const existingMeta = plan.policySnapshot?.remediationWorkshop || null;

    // Comprobar replay por idempotencyKey
    if (options.idempotencyKey && existingMeta?.idempotencyKey === options.idempotencyKey) {
      if (
        existingMeta.sourceRevision !== plan.sourceRevision ||
        existingMeta.sourcesHash !== sourceCtx.sourcesHash ||
        existingMeta.knowledgeMode !== sourceCtx.knowledgeMode
      ) {
        throw makeError(
          'Las fuentes o la revisión del plan cambiaron; utiliza una nueva clave de operación.',
          'OPERATION_KEY_CONTEXT_MISMATCH',
          409
        );
      }
      const existingDraft = await this.draftService.get(actor, existingMeta.draftId);
      return {
        status: existingMeta.status || 'AWAITING_APPROVAL',
        usedApprovedBankOnly: Boolean(existingMeta.usedApprovedBankOnly),
        llmCalls: 0,
        replayed: true,
        draft: existingDraft,
        operationId: existingMeta.operationId || null,
        recoveryBlueprint: existingMeta.recoveryBlueprint
      };
    }

    const { selectedByRoot, missingGaps } = sourceCtx.bankCheck;

    // =========================================================================
    // CASO A: Banco aprobado cubre 100% de las brechas -> CERO llamadas LLM
    // =========================================================================
    if (missingGaps.length === 0) {
      const bankItems = plan.gaps.map((g) => selectedByRoot.get(g.sourceItemId)!);
      const rawBlueprint = {
        schemaVersion: 1 as const,
        planId: plan.id,
        sourceSessionId: plan.sourceSessionId,
        sourceRevision: plan.sourceRevision,
        roots: plan.gaps.map((g) => ({
          sourceItemId: g.sourceItemId,
          eligibleLostPoints: Math.max(0, Number((g as any).maxPoints ?? 10) - Number((g as any).points ?? 0)),
          recoveryRateBps,
          subItems: [
            {
              remediationItemId: selectedByRoot.get(g.sourceItemId)!.id,
              weightBps: 10000
            }
          ]
        }))
      };

      const recoveryBlueprint = validateAndNormalizeRecoveryBlueprint({
        blueprint: rawBlueprint,
        gaps: plan.gaps,
        workshopItems: bankItems,
        planId: plan.id,
        sourceSessionId: plan.sourceSessionId,
        sourceRevision: plan.sourceRevision,
        seenItemIds: sourceCtx.seenItemIds,
        seenQuestions: sourceCtx.seenQuestions
      });

      const draftPayload = {
        subjectId: plan.subjectId,
        offeringId: sourceCtx.session.offering_id || undefined,
        title: `Refuerzo Individual — Plan ${plan.id}`,
        config: {
          schemaVersion: 2,
          creationMode: 'MANUAL',
          scoringPolicy: 'QUESTION_HELP_V1',
          hintGenerationMode: 'TEACHER',
          maxHints: 3,
          knowledgeMode: sourceCtx.knowledgeMode,
          knowledgeSourceIds: sourceCtx.knowledgeSourceIds,
          academicContext: {
            subjectId: plan.subjectId,
            gradeLevel: sourceCtx.gradeLevel
          },
          rubricCriteria: [{ id: 'crit1', name: 'Superación de Brecha',
            desc: 'Demuestra el logro del aspecto pendiente con evidencia observable y coherente con el objetivo de refuerzo.', weight: 100 }],
          phases: [
            {
              id: 'phase_rem_1',
              name: 'Refuerzo Focalizado',
              items: bankItems
            }
          ]
        },
        publication: {
          targetSectionIds: [sourceCtx.session.section_id],
          recipientStudentIds: [plan.studentId],
          remediationPlanId: plan.id,
          recoveryBlueprint,
          dueDate,
          weight: 0,
          isGraded: false,
          evalMode: 'Híbrida'
        }
      };

      const draft = await this.draftService.create(actor, draftPayload);
      let preparedDraft=draft;
      try {
        const welcome=await new PedagogicalWelcomeService(this.pool).generate(actor,draft.id,{
          expectedRevision:draft.revision,
          requestId:options.idempotencyKey||`remediation_${plan.id}_${plan.sourceRevision}`
        });
        preparedDraft=welcome.draft;
      } catch(error:any) {
        await this.savePlanWorkshopMeta(actor.tenantId,plan,plan.status,{
          draftId:draft.id,draftRevision:draft.revision,operationId:null,idempotencyKey:options.idempotencyKey||null,
          sourceRevision:plan.sourceRevision,sourcesHash:sourceCtx.sourcesHash,knowledgeMode:sourceCtx.knowledgeMode,
          usedApprovedBankOnly:true,status:'WELCOME_GENERATION_FAILED',errorCode:String(error?.code||'WELCOME_GENERATION_FAILED'),
          errorMessage:String(error?.message||'No fue posible preparar la bienvenida; el borrador sigue guardado.')
        });
        throw error;
      }

      if (options.autoPublishIfBankComplete) {
        const reviewed = await this.draftService.review(actor, preparedDraft.id, preparedDraft.revision);
        const approved = await this.draftService.approve(
          actor,
          draft.id,
          reviewed.revision,
          reviewed.contentHash!
        );
        const published = await this.draftService.publish(actor, draft.id, approved.revision);
        await this.savePlanWorkshopMeta(actor.tenantId, plan, 'ACTIVE', {
          draftId: draft.id,
          draftRevision: approved.revision,
          operationId: null,
          idempotencyKey: options.idempotencyKey || null,
          sourceRevision: plan.sourceRevision,
          sourcesHash: sourceCtx.sourcesHash,
          knowledgeMode: sourceCtx.knowledgeMode,
          usedApprovedBankOnly: true,
          status: 'PUBLISHED',
          publishedWorkshopId: published.workshopId,
          publishedAssignmentId: published.assignments?.[0]?.id || null,
          recoveryBlueprint
        });
        return {
          status: 'PUBLISHED',
          usedApprovedBankOnly: true,
          llmCalls: 0,
          replayed: false,
          draft: approved,
          published,
          recoveryBlueprint
        };
      }

      const reviewed = await this.draftService.review(actor, preparedDraft.id, preparedDraft.revision);
      await this.savePlanWorkshopMeta(actor.tenantId, plan, 'AWAITING_APPROVAL', {
        draftId: draft.id,
        draftRevision: reviewed.revision,
        operationId: null,
        idempotencyKey: options.idempotencyKey || null,
        sourceRevision: plan.sourceRevision,
        sourcesHash: sourceCtx.sourcesHash,
        knowledgeMode: sourceCtx.knowledgeMode,
        usedApprovedBankOnly: true,
        status: 'READY_FOR_APPROVAL',
        recoveryBlueprint
      });

      return {
        status: 'READY_FOR_APPROVAL',
        usedApprovedBankOnly: true,
        llmCalls: 0,
        replayed: false,
        draft: reviewed,
        recoveryBlueprint
      };
    }

    // =========================================================================
    // CASO B: Faltan ítems en el banco -> Generación selectiva CT11 + Aprobación obligatoria
    // =========================================================================
    if (
      sourceCtx.knowledgeMode === 'STRICT_DOCS' &&
      (sourceCtx.knowledgeSourceIds.length === 0 ||
        sourceCtx.verifiedSourcesCount !== sourceCtx.knowledgeSourceIds.length ||
        sourceCtx.verifiedChunksCount === 0)
    ) {
      await this.savePlanWorkshopMeta(actor.tenantId, plan, plan.status, {
        status: 'BLOCKED_MISSING_SOURCES',
        missingGapIds: missingGaps.map((g) => g.sourceItemId),
        updatedAt: Date.now()
      });
      throw makeError(
        'Faltan fuentes documentales verificadas con fragmentos extraídos para generar las preguntas faltantes en modo STRICT_DOCS; no se producen preguntas genéricas.',
        'REMEDIATION_SOURCES_MISSING',
        422
      );
    }

    const prevGenCount = Number(plan.policySnapshot?.remediationGenerationCount || 0);
    const maxGen = options.maxGenerationsPerPlan ?? 3;
    if (prevGenCount >= maxGen) {
      throw makeError(
        `Se alcanzó el límite máximo de generaciones (${maxGen}) para este plan de refuerzo.`,
        'REMEDIATION_GENERATION_LIMIT_EXCEEDED',
        429
      );
    }

    const initialBankItems = plan.gaps
      .filter((g) => selectedByRoot.has(g.sourceItemId))
      .map((g) => selectedByRoot.get(g.sourceItemId)!);

    // Crear o reutilizar borrador base antes de invocar CT11
    const baseDraft = await this.draftService.create(actor, {
      subjectId: plan.subjectId,
      offeringId: sourceCtx.session.offering_id || undefined,
      title: `Refuerzo Individual — Plan ${plan.id}`,
      creationMode: 'AI',
      config: {
        schemaVersion: 2,
        creationMode: 'AI',
        language: sourceCtx.language,
        scoringPolicy: 'QUESTION_HELP_V1',
        hintGenerationMode: 'TEACHER',
        maxHints: 3,
        knowledgeMode: sourceCtx.knowledgeMode,
        knowledgeSourceIds: sourceCtx.knowledgeSourceIds,
        academicContext: {
          subjectId: plan.subjectId,
          gradeLevel: sourceCtx.gradeLevel
        },
        rubricCriteria: [{ id: 'crit1', name: 'Superación de Brecha',
          desc: 'Demuestra el logro del aspecto pendiente con evidencia observable y coherente con el objetivo de refuerzo.', weight: 100 }],
        phases: [
          {
            id: 'phase_rem_1',
            name: 'Refuerzo Focalizado',
            items: initialBankItems
          }
        ]
      },
      publication: {
        targetSectionIds: [sourceCtx.session.section_id],
        recipientStudentIds: [plan.studentId],
        remediationPlanId: plan.id,
        dueDate,
        weight: 0,
        isGraded: false,
        evalMode: 'Híbrida'
      }
    });

    const missingDescription = missingGaps
      .map(
        (g) => `Brecha de ${g.gapType||g.diagnosis}${g.componentId?` en componente ${g.componentId}`:''}${g.requirementIds?.length?` (requisitos: ${g.requirementIds.join(',')})`:''}: `+
          `competencias=[${g.competencyIds.join(',')}], objetivos=[${g.learningObjectiveIds.join(',')}], conceptos=[${g.conceptIds.join(',')}]. `+
          `${g.achievementBps!==undefined?`Logro ya demostrado ${g.achievementBps}/10000; practica exclusivamente el aspecto faltante sin volver a penalizar lo acreditado.`:''}`
      )
      .join('; ');

    const operation = await this.generationService.generate(actor, baseDraft.id, {
      scope: 'PHASES',
      targetPhaseIndex: 0,
      expectedRevision: baseDraft.revision,
      targetItemCount: missingGaps.length,
      lockedFields: ['rubricCriteria', 'academicContext', 'scoringPolicy'],
      instruction: `Generar exclusivamente ${missingGaps.length} preguntas de refuerzo focalizadas en las brechas faltantes: ${missingDescription}`,
      idempotencyKey: options.idempotencyKey
    });

    if(operation.status!=='COMPLETED'){
      await this.savePlanWorkshopMeta(actor.tenantId,plan,plan.status,{draftId:baseDraft.id,draftRevision:baseDraft.revision,operationId:operation.id,
        idempotencyKey:options.idempotencyKey||null,status:'GENERATION_INCOMPLETE',generationStatus:operation.status,error:operation.errorMessage||null});
      throw makeError('El refuerzo todavía no tiene una propuesta completa. Se conservaron el borrador y la operación para recuperar la generación.',
        'REMEDIATION_GENERATION_INCOMPLETE',503);
    }

    const rawCandidatePhases = operation.candidate?.phases || [];
    const candidateItemsFlat: any[] = rawCandidatePhases.flatMap((p: any) => p.items || []);
    const seenGeneratedQuestions=new Set<string>(sourceCtx.seenQuestions);
    for(const item of initialBankItems)seenGeneratedQuestions.add(normalizeQuestionText(item.question));
    const generatedForMissing=mapGeneratedRemediationCandidates(missingGaps,candidateItemsFlat,seenGeneratedQuestions,operation.id,operation.model);

    const allWorkshopItems = [...initialBankItems, ...generatedForMissing];
    const itemByGapRoot = new Map<string, any>();
    for (const [rootId, item] of selectedByRoot.entries()) {
      itemByGapRoot.set(rootId, item);
    }
    for (let i = 0; i < missingGaps.length; i++) {
      itemByGapRoot.set(missingGaps[i].sourceItemId, generatedForMissing[i]);
    }

    const rawBlueprint = {
      schemaVersion: 1 as const,
      planId: plan.id,
      sourceSessionId: plan.sourceSessionId,
      sourceRevision: plan.sourceRevision,
      roots: plan.gaps.map((g) => ({
        sourceItemId: g.sourceItemId,
        eligibleLostPoints: Math.max(0, Number((g as any).maxPoints ?? 10) - Number((g as any).points ?? 0)),
        recoveryRateBps,
        subItems: [
          {
            remediationItemId: itemByGapRoot.get(g.sourceItemId)!.id,
            weightBps: 10000
          }
        ]
      }))
    };

    const recoveryBlueprint = validateAndNormalizeRecoveryBlueprint({
      blueprint: rawBlueprint,
      gaps: plan.gaps,
      workshopItems: allWorkshopItems,
      planId: plan.id,
      sourceSessionId: plan.sourceSessionId,
      sourceRevision: plan.sourceRevision,
      seenItemIds: sourceCtx.seenItemIds,
      seenQuestions: sourceCtx.seenQuestions
    });

    // Actualizar borrador con ítems completos y blueprint congelado; queda pendiente de aprobación real del docente
    const updatedDraft = await this.draftService.update(actor, baseDraft.id, {
      expectedRevision: baseDraft.revision,
      subjectId: plan.subjectId,
      title: baseDraft.title,
      creationMode: 'AI',
      config: {
        ...baseDraft.config,
        phases: [
          {
            id: 'phase_rem_1',
            name: 'Refuerzo Focalizado',
            items: allWorkshopItems
          }
        ]
      },
      publication: {
        targetSectionIds: [sourceCtx.session.section_id],
        recipientStudentIds: [plan.studentId],
        remediationPlanId: plan.id,
        recoveryBlueprint,
        dueDate,
        weight: 0,
        isGraded: false,
        evalMode: 'Híbrida'
      }
    });

    await this.savePlanWorkshopMeta(
      actor.tenantId,
      plan,
      'AWAITING_APPROVAL',
      {
        draftId: updatedDraft.id,
        draftRevision: updatedDraft.revision,
        operationId: operation.id,
        idempotencyKey: options.idempotencyKey || null,
        sourceRevision: plan.sourceRevision,
        sourcesHash: sourceCtx.sourcesHash,
        knowledgeMode: sourceCtx.knowledgeMode,
        usedApprovedBankOnly: false,
        status: 'AWAITING_APPROVAL',
        recoveryBlueprint
      },
      prevGenCount + (operation.cached ? 0 : 1)
    );

    return {
      status: 'AWAITING_APPROVAL',
      usedApprovedBankOnly: false,
      llmCalls: operation.cached ? 0 : 1,
      replayed: Boolean(operation.cached),
      operation,
      draft: updatedDraft,
      recoveryBlueprint
    };
  }

  private async savePlanWorkshopMeta(
    tenantId: string,
    plan: RemediationPlanRecord,
    newStatus: RemediationPlanRecord['status'],
    workshopMeta: Record<string, any>,
    newGenerationCount?: number
  ) {
    await withTenant(this.pool, tenantId, async (client) => {
      const nextSnapshot = {
        ...(plan.policySnapshot || {}),
        remediationWorkshop: workshopMeta,
        ...(newGenerationCount !== undefined
          ? { remediationGenerationCount: newGenerationCount }
          : {})
      };
      await client.query(
        `UPDATE remediation_plans
         SET status = $3, policy_snapshot = $4
         WHERE tenant_id = $1 AND id = $2 AND source_revision=$5
           AND policy_snapshot->'remediationWorkshop'->>'groupBatchId' IS NULL`,
        [tenantId, plan.id, newStatus, JSON.stringify(nextSnapshot),plan.sourceRevision]
      );
    });
  }
}
