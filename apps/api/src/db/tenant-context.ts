import type pg from 'pg';
import { metricsCollector } from '../observability/metrics.js';

export interface TenantContextOptions {
  setRole?: boolean;
  isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
}

/**
 * Ejecuta una operación de base de datos dentro de una transacción con aislamiento de inquilino (RLS).
 * Configura 'app.tenant_id' y cambia el rol a 'app_rw' para que las políticas de RLS sean evaluadas obligatoriamente.
 */
export async function withTenant<T>(
  poolOrClient: pg.Pool | pg.PoolClient,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: TenantContextOptions = {}
): Promise<T> {
  if (!tenantId || typeof tenantId !== 'string' || tenantId.trim() === '') {
    throw new Error('[withTenant] tenantId inválido o no suministrado.');
  }

  const isPool = 'connect' in poolOrClient && typeof (poolOrClient as pg.Pool).connect === 'function';
  const acquireStartedAt = Date.now();
  let client: pg.PoolClient;
  try {
    client = isPool ? await (poolOrClient as pg.Pool).connect() : (poolOrClient as pg.PoolClient);
  } catch (error) {
    metricsCollector.recordDatabaseTiming(tenantId, Date.now() - acquireStartedAt, 0);
    throw error;
  }
  const acquireDurationMs = isPool ? Date.now() - acquireStartedAt : 0;
  const transactionStartedAt = Date.now();

  const shouldSetRole = options.setRole !== false;

  try {
    const isolationLevel = options.isolationLevel ?? 'READ COMMITTED';
    if (!['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'].includes(isolationLevel)) {
      throw new Error('[withTenant] isolationLevel inválido.');
    }
    await client.query(`BEGIN ISOLATION LEVEL ${isolationLevel};`);
    await client.query("SELECT set_config('app.tenant_id', $1, true);", [tenantId.trim()]);
    await client.query("SELECT set_config('app.current_tenant_id', $1, true);", [tenantId.trim()]);
    if (shouldSetRole) {
      // SET ROLE applies the target role's search_path. Test pools deliberately
      // scope search_path to an ephemeral schema; preserve it across role switch
      // so tenant-scoped queries cannot escape that schema into public.
      const configuredPath = await client.query("SELECT current_setting('search_path') AS value;");
      await client.query('SET LOCAL ROLE app_rw;');
      const searchPath = configuredPath.rows?.[0]?.value;
      if (typeof searchPath === 'string' && searchPath.length) {
        await client.query("SELECT set_config('search_path', $1, true);", [searchPath]);
      }
    }

    const result = await fn(client);
    await client.query('COMMIT;');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK;');
    } catch {
      // Ignorar errores en rollback si la conexión ya se cayó
    }
    throw error;
  } finally {
    if (isPool) {
      client.release();
    }
    metricsCollector.recordDatabaseTiming(tenantId, acquireDurationMs, Date.now() - transactionStartedAt);
  }
}
