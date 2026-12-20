import crypto from 'node:crypto';
import type pg from 'pg';
import {
  LearningProfile,
  deriveCompetencyMasteryFromPublished,
  type DiagnosableWorkshopItem
} from '@plataforma/domain';
import type { CompetencyProgressDto } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';
import { PgItemResultRepository } from '../../infrastructure/pg/item-result.repo.js';
import { ensureRemediationPlanInTransaction } from '../remediation/create-plan.js';

export interface UpdateLearningProfileParams {
  tenantId: string;
  evaluationId: string;
  sessionId: string;
  assignmentId: string;
  studentId: string;
  sectionId: string;
  subjectId?: string;
  gradeRevision: number;
  scoringPolicy: string;
  confirmedLevel?: number | null;
  finalScore?: number | null;
  confirmedById?: string;
  confirmedCompetencyMapping?: Record<
    string,
    { level: 0 | 1 | 2 | 3; score: number; independenceMode?: 'INDEPENDENT' | 'ASSISTED' }
  >;
}

async function loadProfileInTransaction(
  client: pg.PoolClient,
  tenantId: string,
  studentId: string,
  sectionId: string,
  subjectId: string
): Promise<LearningProfile> {
  const profRes = await client.query(
    'SELECT * FROM learning_profiles WHERE tenant_id = $1 AND student_id = $2 AND section_id = $3 FOR UPDATE',
    [tenantId, studentId, sectionId]
  );

  if (profRes.rowCount && profRes.rows[0]) {
    const row = profRes.rows[0];
    const cmrRes = await client.query(
      `SELECT cmr.*, c.code AS comp_code, c.name AS comp_name
       FROM competency_mastery_records cmr
       LEFT JOIN competencies c ON c.id = cmr.competency_id AND c.tenant_id = cmr.tenant_id
       WHERE cmr.tenant_id = $1 AND cmr.profile_id = $2`,
      [tenantId, row.id]
    );
    const comps: CompetencyProgressDto[] = cmrRes.rows.map((r) => ({
      competencyId: r.competency_id,
      competencyCode: r.comp_code ?? r.competency_id,
      competencyName: r.comp_name ?? r.competency_id,
      currentLevel: (r.current_level === null ? null : Number(r.current_level)) as any,
      status: r.status,
      independentEvidenceCount: Number(r.independent_evidence_count),
      assistedEvidenceCount: Number(r.assisted_evidence_count),
      lastAssessedAt: r.last_assessed_at ? Number(r.last_assessed_at) : null,
      history: typeof r.history === 'string' ? JSON.parse(r.history) : r.history || []
    }));

    return new LearningProfile(
      row.id,
      row.tenant_id,
      row.student_id,
      row.subject_id,
      row.section_id,
      comps,
      Number(row.overall_mastery_percentage),
      Number(row.updated_at)
    );
  }

  const rawProfileId = `prof_${studentId}_${sectionId}`;
  const profileId = rawProfileId.length <= 64
    ? rawProfileId
    : `prof_${crypto.createHash('sha256').update(rawProfileId).digest('hex').slice(0, 59)}`;
  return LearningProfile.create({
    id: profileId,
    tenantId,
    studentId,
    subjectId,
    sectionId,
    competencies: []
  });
}

async function saveProfileInTransaction(
  client: pg.PoolClient,
  profile: LearningProfile
): Promise<void> {
  await client.query(
    `INSERT INTO learning_profiles (
      id, tenant_id, student_id, subject_id, section_id,
      overall_mastery_percentage, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (tenant_id, student_id, section_id) DO UPDATE SET
      overall_mastery_percentage = EXCLUDED.overall_mastery_percentage,
      updated_at = EXCLUDED.updated_at`,
    [
      profile.id,
      profile.tenantId,
      profile.studentId,
      profile.subjectId,
      profile.sectionId,
      profile.overallMasteryPercentage,
      profile.updatedAt
    ]
  );

  const dto = profile.toDto();
  for (const comp of dto.competencies) {
    const rawCmrId = `cmr_${profile.id}_${comp.competencyId}`;
    const cmrId =
      rawCmrId.length <= 64
        ? rawCmrId
        : `cmr_${crypto.createHash('md5').update(rawCmrId).digest('hex')}`;

    await client.query(
      `INSERT INTO competency_mastery_records (
        id, tenant_id, profile_id, competency_id, current_level,
        status, independent_evidence_count, assisted_evidence_count,
        last_assessed_at, history
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (id) DO UPDATE SET
        current_level = EXCLUDED.current_level,
        status = EXCLUDED.status,
        independent_evidence_count = EXCLUDED.independent_evidence_count,
        assisted_evidence_count = EXCLUDED.assisted_evidence_count,
        last_assessed_at = EXCLUDED.last_assessed_at,
        history = EXCLUDED.history`,
      [
        cmrId,
        profile.tenantId,
        profile.id,
        comp.competencyId,
        comp.currentLevel,
        comp.status,
        comp.independentEvidenceCount,
        comp.assistedEvidenceCount,
        comp.lastAssessedAt,
        JSON.stringify(comp.history)
      ]
    );
  }
}

