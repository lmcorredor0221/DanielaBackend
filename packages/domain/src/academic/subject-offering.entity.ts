import { ValidationError } from '../errors.js';
import type { SubjectOfferingDto, SubjectOfferingStatus } from '@plataforma/contracts';

export class SubjectOffering {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly subjectId: string,
    public readonly periodId: string,
    public readonly sourceOfferingId: string | null,
    public status: SubjectOfferingStatus,
    public revision: number,
    public readonly createdBy: string,
    public readonly createdAt: number,
    public updatedAt: number
  ) {
    this.validate();
  }

  private validate(): void {
    for (const [label, value] of [
      ['ID de edición', this.id], ['tenant', this.tenantId], ['materia', this.subjectId],
      ['período', this.periodId], ['creador', this.createdBy]
    ]) {
      if (!value || !value.trim()) throw new ValidationError(`El ${label} de la edición es obligatorio.`);
    }
    if (!['PREPARING', 'ACTIVE', 'CLOSED', 'ARCHIVED'].includes(this.status)) throw new ValidationError('El estado de la edición académica no es válido.');
    if (!Number.isInteger(this.revision) || this.revision < 1) throw new ValidationError('La revisión de la edición debe ser un entero positivo.');
    if (!Number.isFinite(this.createdAt) || !Number.isFinite(this.updatedAt) || this.updatedAt < this.createdAt) throw new ValidationError('Las fechas de la edición no son válidas.');
  }

  static create(params: SubjectOfferingDto): SubjectOffering {
    return new SubjectOffering(params.id, params.tenantId, params.subjectId, params.periodId,
      params.sourceOfferingId, params.status, params.revision, params.createdBy, params.createdAt, params.updatedAt);
  }

  toDto(): SubjectOfferingDto {
    return { id: this.id, tenantId: this.tenantId, subjectId: this.subjectId, periodId: this.periodId,
      sourceOfferingId: this.sourceOfferingId, status: this.status, revision: this.revision,
      createdBy: this.createdBy, createdAt: this.createdAt, updatedAt: this.updatedAt };
  }
}
