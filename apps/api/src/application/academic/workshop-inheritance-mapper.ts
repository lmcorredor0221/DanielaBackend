export type CurriculumIdKind = 'competencies' | 'learningObjectives' | 'concepts' | 'achievementCriteria' | 'knowledgeSources';

export interface WorkshopInheritanceSource {
  tenantId: string;
  workshopId: string;
  subjectId: string;
  offeringId: string;
  versionNumber: number;
  contentHash: string;
  title: string;
  config: Record<string, any>;
  publication?: Record<string, any>;
}

export interface WorkshopInheritanceTarget {
  tenantId: string;
  subjectId: string;
  offeringId: string;
}

export type WorkshopInheritanceMaps = Record<CurriculumIdKind, Record<string, string>>;

export interface WorkshopInheritanceProvenance {
  schemaVersion: 1;
  source: { tenantId: string; workshopId: string; subjectId: string; offeringId: string; versionNumber: number; contentHash: string };
  target: { tenantId: string; subjectId: string; offeringId: string };
}

export interface MappedWorkshopToOffering {
  title: string;
  subjectId: string;
  offeringId: string;
  scopeResolution: 'RESOLVED';
  config: Record<string, any>;
  publication: Record<string, any>;
  inheritanceProvenance: WorkshopInheritanceProvenance;
}

const fail = (code: string, message: string, details: Record<string, unknown> = {}): never => {
  throw Object.assign(new Error(message), { code, status: 422, ...details });
};

function mapIds(value: unknown, map: Record<string, string>, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim())) {
    return fail('INHERITANCE_REFERENCE_INVALID', `La referencia ${path} no es una lista válida.`, { path });
  }
  const mapped = value.map(id => {
    const targetId = map[id];
    if (typeof targetId !== 'string' || !targetId.trim()) {
      return fail('INHERITANCE_REFERENCE_UNMAPPED', `No existe un destino explícito para ${path}: ${id}.`, { path, sourceId: id });
    }
    return targetId;
  });
  if (new Set(mapped).size !== mapped.length) {
    return fail('INHERITANCE_REFERENCE_COLLISION', `El mapeo de ${path} colapsa referencias distintas en un mismo destino.`, { path });
  }
  return mapped;
}

function mapCurriculum(value: any, maps: WorkshopInheritanceMaps, path: string) {
  if (value == null) return;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail('INHERITANCE_REFERENCE_INVALID', `El currículo de ${path} no tiene una estructura reconocida.`, { path });
  }
  const fields: Array<[keyof WorkshopInheritanceMaps, string]> = [
    ['competencies', 'competencyIds'], ['learningObjectives', 'learningObjectiveIds'],
    ['concepts', 'conceptIds'], ['achievementCriteria', 'achievementCriterionIds']
  ];
  for (const [kind, field] of fields) {
    const result = mapIds(value[field], maps[kind], `${path}.${field}`);
    if (result !== undefined) value[field] = result;
  }
}

function mapKnowledgeSources(config: Record<string, any>, maps: WorkshopInheritanceMaps) {
  const ids = mapIds(config.knowledgeSourceIds, maps.knowledgeSources, 'knowledgeSourceIds');
  if (ids !== undefined) config.knowledgeSourceIds = ids;
  const roles = config.knowledgeSourceRoles;
  if (roles === undefined) return;
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) {
    return fail('INHERITANCE_REFERENCE_INVALID', 'knowledgeSourceRoles debe ser un mapa de roles por fuente.');
  }
  const mappedRoles: Record<string, unknown> = {};
  for (const [sourceId, role] of Object.entries(roles)) {
    const targetId = maps.knowledgeSources[sourceId];
    if (typeof targetId !== 'string' || !targetId.trim()) {
      return fail('INHERITANCE_REFERENCE_UNMAPPED', `No existe un destino explícito para knowledgeSourceRoles.${sourceId}.`, { path: 'knowledgeSourceRoles', sourceId });
    }
    if (targetId in mappedRoles) return fail('INHERITANCE_REFERENCE_COLLISION', 'Dos roles documentales apuntan a la misma fuente destino.', { path: 'knowledgeSourceRoles' });
    mappedRoles[targetId] = role;
  }
  config.knowledgeSourceRoles = mappedRoles;
}

