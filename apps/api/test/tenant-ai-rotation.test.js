import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';
import { PlatformAuthService } from '../dist/security/platform-auth.service.js';
import { createAppSecretCipher } from '../dist/security/crypto.js';
import { createTenantAiCredentialCodec } from '../dist/security/tenant-ai-credential-codec.js';
import { resolveTenantAiKeyring } from '../dist/config/app-kek.js';
import {
  analyzeCredentialSnapshot,
  authenticatePlatformSession,
  createDryRunPlan,
  parseRotationArgs,
  rotateTenantRows,
  validateLocalTarget,
  withAuthorizedMaintenance
} from '../../../scripts/rotate-tenant-ai-credentials.mjs';

async function makeLoginRole(testUrl, name, member, schemaName) {
  const password = crypto.randomBytes(24).toString('hex');
  const root = new pg.Client({ connectionString: testUrl });
  await root.connect();
  try {
    await root.query(`CREATE ROLE ${name} LOGIN NOINHERIT PASSWORD '${password}'`);
    await root.query(`GRANT ${member} TO ${name}`);
    await root.query(`GRANT USAGE ON SCHEMA "${schemaName}" TO ${name}`);
  } finally { await root.end(); }
  const url = new URL(testUrl); url.username = name; url.password = password;
  return { name, password, pool: new pg.Pool({ connectionString: url.toString(), options: `-c search_path=${schemaName},public`, max: 2 }) };
}

async function dropLoginRole(testUrl, name, schemas = []) {
  const root = new pg.Client({ connectionString: testUrl }); await root.connect();
  try {
    for (const schema of schemas) await root.query(`REVOKE ALL ON SCHEMA "${schema}" FROM ${name}`);
    await root.query(`REVOKE app_rw,platform_rw,platform_ai_maintenance_executor FROM ${name}`);
    await root.query(`DROP ROLE IF EXISTS ${name}`);
  } finally { await root.end(); }
}

