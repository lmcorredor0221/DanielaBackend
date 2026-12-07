#!/usr/bin/env node
'use strict';

const pg = require('pg');
const { loadPlatformConfig } = require('../apps/api/dist/config/platform-config.js');
const { assertPlatformDbRole } = require('../apps/api/dist/db/platform-pool.js');
const { bootstrapPlatformAdmin } = require('../apps/api/dist/security/platform-bootstrap.service.js');

async function main() {
  const config = loadPlatformConfig(process.env);
  const action = process.env.PLATFORM_BOOTSTRAP_ACTION === 'reset-password' ? 'reset-password' : 'create';
  const username = process.env.PLATFORM_BOOTSTRAP_USERNAME || '';
  const password = process.env.PLATFORM_BOOTSTRAP_PASSWORD || '';
  if (!username || !password) throw new Error('Define PLATFORM_BOOTSTRAP_USERNAME y PLATFORM_BOOTSTRAP_PASSWORD en el entorno local.');
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1, application_name: 'daniela-platform-bootstrap' });
  try {
    await assertPlatformDbRole(pool, config.controlSchema);
    const result = await bootstrapPlatformAdmin(pool, config.controlSchema, { action, username, password });
    console.log(JSON.stringify({ status: result.status, principalId: result.principalId, authentication: 'username_password', mfa: false }));
  } finally {
    await pool.end();
    process.env.PLATFORM_BOOTSTRAP_PASSWORD = '';
    delete process.env.PLATFORM_BOOTSTRAP_PASSWORD;
  }
}

main().catch((error) => {
  process.env.PLATFORM_BOOTSTRAP_PASSWORD = '';
  delete process.env.PLATFORM_BOOTSTRAP_PASSWORD;
  console.error(`Bootstrap de plataforma fallido: ${error.message}`);
  process.exitCode = 1;
});
