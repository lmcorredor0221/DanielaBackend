import type pg from 'pg';

export type CurriculumKind = 'concepts' | 'objectives' | 'criteria';
export interface CurriculumScope { offeringId: string | null; scopeResolution: 'LEGACY_TEMPLATE' | 'RESOLVED'; }

const scopeKey = (scope: CurriculumScope) => scope.offeringId ? `OFFER:${scope.offeringId}` : `NULL:${scope.scopeResolution}`;
const relationTables = {
  concepts: { competency: ['competency_concepts', 'concept_id', 'competency_id'] },
  objectives: {
    competency: ['objective_competencies', 'objective_id', 'competency_id'],
    concept: ['objective_concepts', 'objective_id', 'concept_id']
  },
  criteria: {
    competency: ['criterion_competencies', 'criterion_id', 'competency_id'],
    objective: ['criterion_objectives', 'criterion_id', 'objective_id'],
    concept: ['criterion_concepts', 'criterion_id', 'concept_id']
  }
} as const;

function ids(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 120 || value.some(id => typeof id !== 'string' || !id.trim() || id.length > 64)
    || new Set(value).size !== value.length) throw Object.assign(new Error(`${label}: identificadores inválidos o repetidos.`), { status: 422, code: 'INVALID_CURRICULUM_RELATION' });
  return value;
}

async function assertTargets(client: pg.PoolClient, table: string, tenantId: string, subjectId: string, key: string, targetIds: string[]) {
  if (!targetIds.length) return;
  const result = await client.query(`SELECT id FROM ${table} WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND id=ANY($4::varchar[]) AND retired_at IS NULL`,
    [tenantId, subjectId, key, targetIds]);
  if (result.rowCount !== targetIds.length) throw Object.assign(new Error('Una o más relaciones pertenecen a otra institución, materia o edición, o ya fueron retiradas.'), { status: 422, code: 'INVALID_CURRICULUM_RELATION' });
}

async function replaceRelation(client: pg.PoolClient, args: {
  tenantId: string; subjectId: string; key: string; sourceId: string; sourceColumn: string; targetColumn: string;
  table: string; targets: string[]; revision: number; actorId: string; role?: 'LEARNING_ASSESSMENT' | 'CONTEXT';
}) {
  const { tenantId, subjectId, key, sourceId, sourceColumn, targetColumn, table, targets, revision, actorId, role } = args;
  const params = [tenantId, subjectId, key, sourceId];
  const rolePredicate = table === 'criterion_concepts' ? ` AND relation_role='${role || 'LEARNING_ASSESSMENT'}'` : '';
  await client.query(`UPDATE ${table} SET status='RETIRED',revision=$5 WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND ${sourceColumn}=$4 AND status='ACTIVE'${rolePredicate}`, [...params, revision]);
  for (const targetId of targets) {
    if (table === 'criterion_concepts') {
      await client.query(`INSERT INTO ${table}(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn},relation_role,origin,status,revision,approved_by_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,'EXPLICIT','ACTIVE',$7,$8,$9)
        ON CONFLICT(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn},relation_role) DO UPDATE SET
          origin='EXPLICIT',evidence=NULL,confidence=NULL,status='ACTIVE',revision=EXCLUDED.revision,approved_by_id=EXCLUDED.approved_by_id`,
      [...params, targetId, role || 'LEARNING_ASSESSMENT', revision, actorId, Date.now()]);
    } else {
      await client.query(`INSERT INTO ${table}(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn},origin,status,revision,approved_by_id,created_at)
        VALUES($1,$2,$3,$4,$5,'EXPLICIT','ACTIVE',$6,$7,$8)
        ON CONFLICT(tenant_id,subject_id,offering_scope_key,${sourceColumn},${targetColumn}) DO UPDATE SET
          origin='EXPLICIT',evidence=NULL,confidence=NULL,status='ACTIVE',revision=EXCLUDED.revision,approved_by_id=EXCLUDED.approved_by_id`,
      [...params, targetId, revision, actorId, Date.now()]);
    }
  }
}

