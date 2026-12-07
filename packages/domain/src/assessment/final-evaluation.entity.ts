import { ValidationError } from '../errors.js';
import type { FinalEvaluationDto, EvaluationMode, EvaluationStatus } from '@plataforma/contracts';

export class FinalEvaluation {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly assignmentId: string,
    public readonly studentId: string,
    public readonly sessionId: string,
    public readonly evalMode: EvaluationMode,
    public status: EvaluationStatus,
    public readonly aiProposedLevel: number | null,
    public readonly aiConfidence: number,
    public readonly aiSuggestedScore: number | null,
    public readonly aiRationale: string,
    public confirmedLevel: number | null = null,
    public finalScore: number | null = null,
    public teacherNote?: string,
    public reviewedById?: string | null,
    public reviewedAt?: number | null,
    public readonly createdAt: number = Date.now()
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de evaluación es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.studentId || !this.studentId.trim()) throw new ValidationError('El ID del estudiante es obligatorio.');
  }

  static createFromProposal(params: {
    id: string;
    tenantId: string;
    assignmentId: string;
    studentId: string;
    sessionId: string;
    evalMode: EvaluationMode;
    aiProposedLevel: number | null;
    aiConfidence: number;
    aiSuggestedScore: number | null;
    aiRationale: string;
    minConfidence?: number;
    autoPublishEnabled?: boolean;
  }): FinalEvaluation {
    const minConf = params.minConfidence ?? 75;
    const isAutoApproved =
      params.evalMode === 'Automática' &&
      params.aiConfidence >= minConf &&
      params.aiSuggestedScore != null &&
      params.autoPublishEnabled === true;

    return new FinalEvaluation(
      params.id,
      params.tenantId,
      params.assignmentId,
      params.studentId,
      params.sessionId,
      params.evalMode,
      isAutoApproved ? 'PUBLISHED' : 'PENDING_REVIEW',
      params.aiProposedLevel,
      params.aiConfidence,
      params.aiSuggestedScore,
      params.aiRationale,
      isAutoApproved ? params.aiProposedLevel : null,
      isAutoApproved ? params.aiSuggestedScore : null,
      isAutoApproved ? 'Aprobada automáticamente por superar confianza mínima' : undefined,
      isAutoApproved ? 'SYSTEM' : null,
      isAutoApproved ? Date.now() : null,
      Date.now()
    );
  }

  static createFailedTechnical(params: {
    id: string;
    tenantId: string;
    assignmentId: string;
    studentId: string;
    sessionId: string;
    evalMode: EvaluationMode;
    errorMessage: string;
  }): FinalEvaluation {
    return new FinalEvaluation(
      params.id,
      params.tenantId,
      params.assignmentId,
      params.studentId,
      params.sessionId,
      params.evalMode,
      'FAILED_TECHNICAL',
      null,
      0,
      null,
      params.errorMessage,
      null,
      null,
      `Error técnico al evaluar evidencia: ${params.errorMessage}`,
      null,
      null,
      Date.now()
    );
  }

  approve(teacherId: string, note?: string): void {
    if (this.status === 'APPROVED') {
      return; // Idempotente
    }
    if (this.status === 'PUBLISHED') {
      throw new ValidationError('La evaluación ya ha sido publicada.');
    }
    if (this.status === 'FAILED_TECHNICAL') {
      throw new ValidationError(
        'No se puede aprobar directamente una evaluación con fallo técnico. El docente debe modificarla con una calificación manual.'
      );
    }
    if (this.aiSuggestedScore == null || this.aiConfidence === 0) {
      throw new ValidationError(
        'No se puede aprobar directamente una evaluación sin propuesta válida de calificación o con confianza 0. Se requiere calificación manual docente.'
      );
    }
    this.status = 'APPROVED';
    this.confirmedLevel = this.aiProposedLevel;
    this.finalScore = this.aiSuggestedScore;
    this.teacherNote = note;
    this.reviewedById = teacherId;
    this.reviewedAt = Date.now();
  }

  modify(teacherId: string, level: number, score: number, note: string): void {
    if (this.status === 'PUBLISHED') {
      throw new ValidationError('No se puede modificar una evaluación que ya ha sido publicada.');
    }
    if (!note || !note.trim()) {
      throw new ValidationError('La justificación o nota del ajuste docente es obligatoria.');
    }
    if (typeof score!=='number'||!Number.isFinite(score)||score < 0 || score > 5.0 || Math.abs(score*10000-Math.round(score*10000))>0.000001) {
      throw new ValidationError('La calificación final debe estar en la escala 0.0 a 5.0.');
    }
    if(!Number.isInteger(level)||level<0||level>3) throw new ValidationError('El nivel debe estar entre 0 y 3.');
    this.status = 'MODIFIED';
    this.confirmedLevel = level;
    this.finalScore = score;
    this.teacherNote = note;
    this.reviewedById = teacherId;
    this.reviewedAt = Date.now();
  }

  publish(): void {
    if (this.status === 'PUBLISHED') {
      return; // Idempotente
    }
    if (this.status !== 'APPROVED' && this.status !== 'MODIFIED') {
      throw new ValidationError(
        `No se puede publicar una evaluación en estado "${this.status}". Debe ser aprobada o modificada previamente.`
      );
    }
    if (this.finalScore == null || !Number.isFinite(this.finalScore) || this.finalScore<0 || this.finalScore>5) {
      throw new ValidationError('No se puede publicar una evaluación sin calificación final confirmada.');
    }
    this.status = 'PUBLISHED';
  }

  toDto(): FinalEvaluationDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      assignmentId: this.assignmentId,
      studentId: this.studentId,
      sessionId: this.sessionId,
      evalMode: this.evalMode,
      status: this.status,
      aiProposedLevel: this.aiProposedLevel,
      aiConfidence: this.aiConfidence,
      aiSuggestedScore: this.aiSuggestedScore,
      aiRationale: this.aiRationale,
      confirmedLevel: this.confirmedLevel,
      finalScore: this.finalScore,
      teacherNote: this.teacherNote,
      reviewedById: this.reviewedById,
      reviewedAt: this.reviewedAt,
      createdAt: this.createdAt
    };
  }
}