export async function updateLearningProfileInTransaction(
  client: pg.PoolClient,
  params: UpdateLearningProfileParams
) {
  const { tenantId, studentId, sectionId, assignmentId, sessionId, evaluationId, gradeRevision } =
    params;

  const asgRes = await client.query(
    `SELECT a.workshop_id, a.section_id, w.subject_id, w.config AS workshop_config,
            wv.config AS version_config, cs.offering_id, cs.scope_resolution,
            cs.period_id, ats.offering_mode
     FROM workshop_assignments a
     JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
     JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
     LEFT JOIN academic_tenant_settings ats ON ats.tenant_id=a.tenant_id
     LEFT JOIN learning_sessions ls ON ls.tenant_id=a.tenant_id AND ls.assignment_id=a.id
       AND ls.id=$4 AND ls.student_id=$5
     LEFT JOIN workshop_versions wv ON wv.tenant_id = a.tenant_id
       AND wv.workshop_id = a.workshop_id
       AND wv.version_number = COALESCE(ls.workshop_version_number,a.published_version_number)
     WHERE a.tenant_id = $1 AND a.id = $2 AND a.section_id=$3`,
    [tenantId, assignmentId, sectionId, sessionId, studentId]
  );
  const asgRow = asgRes.rows[0];
  if (asgRow && params.subjectId && params.subjectId !== asgRow.subject_id) {
    throw Object.assign(new Error('La materia de la evaluación no coincide con la sección de la asignación.'), { status: 409, code: 'ACADEMIC_SECTION_OFFERING_MISMATCH' });
  }
  const subjectId = params.subjectId || asgRow?.subject_id || 'general';
  const rawCfg = asgRow?.version_config || asgRow?.workshop_config || {};
  const workshopConfig = typeof rawCfg === 'string' ? JSON.parse(rawCfg) : rawCfg;
  const itemRows = params.scoringPolicy === 'QUESTION_HELP_V1'
    ? await PgItemResultRepository.list(client, tenantId, sessionId) : [];
  const configCompetencyIds = [
    ...(Array.isArray(workshopConfig.competencyIds) ? workshopConfig.competencyIds : []),
    ...(Array.isArray(workshopConfig.compIds) ? workshopConfig.compIds : []),
    ...itemRows.flatMap(row => Array.isArray(row.config?.curriculum?.competencyIds) ? row.config.curriculum.competencyIds : []),
    ...Object.keys(params.confirmedCompetencyMapping || {})
  ].map(String).filter(Boolean);
  const isResolvedOffering = asgRow?.scope_resolution === 'RESOLVED' && Boolean(asgRow.offering_id);
  const isLegacyTemplate = asgRow?.scope_resolution === 'LEGACY_TEMPLATE' && asgRow.offering_id == null;
  const requestedCompetencyIds = [...new Set(configCompetencyIds)];
  const candidateQuery = isResolvedOffering
    ? requestedCompetencyIds.length ? await client.query(
      `SELECT id,code,name,offering_id,scope_resolution FROM competencies
       WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND scope_resolution='RESOLVED'
         AND id=ANY($4::varchar[])`,
      [tenantId, subjectId, asgRow.offering_id, requestedCompetencyIds]
    ) : { rows: [] }
    : isLegacyTemplate
      ? requestedCompetencyIds.length ? await client.query(
        `SELECT id,code,name,offering_id,scope_resolution FROM competencies
         WHERE tenant_id=$1 AND subject_id=$2 AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'
           AND id=ANY($3::varchar[])`,
        [tenantId, subjectId, requestedCompetencyIds]
      ) : await client.query(
        `SELECT id,code,name,offering_id,scope_resolution FROM competencies
         WHERE tenant_id=$1 AND subject_id=$2 AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'`,
        [tenantId, subjectId]
      )
      : { rows: [] };
  const knownCompetencyIds = requestedCompetencyIds.length
    ? await client.query('SELECT id FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND id=ANY($3::varchar[])',
      [tenantId, subjectId, requestedCompetencyIds])
    : { rows: [] };
  const compMeta = new Map<string, { code: string; name: string }>();
  for (const r of candidateQuery.rows) {
    compMeta.set(r.id, { code: r.code || r.id, name: r.name || r.id });
  }

  // Legacy versions may contain competency identifiers that predate the
  // catalog table; retain those only for explicit LEGACY_TEMPLATE sections.
  const knownIds = new Set(knownCompetencyIds.rows.map(row => String(row.id)));
  const unknownLegacyIds = isLegacyTemplate
    ? requestedCompetencyIds.filter(id => !knownIds.has(id))
    : [];
  const workshopCompetencyIds: string[] = [...new Set([...compMeta.keys(), ...unknownLegacyIds])];

  let diagnosableItems: DiagnosableWorkshopItem[] = [];
  if (params.scoringPolicy === 'QUESTION_HELP_V1') {
    const allowedIds = new Set(workshopCompetencyIds);
    diagnosableItems = itemRows.map((row) => ({
      itemId: row.item_id,
      status: row.status,
      highestDeliveredLevel: Number(row.highest_delivered_level) as 0 | 1 | 2 | 3,
      cycleIndex: Number(row.cycle_index) as 0 | 1 | 2 | 3,
      evidenceId: row.evidence_id || null,
      maxPoints: Number(row.max_points),
      points: row.points === null ? null : Number(row.points),
      componentScoring:row.verification?.componentScoring||null,
      curriculum: {
        ...(row.config?.curriculum || {}),
        competencyIds: Array.isArray(row.config?.curriculum?.competencyIds)
          ? row.config.curriculum.competencyIds.map(String).filter((id: string) => allowedIds.has(id))
          : workshopCompetencyIds,
        learningObjectiveIds: row.config?.curriculum?.learningObjectiveIds || [],
        conceptIds: row.config?.curriculum?.conceptIds || [],
        criterionIds: row.config?.curriculum?.criterionIds || []
      }
    }));
  }

  const allowedIds = new Set(workshopCompetencyIds);
  const confirmedCompetencyMapping = params.confirmedCompetencyMapping
    ? Object.fromEntries(Object.entries(params.confirmedCompetencyMapping).filter(([id]) => allowedIds.has(id)))
    : undefined;

  const derived = deriveCompetencyMasteryFromPublished({
    scoringPolicy: params.scoringPolicy,
    items: diagnosableItems,
    workshopCompetencyIds,
    manualGlobalLevel: params.confirmedLevel,
    manualGlobalScore: params.finalScore,
    confirmedCompetencyMapping
  });

  const profile = await loadProfileInTransaction(
    client,
    tenantId,
    studentId,
    sectionId,
    subjectId
  );

  const appliedCompetencyIds: string[] = [];
  for (const upd of derived.updates) {
    const meta = compMeta.get(upd.competencyId) || {
      code: upd.competencyId,
      name: upd.competencyId
    };
    const changed = profile.applyConfirmedRevisionUpdate({
      evaluationId,
      assignmentId,
      gradeRevision,
      competencyId: upd.competencyId,
      competencyCode: meta.code,
      competencyName: meta.name,
      level: upd.level,
      score: upd.score,
      independenceMode: upd.independenceMode,
      confirmedById: params.confirmedById
    });
    if (changed) {
      appliedCompetencyIds.push(upd.competencyId);
    }
  }

  for (const pendingId of derived.pendingUnmappedCompetencyIds) {
    const meta = compMeta.get(pendingId) || { code: pendingId, name: pendingId };
    profile.ensurePendingCompetency({
      competencyId: pendingId,
      competencyCode: meta.code,
      competencyName: meta.name
    });
  }

  await saveProfileInTransaction(client, profile);

  if (params.scoringPolicy === 'QUESTION_HELP_V1') {
    await ensureRemediationPlanInTransaction(client, tenantId, sessionId, {publication:true});
  }

  return {
    profile: profile.toDto(),
    appliedCompetencyIds,
    pendingUnmappedCompetencyIds: derived.pendingUnmappedCompetencyIds
  };
}

export class UpdateLearningProfileFromPublicationUseCase {
  constructor(private readonly pool: pg.Pool) {}

  async execute(params: UpdateLearningProfileParams) {
    return withTenant(this.pool, params.tenantId, (client) =>
      updateLearningProfileInTransaction(client, params)
    );
  }
}
