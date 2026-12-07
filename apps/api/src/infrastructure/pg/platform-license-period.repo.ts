import type pg from 'pg';

function quotedName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de plataforma inválido.');
  return `"${value}"`;
}

export class PgPlatformLicensePeriodRepository {
  private readonly control: string;

  constructor(private readonly pool: pg.Pool, controlSchema: string) {
    this.control = quotedName(controlSchema);
  }

  private async result(sql: string, values: unknown[]): Promise<Record<string, unknown>> {
    const response = await this.pool.query(sql, values);
    return response.rows[0]?.result ?? { status: 'NOT_FOUND' };
  }

  list(actorId: string, tenantId: string): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_list_tenant_license_periods($1,$2) AS result`, [actorId, tenantId]);
  }

  create(input: { actorId: string; tenantId: string; periodId: string; body: Record<string, unknown>; requestHash: string; now: number }): Promise<Record<string, unknown>> {
    const b = input.body;
    return this.result(`SELECT ${this.control}.platform_create_tenant_license_period($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS result`, [
      input.actorId, input.tenantId, input.periodId, b.name, b.academicPeriodId ?? null, b.timezone, b.startAt, b.endAt,
      b.contractReference ?? null, b.idempotencyKey, input.requestHash, input.now
    ]);
  }

  command(input: { actorId: string; tenantId: string; periodId: string; action: string; expectedVersion: number; payload: Record<string, unknown>; idempotencyKey: string; requestHash: string; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_command_tenant_license_period($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9) AS result`, [
      input.actorId, input.tenantId, input.periodId, input.action, input.expectedVersion, JSON.stringify(input.payload), input.idempotencyKey, input.requestHash, input.now
    ]);
  }

  history(actorId: string, tenantId: string, periodId: string): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_list_tenant_license_history($1,$2,$3) AS result`, [actorId, tenantId, periodId]);
  }

  createCost(input: { actorId: string; tenantId: string; periodId: string; costId: string; body: Record<string, unknown>; requestHash: string; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_create_tenant_period_cost($1,$2,$3,$4,$5::jsonb,$6,$7,$8) AS result`, [
      input.actorId, input.tenantId, input.periodId, input.costId, JSON.stringify(input.body), input.body.idempotencyKey, input.requestHash, input.now
    ]);
  }

  reverseCost(input: { actorId: string; tenantId: string; periodId: string; costId: string; reversalId: string; reason: string; idempotencyKey: string; requestHash: string; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_reverse_tenant_period_cost($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result`, [
      input.actorId, input.tenantId, input.periodId, input.costId, input.reversalId, input.reason, input.idempotencyKey, input.requestHash, input.now
    ]);
  }
}
