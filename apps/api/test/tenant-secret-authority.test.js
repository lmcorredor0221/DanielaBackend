import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { assertInstitutionalRuntimeRole } from '../dist/db/runtime-role.js';

test('IA02c-T01 app_rw conserva lectura y pierde DML directo sobre secretos de tenants A/B', async () => {
  await withTestDb(async (adminPool, { testUrl, schemaName, platformSchemaName }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ia02c_a_${suffix}`;
    const tenantB = `ia02c_b_${suffix}`;
    const now = Date.now();
    for (const id of [tenantA, tenantB]) {
      await adminPool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
         VALUES($1,$1,$1,'','ACTIVE','{}','{}',$2,$2)`, [id, now]
      );
      await seedTenantAiConfig(adminPool, id, {
        activeProvider: 'deepseek',
        deepseekApiKey: `fixture-secret-${id}`,
        deepseekModel: 'fixture-model'
      }, { testUrl });
      await adminPool.query(
        `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at)
         VALUES($1,$2,'Fixture OIDC','OIDC',FALSE,FALSE,'fixture-client','fixture-ciphertext',
          'https://issuer.example.test','example.test','estudiante',$3,$3)`, [`idp_${id}`, id, now]
      );
    }

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const status = await assertInstitutionalRuntimeRole(pool);
      assert.equal(status.canWriteTenantAiConfig, false);
      assert.equal(status.canWriteAuthProvider, false);

      for (const tenantId of [tenantA, tenantB]) {
        await withTenant(pool, tenantId, async client => {
          const config = await client.query(
            'SELECT tenant_id,deepseek_api_key_enc,deepseek_model FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]
          );
          assert.equal(config.rowCount, 1, 'el runtime conserva lectura de la configuración del tenant');
          assert.equal(config.rows[0].tenant_id, tenantId);
          assert.equal(config.rows[0].deepseek_model, 'fixture-model');
          assert.notEqual(config.rows[0].deepseek_api_key_enc, `fixture-secret-${tenantId}`);
          const provider = await client.query(
            'SELECT tenant_id,client_secret_encrypted FROM auth_providers WHERE tenant_id=$1', [tenantId]
          );
          assert.equal(provider.rowCount, 1);
          assert.equal(provider.rows[0].tenant_id, tenantId);

          const deniedWrites = [
            ['INSERT INTO tenant_ai_configs(id,tenant_id,active_provider,updated_at) VALUES($1,$2,\'deepseek\',$3)', [`cfg_forbidden_${tenantId}`, tenantId, now]],
            ['UPDATE tenant_ai_configs SET deepseek_model=\'mutated\' WHERE tenant_id=$1', [tenantId]],
            ['DELETE FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]],
            [`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,issuer_url,domain_restriction,default_role,created_at,updated_at)
              VALUES($1,$2,'No autorizado','OIDC',FALSE,FALSE,'fixture-client','fixture-ciphertext','https://issuer.example.test','example.test','estudiante',$3,$3)`, [`idp_forbidden_${tenantId}`, tenantId, now]],
            ['UPDATE auth_providers SET client_secret_encrypted=\'mutated\' WHERE tenant_id=$1', [tenantId]],
            ['DELETE FROM auth_providers WHERE tenant_id=$1', [tenantId]]
          ];
          for (const [sql, params] of deniedWrites) {
            await client.query('SAVEPOINT denied_secret_write');
            try {
              await assert.rejects(client.query(sql, params), { code: '42501' });
            } finally {
              await client.query('ROLLBACK TO SAVEPOINT denied_secret_write');
              await client.query('RELEASE SAVEPOINT denied_secret_write');
            }
          }

          await client.query('SAVEPOINT denied_platform_capability');
          try {
            await assert.rejects(client.query(
              `SELECT "${platformSchemaName}".platform_update_tenant_ai_config($1::text,$2::text,$3::integer,$4::text,$5::jsonb,$6::bigint)`,
              [`actor_${suffix}`, tenantId, 0, `cfg_${tenantId}`, '{}', now]
            ), { code: '42501' }, 'app_rw no puede invocar la capability global de escritura');
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT denied_platform_capability');
            await client.query('RELEASE SAVEPOINT denied_platform_capability');
          }
        });
      }

      for (const table of ['tenant_ai_configs', 'auth_providers']) {
        const result = (await adminPool.query(`
          SELECT has_table_privilege('platform_provisioner',to_regclass($1),'SELECT') AS can_read,
            has_table_privilege('platform_provisioner',to_regclass($1),'INSERT') AS can_insert,
            has_table_privilege('platform_provisioner',to_regclass($1),'UPDATE') AS can_update`, [`${schemaName}.${table}`])).rows[0];
        assert.deepEqual(result, { can_read: true, can_insert: true, can_update: true },
          `${table}: las funciones SECURITY DEFINER conservan sus permisos internos`);
      }
    });
  });
});
