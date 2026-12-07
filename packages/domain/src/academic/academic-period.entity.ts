import { ValidationError } from '../errors.js';
import type { AcademicPeriodDto, AcademicPeriodLifecycleStatus } from '@plataforma/contracts';

export class AcademicPeriod {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public name: string,
    public current: boolean,
    public startDate: number,
    public endDate: number,
    public lifecycleStatus: AcademicPeriodLifecycleStatus = 'ACTIVE'
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID del período es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.name || !this.name.trim()) throw new ValidationError('El nombre del período es obligatorio.');
    if (this.endDate <= this.startDate) throw new ValidationError('La fecha de fin debe ser posterior a la de inicio.');
    if (!['PREPARING', 'ACTIVE', 'CLOSED', 'ARCHIVED'].includes(this.lifecycleStatus)) throw new ValidationError('El estado del período no es válido.');
  }

  static create(params: AcademicPeriodDto): AcademicPeriod {
    return new AcademicPeriod(
      params.id,
      params.tenantId,
      params.name,
      params.current,
      params.startDate,
      params.endDate,
      params.lifecycleStatus ?? 'ACTIVE'
    );
  }

  toDto(): AcademicPeriodDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      name: this.name,
      current: this.current,
      startDate: this.startDate,
      endDate: this.endDate,
      lifecycleStatus: this.lifecycleStatus
    };
  }
}
