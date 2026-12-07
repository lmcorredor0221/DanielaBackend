import { ValidationError } from '../errors.js';
import type { TenantDto, DataProtectionMode, BrandingConfig, RegionalConfig, TenantStatus } from '@plataforma/contracts';

export class Tenant {
  constructor(
    public readonly id: string,
    public slug: string,
    public name: string,
    public domain: string,
    public dataProtectionMode: DataProtectionMode,
    public zeroDataRetention: boolean,
    public status: TenantStatus,
    public branding: BrandingConfig,
    public regional: RegionalConfig,
    public readonly createdAt: number,
    public updatedAt: number
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.name || !this.name.trim()) throw new ValidationError('El nombre de la institución es obligatorio.');
    if (typeof this.domain !== 'string') throw new ValidationError('El dominio institucional debe ser texto; puede quedar sin configurar.');
  }

  static create(params: Omit<TenantDto, 'createdAt' | 'updatedAt'>): Tenant {
    const now = Date.now();
    return new Tenant(
      params.id,
      params.slug,
      params.name,
      params.domain,
      params.dataProtectionMode,
      params.zeroDataRetention,
      params.status,
      params.branding,
      params.regional,
      now,
      now
    );
  }

  updateBranding(newBranding: Partial<BrandingConfig>): void {
    this.branding = { ...this.branding, ...newBranding };
    this.updatedAt = Date.now();
  }

  toDto(): TenantDto {
    return {
      id: this.id,
      slug: this.slug,
      name: this.name,
      domain: this.domain,
      dataProtectionMode: this.dataProtectionMode,
      zeroDataRetention: this.zeroDataRetention,
      status: this.status,
      branding: { ...this.branding },
      regional: { ...this.regional },
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
