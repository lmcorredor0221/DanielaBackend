import pg from 'pg';
import { assertE2EDatabaseTarget } from './database-safety.js';

const { Client } = pg;

export default async function globalTeardown() {
  const schema = process.env.E2E_TEST_SCHEMA;
  const platformSchema = process.env.E2E_PLATFORM_SCHEMA;
  if (!schema && !platformSchema) return;

  const expectedSchema = /^test_e2e_\d+_[a-f0-9]{8}$/;
  if (!expectedSchema.test(schema || '') || platformSchema !== `${schema}_platform_control`) {
    throw new Error('E2E teardown: nombres de schemas fuera del patrón generado; no se ejecutó SQL destructivo.');
  }
  const authAccessSchema = `${schema}_auth_access`;
  if (authAccessSchema.length > 63 || !new RegExp(`^${schema}_auth_access$`).test(authAccessSchema)) {
    throw new Error('E2E teardown: el schema derivado de límites no coincide con el patrón generado.');
  }

  const baseUrl = process.env.E2E_BASE_DATABASE_URL || process.env.TEST_DATABASE_URL;
  const safeUrl = assertE2EDatabaseTarget(baseUrl, baseUrl);
  const client = new Client({ connectionString: safeUrl });
  try {
    await client.connect();
    const existing = await client.query(
      `SELECT current_user AS actor, actor_role.rolsuper AS actor_superuser,
              n.nspname, pg_get_userbyid(n.nspowner) AS owner
       FROM pg_namespace n CROSS JOIN pg_roles actor_role
       WHERE actor_role.rolname=current_user AND n.nspname = ANY($1::text[]) ORDER BY n.nspname;`,
      [[schema, platformSchema, authAccessSchema]]
    );
    const unsafeOwner = existing.rows.find(row => row.nspname === authAccessSchema
      ? row.owner !== 'auth_access_capability' || row.actor_superuser !== true
      : row.owner !== row.actor);
    if (unsafeOwner) throw new Error(`E2E teardown: actor/owner inesperado para ${unsafeOwner.nspname}; no se eliminaron schemas.`);
    await client.query(`DROP SCHEMA IF EXISTS "${authAccessSchema}" CASCADE;`);
    await client.query(`DROP SCHEMA IF EXISTS "${platformSchema}" CASCADE;`);
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE;`);
  } finally {
    await client.end();
  }
}
