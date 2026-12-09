import pg from 'pg';
import type { PlatformConfig } from '../config/platform-config.js';

export function createPlatformPool(config: PlatformConfig): pg.Pool {
  const max = Number(process.env.PLATFORM_DB_POOL_MAX || 5);
  if (!Number.isInteger(max) || max < 1 || max > 10) throw new Error('PLATFORM_DB_POOL_MAX debe ser un entero entre 1 y 10.');
  return new pg.Pool({
    connectionString: config.databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'daniela-platform-control'
  });
}

/** Falla cerrada si la credencial global hereda poder institucional o de DDL. */
export async function assertPlatformDbRole(pool: pg.Pool, schema: string): Promise<void> {
  const result = await pool.query(
    `SELECT current_user AS username, current_database() AS database_name,
            r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
            pg_has_role(current_user, 'app_rw', 'MEMBER') AS is_app_rw_member,
            pg_has_role(current_user, 'platform_rw', 'MEMBER') AS is_platform_rw_member,
            pg_has_role(current_user, 'platform_provisioner', 'MEMBER') AS is_platform_provisioner_member,
            has_schema_privilege(current_user, $1, 'USAGE') AS control_schema_usage,
            has_schema_privilege(current_user, $1, 'CREATE') AS can_create_control_objects,
            EXISTS (
              SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
                AND (has_table_privilege(current_user,c.oid,'SELECT') OR has_table_privilege(current_user,c.oid,'INSERT') OR
                     has_table_privilege(current_user,c.oid,'UPDATE') OR has_table_privilege(current_user,c.oid,'DELETE'))
            ) AS can_access_public_tables,
            (has_table_privilege(current_user, 'public.users', 'SELECT') OR has_table_privilege(current_user, 'public.users', 'INSERT') OR
             has_table_privilege(current_user, 'public.users', 'UPDATE') OR has_table_privilege(current_user, 'public.users', 'DELETE')) AS can_access_users,
            (has_table_privilege(current_user, 'public.tenants', 'SELECT') OR has_table_privilege(current_user, 'public.tenants', 'INSERT') OR
             has_table_privilege(current_user, 'public.tenants', 'UPDATE') OR has_table_privilege(current_user, 'public.tenants', 'DELETE')) AS can_access_tenants,
            (has_table_privilege(current_user, 'public.rate_limits', 'SELECT') OR has_table_privilege(current_user, 'public.rate_limits', 'INSERT') OR
             has_table_privilege(current_user, 'public.rate_limits', 'UPDATE') OR has_table_privilege(current_user, 'public.rate_limits', 'DELETE')) AS can_access_tenant_rate_limits
       FROM pg_roles r WHERE r.rolname=current_user`,
    [schema]
  );
  const row = result.rows[0];
  if (!row || row.rolsuper || row.rolbypassrls || row.rolcreaterole || row.rolcreatedb || row.is_app_rw_member ||
      !row.is_platform_rw_member || row.is_platform_provisioner_member ||
      row.can_create_control_objects || row.can_access_public_tables || row.can_access_users || row.can_access_tenants ||
      row.can_access_tenant_rate_limits || !row.control_schema_usage) {
    throw new Error('La credencial PLATFORM_DATABASE_URL no cumple el perfil de privilegio mínimo.');
  }
}
