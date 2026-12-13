/**
 * Contratos de Tenant, Institución y Gobernanza de Datos
 */

export type DataProtectionMode = 'STANDARD' | 'MINORS_STRICT_LEY1581';
export type TenantStatus = 'PROVISIONING' | 'ACTIVE' | 'PILOT' | 'SUSPENDED' | 'ARCHIVED';

export interface BrandingConfig {
  academicGrouping?: 'FACULTY' | 'GRADE';
  name: string;
  tagline: string;
  color: string;
  logoUrl?: string;
  loginImageUrl?: string;
  welcomeMessage: string;
  legalNotice: string;
  emailFooter: string;
  languages: ('es' | 'en')[];
  defaultUiLang: 'es' | 'en';
  defaultTutorLang: 'es' | 'en';
  defaultWorkshopLang: 'es' | 'en';
}

export interface RegionalConfig {
  timezone: string;
  locale: string;
  dateFormat: string;
  timeFormat: '12h' | '24h';
  decimalSeparator: ',' | '.';
  currency: 'COP' | 'USD' | 'MXN';
}

export interface TenantDto {
  id: string;
  slug: string;
  name: string;
  domain: string;
  dataProtectionMode: DataProtectionMode;
  zeroDataRetention: boolean;
  status: TenantStatus;
  branding: BrandingConfig;
  regional: RegionalConfig;
  createdAt: number;
  updatedAt: number;
}

export interface FacultyDto {
  id: string;
  tenantId: string;
  code: string;
  name: string;
}
