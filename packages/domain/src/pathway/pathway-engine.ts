import type {
  MasteryLevel,
  PathwayConfigDto,
  PathwayNodeDto,
  PathwayNodeStatus,
  PathwayNodeType
} from '@plataforma/contracts';

export interface PathwayAssignmentInput {
  id: string;
  workshopId: string;
  type: 'Calificable' | 'Formativo' | string;
  isCompleted?: boolean;
  isRemedial?: boolean;
  isAdvanced?: boolean;
  prerequisiteCompetencyId?: string;
  minRequiredLevel?: MasteryLevel;
  pathwayConfig?: PathwayConfigDto;
  remediationPlanId?: string | null;
}

export interface PathwayWorkshopInput {
  id: string;
  title: string;
  config?: {
    compIds?: string[];
    competencyIds?: string[];
    pathwayConfig?: PathwayConfigDto;
  };
}

export interface StudentCompetencyMastery {
  competencyId: string;
  level: MasteryLevel | null;
  status?: 'CONFIRMED_TEACHER' | 'AI_PROPOSAL_PENDING' | 'INSUFFICIENT_EVIDENCE' | string;
}

/**
 * MEJ-03 · Motor determinista de Rutas de Aprendizaje Adaptativas.
 * Clasifica cada taller asignado en COMPLETED, RECOMMENDED (nivelación), AVAILABLE o LOCKED
 * en función de prerrequisitos y del nivel de dominio (0..3) del estudiante.
 */
export class LearningPathwayEngine {
  static computeStudentPath(
    assignments: PathwayAssignmentInput[],
    workshops: PathwayWorkshopInput[],
    studentProfile: StudentCompetencyMastery[],
    activeRemediationPlans: Array<{ id: string; competencyIds: string[]; status: string }> = []
  ): Array<PathwayNodeDto & { recommendationOrigin?: string; remediationPlanId?: string | null }> {
    return assignments.map((asg) => {
      const ws = workshops.find((w) => w.id === asg.workshopId);
      const compIds = ws?.config?.competencyIds || ws?.config?.compIds || [];
      const cfg = asg.pathwayConfig || ws?.config?.pathwayConfig;
      const compId = cfg?.competencyId || compIds[0] || '';
      const prof = studentProfile.find((p) => p.competencyId === compId);
      const isConfirmedProf = !prof?.status || prof.status === 'CONFIRMED_TEACHER';
      const level = prof && isConfirmedProf ? prof.level : null;
      const matchingPlan = activeRemediationPlans.find(
        (pl) => pl.status === 'ACTIVE' && pl.competencyIds.includes(compId)
      );

      const nodeType: PathwayNodeType = cfg?.nodeType
        ? cfg.nodeType
        : asg.isRemedial || asg.remediationPlanId
        ? 'REMEDIAL'
        : asg.isAdvanced
        ? 'ADVANCED'
        : 'CORE';

      // 1. Evaluación de prerrequisitos explícitos sobre perfil confirmado
      let prerequisitesMet = true;
      let lockReason = '';

      const prereqs = cfg?.prerequisites?.length
        ? cfg.prerequisites
        : asg.prerequisiteCompetencyId && asg.minRequiredLevel != null
        ? [{ competencyId: asg.prerequisiteCompetencyId, minLevel: asg.minRequiredLevel }]
        : [];

      for (const pre of prereqs) {
        const preProf = studentProfile.find((p) => p.competencyId === pre.competencyId);
        const preConfirmed = !preProf?.status || preProf.status === 'CONFIRMED_TEACHER';
        const current = preProf && preConfirmed ? (preProf.level ?? -1) : -1;
        if (current < pre.minLevel) {
          prerequisitesMet = false;
          lockReason = `Requiere nivel ${pre.minLevel} confirmado en competencia ${pre.competencyId}`;
          break;
        }
      }

      // 2. Regla de desbloqueo de Reto Avanzado (ADVANCED)
      if (prerequisitesMet && nodeType === 'ADVANCED' && cfg?.activateWhenLevelAtLeast != null) {
        const current = level ?? -1;
        if (current < cfg.activateWhenLevelAtLeast) {
          prerequisitesMet = false;
          lockReason = `Se desbloquea al alcanzar nivel ${cfg.activateWhenLevelAtLeast} (Independiente)`;
        }
      }

      // 3. Clasificación de estado y origen de recomendación
      let status: PathwayNodeStatus = 'AVAILABLE';
      let unlockReason = 'Disponible en tu ruta de aprendizaje';
      let recommendationOrigin = 'CORE_CURRICULUM';

      if (asg.isCompleted) {
        status = 'COMPLETED';
        unlockReason = 'Taller completado';
      } else if (!prerequisitesMet) {
        status = 'LOCKED';
        unlockReason = lockReason || 'Prerrequisitos pendientes';
      } else if (asg.remediationPlanId || matchingPlan) {
        if (nodeType === 'REMEDIAL' || asg.type === 'Formativo') {
          status = 'RECOMMENDED';
          unlockReason = 'Refuerzo activado por plan de diagnóstico de brechas confirmadas';
          recommendationOrigin = 'CONFIRMED_GAP_PLAN';
        }
      } else if (
        (nodeType === 'REMEDIAL' && level != null && level <= (cfg?.activateWhenLevelAtMost ?? 1)) ||
        (level != null && level <= 1 && asg.type === 'Formativo')
      ) {
        status = 'RECOMMENDED';
        unlockReason = 'Recomendado para reforzar la competencia según nivel confirmado';
        recommendationOrigin = 'CONFIRMED_PROFILE_LEVEL';
      } else if (nodeType === 'ADVANCED' && level === 3) {
        status = 'AVAILABLE';
        unlockReason = 'Reto avanzado desbloqueado por dominio independiente confirmado';
        recommendationOrigin = 'CONFIRMED_PROFILE_LEVEL';
      }

      return {
        assignmentId: asg.id,
        workshopId: asg.workshopId,
        title: ws?.title || 'Taller',
        type: nodeType,
        competencyId: compId,
        status,
        masteryLevelDemonstrated: level,
        prerequisitesMet,
        unlockReason,
        recommendationOrigin,
        remediationPlanId: asg.remediationPlanId || matchingPlan?.id || null
      };
    });
  }
}
