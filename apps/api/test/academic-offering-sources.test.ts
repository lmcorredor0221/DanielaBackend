import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { CourseKnowledgeService } from '../src/application/course-knowledge.service.ts';
import { KnowledgeSelectionResolver } from '../src/application/knowledge/hybrid-search.ts';
import { RetrievalPolicyService } from '../src/application/knowledge/retrieval-policy.ts';
import { RetrievalSnapshotStore } from '../src/application/knowledge/retrieval-snapshot.ts';
import { DataLifecycleService } from '../src/application/data-lifecycle/data-lifecycle.service.ts';
import { bindKnowledgeSourceToOffering } from '../src/infrastructure/pg/knowledge.repo.ts';
import { withTenant } from '../src/db/tenant-context.js';

const TEST_URL=process.env.TEST_DATABASE_URL;

test('HA07a-T01: fuentes compartidas quedan autorizadas por oferta, hash vigente y tenant', { timeout: 180000 }, async () => {
  await withTestDb(async pool => {
    const suffix=crypto.randomBytes(5).toString('hex'), now=Date.now();
    const f={tenant:`ha07src_t_${suffix}`,rival:`ha07src_r_${suffix}`,admin:`ha07src_a_${suffix}`,rivalAdmin:`ha07src_ra_${suffix}`,
      faculty:`ha07src_f_${suffix}`,rivalFaculty:`ha07src_rf_${suffix}`,subject:`ha07src_s_${suffix}`,rivalSubject:`ha07src_rs_${suffix}`,
      periodA:`ha07src_pa_${suffix}`,periodB:`ha07src_pb_${suffix}`,rivalPeriod:`ha07src_rp_${suffix}`,
      offerA:`ha07src_oa_${suffix}`,offerB:`ha07src_ob_${suffix}`,rivalOffer:`ha07src_ro_${suffix}`,profile:`ha07src_tp_${suffix}`,
      shared:`ha07src_shared_${suffix}`,private:`ha07src_private_${suffix}`};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,
      [f.tenant,`${f.tenant}.fixture.invalid`,now,f.rival,`${f.rival}.fixture.invalid`]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
      ($1,$2,$3,'Admin HA07a','admin','local','ACTIVE',$4),($5,$6,$7,'Rival HA07a','admin','local','ACTIVE',$4)`,
      [f.admin,f.tenant,`${f.admin}@fixture.invalid`,now,f.rivalAdmin,f.rival,`${f.rivalAdmin}@fixture.invalid`]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,'HA07','HA07'),($3,$4,'HA07R','HA07 rival')`,
      [f.faculty,f.tenant,f.rivalFaculty,f.rival]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES
      ($1,$2,$3,'HA07','HA07 subject',3),($4,$5,$6,'HA07R','HA07 rival subject',3)`,
      [f.subject,f.tenant,f.faculty,f.rivalSubject,f.rival,f.rivalFaculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
      ($1,$4,'A',false,$6,$7),($2,$4,'B',false,$6,$7),($3,$5,'Rival',false,$6,$7)`,
      [f.periodA,f.periodB,f.rivalPeriod,f.tenant,f.rival,now-86400000,now+86400000]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES
      ($1,'ACTIVE',1,$3),($2,'ACTIVE',1,$3)`,[f.tenant,f.rival,now]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'ACTIVE',1,$5,$13,$13),($6,$2,$3,$7,'ACTIVE',1,$5,$13,$13),($8,$9,$10,$11,'ACTIVE',1,$12,$13,$13)`,
      [f.offerA,f.tenant,f.subject,f.periodA,f.admin,f.offerB,f.periodB,f.rivalOffer,f.rival,f.rivalSubject,f.rivalPeriod,f.rivalAdmin,now]);

    const contentHash=crypto.createHash('sha256').update('contenido fuente de oferta').digest('hex');
    const privateHash=crypto.createHash('sha256').update('contenido privado de tutor').digest('hex');
    await pool.query(`INSERT INTO knowledge_sources(id,tenant_id,subject_id,title,type,reference,verified,source_status,content_hash,pipeline_version,created_by,verified_by,verified_at,created_at)
      VALUES($1,$2,$3,'Fuente compartible','GUIDE','fixture',true,'ACTIVE',$4,'course-v1',$5,$5,$6,$6),
        ($7,$2,$3,'Fuente privada','GUIDE','fixture',true,'ACTIVE',$8,'course-v1',$5,$5,$6,$6)`,
      [f.shared,f.tenant,f.subject,contentHash,f.admin,now,f.private,privateHash]);
    await pool.query(`INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at) VALUES
      ($1,$2,$3,0,'Chunk compartido','contenido fuente de oferta',6,$4),($5,$2,$6,0,'Chunk privado','contenido privado de tutor',6,$4)`,
      [`chunk_${f.shared}`,f.tenant,f.shared,now,`chunk_${f.private}`,f.private]);
    await pool.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,offering_id,scope_resolution)
      VALUES($1,$2,$3,'Tutor A','DRAFT',false,1,$4,$5,$5,$6,'RESOLVED')`,
      [f.profile,f.tenant,f.subject,f.admin,now,f.offerA]);

    const principal={tenantId:f.tenant,userId:f.admin,role:'admin'};
    const service=new CourseKnowledgeService(pool as any);
    const before=(await pool.query(`SELECT (SELECT count(*) FROM knowledge_sources WHERE tenant_id=$1)::int sources,
      (SELECT count(*) FROM knowledge_chunks WHERE tenant_id=$1)::int chunks`,[f.tenant])).rows[0];
    await service.bindSourceToOffering(principal,f.subject,f.shared,f.offerA);
    await service.bindSourceToOffering(principal,f.subject,f.shared,f.offerA);
    const after=(await pool.query(`SELECT (SELECT count(*) FROM knowledge_sources WHERE tenant_id=$1)::int sources,
      (SELECT count(*) FROM knowledge_chunks WHERE tenant_id=$1)::int chunks,
      (SELECT count(*) FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND offering_id=$4 AND binding_type='REFERENCE')::int bindings`,
      [f.tenant,f.subject,f.shared,f.offerA])).rows[0];
    assert.equal(after.sources,before.sources,'vincular una oferta no copia la fuente');
    assert.equal(after.chunks,before.chunks,'vincular una oferta no duplica fragmentos');
    assert.equal(after.bindings,1,'reintentar el mismo vínculo es idempotente');

    const resolver=new KnowledgeSelectionResolver(pool as any);
    const resolve=(tenantId:string,subjectId:string,offeringId:string,sourceId:string,purpose:'TUTOR'|'AUTHORING'='TUTOR',tutorProfileId?:string)=>
      resolver.resolve({tenantId,subjectId,offeringId,sourceIds:[sourceId],purpose,tutorProfileId});
    assert.deepEqual(await resolve(f.tenant,f.subject,f.offerA,f.shared),[f.shared]);
    assert.deepEqual(await resolve(f.tenant,f.subject,f.offerB,f.shared),[],'una fuente no vinculada no cruza ofertas');
    assert.deepEqual(await resolve(f.rival,f.rivalSubject,f.rivalOffer,f.shared),[],'una fuente no cruza tenants');
    await assert.rejects(()=>service.bindSourceToOffering({tenantId:f.rival,userId:f.rivalAdmin,role:'admin'},f.rivalSubject,f.shared,f.rivalOffer),
      error=>error.code==='SOURCE_NOT_BINDABLE');

    await withTenant(pool,f.tenant,client=>bindKnowledgeSourceToOffering(client,{tenantId:f.tenant,subjectId:f.subject,sourceId:f.private,
      offeringId:f.offerA,purpose:'PRIVATE_REFERENCE',tutorProfileId:f.profile,actorId:f.admin}));
    assert.deepEqual(await resolve(f.tenant,f.subject,f.offerA,f.private,'TUTOR',f.profile),[],
      'PRIVATE_REFERENCE no se autoriza a tutor ni se comparte por oferta');
    await assert.rejects(()=>service.bindSourceToOffering(principal,f.subject,f.private,f.offerA),
      error=>error.code==='PRIVATE_SOURCE_CANNOT_BE_SHARED');

    const policyService=new RetrievalPolicyService(pool as any);
    const legacy=await policyService.save(f.tenant,f.subject,f.admin,0,{contextTokens:700});
    const policyA=await policyService.save(f.tenant,f.subject,f.admin,0,{contextTokens:900},f.offerA);
    const policyB=await policyService.save(f.tenant,f.subject,f.admin,0,{contextTokens:1100},f.offerB);
    assert.equal(legacy.policy.contextTokens,700);assert.equal(policyA.policy.contextTokens,900);assert.equal(policyB.policy.contextTokens,1100);
    assert.equal((await policyService.get(f.tenant,f.subject,f.offerA)).revision,1);
    assert.equal((await policyService.get(f.tenant,f.subject,f.offerB)).revision,1);

    const bindingScope={tenantId:f.tenant,subjectId:f.subject,offeringId:f.offerA,sourceIds:[f.shared],purpose:'TUTOR' as const};
    const snapshots=new RetrievalSnapshotStore(pool as any),session=`ha07-session-${suffix}`,queryHash=`ha07-query-${suffix}`;
    const chunk={id:`chunk_${f.shared}`,sourceId:f.shared,sourceTitle:'Fuente compartible',title:'Chunk compartido',content:'contenido fuente de oferta',verified:true,score:1,startOffset:0,endOffset:26};
    await snapshots.save(bindingScope,session,queryHash,[chunk],{reason:'MATCH'});
    assert.equal((await snapshots.get(bindingScope,session,queryHash))?.chunks.length,1);
    await pool.query(`UPDATE knowledge_source_bindings SET binding_status='REVOKED' WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND offering_id=$4`,
      [f.tenant,f.subject,f.shared,f.offerA]);
    assert.equal(await snapshots.get(bindingScope,session,queryHash),null,'un vínculo revocado invalida también snapshots persistidos');
    assert.deepEqual(await resolve(f.tenant,f.subject,f.offerA,f.shared),[]);
    await assert.rejects(()=>pool.query('UPDATE knowledge_sources SET content_hash=$3 WHERE tenant_id=$1 AND id=$2',
      [f.tenant,f.shared,'f'.repeat(64)]),error=>error.constraint==='knowledge_source_pinned_hash_immutable_mt_ha07a_ck');

    const addText=(size:number)=>service.addTextSource(principal,f.subject,{
      title:`Texto manual de ${size} caracteres`,offeringId:f.offerA,content:'a'.repeat(size-4)+'FIN7'
    });
    for(const size of [19,200001]){
      await assert.rejects(addText(size),(error:any)=>error.issues?.some((x:any)=>x.path[0]==='content'));
    }
    for(const size of [20,200000]){
      const saved=await addText(size);
      assert.equal(saved.llmCalls,0);
      const chunks=await pool.query('SELECT content FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 ORDER BY chunk_index',[f.tenant,saved.id]);
      assert.equal(chunks.rows.map((r:any)=>r.content).join(''),'a'.repeat(size-4)+'FIN7');
    }
  },{testUrl:TEST_URL});
});

test('HA07b-T01: retirar una oferta no afecta otra y el archivo global requiere retirar todos los vínculos', { timeout: 180000 }, async () => {
  await withTestDb(async pool => {
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`ha07b_t_${suffix}`,admin:`ha07b_a_${suffix}`,faculty:`ha07b_f_${suffix}`,subject:`ha07b_s_${suffix}`,
      periodA:`ha07b_pa_${suffix}`,periodB:`ha07b_pb_${suffix}`,offerA:`ha07b_oa_${suffix}`,offerB:`ha07b_ob_${suffix}`,source:`ha07b_src_${suffix}`,profileB:`ha07b_tp_${suffix}`};
    await pool.query('INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)',[f.tenant,`${f.tenant}.fixture.invalid`,now]);
    await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Admin HA07b','admin','local','ACTIVE',$4)",
      [f.admin,f.tenant,`${f.admin}@fixture.invalid`,now]);
    await pool.query("INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,'HA07b','HA07b')",[f.faculty,f.tenant]);
    await pool.query("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,'HA07b','HA07b subject',3)",[f.subject,f.tenant,f.faculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
      ($1,$3,'A',false,$4,$5),($2,$3,'B',false,$4,$5)`,[f.periodA,f.periodB,f.tenant,now-86400000,now+86400000]);
    await pool.query("INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)",[f.tenant,now]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'ACTIVE',1,$5,$8,$8),($6,$2,$3,$7,'ACTIVE',1,$5,$8,$8)`,
      [f.offerA,f.tenant,f.subject,f.periodA,f.admin,f.offerB,f.periodB,now]);
    const contentHash=crypto.createHash('sha256').update(`contenido ${suffix}`).digest('hex');
    await pool.query(`INSERT INTO knowledge_sources(id,tenant_id,subject_id,title,type,reference,verified,source_status,content_hash,pipeline_version,created_by,verified_by,verified_at,created_at)
      VALUES($1,$2,$3,'Fuente HA07b','GUIDE','fixture',true,'ACTIVE',$4,'course-v1',$5,$5,$6,$6)`,[f.source,f.tenant,f.subject,contentHash,f.admin,now]);
    await pool.query(`INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at)
      VALUES($1,$2,$3,0,'Histórico HA07b','contenido reutilizable',5,$4)`,[`chunk_${f.source}`,f.tenant,f.source,now]);
    await pool.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,offering_id,scope_resolution)
      VALUES($1,$2,$3,'Tutor B','DRAFT',false,1,$4,$5,$5,$6,'RESOLVED')`,[f.profileB,f.tenant,f.subject,f.admin,now,f.offerB]);

    const principal={tenantId:f.tenant,userId:f.admin,role:'admin'};
    const service=new CourseKnowledgeService(pool as any);
    await service.bindSourceToOffering(principal,f.subject,f.source,f.offerA);
    await service.bindSourceToOffering(principal,f.subject,f.source,f.offerB);
    await withTenant(pool,f.tenant,client=>bindKnowledgeSourceToOffering(client,{tenantId:f.tenant,subjectId:f.subject,sourceId:f.source,
      offeringId:f.offerB,purpose:'COURSE_CONTENT',tutorProfileId:f.profileB,actorId:f.admin}));
    const resolver=new KnowledgeSelectionResolver(pool as any);
    const resolve=(offeringId:string)=>resolver.resolve({tenantId:f.tenant,subjectId:f.subject,offeringId,sourceIds:[f.source],purpose:'TUTOR'});
    assert.deepEqual(await resolve(f.offerA),[f.source]);
    assert.deepEqual(await resolve(f.offerB),[f.source]);
    const before=await service.getSourceUsage(principal,f.subject,f.source);
    assert.equal(before.usageSummary.activeBindings,3);
    assert.deepEqual(new Set(before.usages.map((item:any)=>item.offeringId)),new Set([f.offerA,f.offerB]));

    const removed=await service.setSourceStatus(principal,f.subject,f.source,'ARCHIVED',f.offerB);
    assert.equal(removed.scope,'OFFERING_BINDING');assert.equal(removed.affectedBindings,2);assert.equal(removed.unchanged,false);
    const removedAgain=await service.setSourceStatus(principal,f.subject,f.source,'ARCHIVED',f.offerB);
    assert.equal(removedAgain.unchanged,true,'repetir retiro es idempotente');
    assert.equal((await pool.query('SELECT source_status FROM knowledge_sources WHERE tenant_id=$1 AND id=$2',[f.tenant,f.source])).rows[0].source_status,'ACTIVE',
      'retirar una edición no archiva la fuente global');
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM knowledge_source_bindings WHERE tenant_id=$1 AND source_id=$2 AND offering_id=$3 AND binding_status='ACTIVE'`,
      [f.tenant,f.source,f.offerB])).rows[0].count,0,'retirar una edición revoca todas sus referencias, incluidas las del tutor');
    assert.deepEqual(await resolve(f.offerA),[f.source],'la oferta A mantiene su lectura');
    assert.deepEqual(await resolve(f.offerB),[],'la oferta B pierde acceso al retirar su vínculo');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2',[f.tenant,f.source])).rows[0].count,1,
      'retirar vínculo no elimina contenido');

    const lifecycle=new DataLifecycleService(pool as any,{} as any);
    await assert.rejects(()=>lifecycle.deleteKnowledgeSource(f.tenant,f.source,f.admin,'admin'),
      (error:any)=>error.code==='SOURCE_SCOPE_REQUIRED'&&error.status===409,
      'el archivo global se rechaza mientras quede un vínculo activo');
    const restored=await service.setSourceStatus(principal,f.subject,f.source,'ACTIVE',f.offerB);
    assert.equal(restored.unchanged,false);
    assert.equal((await service.setSourceStatus(principal,f.subject,f.source,'ACTIVE',f.offerB)).unchanged,true,
      'repetir activación de vínculo también es idempotente');
    await service.setSourceStatus(principal,f.subject,f.source,'ARCHIVED',f.offerA);
    await service.setSourceStatus(principal,f.subject,f.source,'ARCHIVED',f.offerB);
    const archived=await lifecycle.deleteKnowledgeSource(f.tenant,f.source,f.admin,'admin');
    assert.equal(archived.scope,'GLOBAL_SOURCE');assert.equal(archived.deletedChunksCount,0);
    const preserved=await pool.query(`SELECT s.source_status,(SELECT count(*)::int FROM knowledge_chunks c WHERE c.tenant_id=s.tenant_id AND c.source_id=s.id) AS chunks,
      (SELECT count(*)::int FROM knowledge_source_bindings b WHERE b.tenant_id=s.tenant_id AND b.source_id=s.id AND b.binding_status='REVOKED') AS revoked
      FROM knowledge_sources s WHERE s.tenant_id=$1 AND s.id=$2`,[f.tenant,f.source]);
    assert.equal(preserved.rows[0].source_status,'ARCHIVED');assert.equal(preserved.rows[0].chunks,1);assert.equal(preserved.rows[0].revoked,3,
      'el archivo global conserva fragmentos y referencias históricas');
  },{testUrl:TEST_URL});
});
