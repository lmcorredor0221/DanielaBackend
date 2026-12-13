import { ValidationError } from '../errors.js';
import type { EvidenceRecordDto } from '@plataforma/contracts';

export class EvidenceRecord {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly sessionId: string,
    public readonly studentId: string,
    public readonly assignmentId: string,
    public readonly competencyId: string | null,
    public readonly activityPhase: string,
    public readonly studentResponse: string,
    public readonly observedError: string | undefined,
    public readonly helpReceived: string,
    public readonly tutorIntervention: string,
    public readonly outcomeAfterIntervention: string,
    public readonly attemptsCount: number,
    public readonly isIndependent: boolean,
    public readonly createdAt: number
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de evidencia es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.studentId || !this.studentId.trim()) throw new ValidationError('El ID del estudiante es obligatorio.');
    if (!this.studentResponse || !this.studentResponse.trim()) throw new ValidationError('La respuesta del estudiante es obligatoria.');
  }

  static create(params: Omit<EvidenceRecordDto, 'createdAt'> & { createdAt?: number }): EvidenceRecord {
    return new EvidenceRecord(
      params.id,
      params.tenantId,
      params.sessionId,
      params.studentId,
      params.assignmentId,
      params.competencyId,
      params.activityPhase,
      params.studentResponse,
      params.observedError,
      params.helpReceived,
      params.tutorIntervention,
      params.outcomeAfterIntervention,
      params.attemptsCount,
      params.isIndependent,
      params.createdAt ?? Date.now()
    );
  }

  toDto(): EvidenceRecordDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      sessionId: this.sessionId,
      studentId: this.studentId,
      assignmentId: this.assignmentId,
      competencyId: this.competencyId,
      activityPhase: this.activityPhase,
      studentResponse: this.studentResponse,
      observedError: this.observedError,
      helpReceived: this.helpReceived,
      tutorIntervention: this.tutorIntervention,
      outcomeAfterIntervention: this.outcomeAfterIntervention,
      attemptsCount: this.attemptsCount,
      isIndependent: this.isIndependent,
      createdAt: this.createdAt
    };
  }
}
