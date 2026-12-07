import type pg from 'pg';
import type { PlatformTenantSettingsRepository } from '@plataforma/domain';

function quotedName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de plataforma inválido.');
  return `"${value}"`;
}

/** Calls only versioned SECURITY DEFINER capabilities; it has no direct table access. */
export class PgPlatformTenantSettingsRepository implements PlatformTenantSettingsRepository {
  private readonly control: string;

  constructor(private readonly pool: pg.Pool, controlSchema: string) {
    this.control = quotedName(controlSchema);
  }

  private async result(sql: string, values: unknown[]): Promise<Record<string, unknown>> {
    const response = await this.pool.query(sql, values);
    return response.rows[0]?.result ?? { status: 'NOT_FOUND' };
  }

  getAiConfig(actorId: string, tenantId: string): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_read_tenant_ai_config($1,$2) AS result`, [actorId, tenantId]);
  }

  updateAiConfig(input: { actorId: string; tenantId: string; expectedVersion: number; configId: string; patch: Record<string, unknown>; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_update_tenant_ai_config($1,$2,$3,$4,$5::jsonb,$6) AS result`,
      [input.actorId, input.tenantId, input.expectedVersion, input.configId, JSON.stringify(input.patch), input.now]);
  }

  getAuthSettings(actorId: string, tenantId: string): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_read_tenant_auth_settings($1,$2) AS result`, [actorId, tenantId]);
  }

  upsertAuthProvider(input: { actorId: string; tenantId: string; providerId: string; expectedVersion: number; provider: Record<string, unknown>; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_upsert_tenant_auth_provider($1,$2,$3,$4,$5::jsonb,$6) AS result`,
      [input.actorId, input.tenantId, input.providerId, input.expectedVersion, JSON.stringify(input.provider), input.now]);
  }

  updateAuthPolicy(input: { actorId: string; tenantId: string; expectedVersion: number; mode: string; providerId?: string; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_update_tenant_auth_policy($1,$2,$3,$4,$5,$6) AS result`,
      [input.actorId, input.tenantId, input.expectedVersion, input.mode, input.providerId ?? null, input.now]);
  }

  updatePocAccessPolicy(input: { actorId: string; tenantId: string; expectedVersion: number; pocAccess: Record<string, unknown>; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_update_tenant_poc_access_policy($1,$2,$3,$4::jsonb,$5) AS result`,
      [input.actorId, input.tenantId, input.expectedVersion, JSON.stringify(input.pocAccess), input.now]);
  }

  recordAuthProviderValidation(input: { actorId: string; tenantId: string; providerId: string; expectedVersion: number; status: string; now: number }): Promise<Record<string, unknown>> {
    return this.result(`SELECT ${this.control}.platform_record_auth_provider_validation($1,$2,$3,$4,$5,$6) AS result`,
      [input.actorId, input.tenantId, input.providerId, input.expectedVersion, input.status, input.now]);
  }
}
