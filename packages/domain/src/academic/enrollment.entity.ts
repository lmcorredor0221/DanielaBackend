import { ValidationError } from '../errors.js';
import type { AcademicScopeResolution, EnrollmentDto } from '@plataforma/contracts';

export class Enrollment {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly studentId: string,
    public readonly subjectId: string,
    public sectionId: string | null,
    public status: 'ACTIVE' | 'PENDING_GROUP' | 'WITHDRAWN',
    public readonly enrolledAt: number,
    public previousSectionId?: string | null,
    public readonly offeringId: string | null = null,
    public readonly scopeResolution: AcademicScopeResolution = 'LEGACY_TEMPLATE'
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de inscripción es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.studentId || !this.studentId.trim()) throw new ValidationError('El ID del estudiante es obligatorio.');
    if (!this.subjectId || !this.subjectId.trim()) throw new ValidationError('El ID de la materia es obligatorio.');
    if (!['LEGACY_TEMPLATE', 'RESOLVED', 'UNRESOLVED'].includes(this.scopeResolution)) throw new ValidationError('La resolución de edición de la matrícula no es válida.');
    if (this.scopeResolution === 'RESOLVED' && !this.offeringId) throw new ValidationError('Una matrícula resuelta requiere una edición académica.');
    if (this.scopeResolution === 'LEGACY_TEMPLATE' && this.offeringId) throw new ValidationError('Una matrícula de plantilla legado no puede referir una edición.');
  }

  static create(params: Omit<EnrollmentDto, 'enrolledAt' | 'status'> & { status?: EnrollmentDto['status'] }): Enrollment {
    const status = params.sectionId ? 'ACTIVE' : 'PENDING_GROUP';
    return new Enrollment(
      params.id,
      params.tenantId,
      params.studentId,
      params.subjectId,
      params.sectionId,
      params.status ?? status,
      Date.now(),
      undefined,
      params.offeringId ?? null,
      params.scopeResolution ?? (params.offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE')
    );
  }

  assignSection(newSectionId: string): void {
    if (!newSectionId || !newSectionId.trim()) {
      throw new ValidationError('El ID de sección no es válido.');
    }
    if (this.sectionId && this.sectionId !== newSectionId) {
      this.previousSectionId = this.sectionId; // Conserva historial de cambio de grupo
    }
    this.sectionId = newSectionId;
    this.status = 'ACTIVE';
  }

  withdraw(): void {
    this.status = 'WITHDRAWN';
  }

  toDto(): EnrollmentDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      studentId: this.studentId,
      subjectId: this.subjectId,
      sectionId: this.sectionId,
      status: this.status,
      enrolledAt: this.enrolledAt,
      offeringId: this.offeringId,
      scopeResolution: this.scopeResolution
    };
  }
}
