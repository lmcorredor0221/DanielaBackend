import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { PgPlatformProvisioningRepository } from '../dist/infrastructure/pg/platform-provisioning.repo.js';

test('AP-06-02 aplica RLS A/B, permisos mínimos y límites de auditoría/plano global', async () => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ap06_a_${suffix}`;
    const tenantB = `ap06_b_${suffix}`;
    const now = Date.now();
    for (const [tenantId, label] of [[tenantA, 'A'], [tenantB, 'B']]) {
      await pool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
         VALUES($1,$1,$2,'','ACTIVE','{}','{}',$3,$3);`, [tenantId, `Tenant ${label}`, now]
      );
      await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,$4)`,
        [`faculty_${tenantId}`, tenantId, `AP06${label}`, `Faculty ${label}`]);
      await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,$5,3)`,
        [`subject_${tenantId}`, tenantId, `faculty_${tenantId}`, `AP06${label}`, `Subject ${label}`]);
      await pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,config) VALUES($1,$2,$3,$4,'DRAFT','{}')`,
        [`workshop_${tenantId}`, tenantId, `subject_${tenantId}`, `Workshop ${label} private ${suffix}`]);
    }

    const visibleA = await withTenant(pool, tenantA, async client => {
      const own = await client.query('SELECT id,tenant_id,title FROM workshops ORDER BY id');
      const cross = await client.query('SELECT id FROM workshops WHERE id=$1', [`workshop_${tenantB}`]);
      await client.query('UPDATE tenants SET control_version=control_version+1 WHERE id=$1', [tenantA]);
      await client.query('SAVEPOINT status_permission');
      await assert.rejects(client.query(`UPDATE tenants SET status='SUSPENDED' WHERE id=$1`, [tenantA]), { code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT status_permission');
      await client.query('SAVEPOINT audit_append_only');
      await assert.rejects(client.query(`UPDATE audit_events SET action='TAMPERED' WHERE tenant_id=$1`, [tenantA]), { code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT audit_append_only');
      return { own: own.rows, cross: cross.rows };
    });
    assert.deepEqual(visibleA.own.map(row => row.id), [`workshop_${tenantA}`]);
    assert.equal(visibleA.own[0].tenant_id, tenantA);
    assert.deepEqual(visibleA.cross, []);
    const visibleB = await withTenant(pool, tenantB, client => client.query('SELECT id FROM workshops ORDER BY id'));
    assert.deepEqual(visibleB.rows.map(row => row.id), [`workshop_${tenantB}`]);

    const institutionalPrivileges = await pool.query(
      `SELECT has_column_privilege('app_rw',$1,'control_version','UPDATE') AS control_version_update,
              has_column_privilege('app_rw',$1,'status','UPDATE') AS tenant_status_update,
              has_table_privilege('app_rw',$2,'INSERT') AS audit_insert,
              has_table_privilege('app_rw',$2,'UPDATE') AS audit_update,
              has_table_privilege('app_rw',$2,'DELETE') AS audit_delete`,
      [`${schemaName}.tenants`, `${schemaName}.audit_events`]
    );
    assert.deepEqual(institutionalPrivileges.rows[0], {
      control_version_update: true, tenant_status_update: false, audit_insert: true, audit_update: false, audit_delete: false
    });

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool }) => {
      const globalPrivileges = await platformPool.query(
        `SELECT has_schema_privilege(current_user,$1,'USAGE') AS academic_schema_use,
                has_table_privilege(current_user,$2,'SELECT') AS workshop_select,
                has_table_privilege(current_user,$3,'SELECT') AS tenant_table_select,
                pg_has_role(current_user,'platform_provisioner','MEMBER') AS is_provisioner_member`,
        [schemaName, `${schemaName}.workshops`, `${schemaName}.tenants`]
      );
      assert.deepEqual(globalPrivileges.rows[0], {
        academic_schema_use: true, workshop_select: false, tenant_table_select: false, is_provisioner_member: false
      });
      await assert.rejects(platformPool.query(`SELECT * FROM "${schemaName}".workshops LIMIT 1`), { code: '42501' });
      await assert.rejects(platformPool.query(`SELECT * FROM "${schemaName}".tenants LIMIT 1`), { code: '42501' });

      const repository = new PgPlatformProvisioningRepository(platformPool, platformSchemaName, schemaName);
      const catalog = await repository.listTenants({ limit: 20, offset: 0 });
      assert.equal(catalog.length, 2);
      const catalogJson = JSON.stringify(catalog);
      assert.doesNotMatch(catalogJson, new RegExp(`Workshop [AB] private ${suffix}`));
      assert.doesNotMatch(catalogJson, /subject_id|workshop_id|student_id|password_hash|secret/i);
    });
  });
});
