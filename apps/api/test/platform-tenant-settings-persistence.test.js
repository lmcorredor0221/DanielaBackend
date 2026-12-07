import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { PgPlatformTenantSettingsRepository } from '../dist/infrastructure/pg/platform-tenant-settings.repo.js';
import { createAppSecretCipher } from '../dist/security/crypto.js';

const migrationsDir = path.resolve('db/migrations');
const ap0901Migration = '0073_platform_tenant_settings.sql';
const ia02cMigration = '0094_mt_secret_authority.sql';

test('AP-09-01/IA02c preserva configuración global después de revocar DML institucional', async () => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ap09a_${suffix}`;
    const tenantB = `ap09b_${suffix}`;
    const actor = `ap09actor_${suffix}`;
    const inactiveActor = `ap09inactive_${suffix}`;
    const now = Date.now();
    const key = `ap09-fixture-key-${crypto.randomBytes(20).toString('hex')}`;
    const platformCipher = createAppSecretCipher(key);
    const runtimeCipher = createAppSecretCipher(key);
    const oldSecret = 'fixture-ai-secret-before-ap09';
    const encryptedOldSecret = platformCipher.encrypt(oldSecret);
    const encryptedAuthSecret = platformCipher.encrypt('fixture-oidc-client-secret');

    // Reproduce existing installations: migrate to the immediately preceding version,
    // insert their legacy configuration, then apply AP-09-01 only.
    const migrationFiles = fs.readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).sort();
    for (const file of migrationFiles) {
      if (file === ap0901Migration) break;
      await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }
    await pool.query(
      `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
       VALUES($1,$1,'Tenant AP09 existente','','ACTIVE',$2,$2),($3,$3,'Tenant AP09 nuevo','','ACTIVE',$2,$2)`, [tenantA, now, tenantB]
    );
    await pool.query(
      `INSERT INTO "${platformSchemaName}".principals(id,username,display_name,role,status,created_at,updated_at)
       VALUES($1,$1,'AP09 actor','platform_admin','ACTIVE',$3,$3),($2,$2,'AP09 inactivo','platform_admin','INACTIVE',$3,$3)`,
      [actor, inactiveActor, now]
    );
    await pool.query(
      `INSERT INTO tenant_ai_configs(id,tenant_id,active_provider,deepseek_api_key_enc,deepseek_model,updated_at)
       VALUES($1,$2,'deepseek',$3,'deepseek-chat',$4)`, [`taic_${suffix}`, tenantA, encryptedOldSecret, now]
    );
    await pool.query(
      `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,issuer_url,domain_restriction,default_role,created_at,updated_at)
       VALUES($1,$2,'Proveedor legado','OIDC',TRUE,TRUE,'old-client',$3,'https://idp.example.test','example.test','estudiante',$4,$4)`,
      [`idp_${suffix}`, tenantA, encryptedAuthSecret, now]
    );
    const migration = fs.readFileSync(path.join(migrationsDir, ap0901Migration), 'utf8');
    await pool.query(migration);
    await pool.query(`GRANT UPDATE (deepseek_model) ON TABLE "${schemaName}".tenant_ai_configs TO app_rw`);
    await pool.query(`GRANT UPDATE (client_secret_encrypted) ON TABLE "${schemaName}".auth_providers TO app_rw`);
    await pool.query(fs.readFileSync(path.join(migrationsDir, ia02cMigration), 'utf8'));

    for (const table of ['tenant_ai_configs', 'auth_providers']) {
      const relation = `${schemaName}.${table}`;
      const grants = (await pool.query(`
        SELECT has_table_privilege('app_rw',to_regclass($1),'SELECT') AS runtime_read,
          has_any_column_privilege('app_rw',to_regclass($1),'INSERT') OR
          has_any_column_privilege('app_rw',to_regclass($1),'UPDATE') OR
          has_table_privilege('app_rw',to_regclass($1),'DELETE') AS runtime_write,
          has_table_privilege('platform_provisioner',to_regclass($1),'INSERT') AND
          has_table_privilege('platform_provisioner',to_regclass($1),'UPDATE') AS platform_capability_write`, [relation])).rows[0];
      assert.equal(grants.runtime_read, true, `${table}: app_rw conserva lectura runtime`);
      assert.equal(grants.runtime_write, false, `${table}: app_rw no conserva DML`);
      assert.equal(grants.platform_capability_write, true, `${table}: platform_provisioner conserva DML para las capabilities SECURITY DEFINER`);
    }

    const migratedAi = (await pool.query('SELECT config_version,updated_by_platform_id,deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0];
    assert.equal(migratedAi.config_version, 1, 'una fila existente inicia con versión 1');
    assert.equal(migratedAi.updated_by_platform_id, null, 'no se inventa el actor global de una escritura histórica');
    assert.equal(migratedAi.deepseek_api_key_enc, encryptedOldSecret, 'el bundle cifrado legado no se reescribe');
    const migratedProvider = (await pool.query('SELECT config_version,validation_status,client_secret_encrypted FROM auth_providers WHERE tenant_id=$1', [tenantA])).rows[0];
    assert.equal(migratedProvider.config_version, 1);
    assert.equal(migratedProvider.validation_status, 'NOT_VALIDATED');
    assert.equal(migratedProvider.client_secret_encrypted, encryptedAuthSecret);
    await assert.rejects(pool.query('UPDATE tenant_ai_configs SET updated_by_platform_id=$1 WHERE tenant_id=$2', [`missing_${suffix}`, tenantA]),
      { code: '23503' }, 'la FK del actor existe en este esquema de tenant, aun cuando public define otra con el mismo nombre');
    await assert.rejects(pool.query('UPDATE tenant_ai_configs SET config_version=0 WHERE tenant_id=$1', [tenantA]),
      { code: '23514' }, 'la restricción de versión no se omite por una tabla homónima en otro esquema');
    await assert.rejects(pool.query('UPDATE auth_providers SET validation_status=$1 WHERE tenant_id=$2', ['BROKEN', tenantA]),
      { code: '23514' }, 'el estado de validación está acotado por CHECK');
    const migratedPolicy = (await pool.query(`SELECT mode,provider_id,version FROM "${platformSchemaName}".tenant_auth_policies WHERE tenant_id=$1`, [tenantA])).rows[0];
    assert.equal(migratedPolicy.mode, 'LOCAL_AND_OIDC', 'la política refleja el proveedor OIDC habilitado legado sin tocar el runtime actual');
    assert.equal(migratedPolicy.version, 1);

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool }) => {
      const repo = new PgPlatformTenantSettingsRepository(platformPool, platformSchemaName);
      const aiA = await repo.getAiConfig(actor, tenantA);
      assert.equal(aiA.version, 1);
      assert.equal(aiA.configured, true);
      assert.equal(aiA.providers.deepseek.credentialConfigured, true);
      assert.equal(JSON.stringify(aiA).includes(oldSecret), false, 'la lectura de configuración global jamás devuelve secretos');
      assert.equal((await repo.getAiConfig(actor, tenantB)).status, 'NOT_CONFIGURED', 'la lectura representa explícitamente la configuración inicial vacía');

      const encryptedReplacement = platformCipher.encrypt('fixture-ai-secret-replaced');
      const update1 = await repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 1, configId: `taic_${suffix}`,
        patch: { deepseek_api_key_enc: encryptedReplacement, monthly_token_limit: 2500000,
          purpose_quota_limits: { AUTHORING: { monthlyTokenLimit: 10000, monthlyBudgetUsd: 5, dailyTokensPerUser: 2000 } } }, now: now + 1 });
      assert.equal(update1.version, 2);
      assert.equal(update1.quotas.monthlyTokenLimit, 2500000);
      assert.equal(runtimeCipher.decrypt((await pool.query('SELECT deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0].deepseek_api_key_enc), 'fixture-ai-secret-replaced',
        'el formato cifrado se descifra con el mismo APP_KEK usado por el runtime institucional');
      assert.throws(() => createAppSecretCipher(`${key}-wrong`).decrypt(encryptedReplacement), /Unsupported state|authenticate/i,
        'una APP_KEK distinta no puede descifrar la credencial del otro proceso');
      const update2 = await repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 2, configId: `taic_${suffix}`,
        patch: { temperature: 0.4 }, now: now + 2 });
      assert.equal(update2.version, 3);
      assert.equal((await pool.query('SELECT deepseek_api_key_enc FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0].deepseek_api_key_enc, encryptedReplacement,
        'un PATCH sin campo de secreto preserva la credencial cifrada');
      const stale = await repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 2, configId: `taic_${suffix}`,
        patch: { temperature: 1.2 }, now: now + 3 });
      assert.equal(stale.status, 'VERSION_CONFLICT');
      assert.equal((await pool.query('SELECT temperature,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0].temperature, '0.40');
      await assert.rejects(repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 3, configId: `taic_${suffix}`,
        patch: { openai_api_key_enc: 'plain-text-secret' }, now: now + 31 }), { code: '22023' }, 'la capacidad rechaza secretos en texto plano');
      await assert.rejects(repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 3, configId: `taic_${suffix}`,
        patch: { purpose_quota_limits: { made_up: { monthlyTokenLimit: 10 } } }, now: now + 32 }), { code: '22023' }, 'la capacidad valida categorías tipadas de cuota');

      const cleared = await repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 3, configId: `taic_${suffix}`,
        patch: { deepseek_api_key_enc: null }, now: now + 4 });
      assert.equal(cleared.version, 4);
      assert.equal(cleared.providers.deepseek.credentialConfigured, false, 'el borrado explícito elimina el secreto');
      const isolatedB = await repo.updateAiConfig({ actorId: actor, tenantId: tenantB, expectedVersion: 0, configId: `taicb_${suffix}`,
        patch: { active_provider: 'openai', openai_model: 'gpt-fixture' }, now: now + 41 });
      assert.equal(isolatedB.version, 1);
      assert.equal((await repo.getAiConfig(actor, tenantA)).activeProvider, 'deepseek', 'guardar B no modifica el proveedor configurado de A');
      assert.equal((await repo.getAiConfig(actor, tenantA)).version, 4);
      await assert.rejects(repo.updateAiConfig({ actorId: inactiveActor, tenantId: tenantA, expectedVersion: 4, configId: `taic_${suffix}`,
        patch: { temperature: 0.8 }, now: now + 5 }), { code: '42501' });

      const authA = await repo.getAuthSettings(actor, tenantA);
      assert.equal(authA.policy.mode, 'LOCAL_AND_OIDC');
      assert.equal(authA.providers[0].credentialConfigured, true);
      assert.equal(JSON.stringify(authA).includes('fixture-oidc-client-secret'), false);
      assert.equal((await repo.updateAuthPolicy({ actorId: actor, tenantId: tenantA, expectedVersion: 1, mode: 'OIDC', providerId: `idp_${suffix}`, now: now + 6 })).status,
        'PROVIDER_NOT_VALIDATED', 'OIDC no se habilita sin dictamen válido');
      const validated = await repo.recordAuthProviderValidation({ actorId: actor, tenantId: tenantA, providerId: `idp_${suffix}`, expectedVersion: 1, status: 'VALID', now: now + 7 });
      assert.equal(validated.status, 'VALID');
      assert.equal((await repo.updateAuthPolicy({ actorId: actor, tenantId: tenantA, expectedVersion: 1, mode: 'OIDC', providerId: `idp_${suffix}`, now: now + 8 })).version, 2);

      const createdProviderSecret = platformCipher.encrypt('fixture-new-auth-secret');
      await assert.rejects(repo.upsertAuthProvider({ actorId: actor, tenantId: tenantB, providerId: `badidp_${suffix}`, expectedVersion: 0,
        provider: { name: 'IdP inválido', client_id: 'client-invalid', issuer_url: 'https://idp.example.test', domain_restriction: '',
          default_role: 'docente', enabled: false, secret_action: 'replace', secret_encrypted: 'plain-text-secret' }, now: now + 85 }),
        { code: '22023' }, 'la capacidad rechaza el secreto OIDC sin bundle cifrado');
      const providerCreated = await repo.upsertAuthProvider({ actorId: actor, tenantId: tenantB, providerId: `idpnew_${suffix}`, expectedVersion: 0,
        provider: { name: 'IdP nuevo', client_id: 'client-new', issuer_url: 'https://idp.example.test', domain_restriction: '',
          default_role: 'docente', enabled: false, secret_action: 'replace', secret_encrypted: createdProviderSecret }, now: now + 9 });
      assert.equal(providerCreated.version, 1);
      assert.equal(providerCreated.validationStatus, 'NOT_VALIDATED');
      const storedProvider = (await pool.query('SELECT client_secret_encrypted,connected FROM auth_providers WHERE tenant_id=$1 AND id=$2', [tenantB, `idpnew_${suffix}`])).rows[0];
      assert.equal(storedProvider.client_secret_encrypted, createdProviderSecret);
      assert.equal(storedProvider.connected, false);
      const providerUpdated = await repo.upsertAuthProvider({ actorId: actor, tenantId: tenantB, providerId: `idpnew_${suffix}`, expectedVersion: 1,
        provider: { name: 'IdP nuevo editado', client_id: 'client-new', issuer_url: 'https://idp.example.test', domain_restriction: '',
          default_role: 'docente', enabled: false, secret_action: 'preserve' }, now: now + 10 });
      assert.equal(providerUpdated.version, 2);
      assert.equal((await pool.query('SELECT client_secret_encrypted FROM auth_providers WHERE tenant_id=$1 AND id=$2', [tenantB, `idpnew_${suffix}`])).rows[0].client_secret_encrypted,
        createdProviderSecret, 'preserve no reemplaza ni borra una credencial');

      // El runtime de plataforma puede ejecutar las capacidades, pero no leer tablas tenant directamente.
      await assert.rejects(platformPool.query(`SELECT * FROM "${schemaName}".tenant_ai_configs`), { code: '42501' });
      await assert.rejects(platformPool.query(`SELECT * FROM "${schemaName}".auth_providers`), { code: '42501' });
      await assert.rejects(platformPool.query(`SELECT * FROM "${platformSchemaName}".tenant_auth_policies`), { code: '42501' });
      const institutional = await pool.connect();
      try {
        await institutional.query('BEGIN');
        await institutional.query('SET LOCAL ROLE app_rw');
        await assert.rejects(institutional.query(`SELECT "${platformSchemaName}".platform_read_tenant_ai_config($1,$2)`, [actor, tenantA]), { code: '42501' });
        await institutional.query('ROLLBACK');
      } catch (error) { await institutional.query('ROLLBACK').catch(() => {}); throw error; }
      finally { institutional.release(); }

      await pool.query(`CREATE FUNCTION "${schemaName}".ap09_fail_settings_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action='TENANT_AI_CONFIGURATION_UPDATED' THEN RAISE EXCEPTION 'AP09_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ap09_fail_settings_audit BEFORE INSERT ON "${platformSchemaName}".audit_events
        FOR EACH ROW EXECUTE FUNCTION "${schemaName}".ap09_fail_settings_audit()`);
      try {
        await assert.rejects(repo.updateAiConfig({ actorId: actor, tenantId: tenantA, expectedVersion: 4, configId: `taic_${suffix}`,
          patch: { temperature: 0.9 }, now: now + 11 }), /AP09_AUDIT_FAILURE/);
        const afterRollback = (await pool.query('SELECT temperature,config_version FROM tenant_ai_configs WHERE tenant_id=$1', [tenantA])).rows[0];
        assert.equal(afterRollback.temperature, '0.40', 'la actualización no sobrevive si la auditoría falla');
        assert.equal(afterRollback.config_version, 4);
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS ap09_fail_settings_audit ON "${platformSchemaName}".audit_events`);
        await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}".ap09_fail_settings_audit()`);
      }
    });

    const newTenant = `ap09new_${suffix}`;
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,$1,'Tenant nuevo AP09','','PROVISIONING',$2,$2)`, [newTenant, now + 12]);
    const newPolicy = (await pool.query(`SELECT mode,version FROM "${platformSchemaName}".tenant_auth_policies WHERE tenant_id=$1`, [newTenant])).rows[0];
    assert.deepEqual(newPolicy, { mode: 'LOCAL', version: 1 }, 'todo tenant nuevo inicia en política LOCAL');

    const audit = await pool.query(`SELECT action,metadata FROM "${platformSchemaName}".audit_events WHERE target_tenant_id IN ($1,$2) ORDER BY created_at`, [tenantA, tenantB]);
    assert.ok(audit.rowCount >= 5);
    assert.ok(audit.rows.every(row => row.metadata.secretValuesRecorded === false || row.action === 'TENANT_AUTH_POLICY_UPDATED' || row.action === 'TENANT_AUTH_PROVIDER_VALIDATED'));
    assert.equal(JSON.stringify(audit.rows).includes('fixture-ai-secret'), false, 'los secretos no aparecen en auditoría');
  }, { migrate: false });
});
