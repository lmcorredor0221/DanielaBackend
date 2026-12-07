import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RolloverPreviewResponseSchema } from '@plataforma/contracts';
import { AcademicRolloverService } from '../dist/application/academic/rollover.service.js';
import { withMtFixture } from './helpers/mt-fixture.js';

test('HA08a-T01: preview idempotente, actor/tenant scoped, versionado y sin crear recursos', { timeout: 180000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { apiPool, baseUrl, tenants, tokens, actors, academic, assertTenantContext } = fixture;
    const suffix = crypto.randomBytes(6).toString('hex');
    const sourceId = 'ha08a_src_' + suffix;
    const targetId = 'ha08a_dst_' + suffix;
    const foreignId = 'ha08a_foreign_' + suffix;
    const requestId = 'ha08a_request_' + suffix;
    const competencyId = 'ha08a_comp_' + suffix;
    const workshopId = 'ha08a_work_' + suffix;
    const tutorId = 'ha08a_tutor_' + suffix;
    const now = Date.now();
    const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens.adminA };

    await assertTenantContext(tenants.A, async client => {
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',4,$5,$6,$6)`,
        [sourceId,tenants.A,academic.subjectA,academic.periodA1,actors.adminA.id,now]);
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,source_offering_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,'PREPARING',2,$6,$7,$7)`,
        [targetId,tenants.A,academic.subjectA,academic.periodA2,sourceId,actors.adminA.id,now]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED'
        WHERE tenant_id=$1 AND id=$2`, [tenants.A,academic.sectionA,sourceId]);
      await client.query(`INSERT INTO competencies
        (id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08a competency','Initial description',$4,'RESOLVED')`,
        [competencyId,tenants.A,academic.subjectA,sourceId]);
      await client.query(`INSERT INTO workshops
        (id,tenant_id,subject_id,title,status,published_version_number,config,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08a published workshop','PUBLISHED',1,'{}'::jsonb,$4,'RESOLVED')`,
        [workshopId,tenants.A,academic.subjectA,sourceId]);
      await client.query(`INSERT INTO workshop_versions
        (id,workshop_id,tenant_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash)
        VALUES($1,$2,$3,1,$4,$5,'fixture','{"version":1}'::jsonb,'','', $6)`,
        ['ha08a_version_' + suffix,workshopId,tenants.A,now,actors.adminA.id,'a'.repeat(64)]);
      await client.query(`INSERT INTO subject_tutor_profiles
        (id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08a tutor','ACTIVE',FALSE,1,$4,$5,$5,$6,'RESOLVED')`,
        [tutorId,tenants.A,academic.subjectA,actors.adminA.id,now,sourceId]);
      await client.query(`INSERT INTO subject_tutor_profile_versions
        (tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
        VALUES($1,$2,$3,1,'{"knowledgeMode":"AI_ONLY"}'::jsonb,$4,$5)`,
        [tenants.A,academic.subjectA,tutorId,actors.adminA.id,now]);
    });

    await assertTenantContext(tenants.B, async client => {
      await client.query('INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,$3,$4)',
        ['ha08a_fac_' + suffix,tenants.B,'HA08a foreign faculty','H08A' + suffix.slice(0,4)]);
      await client.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,$5,3)',
        ['ha08a_sub_' + suffix,tenants.B,'ha08a_fac_' + suffix,'H08A' + suffix.slice(0,4),'HA08a foreign subject']);
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`,
        [foreignId,tenants.B,'ha08a_sub_' + suffix,academic.periodB1,actors.adminB.id,now]);
    });

    const before = await assertTenantContext(tenants.A, async client => {
      const result = await client.query(`SELECT
        (SELECT count(*)::int FROM workshops WHERE tenant_id=$1 AND offering_id=$2) AS workshops,
        (SELECT count(*)::int FROM workshop_versions v JOIN workshops w
          ON w.tenant_id=v.tenant_id AND w.id=v.workshop_id
          WHERE w.tenant_id=$1 AND w.offering_id=$2) AS versions,
        (SELECT count(*)::int FROM competencies WHERE tenant_id=$1 AND offering_id=$2) AS competencies,
        (SELECT count(*)::int FROM subject_tutor_profiles WHERE tenant_id=$1 AND offering_id=$2) AS tutors,
        (SELECT count(*)::int FROM class_sections WHERE tenant_id=$1 AND offering_id=$2) AS sections`,
      [tenants.A,sourceId]);
      return result.rows[0];
    });

    const body = { requestId, sourceOfferingId: sourceId, targetOfferingId: targetId };
    const create = () => fetch(baseUrl + '/api/v1/academic/rollovers/preview', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify(body)
    });
    const first = await create();
    assert.equal(first.status,201);
    const payload = RolloverPreviewResponseSchema.parse(await first.json());
    const preview = payload.preview;
    assert.equal(preview.status,'PREVIEWED');
    assert.equal(preview.manifest.sourceOffering.revision,4);
    assert.equal(preview.manifest.targetOffering.revision,2);
    assert.equal(preview.manifest.selection.drafts,false);
    assert.equal(preview.manifest.selection.sections,false);
    assert.equal(preview.manifest.counts.COMPETENCY,1);
    assert.equal(preview.manifest.counts.WORKSHOP,1);
    assert.equal(preview.manifest.counts.TUTOR_PROFILE,1);
    assert.equal(preview.manifest.items.find(item => item.resourceType === 'WORKSHOP')?.versionNumber,1);
    assert.ok(preview.manifest.items.every(item => /^[a-f0-9]{64}$/.test(item.sourceHash)));
    assert.ok(preview.manifest.omissions.some(item => item.resourceType === 'SECTION' && item.reason === 'SELECTION_EXCLUDED' && item.count === 1));

    const replay = await create();
    assert.equal(replay.status,201);
    assert.equal((await replay.json()).preview.id,preview.id,'reutiliza el recibo cuando requestId y payload coinciden');
    const conflict = await fetch(baseUrl + '/api/v1/academic/rollovers/preview', {
      method:'POST',headers:adminHeaders,body:JSON.stringify({ ...body, selection:{ drafts:true } })
    });
    assert.equal(conflict.status,409,'mismo requestId con payload distinto no sobrescribe el recibo');

    const get = await fetch(baseUrl + '/api/v1/academic/rollovers/' + preview.id,{headers:adminHeaders});
    assert.equal(get.status,200);
    assert.equal((await get.json()).preview.manifestHash,preview.manifestHash);
    const foreignRead = await fetch(baseUrl + '/api/v1/academic/rollovers/' + preview.id,{
      headers:{Authorization:'Bearer ' + tokens.adminB}
    });
    assert.equal(foreignRead.status,404,'otro tenant no puede consultar el recibo');
    const sameTenantAdmin = { id:'usr_ha08a_peer_' + suffix, email:'peer-' + suffix + '@mt-a.test' };
    await assertTenantContext(tenants.A, client => client.query(`INSERT INTO users
      (id,tenant_id,email,name,role,provider,status,created_at)
      VALUES($1,$2,$3,'HA08a peer admin','admin','local','ACTIVE',$4)`,
      [sameTenantAdmin.id,tenants.A,sameTenantAdmin.email,now]));
    const [{ createSession }, { signAccessToken }] = await Promise.all([
      import('../dist/security/sessions.js'), import('../dist/security/tokens.js')
    ]);
    const peerSession = await createSession(apiPool,{tenantId:tenants.A,userId:sameTenantAdmin.id,authMethod:'LOCAL',authPolicyVersion:1});
    const peerToken = await signAccessToken({sub:sameTenantAdmin.id,tid:tenants.A,role:'admin',email:sameTenantAdmin.email,sid:peerSession.session.id});
    const peerRead = await fetch(baseUrl + '/api/v1/academic/rollovers/' + preview.id,{
      headers:{Authorization:'Bearer ' + peerToken}
    });
    assert.equal(peerRead.status,404,'otro administrador del tenant no puede consultar el recibo ligado al actor original');
    const foreignSource = await fetch(baseUrl + '/api/v1/academic/rollovers/preview',{
      method:'POST',headers:adminHeaders,
      body:JSON.stringify({requestId:'ha08a_foreign_' + suffix,sourceOfferingId:foreignId,targetOfferingId:targetId})
    });
    assert.equal(foreignSource.status,404,'el origen de otro tenant es opaco por RLS');
    const teacherPreview = await fetch(baseUrl + '/api/v1/academic/rollovers/preview',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer ' + tokens.teacherA},body:JSON.stringify(body)
    });
    assert.equal(teacherPreview.status,403);

    const superAdmin = { userId:actors.adminA.id,tenantId:tenants.A,role:'admin',isSuperAdmin:true } as any;
    await assert.rejects(new AcademicRolloverService(apiPool).preview(superAdmin,body),{code:'FORBIDDEN'});

    await assertTenantContext(tenants.A, async client => {
      await client.query("UPDATE competencies SET description='Changed after preview' WHERE tenant_id=$1 AND id=$2",[tenants.A,competencyId]);
    });
    const stale = await fetch(baseUrl + '/api/v1/academic/rollovers/' + preview.id,{headers:adminHeaders});
    assert.equal(stale.status,409,'el hash de contenido detecta cambios incluso si la revisión de la oferta no cambió');

    const expiringBody = { requestId:'ha08a_expire_' + suffix,sourceOfferingId:sourceId,targetOfferingId:targetId };
    const expiringResponse = await fetch(baseUrl + '/api/v1/academic/rollovers/preview',{
      method:'POST',headers:adminHeaders,body:JSON.stringify(expiringBody)
    });
    assert.equal(expiringResponse.status,201);
    const expiring = (await expiringResponse.json()).preview;
    await assertTenantContext(tenants.A, async client => {
      await client.query("SELECT set_config('app.actor_id',$1,true)",[actors.adminA.id]);
      await client.query(`UPDATE academic_rollover_operations
        SET created_at=$3::bigint-1,expires_at=$3
        WHERE tenant_id=$1 AND actor_id=$2 AND id=$4`,
        [tenants.A,actors.adminA.id,now-1,expiring.id]);
    });
    const expired = await fetch(baseUrl + '/api/v1/academic/rollovers/' + expiring.id,{headers:adminHeaders});
    assert.equal(expired.status,410);

    const after = await assertTenantContext(tenants.A, async client => {
      const result = await client.query(`SELECT
        (SELECT count(*)::int FROM workshops WHERE tenant_id=$1 AND offering_id=$2) AS workshops,
        (SELECT count(*)::int FROM workshop_versions v JOIN workshops w
          ON w.tenant_id=v.tenant_id AND w.id=v.workshop_id
          WHERE w.tenant_id=$1 AND w.offering_id=$2) AS versions,
        (SELECT count(*)::int FROM competencies WHERE tenant_id=$1 AND offering_id=$2) AS competencies,
        (SELECT count(*)::int FROM subject_tutor_profiles WHERE tenant_id=$1 AND offering_id=$2) AS tutors,
        (SELECT count(*)::int FROM class_sections WHERE tenant_id=$1 AND offering_id=$2) AS sections`,
      [tenants.A,targetId]);
      return result.rows[0];
    });
    assert.deepEqual(after,{workshops:0,versions:0,competencies:0,tutors:0,sections:0},'preview no crea recursos académicos en destino');
    assert.deepEqual(before,{workshops:1,versions:1,competencies:1,tutors:1,sections:1});
  });
  assert.equal(cleanup.schemaDropped,true);
  assert.equal(cleanup.deletedFixtureTenants,2);
});
