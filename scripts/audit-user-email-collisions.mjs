#!/usr/bin/env node
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = process.cwd();
const apiRequire = createRequire(path.join(root, 'apps/api/package.json'));
const { Client } = apiRequire('pg');

function arg(name) {
  const prefix = '--' + name + '=';
  const value = process.argv.find(item => item.startsWith(prefix));
  return value ? value.slice(prefix.length) : undefined;
}

const connectionString = process.env.DATABASE_URL || process.env.TEST_DATABASE_URL;
const confirmedTarget = arg('confirm-target');
const schema = arg('schema') || 'public';
if (!connectionString || !confirmedTarget) {
  console.error('Uso: DATABASE_URL=<destino> node scripts/audit-user-email-collisions.mjs --confirm-target=<database> [--schema=public]');
  process.exit(2);
}
if (!/^[a-z][a-z0-9_]*$/i.test(schema)) {
  console.error('El nombre de esquema no es válido.');
  process.exit(2);
}

const parsed = new URL(connectionString);
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
if (database !== confirmedTarget) {
  console.error('El destino no coincide con --confirm-target; auditoría cancelada.');
  process.exit(2);
}

const client = new Client({ connectionString });
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const result = await client.query(
    'SELECT tenant_id, lower(btrim(email)) AS normalized_email, ' +
    'array_agg(id::text ORDER BY id::text) AS user_ids, count(*)::int AS row_count ' +
    'FROM "' + schema + '".users GROUP BY tenant_id, lower(btrim(email)) ' +
    'HAVING count(*) > 1 ORDER BY tenant_id, lower(btrim(email))'
  );
  const groups = result.rows.map(row => ({
    tenantId: row.tenant_id,
    normalizedEmailSha256: crypto.createHash('sha256').update(row.normalized_email).digest('hex'),
    userIds: row.user_ids,
    rowCount: row.row_count
  }));
  console.log(JSON.stringify({
    database,
    schema,
    readOnly: true,
    collisionGroups: groups.length,
    collisionRows: groups.reduce((total, group) => total + group.rowCount, 0),
    groups,
    emailsPrinted: false
  }, null, 2));
  await client.query('ROLLBACK');
  if (groups.length) process.exitCode = 2;
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('Auditoría fallida: ' + error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
