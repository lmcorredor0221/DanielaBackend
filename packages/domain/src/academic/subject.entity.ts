import { ValidationError } from '../errors.js';
import type { SubjectDto } from '@plataforma/contracts';

export class Subject {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly facultyId: string,
    public code: string,
    public name: string,
    public credits: number,
    public gradeLevel: string | null = null,
    public defaultSectionCapacity: number | null = null
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de la materia es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.code || !this.code.trim()) throw new ValidationError('El código de la materia es obligatorio.');
    if (!this.name || !this.name.trim()) throw new ValidationError('El nombre de la materia es obligatorio.');
    if (this.credits < 0) throw new ValidationError('Los créditos no pueden ser negativos.');
    if (this.gradeLevel !== null && (typeof this.gradeLevel !== 'string' || !this.gradeLevel.trim() || this.gradeLevel.length > 100)) throw new ValidationError('El grado debe ser texto explícito de hasta 100 caracteres.');
    if (this.defaultSectionCapacity !== null && (!Number.isInteger(this.defaultSectionCapacity) || this.defaultSectionCapacity < 1 || this.defaultSectionCapacity > 1000)) throw new ValidationError('El cupo predeterminado debe ser un entero entre 1 y 1000.');
  }

  static create(params: SubjectDto): Subject {
    return new Subject(
      params.id,
      params.tenantId,
      params.facultyId,
      params.code,
      params.name,
      params.credits,
      params.gradeLevel ?? null,
      params.defaultSectionCapacity ?? null
    );
  }

  toDto(): SubjectDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      facultyId: this.facultyId,
      code: this.code,
      name: this.name,
      credits: this.credits,
      gradeLevel: this.gradeLevel,
      defaultSectionCapacity: this.defaultSectionCapacity
    };
  }
}
