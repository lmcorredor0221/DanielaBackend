import type { TenantQuotaConfig } from '@plataforma/ai-gateway';

type PurposeLimits = TenantQuotaConfig['purposeLimits'];
type Totals = { monthlyTokenLimit: number; monthlyBudgetUsd: number; dailyTokensPerUser: number };

/** Shared, side-effect-free quota allocation validation for institutional and global settings. */
export function validatePurposeQuotaAllocation(purposeLimits: PurposeLimits | undefined, totals: Totals): void {
  purposeLimits ||= {};
  const purposes = ['TUTOR_OPEN', 'WORKSHOP_EVALUATION', 'AUTHORING', 'TEACHER_TESTING', 'OTHER'] as const;
  const configured = purposes.filter(purpose => Boolean(purposeLimits[purpose]));
  if (configured.length > 0 && configured.length !== purposes.length) {
    throw Object.assign(new Error('Configura las cinco bolsas de finalidad o deja todas sin configurar.'),
      { status: 422, code: 'AI_PURPOSE_QUOTA_ALLOCATION_INCOMPLETE' });
  }
  if (configured.length === 0) return;

  const entries = purposes.map(purpose => purposeLimits[purpose]!);
  if (entries.some(entry => !Number.isSafeInteger(entry.monthlyTokenLimit) || Number(entry.monthlyTokenLimit) <= 0
    || !Number.isFinite(entry.monthlyBudgetUsd) || Number(entry.monthlyBudgetUsd) <= 0
    || !Number.isSafeInteger(entry.dailyTokensPerUser) || Number(entry.dailyTokensPerUser) <= 0)) {
    throw Object.assign(new Error('Cada bolsa requiere límites positivos de tokens y costo mensuales, y de tokens diarios por estudiante.'),
      { status: 422, code: 'AI_PURPOSE_QUOTA_LIMIT_INVALID' });
  }

  const completeEntries = entries as Array<{ monthlyTokenLimit: number; monthlyBudgetUsd: number; dailyTokensPerUser: number }>;
  if (completeEntries.reduce((sum, entry) => sum + entry.monthlyTokenLimit, 0) > totals.monthlyTokenLimit
    || completeEntries.reduce((sum, entry) => sum + entry.monthlyBudgetUsd, 0) > totals.monthlyBudgetUsd
    || completeEntries.reduce((sum, entry) => sum + entry.dailyTokensPerUser, 0) > totals.dailyTokensPerUser) {
    throw Object.assign(new Error('La suma de bolsas por finalidad no puede superar los límites mensuales institucionales ni el límite diario por estudiante.'),
      { status: 422, code: 'AI_PURPOSE_QUOTA_ALLOCATION_EXCEEDS_GLOBAL' });
  }
}
