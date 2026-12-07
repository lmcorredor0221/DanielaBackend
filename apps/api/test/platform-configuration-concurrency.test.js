import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { PgPlatformProvisioningRepository } from '../dist/infrastructure/pg/platform-provisioning.repo.js';
import { TenantBrandingService } from '../dist/application/platform/tenant-branding.service.js';

test('AP-05-05 serializa configuración global/institucional, mantiene auditoría y evita sobrescrituras', async () => {
  await withTestDb(async (pool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantId = `ap05_config_${suffix}`;
    const actorId = `platform_ap05_${suffix}`;
    const now = Date.now();
    await pool.query(
      `INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
       VALUES($1,$1,'Base AP05','','ACTIVE','{"color":"#111111","tagline":"base"}','{"timezone":"UTC"}',$2,$2);`, [tenantId, now]
    );
    await pool.query(
      `INSERT INTO "${platformSchemaName}".principals(id,username,display_name,role,status,created_at,updated_at)
       VALUES($1,$1,'AP05 actor','platform_admin','ACTIVE',$2,$2);`, [actorId, now]
    );

    const institution = new TenantBrandingService(pool);
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool }) => {
      const global = new PgPlatformProvisioningRepository(platformPool, platformSchemaName, schemaName);
      const globalInput = (expectedVersion, name) => ({ actorId, tenantId, expectedVersion, now: Date.now(), configuration: {
        expectedVersion, name, domain: '', branding: { color: '#3255cc', tagline: 'global' },
        regional: { locale: 'es-CO', timezone: 'America/Bogota' }
      } });
      const institutionInput = (expectedVersion, values) => ({
        tenantId, actorId: `institution_${suffix}`, actorRole: 'admin', expectedVersion,
        correlationId: `cor_ap05_${suffix}_${crypto.randomBytes(3).toString('hex')}`,
        now: Date.now(), ...values
      });

      const localFirst = await institution.update(institutionInput(1, {
        name: 'Nombre institucional v2', branding: { tagline: 'local-v2' }
      }));
      assert.equal(localFirst.controlVersion, 2);
      const staleGlobal = await global.updateTenantConfiguration(globalInput(1, 'No debe sobrescribir v2'));
      assert.equal(staleGlobal.status, 'VERSION_CONFLICT');
      let current = (await pool.query('SELECT name,branding,control_version FROM tenants WHERE id=$1', [tenantId])).rows[0];
      assert.equal(current.name, 'Nombre institucional v2');
      assert.equal(current.branding.tagline, 'local-v2');
      assert.equal(current.control_version, 2);

      const globalFirst = await global.updateTenantConfiguration(globalInput(2, 'Nombre global v3'));
      assert.equal(globalFirst.status, 'UPDATED');
      assert.equal(globalFirst.tenant.controlVersion, 3);
      await assert.rejects(institution.update(institutionInput(2, {
        name: 'Formulario institucional obsoleto', regional: { timezone: 'America/Lima' }
      })), error => error.status === 409 && error.code === 'TENANT_CONFIGURATION_CONFLICT');
      current = (await pool.query('SELECT name,branding,regional,control_version FROM tenants WHERE id=$1', [tenantId])).rows[0];
      assert.equal(current.name, 'Nombre global v3');
      assert.equal(current.branding.tagline, 'global');
      assert.equal(current.regional.timezone, 'America/Bogota');
      assert.equal(current.control_version, 3);

      const concurrent = await Promise.all([
        institution.update(institutionInput(3, { name: 'Ganador institucional' }))
          .then(value => ({ writer: 'institution', status: 'UPDATED', value }))
          .catch(error => ({ writer: 'institution', status: error.code, error })),
        global.updateTenantConfiguration(globalInput(3, 'Ganador global'))
          .then(value => ({ writer: 'global', status: value.status, value }))
      ]);
      assert.equal(concurrent.filter(result => result.status === 'UPDATED').length, 1);
      assert.equal(concurrent.filter(result => result.status === 'VERSION_CONFLICT' || result.status === 'TENANT_CONFIGURATION_CONFLICT').length, 1);
      current = (await pool.query('SELECT name,control_version FROM tenants WHERE id=$1', [tenantId])).rows[0];
      assert.match(current.name, /^Ganador (institucional|global)$/);
      assert.equal(current.control_version, 4);

      const audit = await pool.query(
        `SELECT action,actor_id,correlation_id,metadata FROM "${schemaName}".audit_events WHERE tenant_id=$1 ORDER BY timestamp`, [tenantId]
      );
      const institutionWon = concurrent.some(result => result.writer === 'institution' && result.status === 'UPDATED');
      assert.equal(audit.rowCount, institutionWon ? 2 : 1);
      assert.ok(audit.rows.every(row => row.action === 'TENANT_CONFIGURATION_UPDATED'));
      assert.ok(audit.rows.every(row => row.correlation_id.startsWith('cor_ap05_')));
      assert.deepEqual(audit.rows.map(row => row.metadata.version), institutionWon ? [2, 4] : [2]);
      const platformAudit = await pool.query(
        `SELECT action,metadata FROM "${platformSchemaName}".audit_events WHERE target_tenant_id=$1 ORDER BY created_at`, [tenantId]
      );
      assert.equal(platformAudit.rowCount, institutionWon ? 1 : 2);
      assert.ok(platformAudit.rows.every(row => row.action === 'TENANT_CONFIGURATION_UPDATED'));

      await pool.query(`CREATE FUNCTION "${schemaName}".ap05_fail_brand_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action='TENANT_CONFIGURATION_UPDATED' THEN RAISE EXCEPTION 'AP05_BRAND_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ap05_fail_brand_audit BEFORE INSERT ON "${schemaName}".audit_events
        FOR EACH ROW EXECUTE FUNCTION "${schemaName}".ap05_fail_brand_audit()`);
      try {
        await assert.rejects(institution.update(institutionInput(4, { name: 'No debe persistir' })), /AP05_BRAND_AUDIT_FAILURE/);
        current = (await pool.query('SELECT name,control_version FROM tenants WHERE id=$1', [tenantId])).rows[0];
        assert.match(current.name, /^Ganador (institucional|global)$/);
        assert.equal(current.control_version, 4);
        assert.equal((await pool.query(`SELECT count(*)::int AS count FROM "${schemaName}".audit_events WHERE tenant_id=$1`, [tenantId])).rows[0].count, institutionWon ? 2 : 1);
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS ap05_fail_brand_audit ON "${schemaName}".audit_events`);
        await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}".ap05_fail_brand_audit()`);
      }
    });
  });
});
