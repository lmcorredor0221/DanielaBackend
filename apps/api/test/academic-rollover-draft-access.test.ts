import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withMtFixture } from './helpers/mt-fixture.js';

test('HA09c-T08 / HA09a-T02: docente asignado lee copia PREPARING sin permiso de escritura', { timeout: 180000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { baseUrl, tenants, tokens, actors, academic, assertTenantContext } = fixture;
    const suffix = crypto.randomBytes(6).toString('hex');
    const sourceOffering = `ha09a_source_${suffix}`;
    const targetOffering = `ha09a_target_${suffix}`;
    const sourceWorkshop = `ha09a_workshop_${suffix}`;
    const versionId = `ha09a_version_${suffix}`;
    const now = Date.now();
    const teacherHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.teacherA}` };
    const foreignAdminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.adminB}` };

    await assertTenantContext(tenants.A, async client => {
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`,
        [sourceOffering, tenants.A, academic.subjectA, academic.periodA1, actors.adminA.id, now]);
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,source_offering_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,'PREPARING',1,$6,$7,$7)`,
        [targetOffering, tenants.A, academic.subjectA, academic.periodA2, sourceOffering, actors.adminA.id, now]);
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
        VALUES($1,'PREPARING',1,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='PREPARING',updated_at=excluded.updated_at`,
        [tenants.A, now]);
      await client.query(`UPDATE class_sections SET period_id=$3,offering_id=$4,scope_resolution='RESOLVED',teacher_id=$5
        WHERE tenant_id=$1 AND id=$2`,
        [tenants.A, academic.sectionA, academic.periodA2, targetOffering, actors.teacherA.id]);
      await client.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config,offering_id,scope_resolution)
        VALUES($1,$2,$3,'Fuente heredada','PUBLISHED',1,'{"schemaVersion":1,"phases":[]}'::jsonb,$4,'RESOLVED')`,
        [sourceWorkshop, tenants.A, academic.subjectA, sourceOffering]);
      await client.query(`INSERT INTO workshop_versions(id,workshop_id,tenant_id,version_number,created_at,created_by_id,change_note,
        config,tutor_prompt_spec,evaluator_prompt_spec,content_hash)
        VALUES($1,$2,$3,1,$4,$5,'HA09a access fixture','{"schemaVersion":1,"phases":[]}'::jsonb,'','','${'a'.repeat(64)}')`,
        [versionId, sourceWorkshop, tenants.A, now, actors.adminA.id]);
    });

    const { AuthoringDraftService } = await import('../dist/application/authoring/draft-service.js');
    const drafts = new AuthoringDraftService(fixture.apiPool);
    const created = await drafts.create({ tenantId: tenants.A, userId: actors.adminA.id, role: 'admin' }, {
      title: 'Copia heredada HA09a', subjectId: academic.subjectA, offeringId: targetOffering,
      config: { schemaVersion: 1, phases: [] }, publication: {}
    });
    assert.equal(created.teacherId, actors.adminA.id, 'se conserva al administrador como dueño/proveniencia');
    await assertTenantContext(tenants.A, client => client.query(`UPDATE workshop_drafts SET source_workshop_id=$3,base_published_version=1
      WHERE tenant_id=$1 AND id=$2`, [tenants.A, created.id, sourceWorkshop]));

    const libraryResponse = await fetch(`${baseUrl}/api/v1/authoring/library?subjectId=${academic.subjectA}&offeringId=${targetOffering}`, { headers: teacherHeaders });
    assert.equal(libraryResponse.status, 200, await libraryResponse.clone().text());
    const library = await libraryResponse.json();
    assert.equal(library.drafts.some((draft: any) => draft.id === created.id), true, 'la biblioteca muestra la copia de la oferta asignada');

    const getResponse = await fetch(`${baseUrl}/api/v1/authoring/drafts/${created.id}`, { headers: teacherHeaders });
    assert.equal(getResponse.status, 200, await getResponse.clone().text());
    const loaded = (await getResponse.json()).draft;
    const updateResponse = await fetch(`${baseUrl}/api/v1/authoring/drafts`, {
      method: 'POST', headers: teacherHeaders,
      body: JSON.stringify({ id: created.id, expectedRevision: loaded.revision, title: 'Copia revisada por docente',
        subjectId: academic.subjectA, offeringId: targetOffering, config: loaded.config, publication: loaded.publication })
    });
    assert.equal(updateResponse.status, 200, await updateResponse.clone().text());
    assert.equal((await updateResponse.json()).draft.title, 'Copia revisada por docente');

    await assertTenantContext(tenants.A, client => client.query(`UPDATE academic_tenant_settings SET offering_mode='ACTIVE',offering_revision=offering_revision+1 WHERE tenant_id=$1`,[tenants.A]));
    const activeLibraryResponse=await fetch(`${baseUrl}/api/v1/authoring/library?subjectId=${academic.subjectA}&offeringId=${targetOffering}`,{headers:teacherHeaders});
    assert.equal(activeLibraryResponse.status,200,await activeLibraryResponse.clone().text());
    const activeLibrary=await activeLibraryResponse.json();
    assert.equal(activeLibrary.drafts.some((draft:any)=>draft.id===created.id),true,'tenant ACTIVE conserva lectura del borrador de la oferta PREPARING asignada');
    const activeGetResponse=await fetch(`${baseUrl}/api/v1/authoring/drafts/${created.id}`,{headers:teacherHeaders});
    assert.equal(activeGetResponse.status,200,await activeGetResponse.clone().text());
    const activeDraft=(await activeGetResponse.json()).draft;
    const blockedUpdate=await fetch(`${baseUrl}/api/v1/authoring/drafts`,{method:'POST',headers:teacherHeaders,
      body:JSON.stringify({id:created.id,expectedRevision:activeDraft.revision,title:'No debe guardarse',subjectId:academic.subjectA,offeringId:targetOffering,config:activeDraft.config,publication:activeDraft.publication})});
    assert.equal(blockedUpdate.status,409,'leer una oferta en preparación no habilita mutaciones con gate ACTIVE');

    await assertTenantContext(tenants.A, client => client.query(`UPDATE class_sections SET teacher_id=NULL WHERE tenant_id=$1 AND id=$2`,
      [tenants.A, academic.sectionA]));
    const unassignedLibrary=await fetch(`${baseUrl}/api/v1/authoring/library?subjectId=${academic.subjectA}&offeringId=${targetOffering}`,{headers:teacherHeaders});
    assert.equal(unassignedLibrary.status,404,'retirar la asignación también revoca la lectura de biblioteca');
    const unassignedRead = await fetch(`${baseUrl}/api/v1/authoring/drafts/${created.id}`, { headers: teacherHeaders });
    assert.equal(unassignedRead.status, 404, 'al retirar la asignación docente se revoca el acceso a la copia');
    const foreignRead = await fetch(`${baseUrl}/api/v1/authoring/drafts/${created.id}`, { headers: foreignAdminHeaders });
    assert.equal(foreignRead.status, 404, 'un tenant diferente no puede leer la copia');
    const adminRead = await drafts.get({ tenantId: tenants.A, userId: actors.adminA.id, role: 'admin' }, created.id);
    assert.equal(adminRead.teacherId, actors.adminA.id, 'el administrador que conserva la propiedad mantiene acceso');
  });
  assert.equal(cleanup.schemaDropped, true);
  assert.equal(cleanup.deletedFixtureTenants, 2);
});
