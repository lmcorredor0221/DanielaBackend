import crypto from 'node:crypto';
import pg from 'pg';

const { Client, Pool } = pg;

/** Creates a disposable LOGIN that can assume only the institutional app_rw role. */
export async function withAppRuntimeRole(testUrl, schemaName, callback) {
  const role = `ap10_app_${crypto.randomBytes(6).toString('hex')}`;
  const password = crypto.randomBytes(24).toString('hex');
  const root = new Client({ connectionString: testUrl });
  await root.connect();
  let pool;
  try {
    await root.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`);
    await root.query(`GRANT app_rw TO ${role}`);
    const roleUrl = new URL(testUrl);
    roleUrl.username = role;
    roleUrl.password = password;
    if (schemaName !== 'public') roleUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
    pool = new Pool({ connectionString: roleUrl.href, max: 3, application_name: 'ap10-app-runtime-role' });
    await callback({ pool, role, databaseUrl: roleUrl.href });
  } finally {
    if (pool) await pool.end();
    try {
      await root.query(`REVOKE app_rw FROM ${role}`).catch(() => {});
      await root.query(`DROP OWNED BY ${role}`).catch(() => {});
      await root.query(`DROP ROLE IF EXISTS ${role}`);
    } finally {
      await root.end();
    }
  }
}
