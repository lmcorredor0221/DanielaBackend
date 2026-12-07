import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withTestDb } from './helpers/db.js';

const migrationsDir = path.resolve('db/migrations');

test('AP-01 migrates existing tenant data and isolates new platform control tables', async () => {
  await withTestDb(async (pool, { schemaName, platformSchemaName }) => {
    const files = fs.readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).sort();
    const foundation = files.findIndex(file => file === '0060_platform_admin_foundation.sql');
    assert.ok(foundation > 0, 'la migración AP-01 debe estar registrada');

    for (const file of files.slice(0, foundation)) {
      await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }

    const now = Date.now();
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES ('ap01_tenant_a','ap01-tenant-a','Tenant A','', 'ACTIVE',$1,$1),
             ('ap01_tenant_b','ap01-tenant-b','Tenant B','', 'PILOT',$1,$1)`, [now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,status,created_at)
      VALUES ('ap01_admin_a','ap01_tenant_a','admin@a.invalid','Admin A','admin','ACTIVE',$1)`, [now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES ('ap01_faculty','ap01_tenant_a','AP01','Faculty')`);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits)
      VALUES ('ap01_subject','ap01_tenant_a','ap01_faculty','AP01','Subject',3)`);
    await pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,config)
      VALUES ('ap01_workshop','ap01_tenant_a','ap01_subject','Existing workshop','DRAFT','{"phases":[{"name":"kept"}]}'::jsonb)`);

    await pool.query(fs.readFileSync(path.join(migrationsDir, '0060_platform_admin_foundation.sql'), 'utf8'));

    const retained = await pool.query(`SELECT t.id,t.status,t.domain,t.control_version,u.email,w.title,w.config
      FROM tenants t JOIN users u ON u.tenant_id=t.id JOIN workshops w ON w.tenant_id=t.id
      WHERE t.id='ap01_tenant_a' AND u.id='ap01_admin_a' AND w.id='ap01_workshop'`);
    assert.equal(retained.rowCount, 1);
    assert.deepEqual(retained.rows[0], {
      id: 'ap01_tenant_a', status: 'ACTIVE', domain: '', control_version: 1,
      email: 'admin@a.invalid', title: 'Existing workshop', config: { phases: [{ name: 'kept' }] }
    });
    const pilot = await pool.query(`SELECT status FROM tenants WHERE id='ap01_tenant_b'`);
    assert.equal(pilot.rows[0].status, 'PILOT');

    const privilege = await pool.query(`SELECT has_schema_privilege('app_rw',$1,'USAGE') AS schema_use,
      has_table_privilege('app_rw',$2,'SELECT') AS principal_select,
      has_table_privilege('app_rw',$3,'UPDATE') AS audit_update,
      has_table_privilege('app_rw',$3,'DELETE') AS audit_delete`, [
      platformSchemaName,
      `${platformSchemaName}.principals`,
      `${platformSchemaName}.audit_events`
    ]);
    assert.deepEqual(privilege.rows[0], { schema_use: false, principal_select: false, audit_update: false, audit_delete: false });

    const tenantRls = await pool.query(`SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass`, [`${schemaName}.tenants`]);
    assert.deepEqual(tenantRls.rows[0], { relrowsecurity: true, relforcerowsecurity: true });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id','ap01_tenant_a',true)");
      await client.query('SET LOCAL ROLE app_rw');
      const visible = await client.query('SELECT id FROM tenants ORDER BY id');
      assert.deepEqual(visible.rows.map(row => row.id), ['ap01_tenant_a']);
      await client.query(`UPDATE tenants SET branding='{"changed":true}'::jsonb WHERE id='ap01_tenant_a'`);
      await client.query('SAVEPOINT protected_status');
      await assert.rejects(client.query(`UPDATE tenants SET status='SUSPENDED' WHERE id='ap01_tenant_a'`), { code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT protected_status');
      await client.query('SAVEPOINT protected_insert');
      await assert.rejects(client.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES ('ap01_forbidden','ap01-forbidden','Forbidden','','ACTIVE',$1,$1)`, [now]), { code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT protected_insert');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }, { migrate: false });
});
