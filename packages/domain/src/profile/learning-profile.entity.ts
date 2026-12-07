import { ValidationError } from '../errors.js';
import type {
  LearningProfileDto,
  CompetencyProgressDto,
  CompetencyMasteryRecordDto,
  FinalEvaluationDto,
  MasteryStatus
} from '@plataforma/contracts';

export class LearningProfile {
  private competencies: Map<string, CompetencyProgressDto> = new Map();

  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly studentId: string,
    public readonly subjectId: string,
    public readonly sectionId: string,
    initialCompetencies: CompetencyProgressDto[] = [],
    public overallMasteryPercentage: number = 0,
    public updatedAt: number = Date.now()
  ) {
    this.validate();
    for (const comp of initialCompetencies) {
      this.competencies.set(comp.competencyId, comp);
    }
    if (initialCompetencies.length > 0 && overallMasteryPercentage === 0) {
      this.recalculateOverallMastery();
    }
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID del perfil es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.studentId || !this.studentId.trim()) throw new ValidationError('El ID del estudiante es obligatorio.');
    if (!this.subjectId || !this.subjectId.trim()) throw new ValidationError('El ID de la materia es obligatorio.');
    if (!this.sectionId || !this.sectionId.trim()) throw new ValidationError('El ID de la sección es obligatorio.');
  }

  static create(params: {
    id: string;
    tenantId: string;
    studentId: string;
    subjectId: string;
    sectionId: string;
    competencies?: { id: string; code: string; name: string }[];
  }): LearningProfile {
    const comps: CompetencyProgressDto[] = (params.competencies || []).map((c) => ({
      competencyId: c.id,
      competencyCode: c.code,
      competencyName: c.name,
      currentLevel: 0,
      status: 'INSUFFICIENT_EVIDENCE' as MasteryStatus,
      independentEvidenceCount: 0,
      assistedEvidenceCount: 0,
      lastAssessedAt: null,
      history: []
    }));

    return new LearningProfile(
      params.id,
      params.tenantId,
      params.studentId,
      params.subjectId,
      params.sectionId,
      comps,
      0,
      Date.now()
    );
  }

  /**
   * Actualiza el perfil a partir de una evaluación validada y gobernada.
   * Invariante fundamental (§8): La IA nunca escribe directamente como verdad final.
   */
  applyEvaluation(params: {
    evaluation: FinalEvaluationDto;
    competencyId: string;
    competencyCode: string;
    competencyName: string;
    independenceMode: 'INDEPENDENT' | 'ASSISTED';
  }): void {
    const { evaluation, competencyId, competencyCode, competencyName, independenceMode } = params;

    let comp = this.competencies.get(competencyId);
    if (!comp) {
      comp = {
        competencyId,
        competencyCode,
        competencyName,
        currentLevel: 0,
        status: 'INSUFFICIENT_EVIDENCE',
        independentEvidenceCount: 0,
        assistedEvidenceCount: 0,
        lastAssessedAt: null,
        history: []
      };
      this.competencies.set(competencyId, comp);
    }

    const isConfirmed = evaluation.status === 'PUBLISHED' || evaluation.status === 'APPROVED';
    const recordStatus: MasteryStatus = isConfirmed ? 'CONFIRMED_TEACHER' : 'AI_PROPOSAL_PENDING';
    const effectiveLevel = isConfirmed
      ? (evaluation.confirmedLevel ?? evaluation.aiProposedLevel)
      : evaluation.aiProposedLevel;
    const effectiveScore = isConfirmed
      ? (evaluation.finalScore ?? evaluation.aiSuggestedScore)
      : evaluation.aiSuggestedScore;

    if (effectiveLevel == null || effectiveScore == null) {
      return;
    }

    const record: CompetencyMasteryRecordDto = {
      id: `cmr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      evaluationId: evaluation.id,
      assignmentId: evaluation.assignmentId,
      level: effectiveLevel,
      independenceMode,
      score: effectiveScore,
      status: recordStatus,
      confirmedById: isConfirmed ? evaluation.reviewedById : undefined,
      confirmedAt: Date.now()
    };

    comp.history.push(record);
    comp.lastAssessedAt = Date.now();

    if (independenceMode === 'INDEPENDENT') {
      comp.independentEvidenceCount += 1;
    } else {
      comp.assistedEvidenceCount += 1;
    }

    if (isConfirmed) {
      comp.currentLevel = effectiveLevel;
      comp.status = 'CONFIRMED_TEACHER';
    } else if (comp.status !== 'CONFIRMED_TEACHER') {
      comp.status = 'AI_PROPOSAL_PENDING';
      comp.currentLevel = effectiveLevel;
    }

    this.recalculateOverallMastery();
    this.updatedAt = Date.now();
  }

  /**
   * Registra evidencia evaluada y actualiza el nivel de maestría directamente.
   */
  recordEvidence(
    competencyId: string,
    isConfirmed: boolean,
    level: number,
    isIndependent: boolean = true
  ): void {
    let comp = this.competencies.get(competencyId);
    if (!comp) {
      comp = {
        competencyId,
        competencyCode: competencyId,
        competencyName: competencyId,
        currentLevel: 0,
        status: 'INSUFFICIENT_EVIDENCE',
        independentEvidenceCount: 0,
        assistedEvidenceCount: 0,
        lastAssessedAt: null,
        history: []
      };
      this.competencies.set(competencyId, comp);
    }

    const status: MasteryStatus = isConfirmed ? 'CONFIRMED_TEACHER' : 'AI_PROPOSAL_PENDING';
    if (isIndependent) {
      comp.independentEvidenceCount += 1;
    } else {
      comp.assistedEvidenceCount += 1;
    }

    comp.currentLevel = level;
    comp.status = status;
    comp.lastAssessedAt = Date.now();

    this.recalculateOverallMastery();
    this.updatedAt = Date.now();
  }

  /**
   * TT07: Actualización idempotente y reconciliable por clave de publicación/revisión.
   * - Si la misma revisión ya fue aplicada, no duplica conteos ni historial.
   * - Si llega una nueva revisión de la misma evaluación, reconcilia conteos y nivel conservando la trazabilidad.
   */
  applyConfirmedRevisionUpdate(params: {
    evaluationId: string;
    assignmentId: string;
    gradeRevision: number;
    competencyId: string;
    competencyCode: string;
    competencyName: string;
    level: 0 | 1 | 2 | 3;
    score: number;
    independenceMode: 'INDEPENDENT' | 'ASSISTED';
    confirmedById?: string;
    confirmedAt?: number;
  }): boolean {
    const {
      evaluationId,
      assignmentId,
      gradeRevision,
      competencyId,
      competencyCode,
      competencyName,
      level,
      score,
      independenceMode,
      confirmedById,
      confirmedAt = Date.now()
    } = params;

    let comp = this.competencies.get(competencyId);
    if (!comp) {
      comp = {
        competencyId,
        competencyCode,
        competencyName,
        currentLevel: 0,
        status: 'INSUFFICIENT_EVIDENCE',
        independentEvidenceCount: 0,
        assistedEvidenceCount: 0,
        lastAssessedAt: null,
        history: []
      };
      this.competencies.set(competencyId, comp);
    }

    const recordId = `cmr_${evaluationId}_r${gradeRevision}_${competencyId}`;
    if (comp.history.some((h) => h.id === recordId)) {
      return false; // Replay idempotente: ya fue aplicado
    }

    // Buscar si existía una revisión previa para esta misma evaluación y competencia
    const priorForEval = [...comp.history]
      .reverse()
      .find((h) => h.evaluationId === evaluationId);

    if (priorForEval) {
      // Reconciliar conteos de evidencia sin inflar el total por una revisión de la misma entrega
      if (priorForEval.independenceMode !== independenceMode) {
        if (priorForEval.independenceMode === 'INDEPENDENT') {
          comp.independentEvidenceCount = Math.max(0, comp.independentEvidenceCount - 1);
          comp.assistedEvidenceCount += 1;
        } else {
          comp.assistedEvidenceCount = Math.max(0, comp.assistedEvidenceCount - 1);
          comp.independentEvidenceCount += 1;
        }
      }
    } else {
      if (independenceMode === 'INDEPENDENT') {
        comp.independentEvidenceCount += 1;
      } else {
        comp.assistedEvidenceCount += 1;
      }
    }

    const record: CompetencyMasteryRecordDto = {
      id: recordId,
      evaluationId,
      assignmentId,
      level,
      independenceMode,
      score,
      status: 'CONFIRMED_TEACHER',
      confirmedById,
      confirmedAt
    };

    comp.history.push(record);
    comp.currentLevel = level;
    comp.status = 'CONFIRMED_TEACHER';
    comp.lastAssessedAt = confirmedAt;

    this.recalculateOverallMastery();
    this.updatedAt = confirmedAt;
    return true;
  }

  /**
   * TT07: Registra una competencia cuyo mapeo de dominio está pendiente (sin fabricar nivel).
   */
  ensurePendingCompetency(params: {
    competencyId: string;
    competencyCode: string;
    competencyName: string;
  }): void {
    const existing = this.competencies.get(params.competencyId);
    if (!existing) {
      this.competencies.set(params.competencyId, {
        competencyId: params.competencyId,
        competencyCode: params.competencyCode,
        competencyName: params.competencyName,
        currentLevel: 0,
        status: 'INSUFFICIENT_EVIDENCE',
        independentEvidenceCount: 0,
        assistedEvidenceCount: 0,
        lastAssessedAt: null,
        history: []
      });
    }
  }

  private recalculateOverallMastery(): void {
    const list = Array.from(this.competencies.values());
    if (list.length === 0) {
      this.overallMasteryPercentage = 0;
      return;
    }
    const sumLevels = list.reduce((acc, c) => acc + (c.currentLevel / 3) * 100, 0);
    this.overallMasteryPercentage = Math.round(sumLevels / list.length);
  }

  getCompetencyProgress(competencyId: string): CompetencyProgressDto | undefined {
    return this.competencies.get(competencyId);
  }

  toDto(): LearningProfileDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      studentId: this.studentId,
      subjectId: this.subjectId,
      sectionId: this.sectionId,
      competencies: Array.from(this.competencies.values()),
      overallMasteryPercentage: this.overallMasteryPercentage,
      updatedAt: this.updatedAt
    };
  }
}
