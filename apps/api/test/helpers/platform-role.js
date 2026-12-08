import crypto from 'node:crypto';
import pg from 'pg';

const { Client, Pool } = pg;

export async function withPlatformRuntimeRole(testUrl, controlSchema, callback) {
  const role = `ap02_${crypto.randomBytes(6).toString('hex')}`;
  const password = crypto.randomBytes(24).toString('hex');
  const root = new Client({ connectionString: testUrl });
  await root.connect();
  let pool;
  try {
    await root.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await root.query(`GRANT platform_rw TO ${role}`);
    await root.query(`GRANT USAGE ON SCHEMA "${controlSchema}" TO ${role}`);
    for (const table of ['principals', 'identities', 'sessions']) {
      await root.query(`GRANT SELECT ON TABLE "${controlSchema}".${table} TO ${role}`);
    }
    await root.query(`GRANT INSERT ON TABLE "${controlSchema}".principals,"${controlSchema}".identities TO ${role}`);
    await root.query(`GRANT INSERT,UPDATE ON TABLE "${controlSchema}".sessions TO ${role}`);
    await root.query(`GRANT INSERT ON TABLE "${controlSchema}".audit_events TO ${role}`);
    await root.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE "${controlSchema}".login_rate_limits TO ${role}`);
    await root.query(`GRANT UPDATE (password_hash,updated_at) ON TABLE "${controlSchema}".identities TO ${role}`);
    await root.query(`GRANT UPDATE (credential_version,updated_at) ON TABLE "${controlSchema}".principals TO ${role}`);
    const roleUrl = new URL(testUrl);
    roleUrl.username = role;
    roleUrl.password = password;
    // The platform credential must not inherit the institutional test schema's
    // search path. Keep other disposable connection parameters intact.
    roleUrl.searchParams.set('options', '-c search_path=public');
    pool = new Pool({ connectionString: roleUrl.href, max: 5, application_name: 'ap02-isolated-test-role' });
    await callback({ pool, role, controlSchema, connectionString: roleUrl.href });
  } finally {
    if (pool) await pool.end();
    try {
      await root.query(`REVOKE platform_rw FROM ${role}`).catch(() => {});
      await root.query(`DROP OWNED BY ${role}`);
      await root.query(`DROP ROLE IF EXISTS ${role}`);
    } finally {
      await root.end();
    }
  }
}