test('IA03b3-T02 inventario cifrado, sesión global, CAS, rotación reanudable y privilegios post-drop', async (t) => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantId = `rot_${suffix}`;
      const crashTenantId = `rot_crash_${suffix}`;
      const corruptTenantId = `rot_corrupt_${suffix}`;
      const now = Date.now();
      const appKek = crypto.randomBytes(32).toString('hex');
      const keyring = resolveTenantAiKeyring(JSON.stringify({ fixture: crypto.randomBytes(32).toString('hex') }), 'fixture');
      const codec = createTenantAiCredentialCodec({ keyring, legacyAppKek: appKek });
      const deepseekSecret = `synthetic-deepseek-${suffix}`;
      const openaiSecret = `synthetic-openai-${suffix}`;
      const geminiSecret = `synthetic-gemini-${suffix}`;
      const crashSecret = `synthetic-crash-${suffix}`;
      const legacy = createAppSecretCipher(appKek).encrypt(deepseekSecret);
      const openaiLegacy = createAppSecretCipher(appKek).encrypt(openaiSecret);
      const crashLegacy = createAppSecretCipher(appKek).encrypt(crashSecret);
      const geminiCurrent = codec.encrypt(geminiSecret, { tenantId, provider: 'gemini', field: 'gemini_api_key_enc' });

      await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'Rotation fixture','','ACTIVE',$2,$2),($3,$3,'Crash fixture','','ACTIVE',$2,$2),($4,$4,'Corrupt fixture','','ACTIVE',$2,$2)`, [tenantId, now, crashTenantId, corruptTenantId]);
      await pool.query(`INSERT INTO tenant_ai_configs(id,tenant_id,deepseek_api_key_enc,openai_api_key_enc,gemini_api_key_enc,updated_at)
        VALUES($1,$2,$3,$4,$5,$6),($7,$8,$9,NULL,NULL,$6),($10,$11,'v1:malformed',NULL,NULL,$6)`,
        [`cfg_${suffix}`, tenantId, legacy, openaiLegacy, geminiCurrent, now,
          `cfg_crash_${suffix}`, crashTenantId, crashLegacy, `cfg_corrupt_${suffix}`, corruptTenantId]);

      const adminUsername = `rotation.admin.${suffix}`;
      const adminPassword = `Synthetic-Admin-${suffix}-Secure!`;
      const platformConfig = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43119', APP_KEK: appKek });
      const created = await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action: 'create', username: adminUsername, password: adminPassword });
      const auth = new PlatformAuthService(runtimePool, { schema: platformSchemaName, jwtSecret: platformConfig.jwtSecret,
        accessTtlSeconds: platformConfig.accessTtlSeconds, sessionTtlMs: platformConfig.sessionTtlMs });
      const session = await auth.login(adminUsername, adminPassword, {});
      assert.ok(session?.accessToken);
      assert.equal((await authenticatePlatformSession(auth, session.accessToken)).id, created.principalId);

      const allowlistEnv = { NODE_ENV: 'test', PLATFORM_AI_ROTATION_ALLOWED_DATABASES: 'plataforma_test_disposable', PLATFORM_AI_ROTATION_ALLOWED_TENANTS: `${tenantId},${corruptTenantId}` };
      assert.equal(validateLocalTarget('postgres://x:y@127.0.0.1:5432/plataforma_test_disposable', allowlistEnv, [tenantId]).database, 'plataforma_test_disposable');
      assert.throws(() => validateLocalTarget('postgres://x:y@127.0.0.1:5432/plataforma_pedagogica', allowlistEnv, [tenantId]), /MAINTENANCE_TARGET_NOT_ALLOWLISTED/);
      assert.throws(() => validateLocalTarget('postgres://x:y@127.0.0.1:5432/plataforma_test_disposable', allowlistEnv, [crashTenantId]), /TENANT_ALLOWLIST_REQUIRED/);
      assert.deepEqual(parseRotationArgs(['--mode', 'plan', '--tenant', tenantId]), { mode: 'plan', tenantIds: [tenantId] });
      assert.throws(() => parseRotationArgs(['--mode', 'apply']), /TENANT_ALLOWLIST_REQUIRED/);

      const appLogin = await makeLoginRole(testUrl, `rot_app_${suffix}`, 'app_rw', schemaName);
      const platformLogin = await makeLoginRole(testUrl, `rot_platform_${suffix}`, 'platform_rw', platformSchemaName);
      const executorLogin = await makeLoginRole(testUrl, `rot_exec_${suffix}`, 'platform_ai_maintenance_executor', platformSchemaName);
      const logins = [appLogin, platformLogin, executorLogin];
      let tempDir;
      try {
        const privilege = await pool.query(`SELECT
          (SELECT rolcanlogin AND rolconnlimit=0 AND rolinherit=false AND NOT rolsuper AND NOT rolbypassrls AND rolpassword IS NULL FROM pg_authid WHERE rolname='platform_ai_maintenance_executor') executor_locked_by_default,
          has_table_privilege('platform_ai_maintenance_executor','"${schemaName}".tenant_ai_configs','SELECT') executor_select,
          has_table_privilege('platform_ai_maintenance_executor','"${schemaName}".tenant_ai_configs','UPDATE') executor_update,
          has_function_privilege('platform_ai_maintenance_executor', '"${platformSchemaName}".platform_rotate_tenant_ai_credentials(text,text,integer,jsonb,text,bigint)', 'EXECUTE') executor_direct_exec,
          has_function_privilege('app_rw', '"${platformSchemaName}".platform_rotate_tenant_ai_credentials(text,text,integer,jsonb,text,bigint)', 'EXECUTE') app_exec,
          has_function_privilege('platform_rw', '"${platformSchemaName}".platform_rotate_tenant_ai_credentials(text,text,integer,jsonb,text,bigint)', 'EXECUTE') platform_exec`);
        assert.deepEqual(privilege.rows[0], { executor_locked_by_default: true, executor_select: false, executor_update: false, executor_direct_exec: false, app_exec: false, platform_exec: false });

        // CONNECTION LIMIT 0 blocks a direct executor session even if local
        // pg_hba happens to trust connections; no operational secret is stored.
        const directPassword = `synthetic-lock-${suffix}-${crypto.randomBytes(8).toString('hex')}`;
        const alterExecutor = await pool.query(`SELECT format('ALTER ROLE platform_ai_maintenance_executor LOGIN NOINHERIT CONNECTION LIMIT 0 PASSWORD %L', $1::text) AS sql`, [directPassword]);
        await pool.query(alterExecutor.rows[0].sql);
        const directUrl = new URL(testUrl); directUrl.username = 'platform_ai_maintenance_executor'; directUrl.password = directPassword;
        const directClient = new pg.Client({ connectionString: directUrl.toString() });
        let directConnectError;
        try { await directClient.connect(); }
        catch (error) { directConnectError = error; }
        finally {
          try { await directClient.end(); } catch {}
          await pool.query('ALTER ROLE platform_ai_maintenance_executor LOGIN NOINHERIT CONNECTION LIMIT 0 PASSWORD NULL');
        }
        assert.equal(directConnectError?.code, '53300', 'el límite cero rechaza la sesión directa del executor');

        for (const login of [appLogin, platformLogin]) {
          const client = await login.pool.connect();
          try {
            const role = login === appLogin ? 'app_rw' : 'platform_rw';
            await client.query(`SET ROLE ${role}`);
            await assert.rejects(client.query('SET ROLE platform_ai_maintenance'), error => error.code === '42501');
            await client.query('RESET ROLE');
          } finally { client.release(); }
        }

        const dryRun = await createDryRunPlan({ pool: executorLogin.pool, controlSchema: platformSchemaName,
          actorId: created.principalId, tenantIds: [tenantId], reason: 'IA03b1 fixture preflight', codec });
        assert.equal(dryRun.rows[0].status, 'READY');
        assert.deepEqual(dryRun.rows[0].summary, { v1: 2, aiv2: 1, corrupt: 0, alreadyCurrent: 1, toRotate: 2 });
        assert.equal(JSON.stringify(dryRun).includes(deepseekSecret), false);
        assert.equal(JSON.stringify(dryRun).includes(openaiSecret), false);
        assert.equal(JSON.stringify(dryRun).includes(legacy), false);
        const noWrite = (await pool.query('SELECT deepseek_api_key_enc,openai_api_key_enc,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId])).rows[0];
        assert.equal(noWrite.deepseek_api_key_enc, legacy);
        assert.equal(noWrite.openai_api_key_enc, openaiLegacy);
        assert.equal(noWrite.config_version, 1);
        assert.equal((await pool.query(`SELECT count(*)::int n FROM "${platformSchemaName}".audit_events WHERE target_tenant_id=$1 AND action LIKE 'TENANT_AI_CREDENTIAL_ROTATION_%'`, [tenantId])).rows[0].n, 0,
          'dry-run read audit and all work roll back; no persistent write');

        const corruptPlan = await createDryRunPlan({ pool: executorLogin.pool, controlSchema: platformSchemaName,
          actorId: created.principalId, tenantIds: [corruptTenantId], reason: 'IA03b1 corrupt fixture', codec });
        assert.equal(corruptPlan.rows[0].status, 'BLOCKED_CORRUPT');
        assert.equal(corruptPlan.rows[0].summary.corrupt, 1);
        await assert.rejects(rotateTenantRows({ pool: executorLogin.pool, controlSchema: platformSchemaName, actorId: created.principalId,
          tenantIds: [corruptTenantId], reason: 'IA03b1 corrupt fixture', codec, stateFile: path.join(os.tmpdir(), `ia03b1-corrupt-${suffix}.json`), mode: 'apply' }),
          error => error.code === 'TENANT_AI_CREDENTIAL_UNREADABLE');
        const corruptUnchanged = (await pool.query('SELECT deepseek_api_key_enc,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [corruptTenantId])).rows[0];
        assert.equal(corruptUnchanged.deepseek_api_key_enc, 'v1:malformed'); assert.equal(corruptUnchanged.config_version, 1);

        // A stale editor is rejected by CAS; no secret or academic/config field is overwritten.
        const beforeConcurrent = await createDryRunPlan({ pool: executorLogin.pool, controlSchema: platformSchemaName,
          actorId: created.principalId, tenantIds: [tenantId], reason: 'IA03b1 CAS fixture', codec });
        await pool.query('UPDATE tenant_ai_configs SET temperature=0.77,config_version=2 WHERE tenant_id=$1', [tenantId]);
        const client = await executorLogin.pool.connect();
        try {
          await client.query('BEGIN'); await client.query('SET LOCAL ROLE platform_ai_maintenance');
          const patch = analyzeCredentialSnapshot({ status: 'OK', tenantId, configVersion: 1, credentials: {
            deepseek: { encrypted: legacy }, openai: { encrypted: openaiLegacy },
            gemini: { encrypted: geminiCurrent }
          } }, codec).patch;
          const conflict = await client.query(`SELECT "${platformSchemaName}".platform_rotate_tenant_ai_credentials($1,$2,1,$3::jsonb,$4,$5) AS result`,
            [created.principalId, tenantId, JSON.stringify(patch), 'IA03b1 stale version test', now + 1]);
          assert.equal(conflict.rows[0].result.status, 'VERSION_CONFLICT');
          await client.query('ROLLBACK');
        } finally { client.release(); }
        assert.equal(beforeConcurrent.rows[0].version, 1);
        const afterConflict = (await pool.query('SELECT temperature,config_version,deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId])).rows[0];
        assert.equal(afterConflict.temperature, '0.77'); assert.equal(afterConflict.config_version, 2);
        assert.equal(afterConflict.deepseek_api_key_enc, legacy);

        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia03b1-'));
        const stateFile = path.join(tempDir, 'receipt.json');
        const rotated = await rotateTenantRows({ pool: executorLogin.pool, controlSchema: platformSchemaName,
          actorId: created.principalId, tenantIds: [tenantId], reason: 'IA03b1 synthetic rotation test', codec, stateFile, mode: 'apply', now: () => now + 2 });
        assert.equal(rotated.rows[0].status, 'ROTATED');
        const final = (await pool.query('SELECT deepseek_api_key_enc,openai_api_key_enc,gemini_api_key_enc,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId])).rows[0];
        assert.equal(final.config_version, 3);
        assert.equal(codec.decrypt(final.deepseek_api_key_enc, { tenantId, provider: 'deepseek', field: 'deepseek_api_key_enc' }), deepseekSecret);
        assert.equal(codec.decrypt(final.openai_api_key_enc, { tenantId, provider: 'openai', field: 'openai_api_key_enc' }), openaiSecret);
        assert.equal(codec.decrypt(final.gemini_api_key_enc, { tenantId, provider: 'gemini', field: 'gemini_api_key_enc' }), geminiSecret);
        const receipt = fs.readFileSync(stateFile, 'utf8');
        assert.equal(receipt.includes(deepseekSecret), false); assert.equal(receipt.includes(final.deepseek_api_key_enc), false);
        const audit = (await pool.query(`SELECT action,reason,metadata::text metadata FROM "${platformSchemaName}".audit_events WHERE target_tenant_id=$1 AND action IN ('TENANT_AI_CREDENTIAL_ROTATION_READ','TENANT_AI_CREDENTIALS_ROTATED')`, [tenantId])).rows;
        assert.equal(audit.length, 3, 'read/readback/rotation audit committed with the row');
        assert.equal(JSON.stringify(audit).includes(deepseekSecret), false); assert.equal(JSON.stringify(audit).includes(final.deepseek_api_key_enc), false);

        // Simulate a crash after row commit but before the receipt rename; resume is idempotent.
        const blockedState = path.join(tempDir, 'existing-directory'); fs.mkdirSync(blockedState);
        await assert.rejects(rotateTenantRows({ pool: executorLogin.pool, controlSchema: platformSchemaName, actorId: created.principalId,
          tenantIds: [crashTenantId], reason: 'IA03b1 crash recovery test', codec, stateFile: blockedState, mode: 'apply', now: () => now + 3 }));
        const afterCrash = (await pool.query('SELECT deepseek_api_key_enc,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [crashTenantId])).rows[0];
        assert.equal(afterCrash.deepseek_api_key_enc.startsWith('aiv2:'), true); assert.equal(afterCrash.config_version, 2);
        const resumeFile = path.join(tempDir, 'resumed.json');
        const resumed = await rotateTenantRows({ pool: executorLogin.pool, controlSchema: platformSchemaName, actorId: created.principalId,
          tenantIds: [crashTenantId], reason: 'IA03b1 crash recovery test', codec, stateFile: resumeFile, mode: 'resume', now: () => now + 4 });
        assert.equal(resumed.rows[0].status, 'CURRENT');
        assert.equal((await pool.query('SELECT config_version FROM tenant_ai_configs WHERE tenant_id=$1', [crashTenantId])).rows[0].config_version, 2);

        let maintenanceOpened = false;
        await assert.rejects(withAuthorizedMaintenance({ authService: auth, accessToken: 'forged-token',
          openMaintenancePool: async () => { maintenanceOpened = true; return executorLogin.pool; }, operation: async () => 'bad' }), /PLATFORM_SESSION_INVALID/);
        assert.equal(maintenanceOpened, false, 'token inválido se rechaza antes de abrir conexión privada');
        const authorized = await withAuthorizedMaintenance({ authService: auth, accessToken: session.accessToken,
          openMaintenancePool: async () => ({ end: async () => {} }), operation: async ({ principal }) => principal.id });
        assert.equal(authorized, created.principalId);
        await auth.logout(session.refreshToken);
        maintenanceOpened = false;
        await assert.rejects(withAuthorizedMaintenance({ authService: auth, accessToken: session.accessToken,
          openMaintenancePool: async () => { maintenanceOpened = true; return executorLogin.pool; }, operation: async () => 'bad' }), /PLATFORM_SESSION_INVALID/);
        assert.equal(maintenanceOpened, false, 'sesión revocada no abre conexión privada');
      } finally {
        if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
        for (const login of logins) await login.pool.end();
        for (const login of logins) await dropLoginRole(testUrl, login.name, [schemaName, platformSchemaName]);
        const cleanupCheck = new pg.Client({ connectionString: testUrl }); await cleanupCheck.connect();
        try {
          const remnants = await cleanupCheck.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])', [logins.map(login => login.name)]);
          assert.equal(remnants.rowCount, 0, 'all temporary login roles are removed');
        } finally { await cleanupCheck.end(); }
        await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id IN ($1,$2,$3)', [tenantId, crashTenantId, corruptTenantId]);
        await pool.query(`DELETE FROM "${platformSchemaName}".audit_events WHERE target_tenant_id IN ($1,$2,$3)`, [tenantId, crashTenantId, corruptTenantId]);
        await pool.query('DELETE FROM tenants WHERE id IN ($1,$2,$3)', [tenantId, crashTenantId, corruptTenantId]);
      }
    });
  });
});

test('IA03b3-T01 migration blocks residual plaintext and active SQL consumers before dropping columns', async () => {
  const migrationSql = fs.readFileSync(path.resolve(process.cwd(), 'db/migrations/0130_mt_drop_plaintext_ai_columns.sql'), 'utf8');
  await withTestDb(async (pool, { schemaName }) => {
    const current = await pool.query('SELECT current_database() AS database');
    assert.match(current.rows[0].database, /(test|disposable|isolated)/i,
      'la prueba sólo puede ejecutar el DROP dentro de una base desechable');
    const tenantId = `ia03b3_guard_${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    await pool.query('ALTER TABLE tenant_ai_configs ADD COLUMN deepseek_api_key text');
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,'IA03b3 guard fixture','','ACTIVE',$2,$2)`, [tenantId, now]);
    await pool.query(`INSERT INTO tenant_ai_configs(id,tenant_id,active_provider,deepseek_api_key,updated_at)
      VALUES($1,$2,'deepseek','synthetic-legacy-value',$3)`, [`cfg_${tenantId}`, tenantId, now]);

    const client = await pool.connect();
    try {
      const expectBlocked = async expectedMessage => {
        await client.query('BEGIN');
        let failure;
        try { await client.query(migrationSql); } catch (error) { failure = error; }
        await client.query('ROLLBACK');
        assert.equal(failure?.code, '55000');
        assert.match(failure?.message || '', new RegExp(expectedMessage));
      };

      await expectBlocked('IA03B3_PLAINTEXT_CREDENTIALS_REMAIN');
      await pool.query('UPDATE tenant_ai_configs SET deepseek_api_key=NULL WHERE tenant_id=$1', [tenantId]);
      await pool.query(`CREATE FUNCTION "${schemaName}".ia03b3_legacy_consumer() RETURNS text
        LANGUAGE sql STABLE AS $$ SELECT deepseek_api_key FROM "${schemaName}".tenant_ai_configs
          WHERE deepseek_api_key IS NOT NULL LIMIT 1 $$`);
      await expectBlocked('IA03B3_LEGACY_CREDENTIAL_CONSUMER_REMAINS');

      await pool.query(`DROP FUNCTION "${schemaName}".ia03b3_legacy_consumer()`);
      await pool.query(`CREATE VIEW "${schemaName}".ia03b3_legacy_consumer_view AS
        SELECT deepseek_api_key FROM "${schemaName}".tenant_ai_configs`);
      await expectBlocked('IA03B3_LEGACY_CREDENTIAL_CONSUMER_REMAINS');
      await pool.query(`DROP VIEW "${schemaName}".ia03b3_legacy_consumer_view`);
      await client.query('BEGIN');
      await client.query(migrationSql);
      await client.query('COMMIT');
      const columns = await pool.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='tenant_ai_configs'
          AND column_name IN ('deepseek_api_key','openai_api_key','gemini_api_key')`, [schemaName]);
      assert.equal(columns.rowCount, 0, 'la migración elimina físicamente las tres columnas legacy');
      const ciphertext = await pool.query(`SELECT count(*)::int AS count FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='tenant_ai_configs'
          AND column_name IN ('deepseek_api_key_enc','openai_api_key_enc','gemini_api_key_enc')`, [schemaName]);
      assert.equal(ciphertext.rows[0].count, 3, 'las columnas cifradas permanecen disponibles');
    } finally {
      client.release();
      await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]);
      await pool.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
    }
  });
});
