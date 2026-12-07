import type pg from 'pg';
import { Tenant, type TenantRepository } from '@plataforma/domain';

export class PgTenantRepository implements TenantRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): Tenant {
    return new Tenant(
      row.id,
      row.slug,
      row.name,
      row.domain,
      row.data_protection_mode,
      Boolean(row.zero_data_retention),
      row.status,
      typeof row.branding === 'string' ? JSON.parse(row.branding) : row.branding,
      typeof row.regional === 'string' ? JSON.parse(row.regional) : row.regional,
      Number(row.created_at),
      Number(row.updated_at)
    );
  }

  async findById(id: string): Promise<Tenant | null> {
    const res = await this.pool.query('SELECT * FROM tenants WHERE id = $1;', [id]);
    if (res.rows.length === 0) return null;
    return this.fromRow(res.rows[0]);
  }

  async findBySlug(slug: string): Promise<Tenant | null> {
    const res = await this.pool.query('SELECT * FROM tenants WHERE slug = $1;', [slug]);
    if (res.rows.length === 0) return null;
    return this.fromRow(res.rows[0]);
  }

  async save(tenant: Tenant): Promise<void> {
    await this.pool.query(
      `INSERT INTO tenants (
        id, slug, name, domain, data_protection_mode, zero_data_retention,
        status, branding, regional, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (id) DO UPDATE SET
        slug = EXCLUDED.slug,
        name = EXCLUDED.name,
        domain = EXCLUDED.domain,
        data_protection_mode = EXCLUDED.data_protection_mode,
        zero_data_retention = EXCLUDED.zero_data_retention,
        status = EXCLUDED.status,
        branding = EXCLUDED.branding,
        regional = EXCLUDED.regional,
        updated_at = EXCLUDED.updated_at;`,
      [
        tenant.id,
        tenant.slug,
        tenant.name,
        tenant.domain,
        tenant.dataProtectionMode,
        tenant.zeroDataRetention,
        tenant.status,
        JSON.stringify(tenant.branding),
        JSON.stringify(tenant.regional),
        tenant.createdAt,
        tenant.updatedAt
      ]
    );
  }

  async list(): Promise<Tenant[]> {
    const res = await this.pool.query('SELECT * FROM tenants ORDER BY created_at DESC;');
    return res.rows.map(r => this.fromRow(r));
  }
}
