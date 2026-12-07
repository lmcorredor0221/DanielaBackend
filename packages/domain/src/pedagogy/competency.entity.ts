import { ValidationError } from '../errors.js';
import type { AcademicScopeResolution, CompetencyDto } from '@plataforma/contracts';

export class Competency {
  public readonly offeringId: string | null;
  public readonly scopeResolution: AcademicScopeResolution;
  public readonly retiredAt?: number;

  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly subjectId: string,
    public name: string,
    public description?: string,
    offeringId?: string | null,
    scopeResolution?: AcademicScopeResolution,
    retiredAt?: number | null
  ) {
    this.offeringId = offeringId ?? null;
    this.scopeResolution = scopeResolution ?? (this.offeringId ? 'RESOLVED' : 'LEGACY_TEMPLATE');
    this.retiredAt = retiredAt == null ? undefined : retiredAt;
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de la competencia es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.subjectId || !this.subjectId.trim()) throw new ValidationError('El ID de la materia es obligatorio.');
    if (!this.name || !this.name.trim()) throw new ValidationError('El nombre de la competencia es obligatorio.');
    if (this.scopeResolution === 'RESOLVED' && !this.offeringId) throw new ValidationError('La competencia scoped requiere una edición.');
    if (this.scopeResolution !== 'RESOLVED' && this.offeringId !== null) throw new ValidationError('La plantilla curricular no puede apuntar a una edición.');
    if (this.retiredAt !== undefined && (!Number.isFinite(this.retiredAt) || this.retiredAt <= 0)) throw new ValidationError('La fecha de retiro no es válida.');
  }

  static create(params: CompetencyDto): Competency {
    return new Competency(
      params.id,
      params.tenantId,
      params.subjectId,
      params.name,
      params.description,
      params.offeringId,
      params.scopeResolution,
      params.retiredAt
    );
  }

  toDto(): CompetencyDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      subjectId: this.subjectId,
      name: this.name,
      description: this.description,
      offeringId: this.offeringId,
      scopeResolution: this.scopeResolution,
      retiredAt: this.retiredAt ?? null
    };
  }
}
