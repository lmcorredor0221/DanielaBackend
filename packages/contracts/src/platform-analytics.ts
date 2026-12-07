export type PlatformAnalyticsFeature = 'AUTHORING'|'AUTHORING_HELP'|'TUTORING'|'REMEDIATION'|'EVALUATION'|'TEACHER_TESTS'|'DOCUMENTS'|'PLATFORM_OPERATIONS'|'OTHER'|'UNCLASSIFIED';
export type PlatformAnalyticsView = 'SUMMARY'|'TIMESERIES'|'BREAKDOWN'|'CALLS'|'LICENSES';
export type PlatformAnalyticsGroupBy = 'TENANT'|'PROVIDER'|'MODEL'|'FEATURE'|'STAGE';

export interface PlatformAnalyticsFilters {
  tenantId?: string;
  from: number;
  to: number;
  timezone: string;
  provider?: string;
  model?: string;
  feature?: PlatformAnalyticsFeature;
  includeSimulated: boolean;
  groupBy: PlatformAnalyticsGroupBy;
  limit: number;
}

export type PlatformAnalyticsExportFilters = Pick<PlatformAnalyticsFilters,
  'tenantId'|'from'|'to'|'timezone'|'provider'|'model'|'feature'|'includeSimulated'>;

export interface PlatformAnalyticsQuality {
  classificationVersion: 'ai-usage-dimensions-v1';
  costBasis: 'ESTIMATED_USD';
  simulatedIncluded: boolean;
  callsWithUnknownTokens: number;
  callsWithUnknownCost: number;
  truncated: boolean;
}

export interface PlatformAnalyticsResponse {
  success: true;
  generatedAt: number;
  asOf: number;
  timezone: string;
  filters: Omit<PlatformAnalyticsFilters,'groupBy'|'limit'>;
  quality: PlatformAnalyticsQuality;
  [key: string]: unknown;
}
