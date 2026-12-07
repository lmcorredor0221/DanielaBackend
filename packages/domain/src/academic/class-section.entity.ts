import { ValidationError } from '../errors.js';
import type { AcademicScopeResolution, ClassSectionDto, ScheduleDto } from '@plataforma/contracts';

export class ClassSection {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly subjectId: string,
    public groupName: string,
    public readonly periodId: string,
    public schedule: ScheduleDto,
    public teacherId: string | null, // Exactamente un docente responsable en V1
    public capacity: number,
    public enrolledCount: number = 0,
    public readonly offeringId: string | null = null,
    public readonly scopeResolution: AcademicScopeResolution = 'LEGACY_TEMPLATE'
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de la sección es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.subjectId || !this.subjectId.trim()) throw new ValidationError('El ID de la materia es obligatorio.');
    if (!this.groupName || !this.groupName.trim()) throw new ValidationError('El nombre del grupo es obligatorio.');
    if (!this.periodId || !this.periodId.trim()) throw new ValidationError('El ID del período es obligatorio.');
    // Reads must remain compatible with capacities stored by older installations.
    // The 1–1000 limit is enforced by write contracts, not by this read-side entity.
    if (!Number.isInteger(this.capacity) || this.capacity < 1) throw new ValidationError('La capacidad debe ser un entero positivo.');
    if (this.enrolledCount < 0) throw new ValidationError('El conteo de inscritos no puede ser negativo.');
    if (this.enrolledCount > this.capacity) throw new ValidationError('La sección ha superado su capacidad máxima.');
    if (!['LEGACY_TEMPLATE', 'RESOLVED', 'UNRESOLVED'].includes(this.scopeResolution)) throw new ValidationError('La resolución de edición de la sección no es válida.');
    if (this.scopeResolution === 'RESOLVED' && !this.offeringId) throw new ValidationError('Una sección resuelta requiere una edición académica.');
    if (this.scopeResolution === 'LEGACY_TEMPLATE' && this.offeringId) throw new ValidationError('Una sección de plantilla legado no puede referir una edición.');
  }

  static create(params: Omit<ClassSectionDto, 'enrolledCount'> & { enrolledCount?: number }): ClassSection {
    return new ClassSection(
      params.id,
      params.tenantId,
      params.subjectId,
      params.groupName,
      params.periodId,
      params.schedule,
      params.teacherId,
      params.capacity,
      params.enrolledCount ?? 0,
      params.offeringId ?? null,
      params.scopeResolution ?? (params.offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE')
    );
  }

  assignTeacher(teacherId: string): void {
    if (!teacherId || !teacherId.trim()) {
      throw new ValidationError('El ID del docente a asignar no es válido.');
    }
    this.teacherId = teacherId;
  }

  incrementEnrolled(): void {
    if (this.enrolledCount >= this.capacity) {
      throw new ValidationError(`Capacidad máxima alcanzada (${this.capacity}) para el grupo ${this.groupName}.`);
    }
    this.enrolledCount++;
  }

  decrementEnrolled(): void {
    if (this.enrolledCount > 0) {
      this.enrolledCount--;
    }
  }

  toDto(): ClassSectionDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      subjectId: this.subjectId,
      groupName: this.groupName,
      periodId: this.periodId,
      schedule: { ...this.schedule },
      teacherId: this.teacherId,
      capacity: this.capacity,
      enrolledCount: this.enrolledCount,
      offeringId: this.offeringId,
      scopeResolution: this.scopeResolution
    };
  }
}
