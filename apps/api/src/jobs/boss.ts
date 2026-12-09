import { PgBoss } from 'pg-boss';
import { config } from '../config.js';

let bossInstance: PgBoss | null = null;

export function getBoss(connectionString?: string): PgBoss {
  if (bossInstance) return bossInstance;
  bossInstance = new PgBoss({
    connectionString: connectionString || config.PG_BOSS_DATABASE_URL || config.DATABASE_URL,
    schema: config.PG_BOSS_SCHEMA,
    // A separately credentialed broker must use a schema provisioned for and
    // owned by that role. It may run migrations inside the schema, never create
    // a shared/public schema or require database-level CREATE privileges.
    createSchema: config.PG_BOSS_CREATE_SCHEMA,
    max: config.PG_BOSS_POOL_MAX
  });
  bossInstance.on('error', (err) => {
    console.warn('[pg-boss] Error emitido en instancia boss:', err.message);
  });
  return bossInstance;
}

export async function stopBoss(): Promise<void> {
  if (bossInstance) {
    await bossInstance.stop();
    bossInstance = null;
  }
}