export async function applyCurriculumRelations(client: pg.PoolClient, input: {
  tenantId: string; subjectId: string; scope: CurriculumScope; kind: CurriculumKind; entryId: string; actorId: string;
  expectedRevision?: number; relations: { competencyIds?: unknown; conceptIds?: unknown; objectiveIds?: unknown; contextConceptIds?: unknown };
}) {
  const { tenantId, subjectId, scope, kind, entryId, actorId } = input;
  const key = scopeKey(scope);
  const entryTable = kind === 'concepts' ? 'concepts' : kind === 'objectives' ? 'learning_objectives' : 'curriculum_criteria';
  const entry = await client.query(`SELECT id FROM ${entryTable} WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND id=$4 AND retired_at IS NULL FOR UPDATE`, [tenantId, subjectId, key, entryId]);
  if (!entry.rowCount) throw Object.assign(new Error('El elemento curricular ya no está en este catálogo.'), { status: 404, code: 'NOT_FOUND' });
  await client.query(`INSERT INTO curriculum_revisions(tenant_id,subject_id,offering_scope_key,revision,updated_at) VALUES($1,$2,$3,0,$4) ON CONFLICT DO NOTHING`, [tenantId, subjectId, key, Date.now()]);
  const revisionRow = (await client.query(`SELECT revision FROM curriculum_revisions WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 FOR UPDATE`, [tenantId, subjectId, key])).rows[0];
  const currentRevision = Number(revisionRow.revision);
  if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
    throw Object.assign(new Error('El catálogo cambió mientras editabas. Recárgalo antes de guardar.'), { status: 409, code: 'CURRICULUM_REVISION_CONFLICT', currentRevision });
  }

  const competencyIds = input.relations.competencyIds === undefined ? undefined : ids(input.relations.competencyIds, 'Competencias');
  const conceptIds = input.relations.conceptIds === undefined ? undefined : ids(input.relations.conceptIds, 'Conceptos');
  const objectiveIds = input.relations.objectiveIds === undefined ? undefined : ids(input.relations.objectiveIds, 'Objetivos');
  const contextConceptIds = input.relations.contextConceptIds === undefined ? undefined : ids(input.relations.contextConceptIds, 'Conceptos de contexto');
  const keyTables = { competencies: 'competencies', concepts: 'concepts', objectives: 'learning_objectives', criteria: 'curriculum_criteria' };
  if (competencyIds) await assertTargets(client, keyTables.competencies, tenantId, subjectId, key, competencyIds);
  if (conceptIds) await assertTargets(client, keyTables.concepts, tenantId, subjectId, key, conceptIds);
  if (contextConceptIds) await assertTargets(client, keyTables.concepts, tenantId, subjectId, key, contextConceptIds);
  if (objectiveIds) await assertTargets(client, keyTables.objectives, tenantId, subjectId, key, objectiveIds);
  const nextRevision = currentRevision + 1;
  const maps = relationTables[kind] as Record<string, readonly [string, string, string]>;
  if (competencyIds !== undefined && maps.competency) {
    const [table, sourceColumn, targetColumn] = maps.competency;
    await replaceRelation(client, { tenantId, subjectId, key, sourceId: entryId, sourceColumn, targetColumn, table, targets: competencyIds, revision: nextRevision, actorId });
  }
  if (conceptIds !== undefined && maps.concept) {
    const [table, sourceColumn, targetColumn] = maps.concept;
    await replaceRelation(client, { tenantId, subjectId, key, sourceId: entryId, sourceColumn, targetColumn, table, targets: conceptIds, revision: nextRevision, actorId });
  }
  if (contextConceptIds !== undefined && kind === 'criteria') {
    const [table, sourceColumn, targetColumn] = relationTables.criteria.concept;
    await replaceRelation(client, { tenantId, subjectId, key, sourceId: entryId, sourceColumn, targetColumn, table, targets: contextConceptIds, revision: nextRevision, actorId, role: 'CONTEXT' });
  }
  if (objectiveIds !== undefined && maps.objective) {
    const [table, sourceColumn, targetColumn] = maps.objective;
    await replaceRelation(client, { tenantId, subjectId, key, sourceId: entryId, sourceColumn, targetColumn, table, targets: objectiveIds, revision: nextRevision, actorId });
  }
  await client.query(`UPDATE curriculum_revisions SET revision=$4,updated_by_id=$5,updated_at=$6 WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,
    [tenantId, subjectId, key, nextRevision, actorId, Date.now()]);
  return nextRevision;
}

export async function listCurriculumCatalog(client: pg.PoolClient, input: { tenantId: string; subjectId: string; scope: CurriculumScope }) {
  const { tenantId, subjectId, scope } = input;
  const key = scopeKey(scope);
  const competencies = await client.query(`SELECT id,tenant_id AS "tenantId",subject_id AS "subjectId",name,description,offering_id AS "offeringId",scope_resolution AS "scopeResolution",retired_at AS "retiredAt" FROM competencies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND retired_at IS NULL ORDER BY id`, [tenantId, subjectId, key]);
  const concepts = await client.query(`SELECT c.id,c.tenant_id AS "tenantId",c.subject_id AS "subjectId",c.name AS text,c.description,c.offering_id AS "offeringId",c.scope_resolution AS "scopeResolution",
      COALESCE(array_agg(DISTINCT r.competency_id) FILTER (WHERE r.status='ACTIVE'),ARRAY[]::varchar[]) AS "competencyIds"
      FROM concepts c LEFT JOIN competency_concepts r ON r.tenant_id=c.tenant_id AND r.subject_id=c.subject_id AND r.offering_scope_key=c.offering_scope_key AND r.concept_id=c.id
      WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.offering_scope_key=$3 AND c.retired_at IS NULL GROUP BY c.id ORDER BY c.id`, [tenantId, subjectId, key]);
  const objectives = await client.query(`SELECT o.id,o.tenant_id AS "tenantId",o.subject_id AS "subjectId",o.text,o.offering_id AS "offeringId",o.scope_resolution AS "scopeResolution",
      COALESCE(array_agg(DISTINCT c.competency_id) FILTER (WHERE c.status='ACTIVE'),ARRAY[]::varchar[]) AS "competencyIds",
      COALESCE(array_agg(DISTINCT k.concept_id) FILTER (WHERE k.status='ACTIVE'),ARRAY[]::varchar[]) AS "conceptIds"
      FROM learning_objectives o LEFT JOIN objective_competencies c ON c.tenant_id=o.tenant_id AND c.subject_id=o.subject_id AND c.offering_scope_key=o.offering_scope_key AND c.objective_id=o.id
      LEFT JOIN objective_concepts k ON k.tenant_id=o.tenant_id AND k.subject_id=o.subject_id AND k.offering_scope_key=o.offering_scope_key AND k.objective_id=o.id
      WHERE o.tenant_id=$1 AND o.subject_id=$2 AND o.offering_scope_key=$3 AND o.retired_at IS NULL GROUP BY o.id ORDER BY o.id`, [tenantId, subjectId, key]);
  const criteria = await client.query(`SELECT c.id,c.tenant_id AS "tenantId",c.subject_id AS "subjectId",c.text,c.offering_id AS "offeringId",c.scope_resolution AS "scopeResolution",
      COALESCE(array_agg(DISTINCT cc.competency_id) FILTER (WHERE cc.status='ACTIVE'),ARRAY[]::varchar[]) AS "competencyIds",
      COALESCE(array_agg(DISTINCT co.objective_id) FILTER (WHERE co.status='ACTIVE'),ARRAY[]::varchar[]) AS "objectiveIds",
      COALESCE(array_agg(DISTINCT cn.concept_id) FILTER (WHERE cn.status='ACTIVE' AND cn.relation_role='LEARNING_ASSESSMENT'),ARRAY[]::varchar[]) AS "conceptIds",
      COALESCE(array_agg(DISTINCT cn.concept_id) FILTER (WHERE cn.status='ACTIVE' AND cn.relation_role='CONTEXT'),ARRAY[]::varchar[]) AS "contextConceptIds"
      FROM curriculum_criteria c LEFT JOIN criterion_competencies cc ON cc.tenant_id=c.tenant_id AND cc.subject_id=c.subject_id AND cc.offering_scope_key=c.offering_scope_key AND cc.criterion_id=c.id
      LEFT JOIN criterion_objectives co ON co.tenant_id=c.tenant_id AND co.subject_id=c.subject_id AND co.offering_scope_key=c.offering_scope_key AND co.criterion_id=c.id
      LEFT JOIN criterion_concepts cn ON cn.tenant_id=c.tenant_id AND cn.subject_id=c.subject_id AND cn.offering_scope_key=c.offering_scope_key AND cn.criterion_id=c.id
      WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.offering_scope_key=$3 AND c.retired_at IS NULL GROUP BY c.id ORDER BY c.id`, [tenantId, subjectId, key]);
  const revision = await client.query(`SELECT revision FROM curriculum_revisions WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`, [tenantId, subjectId, key]);
  const sources = await client.query(`SELECT id,kind,citation,evidence,confidence,source_file_id AS "sourceFileId",created_at AS "createdAt" FROM curriculum_catalog_sources WHERE tenant_id=$1 AND subject_id=$2 AND offering_id IS NOT DISTINCT FROM $3 AND retired_at IS NULL ORDER BY created_at DESC,id LIMIT 200`, [tenantId, subjectId, scope.offeringId]);
  return { competencies: competencies.rows, concepts: concepts.rows, objectives: objectives.rows, curriculumCriteria: criteria.rows,
    revision: Number(revision.rows[0]?.revision ?? 0), sources: sources.rows };
}