function validateLocalActivityGraph(config: Record<string, any>) {
  const seenItems = new Set<string>();
  const seenActivities = new Set<string>();
  const allItemIds = new Set<string>();
  const allActivityIds = new Set<string>();
  const phases = Array.isArray(config.phases) ? config.phases : [];

  for (const [phaseIndex, phase] of phases.entries()) {
    const items = Array.isArray(phase?.items) ? phase.items : [];
    for (const [itemIndex, item] of items.entries()) {
      const path = `phases[${phaseIndex}].items[${itemIndex}]`;
      const itemId = item?.id;
      if (itemId != null) {
        if (typeof itemId !== 'string' || !itemId.trim() || allItemIds.has(itemId)) {
          return fail('INHERITANCE_ACTIVITY_GRAPH_INVALID', `La identidad local de pregunta en ${path} no es única.`, { path: `${path}.id` });
        }
        allItemIds.add(itemId);
      }
      const dependencyIds = item?.contextDependencyIds;
      if (dependencyIds !== undefined) {
        if (!Array.isArray(dependencyIds) || dependencyIds.some((id: unknown) => typeof id !== 'string' || !seenItems.has(id))) {
          return fail('INHERITANCE_ACTIVITY_GRAPH_INVALID', `La dependencia contextual de ${path} no apunta a una pregunta previa.`, { path: `${path}.contextDependencyIds` });
        }
      }
      const plan = item?.activityPlan;
      if (plan != null) {
        const activityId = plan.activityId;
        if (typeof activityId !== 'string' || !activityId.trim() || allActivityIds.has(activityId)) {
          return fail('INHERITANCE_ACTIVITY_GRAPH_INVALID', `La identidad de actividad en ${path} no es única.`, { path: `${path}.activityPlan.activityId` });
        }
        allActivityIds.add(activityId);
        const prerequisites = plan.prerequisiteActivityIds ?? [];
        if (!Array.isArray(prerequisites) || prerequisites.some((id: unknown) => typeof id !== 'string' || !seenActivities.has(id))) {
          return fail('INHERITANCE_ACTIVITY_GRAPH_INVALID', `Los prerrequisitos de ${path} no apuntan a una actividad previa.`, { path: `${path}.activityPlan.prerequisiteActivityIds` });
        }
        const contexts = plan.preparation?.contextActivityIds ?? [];
        if (!Array.isArray(contexts) || contexts.some((id: unknown) => typeof id !== 'string' || !seenActivities.has(id) || !prerequisites.includes(id))) {
          return fail('INHERITANCE_ACTIVITY_GRAPH_INVALID', `El contexto de preparación de ${path} no es un subconjunto de sus prerrequisitos previos.`, { path: `${path}.activityPlan.preparation.contextActivityIds` });
        }
        seenActivities.add(activityId);
      }
      if (itemId != null) seenItems.add(itemId);
    }
  }
}

/**
 * Map a published workshop snapshot to a new academic offering without mutating the source.
 * Only identifiers in the current workshop contract are remapped; period-specific tutor and
 * source authorization/bindings are owned by their dedicated rollover tasks.
 */
export function mapWorkshopToOffering(
  source: WorkshopInheritanceSource,
  target: WorkshopInheritanceTarget,
  maps: WorkshopInheritanceMaps
): MappedWorkshopToOffering {
  if (!source || !target || !maps || typeof source.config !== 'object' || Array.isArray(source.config)) {
    return fail('INHERITANCE_SOURCE_INVALID', 'El snapshot fuente, la oferta destino y los mapas son obligatorios.');
  }
  if (!source.tenantId || source.tenantId !== target.tenantId) {
    return fail('INHERITANCE_TENANT_MISMATCH', 'La herencia sólo puede ocurrir dentro de la misma institución.');
  }
  if (!source.subjectId || source.subjectId !== target.subjectId) {
    return fail('INHERITANCE_SUBJECT_MISMATCH', 'La materia origen y destino deben ser la misma entidad académica.');
  }
  if (!source.offeringId || !target.offeringId || source.offeringId === target.offeringId) {
    return fail('INHERITANCE_OFFERING_INVALID', 'La edición destino debe ser diferente y estar identificada explícitamente.');
  }
  if (!Number.isInteger(source.versionNumber) || source.versionNumber < 1 || !/^[a-f0-9]{64}$/i.test(source.contentHash || '')) {
    return fail('INHERITANCE_SOURCE_SNAPSHOT_INVALID', 'La versión fuente debe ser inmutable y tener un hash SHA-256 válido.');
  }
  for (const kind of ['competencies','learningObjectives','concepts','achievementCriteria','knowledgeSources'] as const) {
    if (!maps[kind] || typeof maps[kind] !== 'object' || Array.isArray(maps[kind])) {
      return fail('INHERITANCE_MAP_INVALID', `Falta el mapa explícito de ${kind}.`, { path: kind });
    }
  }

  const config = structuredClone(source.config);
  const competencyIds = mapIds(config.competencyIds, maps.competencies, 'competencyIds');
  if (competencyIds !== undefined) config.competencyIds = competencyIds;
  const compIds = mapIds(config.compIds, maps.competencies, 'compIds');
  if (compIds !== undefined) config.compIds = compIds;
  mapCurriculum(config.curriculumFocus, maps, 'curriculumFocus');
  mapKnowledgeSources(config, maps);
  for (const [phaseIndex, phase] of (Array.isArray(config.phases) ? config.phases : []).entries()) {
    for (const [itemIndex, item] of (Array.isArray(phase?.items) ? phase.items : []).entries()) {
      mapCurriculum(item?.curriculum, maps, `phases[${phaseIndex}].items[${itemIndex}].curriculum`);
    }
  }
  validateLocalActivityGraph(config);
  // These server-owned snapshots become stale as soon as the edition changes.
  delete config.pedagogicalReview;
  delete config.pedagogicalWelcome;
  delete config.assessmentPolicySnapshot;
  delete config.contextSnapshot;

  const publication = structuredClone(source.publication || {});
  publication.targetSectionIds = [];
  publication.recipientStudentIds = [];
  delete publication.dueDate;
  delete publication.notify;

  return {
    title: source.title,
    subjectId: target.subjectId,
    offeringId: target.offeringId,
    scopeResolution: 'RESOLVED',
    config,
    publication,
    inheritanceProvenance: {
      schemaVersion: 1,
      source: {
        tenantId: source.tenantId, workshopId: source.workshopId, subjectId: source.subjectId,
        offeringId: source.offeringId, versionNumber: source.versionNumber, contentHash: source.contentHash.toLowerCase()
      },
      target: { tenantId: target.tenantId, subjectId: target.subjectId, offeringId: target.offeringId }
    }
  };
}
