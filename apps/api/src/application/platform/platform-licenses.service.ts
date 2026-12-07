import crypto from 'node:crypto';
import type { PgPlatformLicensePeriodRepository } from '../../infrastructure/pg/platform-license-period.repo.js';
import { validateLicenseCapacity, validateLicensePeriodWindow } from '@plataforma/domain';

function id(prefix: string): string { return `${prefix}_${crypto.randomBytes(16).toString('hex')}`; }
function hash(value: unknown): string { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

export class PlatformLicensesService {
  constructor(private readonly repository: PgPlatformLicensePeriodRepository) {}

  list(actorId: string, tenantId: string) { return this.repository.list(actorId, tenantId); }

  async create(actorId: string, tenantId: string, body: Record<string, any>) {
    validateLicensePeriodWindow(body.startAt, body.endAt);
    try { new Intl.DateTimeFormat('en', { timeZone: body.timezone }); }
    catch { throw Object.assign(new Error('LICENSE_PERIOD_INVALID_TIMEZONE'), { code: 'INVALID_TIMEZONE' }); }
    return this.repository.create({ actorId, tenantId, periodId: id('licp'), body,
      requestHash: hash({ tenantId, ...body }), now: Date.now() });
  }

  confirm(actorId: string, tenantId: string, periodId: string, body: Record<string, any>) {
    validateLicenseCapacity(body.capacity);
    return this.command(actorId, tenantId, periodId, 'CONFIRM', body.expectedVersion, body, body.idempotencyKey);
  }

  amend(actorId: string, tenantId: string, periodId: string, body: Record<string, any>) {
    validateLicenseCapacity(body.capacity);
    return this.command(actorId, tenantId, periodId, 'AMEND', body.expectedVersion, body, body.idempotencyKey);
  }

  close(actorId: string, tenantId: string, periodId: string, body: Record<string, any>) {
    return this.command(actorId, tenantId, periodId, 'CLOSE', body.expectedVersion, { reason: body.reason }, body.idempotencyKey);
  }

  cancel(actorId: string, tenantId: string, periodId: string, body: Record<string, any>) {
    return this.command(actorId, tenantId, periodId, 'CANCEL', body.expectedVersion, { reason: body.reason }, body.idempotencyKey);
  }

  history(actorId: string, tenantId: string, periodId: string) { return this.repository.history(actorId, tenantId, periodId); }

  async addCost(actorId: string, tenantId: string, periodId: string, body: Record<string, any>) {
    return this.repository.createCost({ actorId, tenantId, periodId, costId: id('pcst'), body,
      requestHash: hash({ tenantId, periodId, ...body }), now: Date.now() });
  }

  reverseCost(actorId: string, tenantId: string, periodId: string, costId: string, body: Record<string, any>) {
    return this.repository.reverseCost({ actorId, tenantId, periodId, costId, reversalId: id('pcrv'),
      reason: body.reason, idempotencyKey: body.idempotencyKey, requestHash: hash({ tenantId, periodId, costId, ...body }), now: Date.now() });
  }

  private command(actorId: string, tenantId: string, periodId: string, action: string, expectedVersion: number,
    payload: Record<string, unknown>, idempotencyKey: string) {
    return this.repository.command({ actorId, tenantId, periodId, action, expectedVersion, payload, idempotencyKey,
      requestHash: hash({ tenantId, periodId, action, expectedVersion, payload }), now: Date.now() });
  }
}
