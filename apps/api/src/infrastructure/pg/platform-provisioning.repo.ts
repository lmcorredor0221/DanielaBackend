import type pg from 'pg';

function quotedName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de plataforma inválido.');
  return `"${value}"`;
}

export function applicationSchemaForControl(controlSchema: string): string {
  if (controlSchema === 'platform_control') return 'public';
  const suffix = '_platform_control';
  if (!controlSchema.endsWith(suffix)) throw new Error('El esquema de control no corresponde con el esquema institucional configurado.');
  return controlSchema.slice(0, -suffix.length);
}

export interface ProvisionTenantRecord {
  actorId: string; operationId: string; idempotencyKey: string; requestHash: string;
  tenantId: string; slug: string; name: string; adminId: string; adminLogin: string; adminName: string;
  invitationId: string; tokenHash: string; expiresAt: number; now: number;
}

export class PgPlatformProvisioningRepository {
  private readonly control: string;
  private readonly app: string;

  constructor(private readonly pool: pg.Pool, controlSchema: string, applicationSchema: string) {
    this.control = quotedName(controlSchema);
    this.app = quotedName(applicationSchema);
  }

  async provisionInitialAdmin(input: ProvisionTenantRecord): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT ${this.app}.platform_provision_initial_admin($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) AS result`,
      [input.actorId, input.operationId, input.idempotencyKey, input.requestHash, input.tenantId, input.slug, input.name,
        input.adminId, input.adminLogin, input.adminName, input.invitationId, input.tokenHash, input.expiresAt, input.now]
    );
    return result.rows[0].result;
  }

  async localPasswordHash(principalId: string): Promise<string | null> {
    const result = await this.pool.query(
      `SELECT i.password_hash FROM ${this.control}.principals p
       JOIN ${this.control}.identities i ON i.principal_id=p.id AND i.provider_type='LOCAL'
       WHERE p.id=$1 AND p.status='ACTIVE' LIMIT 1`, [principalId]
    );
    return result.rows[0]?.password_hash || null;
  }

  async issueInitialAdminLink(input: {
    actorId: string; tenantId: string; invitationId: string; tokenHash: string; expiresAt: number; now: number;
  }): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT ${this.app}.platform_issue_initial_admin_link($1,$2,$3,$4,$5,$6) AS result`,
      [input.actorId, input.tenantId, input.invitationId, input.tokenHash, input.expiresAt, input.now]
    );
    return result.rows[0].result;
  }

  async activateInitialAdmin(input: { tokenHash: string; identityId: string; passwordHash: string; now: number }): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT ${this.app}.platform_activate_initial_admin($1,$2,$3,$4) AS result`,
      [input.tokenHash, input.identityId, input.passwordHash, input.now]
    );
    return result.rows[0].result;
  }

  async listTenants(input: { tenantId?: string; status?: string; search?: string; limit: number; offset: number }): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query(
      `SELECT ${this.control}.platform_tenant_catalog($1,$2,$3,$4,$5) AS tenants`,
      [input.tenantId || null, input.status || null, input.search || null, input.limit, input.offset]
    );
    return result.rows[0]?.tenants || [];
  }

  async tenantActivity(filters: { tenantId?: string; action?: string; from?: number; to?: number; limit: number }): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query(
      `SELECT ${this.control}.platform_tenant_activity($1,$2,$3,$4,$5) AS events`,
      [filters.tenantId || null, filters.action || null, filters.from ?? null, filters.to ?? null, filters.limit]
    );
    const events = result.rows[0]?.events;
    if (!Array.isArray(events)) return [];
    const metadataReasonActions = new Set([
      'TENANT_SUSPENDED', 'TENANT_REACTIVATED', 'TENANT_ARCHIVED', 'TENANT_RESTORED',
      'LICENSE_PERIOD_CONFIRMED', 'LICENSE_PERIOD_AMENDED', 'LICENSE_PERIOD_CLOSED', 'LICENSE_PERIOD_CANCELLED',
      'PERIOD_COST_REVERSED'
    ]);
    return events.map((event: Record<string, unknown>) => {
      const { metadata, ...safeEvent } = event;
      const rawReason = typeof event.reason === 'string' && event.reason.trim()
        ? event.reason
        : metadataReasonActions.has(String(event.action)) && metadata && typeof metadata === 'object'
          ? (metadata as Record<string, unknown>).reason
          : null;
      const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 500) || null : null;
      return { ...safeEvent, reason };
    });
  }

  async updateTenantConfiguration(input: {
    actorId: string; tenantId: string; expectedVersion: number; configuration: Record<string, unknown>; now: number;
  }): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT ${this.control}.platform_update_tenant_configuration($1,$2,$3,$4::jsonb,$5) AS result`,
      [input.actorId, input.tenantId, input.expectedVersion, JSON.stringify(input.configuration), input.now]
    );
    return result.rows[0].result;
  }

  async changeTenantStatus(input: {
    actorId: string; tenantId: string; expectedVersion: number; status: string; reason: string; now: number;
  }): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT ${this.control}.platform_change_tenant_status($1,$2,$3,$4,$5,$6) AS result`,
      [input.actorId, input.tenantId, input.expectedVersion, input.status, input.reason, input.now]
    );
    return result.rows[0].result;
  }
}
