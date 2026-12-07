import type { LicensePeriodStatus, PlatformLicensePeriodDto, PlatformLicensePeriodRevisionDto } from '@plataforma/contracts';

export function validateLicensePeriodWindow(startAt: number, endAt: number): void {
  if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) || startAt <= 0 || endAt <= startAt) {
    throw new Error('LICENSE_PERIOD_INVALID_WINDOW');
  }
}

export function validateLicenseCapacity(capacity: number): void {
  if (!Number.isSafeInteger(capacity) || capacity <= 0 || capacity > 100_000_000) {
    throw new Error('LICENSE_PERIOD_INVALID_CAPACITY');
  }
}

export function isLicensePeriodActiveAt(period: Pick<PlatformLicensePeriodDto, 'status' | 'startAt' | 'endAt'>, at: number): boolean {
  return period.status === 'CONFIRMED' && period.startAt <= at && at < period.endAt;
}

export function canTransitionLicensePeriod(from: LicensePeriodStatus, to: LicensePeriodStatus): boolean {
  if (from === 'DRAFT') return to === 'CONFIRMED' || to === 'CANCELLED';
  if (from === 'CONFIRMED') return to === 'CLOSED' || to === 'CANCELLED';
  return false;
}

export function validateLicenseAmendment(input: {
  currentVersion: number; expectedVersion: number; currentCapacity: number; capacity: number; activeLicenses: number;
}): void {
  if (input.expectedVersion !== input.currentVersion) throw new Error('LICENSE_PERIOD_VERSION_CONFLICT');
  validateLicenseCapacity(input.capacity);
  if (input.capacity < input.activeLicenses) throw new Error('LICENSE_PERIOD_CAPACITY_BELOW_USAGE');
}

export function toLicensePeriodRevisionDto(input: PlatformLicensePeriodRevisionDto): PlatformLicensePeriodRevisionDto {
  return { ...input };
}
