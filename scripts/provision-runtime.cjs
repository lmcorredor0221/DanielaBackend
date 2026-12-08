#!/usr/bin/env node
'use strict';
// Explicit installation step, never invoked by an API or worker.
const pg = require('pg');
const ident = value => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid runtime role/schema identifier');
  return `"${value}"`;
};
function configuration(env) {
  if (env.RUNTIME_PROVISION_CONFIRM !== 'provision-runtime-roles') throw new Error('Explicit provisioning confirmation required');
  const names = ['MIGRATION_DATABASE_URL', 'APP_DATABASE_URL', 'PLATFORM_DATABASE_URL', 'PG_BOSS_DATABASE_URL'];
  const urls = names.map(name => {
    if (!env[name]) throw new Error(`${name} required`);
    const url = new URL(env[name]);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('PostgreSQL URL required');
    return url;
  });
  if (urls.some(url => url.host !== urls[0].host || url.pathname !== urls[0].pathname)) throw new Error('All roles must target the same explicit database');
  const roles = urls.map(url => decodeURIComponent(url.username));
  roles.forEach(ident);
  if (new Set(roles).size !== 4) throw new Error('Migration, institutional, platform and broker roles must differ');
  urls.slice(1).forEach(url => { if (decodeURIComponent(url.password).length < 24) throw new Error('Runtime passwords require at least 24 characters'); });
  const schema = env.PG_BOSS_SCHEMA || 'pgboss'; ident(schema);
  return { urls, roles, schema };
}
async function provision(env = process.env) {
  const { urls, roles, schema } = configuration(env);
  const client = new pg.Client({ connectionString: urls[0].href });
  await client.connect();
  try {
    await client.query('BEGIN');
    for (let n = 1; n < roles.length; n++) {
      const role = roles[n];
      const exists = await client.query('SELECT rolname FROM pg_roles WHERE rolname=$1', [role]);
      if (!exists.rowCount) {
        const literal = (await client.query('SELECT quote_literal($1) AS value', [decodeURIComponent(urls[n].password)])).rows[0].value;
        await client.query(`CREATE ROLE ${ident(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${literal}`);
      }
    }
    await client.query(`GRANT app_rw TO ${ident(roles[1])}`);
    await client.query(`GRANT platform_rw TO ${ident(roles[2])}`);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)} AUTHORIZATION ${ident(roles[3])}`);
    const owner = await client.query('SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname=$1', [schema]);
    if (owner.rows[0]?.owner !== roles[3]) throw new Error('Broker schema belongs to a different role; not taking ownership');
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { await client.end(); }
  // Exercise the existing runtime guards with the actual non-privileged connections.
  const { assertInstitutionalRuntimeRole } = await import('../apps/api/dist/db/runtime-role.js');
  const { assertPlatformDbRole } = await import('../apps/api/dist/db/platform-pool.js');
  for (const [index, check] of [[1, assertInstitutionalRuntimeRole], [2, p => assertPlatformDbRole(p, 'platform_control')]]) {
    const pool = new pg.Pool({ connectionString: urls[index].href });
    try { await check(pool); } finally { await pool.end(); }
  }
  return { status: 'PASS', roles: roles.slice(1), brokerSchema: schema };
}
if (require.main === module) provision().then(value => console.log(JSON.stringify(value))).catch(error => {
  console.error(String(error.message).replace(/postgres(?:ql)?:\/\/\S+/g, '[REDACTED]')); process.exitCode = 1;
});
module.exports = { configuration, provision };
