import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { PgPlatformProvisioningRepository } from '../dist/infrastructure/pg/platform-provisioning.repo.js';

test('AP-11-UX-01 catálogo devuelve resumen institucional seguro sin exponer tablas ni credenciales', async () => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const now = Date.now();
    const tenants = {
      missing: `ux01_missing_${suffix}`,
      mismatch: `ux01_mismatch_${suffix}`,
      configured: `ux01_configured_${suffix}`
    };
    await pool.query(`INSERT INTO tenants(id,slug,name,status,created_at,updated_at)
      VALUES ($1,$1,'UX01 sin configuración','ACTIVE',$4,$4),
             ($2,$2,'UX01 clave de otro proveedor','PILOT',$4,$4),
             ($3,$3,'UX01 listo','ACTIVE',$4,$4)`, [...Object.values(tenants), now]);
    const secret = `encrypted-secret-must-not-leak-${suffix}`;
    await pool.query(`INSERT INTO tenant_ai_configs(id,tenant_id,active_provider,deepseek_api_key_enc,openai_api_key_enc,
      deepseek_model,openai_model,updated_at)
      VALUES ($1,$2,'openai',$3,'','deepseek-chat','gpt-test',$4),
             ($5,$6,'openai','',$7,'deepseek-chat','gpt-test',$4)`,
    [`cfg_mismatch_${suffix}`, tenants.mismatch, secret, now, `cfg_ready_${suffix}`, tenants.configured, `openai-${secret}`]);
    const providerId = `oidc_${suffix}`;
    await pool.query(`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
      issuer_url,domain_restriction,default_role,validation_status,created_at,updated_at)
      VALUES($1,$2,'Proveedor de prueba','OIDC',true,true,'client',$3,'https://idp.example.test','example.test','estudiante','VALID',$4,$4)`,
    [providerId, tenants.configured, secret, now]);
    await pool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies SET mode='OIDC',provider_id=$2
      WHERE tenant_id=$1`, [tenants.configured, providerId]);

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool }) => {
      await assert.rejects(runtimePool.query(`SELECT * FROM "${schemaName}".tenant_ai_configs`), { code: '42501' });
      await assert.rejects(runtimePool.query(`SELECT * FROM "${schemaName}".auth_providers`), { code: '42501' });
      await assert.rejects(runtimePool.query(`SELECT * FROM "${platformSchemaName}".tenant_auth_policies`), { code: '42501' });

      const repository = new PgPlatformProvisioningRepository(runtimePool, platformSchemaName, schemaName);
      const rows = await repository.listTenants({ limit: 10, offset: 0 });
      const byId = new Map(rows.map(row => [row.id, row]));
      assert.deepEqual(byId.get(tenants.missing).aiSummary, { status: 'NOT_CONFIGURED' });
      assert.deepEqual(byId.get(tenants.mismatch).aiSummary, {
        status: 'CREDENTIAL_MISSING', provider: 'openai', model: 'gpt-test', credentialConfigured: false
      }, 'una credencial de un proveedor inactivo no marca configurado al proveedor activo');
      assert.deepEqual(byId.get(tenants.configured).aiSummary, {
        status: 'CREDENTIAL_CONFIGURED', provider: 'openai', model: 'gpt-test', credentialConfigured: true
      });
      assert.deepEqual(byId.get(tenants.missing).accessSummary,
        { mode: 'LOCAL', providerStatus: 'NOT_REQUIRED', configured: true });
      assert.deepEqual(byId.get(tenants.configured).accessSummary,
        { mode: 'OIDC', providerStatus: 'VALID', configured: true });
      const serialized = JSON.stringify(rows);
      assert.equal(serialized.includes(secret), false, 'el catálogo no devuelve credenciales cifradas');
      assert.equal(serialized.includes('client-secret'), false);

      const filtered = await repository.listTenants({ search: 'sin configuración', limit: 10, offset: 0 });
      assert.deepEqual(filtered.map(row => row.id), [tenants.missing]);
      const page = await repository.listTenants({ limit: 1, offset: 1 });
      assert.equal(page.length, 1, 'respeta los límites de paginación');
    });
  });
});
