import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertE2EDatabaseTarget } from './database-safety.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const MIGRATIONS_DIR = path.join(ROOT, 'db', 'migrations');
const PUBLIC_ROLE_PROBE_TABLES = ['users', 'tenants', 'rate_limits'];

async function ensurePublicRoleProbeTables(client, createdTables) {
  for (const table of PUBLIC_ROLE_PROBE_TABLES) {
    const exists = await client.query('SELECT to_regclass($1) AS relation', [`public.${table}`]);
    if (exists.rows[0]?.relation) continue;
    await client.query(`CREATE TABLE public.${table} (id text PRIMARY KEY)`);
    await client.query(`COMMENT ON TABLE public.${table} IS 'Disposable E2E platform-role access probe; empty and owned by global setup.'`);
    createdTables.push(table);
  }
}

async function dropPublicRoleProbeTables(client, createdTables) {
  const errors = [];
  for (const table of [...createdTables].reverse()) {
    try { await client.query(`DROP TABLE IF EXISTS public.${table}`); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to drop E2E-owned public access probes.');
}

export default async function globalSetup() {
  const baseUrl = assertE2EDatabaseTarget(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
  // Keep the isolated Playwright schema inside the strict test_* allowlist used
  // by assertDisposableDatabase() after this URL becomes DATABASE_URL.
  const schema = `test_e2e_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const platformSchema = `${schema}_platform_control`;
  const rootClient = new pg.Client({ connectionString: baseUrl });
  let schemaCreated = false;
  const createdPublicProbeTables = [];

  try {
    await rootClient.connect();
    await rootClient.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;

    const pool = new pg.Pool({
      connectionString: baseUrl,
      options: `-c search_path=${schema},public`,
      max: 1
    });
    try {
      const migrations = fs.readdirSync(MIGRATIONS_DIR).filter(name => name.endsWith('.sql')).sort();
      for (const migration of migrations) {
        await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, migration), 'utf8'));
      }
    } finally {
      await pool.end();
    }
    // Create only after the isolated application migrations so unqualified
    // CREATE TABLE statements resolve into the private schema first.
    await ensurePublicRoleProbeTables(rootClient, createdPublicProbeTables);

    const isolatedUrl = new URL(baseUrl);
    isolatedUrl.searchParams.set('options', `-c search_path=${schema},public`);
    process.env.E2E_BASE_DATABASE_URL = baseUrl;
    process.env.DATABASE_URL = isolatedUrl.href;
    // The isolated fixture URL is used for migrations and test setup, not as
    // an app_rw runtime principal. Avoid falsely attesting it as app runtime.
    delete process.env.APP_DATABASE_URL;
    process.env.TEST_DATABASE_URL = isolatedUrl.href;
    process.env.E2E_TEST_SCHEMA = schema;
    process.env.E2E_PLATFORM_SCHEMA = platformSchema;
    process.env.NODE_ENV = 'test';
    process.env.AI_MODE = 'simulated';

    return async () => {
      const cleanupClient = new pg.Client({ connectionString: baseUrl });
      const errors = [];
      try {
        await cleanupClient.connect();
        for (const statement of [
          `DROP SCHEMA IF EXISTS "${platformSchema}" CASCADE`,
          `DROP SCHEMA IF EXISTS "${schema}" CASCADE`
        ]) {
          try { await cleanupClient.query(statement); }
          catch (error) { errors.push(error); }
        }
        try { await dropPublicRoleProbeTables(cleanupClient, createdPublicProbeTables); }
        catch (error) { errors.push(error); }
      } finally {
        await cleanupClient.end();
      }
      if (errors.length) throw new AggregateError(errors, 'E2E global cleanup failed.');
    };
  } catch (error) {
    if (schemaCreated) {
      await rootClient.query(`DROP SCHEMA IF EXISTS "${platformSchema}" CASCADE`).catch(() => {});
      await rootClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    }
    await dropPublicRoleProbeTables(rootClient, createdPublicProbeTables).catch(cleanupError => {
      if (error && typeof error === 'object') error.cleanupError = cleanupError;
    });
    throw error;
  } finally {
    await rootClient.end();
  }
}
