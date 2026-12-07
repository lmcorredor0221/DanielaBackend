import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User } from '@plataforma/domain';

test('AP-10-02b expone solo lookup OIDC exacto y metadatos de un archivo firmado al runtime institucional', async () => {
  await withTestDb(async (adminPool, { testUrl, schemaName }) => {
    const suffix=crypto.randomBytes(5).toString('hex');
    const tenantA=`ap10_cap_a_${suffix}`,tenantB=`ap10_cap_b_${suffix}`,now=Date.now();
    for(const [id,slug,label] of [[tenantA,`cap-a-${suffix}`,'A'],[tenantB,`cap-b-${suffix}`,'B']]){
      await adminPool.query(`INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
        VALUES($1,$2,$3,'','ACTIVE','{}','{}',$4,$4)`,[id,slug,`AP10 capability ${label}`,now]);
    }
    const userId=`ap10_file_user_${suffix}`;
    await new PgUserRepository(adminPool).save(new User(userId,tenantA,`ap10-${suffix}@example.invalid`,'AP10 file owner','docente','local','ACTIVE',now));
    const fileId=`fl_ap10_${suffix}`;
    await withTenant(adminPool,tenantA,client=>client.query(
      `INSERT INTO files(id,tenant_id,uploaded_by,filename,mime_type,size_bytes,storage_key,created_at,sha256)
       VALUES($1,$2,$3,'private.pdf','application/pdf',12,$4,$5,$6)`,
      [fileId,tenantA,userId,`tenant_${tenantA}/${fileId}.enc`,now,'a'.repeat(64)]
    ));

    await withAppRuntimeRole(testUrl,schemaName,async({pool,role})=>{
      const directTenantRows=await pool.query('SELECT id FROM tenants WHERE id=ANY($1::text[]) ORDER BY id',[[tenantA,tenantB]]);
      const directFileRows=await pool.query('SELECT id FROM files WHERE id=$1',[fileId]);
      assert.deepEqual(directTenantRows.rows,[]);
      assert.deepEqual(directFileRows.rows,[]);

      const oidcBySlug=await pool.query('SELECT id,slug,status FROM lookup_tenant_for_auth($1,NULL)',[`cap-a-${suffix}`]);
      assert.deepEqual(oidcBySlug.rows,[{id:tenantA,slug:`cap-a-${suffix}`,status:'ACTIVE'}]);
      const oidcById=await pool.query('SELECT id,slug,status FROM lookup_tenant_for_auth(NULL,$1)',[tenantB]);
      assert.deepEqual(oidcById.rows,[{id:tenantB,slug:`cap-b-${suffix}`,status:'ACTIVE'}]);
      const noMatch=await pool.query('SELECT id,slug,status FROM lookup_tenant_for_auth($1,NULL)',[`missing-${suffix}`]);
      assert.deepEqual(noMatch.rows,[]);

      const metadata=await pool.query('SELECT * FROM lookup_signed_file_metadata($1)',[fileId]);
      assert.equal(metadata.rows.length,1);
      assert.deepEqual(metadata.rows[0],{
        id:fileId,tenant_id:tenantA,filename:'private.pdf',mime_type:'application/pdf',size_bytes:'12',
        storage_key:`tenant_${tenantA}/${fileId}.enc`,sha256:'a'.repeat(64)
      });
      assert.deepEqual((await pool.query('SELECT * FROM lookup_signed_file_metadata($1)',['missing-file'])).rows,[]);
      await assert.rejects(pool.query('SET ROLE platform_provisioner'),{code:'42501'});
      await assert.rejects(pool.query('SET ROLE file_download_lookup'),{code:'42501'});
      assert.equal(role.startsWith('ap10_app_'),true);
    });
  });
});

test('PA06-T02: app_rw no puede leer límites de acceso ni asumir su capability', async () => {
  await withTestDb(async (_adminPool, { testUrl, schemaName }) => {
    await withAppRuntimeRole(testUrl, schemaName, async ({ pool, role }) => {
      const authSchema = `${schemaName}_auth_access`;
      const quotedSchema = `"${authSchema.replace(/"/g, '""')}"`;
      await assert.rejects(pool.query(`SELECT * FROM ${quotedSchema}.auth_access_attempts`), { code: '42501' });
      await assert.rejects(pool.query('SET ROLE auth_access_capability'), { code: '42501' });
      assert.match(role, /^ap10_app_/);
    });
  });
});
