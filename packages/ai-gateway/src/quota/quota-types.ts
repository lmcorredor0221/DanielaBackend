export interface TenantQuotaConfig {
  tenantId: string;
  monthlyTokenLimit: number;
  monthlyBudgetUsd: number;
  alertThresholdPercentage: number; // Ej. 80
  dailyTokensPerUser?: number;
  tokensPerMinute?: number;
  /** Optional, administrator-managed caps by paid AI purpose. Empty entries inherit only the institutional ceiling. */
  purposeLimits?: Partial<Record<QuotaPurpose, QuotaPurposeLimit>>;
}

export type QuotaPurpose = 'TUTOR_OPEN' | 'WORKSHOP_EVALUATION' | 'AUTHORING' | 'TEACHER_TESTING' | 'OTHER';
export const QUOTA_PURPOSES:QuotaPurpose[]=['TUTOR_OPEN','WORKSHOP_EVALUATION','AUTHORING','TEACHER_TESTING','OTHER'];

export interface QuotaPurposeLimit {
  monthlyTokenLimit?: number;
  monthlyBudgetUsd?: number;
  dailyTokensPerUser?: number;
}

/** Single source of truth mapping workflow telemetry to budget buckets. */
export function quotaPurposeForWorkflow(workflowType?: string | null): QuotaPurpose {
  const workflow=String(workflowType||'').toUpperCase();
  if(['SUBJECT_TUTOR','TUTOR_TURN','REMEDIATION_TUTOR'].includes(workflow)) return 'TUTOR_OPEN';
  if(['WORKSHOP_EVALUATION','WORKSHOP_SUPPORT','COMPONENT_REASSESSMENT'].includes(workflow)) return 'WORKSHOP_EVALUATION';
  if(workflow.startsWith('AUTHORING_') && workflow!=='AUTHORING_PREVIEW') return 'AUTHORING';
  if(workflow==='AUTHORING_PREVIEW'||workflow==='TUTOR_PREVIEW') return 'TEACHER_TESTING';
  return 'OTHER';
}

export function hasCompletePurposeAllocation(config:TenantQuotaConfig):boolean{
  return QUOTA_PURPOSES.every(purpose=>{
    const limit=config.purposeLimits?.[purpose];
    return Boolean(limit&&Number.isSafeInteger(limit.monthlyTokenLimit)&&Number(limit.monthlyTokenLimit)>0
      &&Number.isFinite(limit.monthlyBudgetUsd)&&Number(limit.monthlyBudgetUsd)>0
      &&Number.isSafeInteger(limit.dailyTokensPerUser)&&Number(limit.dailyTokensPerUser)>0);
  });
}

export interface TenantQuotaUsage {
  periodYm: string;
  totalCalls: number;
  totalTokens: number;
  totalCostUsd: number;
  lastUpdatedAt: number;
}

export interface QuotaReservationResult {
  allowed: boolean;
  warning?: string;
  error?: string;
  currentUsage: {
    totalTokens: number;
    totalCostUsd: number;
    usagePercentage: number;
  };
}

export class QuotaExceededError extends Error {
  public readonly code = 'QUOTA_EXCEEDED';
  public readonly status = 429;
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export interface QuotaStore {
  getConfig(tenantId: string): Promise<TenantQuotaConfig | null>;
  getUsage(tenantId: string, periodYm: string): Promise<TenantQuotaUsage | null>;
  reserveQuota(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    now?: number;
  }): Promise<QuotaReservationResult>;
  commitUsage(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens?: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    costUsd: number;
    usageUnknown?: boolean;
    now?: number;
  }): Promise<void>;
  releaseQuota?(params: {
    tenantId: string;
    userId?: string | null;
    reservationId?: string;
    estimatedTokens: number;
    estimatedCostUsd?: number;
    purpose?: QuotaPurpose;
    now?: number;
  }): Promise<void>;
}

export function getPeriodYm(timestampMs: number = Date.now()): string {
  // ISO date format in America/Bogota timezone (UTC-5)
  const d = new Date(timestampMs);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit'
  });
  return formatter.format(d);
}

export function getDateBogota(timestampMs: number = Date.now()): string {
  const d = new Date(timestampMs);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(d);
}
