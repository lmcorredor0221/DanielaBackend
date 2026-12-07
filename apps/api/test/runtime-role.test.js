import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { assertInstitutionalRuntimeRole, inspectInstitutionalRuntimeRole } from '../dist/db/runtime-role.js';

test('IA02c-T03 el guard rechaza roles privilegiados y DML de credenciales en el runtime', async () => {
  await withTestDb(async (adminPool, { testUrl, schemaName, platformSchemaName }) => {
    await assert.rejects(assertInstitutionalRuntimeRole(adminPool), { code: 'INSTITUTIONAL_DB_ROLE_INVALID' });

    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ap10_role_a_${suffix}`;
    const tenantB = `ap10_role_b_${suffix}`;
    const now = Date.now();
    for (const [id, label] of [[tenantA, 'A'], [tenantB, 'B']]) {
      await adminPool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
         VALUES($1,$1,$2,'','ACTIVE','{}','{}',$3,$3);`, [id, `AP10 role tenant ${label}`, now]
      );
    }

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool, role }) => {
      const roleStatus = await assertInstitutionalRuntimeRole(pool);
      assert.equal(roleStatus.roleCanLogin, true);
      assert.equal(roleStatus.isSuperuser, false);
      assert.equal(roleStatus.bypassesRls, false);
      assert.equal(roleStatus.isAppRwMember, true);
      assert.equal(roleStatus.isControlPlaneMember, false);
      assert.equal(roleStatus.canWriteTenantAiConfig, false);
      assert.equal(roleStatus.canWriteAuthProvider, false);
      assert.equal(roleStatus.canCreateDatabase, false);
      assert.equal(roleStatus.canCreateRole, false);
      assert.equal(roleStatus.canCreateInCurrentSchema, false);

      const unscoped = await pool.query('SELECT id FROM tenants WHERE id = ANY($1::text[]) ORDER BY id', [[tenantA, tenantB]]);
      assert.deepEqual(unscoped.rows, [], 'sin tenant context el login no enumera instituciones');
      const visibleA = await withTenant(pool, tenantA, async client => {
        const identity = await client.query('SELECT session_user, current_user');
        const own = await client.query('SELECT id FROM tenants WHERE id = ANY($1::text[]) ORDER BY id', [[tenantA, tenantB]]);
        const cross = await client.query('SELECT id FROM tenants WHERE id = $1', [tenantB]);
        return { identity: identity.rows[0], own: own.rows, cross: cross.rows };
      });
      assert.equal(visibleA.identity.session_user, role);
      assert.equal(visibleA.identity.current_user, 'app_rw');
      assert.deepEqual(visibleA.own.map(row => row.id), [tenantA]);
      assert.deepEqual(visibleA.cross, []);
      await assert.rejects(pool.query('SET ROLE platform_rw'), { code: '42501' });
      await assert.rejects(pool.query(`CREATE TABLE "${schemaName}".ap10_role_denied(id integer)`), { code: '42501' });

      for (const grant of [
        { grant: `GRANT UPDATE ON TABLE "${schemaName}".tenant_ai_configs TO "${role}"`, revoke: `REVOKE UPDATE ON TABLE "${schemaName}".tenant_ai_configs FROM "${role}"` },
        { grant: `GRANT UPDATE (deepseek_model) ON TABLE "${schemaName}".tenant_ai_configs TO "${role}"`, revoke: `REVOKE UPDATE (deepseek_model) ON TABLE "${schemaName}".tenant_ai_configs FROM "${role}"` }
      ]) {
        await adminPool.query(grant.grant);
        try {
          const unsafeStatus = await inspectInstitutionalRuntimeRole(pool);
          assert.equal(unsafeStatus.canWriteTenantAiConfig, true);
          await assert.rejects(assertInstitutionalRuntimeRole(pool), error => {
            assert.equal(error.code, 'INSTITUTIONAL_DB_ROLE_INVALID');
            assert.equal(error.message.includes('secret'), false);
            return true;
          });
        } finally {
          await adminPool.query(grant.revoke);
        }
      }
    });

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool }) => {
      await assert.rejects(assertInstitutionalRuntimeRole(platformPool), error => {
        assert.equal(error.code, 'INSTITUTIONAL_DB_ROLE_INVALID');
        assert.equal(error.message.includes('secret'), false);
        return true;
      });
    });
  });
});
