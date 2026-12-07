export type LicensePeriodStatus = 'DRAFT' | 'CONFIRMED' | 'CANCELLED' | 'CLOSED';
export type LicenseTaxBasis = 'INCLUDED' | 'EXCLUDED' | 'NOT_APPLICABLE';
export type PeriodCostCategory = 'INFRASTRUCTURE' | 'SUPPORT' | 'OTHER' | 'AI_RECONCILED';

export interface PlatformLicensePeriodDto {
  tenantId: string;
  id: string;
  academicPeriodId?: string;
  name: string;
  timezone: string;
  startAt: number;
  endAt: number;
  contractReference?: string;
  status: LicensePeriodStatus;
  version: number;
  capacity?: number;
  unitPrice?: number;
  contractTotal?: number;
  currency?: string;
  taxBasis?: LicenseTaxBasis;
  createdAt: number;
  updatedAt: number;
}

export interface PlatformLicensePeriodRevisionDto {
  tenantId: string;
  periodId: string;
  version: number;
  capacity: number;
  unitPrice?: number;
  contractTotal?: number;
  currency?: string;
  taxBasis: LicenseTaxBasis;
  effectiveAt: number;
  recordedAt: number;
  actorId: string;
  reason: string;
  previousVersion?: number;
}

export interface PlatformPeriodCostDto {
  tenantId: string;
  periodId: string;
  id: string;
  category: PeriodCostCategory;
  amount: number;
  currency: string;
  serviceFrom: number;
  serviceTo: number;
  sourceType: 'MANUAL' | 'DOCUMENT' | 'IMPORT' | 'INVOICE';
  sourceReference: string;
  allocationMethod: 'DIRECT' | 'SHARED' | 'NOT_APPLICABLE';
  coverageReference?: string;
  note?: string;
  recordedAt: number;
  actorId: string;
  reversedAt?: number;
  reversalReason?: string;
}
