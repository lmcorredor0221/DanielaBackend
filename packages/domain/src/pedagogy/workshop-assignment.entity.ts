import { ValidationError } from '../errors.js';
import type { WorkshopAssignmentDto } from '@plataforma/contracts';

export class WorkshopAssignment {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly workshopId: string,
    public readonly sectionId: string,
    public readonly publishedVersionNumber: number, // Siempre fijado a una versión inmutable
    public weight: number,
    public isGraded: boolean,
    public evalMode: 'Automática' | 'Manual' | 'Híbrida',
    public minConfidence: number,
    public dueDate: number,
    public status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de la asignación es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.workshopId || !this.workshopId.trim()) throw new ValidationError('El ID del taller es obligatorio.');
    if (!this.sectionId || !this.sectionId.trim()) throw new ValidationError('El ID de la sección es obligatorio.');
    if (this.publishedVersionNumber <= 0) throw new ValidationError('La versión asignada debe ser mayor a 0.');
    if (this.weight < 0 || this.weight > 100) throw new ValidationError('El peso debe estar entre 0 % y 100 %.');
    if (this.isGraded && this.weight <= 0) throw new ValidationError('Un taller calificable requiere peso mayor a 0 %.');
    if (!this.isGraded && this.weight !== 0) throw new ValidationError('Un taller formativo debe tener peso 0 %.');
  }

  static create(params: WorkshopAssignmentDto): WorkshopAssignment {
    return new WorkshopAssignment(
      params.id,
      params.tenantId,
      params.workshopId,
      params.sectionId,
      params.publishedVersionNumber,
      params.weight,
      params.isGraded,
      params.evalMode,
      params.minConfidence,
      params.dueDate,
      params.status
    );
  }

  updateWeight(newWeight: number, isGraded: boolean): void {
    this.isGraded = isGraded;
    this.weight = isGraded ? newWeight : 0;
    this.validate();
  }

  publish(): void {
    this.status = 'PUBLISHED';
  }

  archive(): void {
    this.status = 'ARCHIVED';
  }

  toDto(): WorkshopAssignmentDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      workshopId: this.workshopId,
      sectionId: this.sectionId,
      publishedVersionNumber: this.publishedVersionNumber,
      weight: this.weight,
      isGraded: this.isGraded,
      evalMode: this.evalMode,
      minConfidence: this.minConfidence,
      dueDate: this.dueDate,
      status: this.status
    };
  }
}
