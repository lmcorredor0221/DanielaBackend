import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../src/db/tenant-context.js';
import { SubjectTutorService } from '../src/application/subject-tutor.ts';
import { TutorRuntime } from '../src/application/tutor-runtime.ts';
import { TutorCreateProfileSchema } from '@plataforma/contracts';

const TEST_URL='postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const now=()=>Date.now();

test('HA06a-T01: edition tutor defaults are independent, draft-only, permission-checked, and legacy-compatible', {timeout:180000}, async()=>{
  const runtime=new TutorRuntime({
    retrieve:async()=>({knowledgeMode:'HYBRID',retrieved:[],coverage:0,ragContextBlock:'',governanceClause:'',isBlockedByStrictDocs:false,refusalMessage:''}),
    dispatch:async()=>{throw new Error('HA06a must not call an AI provider');}
  });
  await withTestDb(async(pool)=>{
    const suffix=crypto.randomBytes(5).toString('hex'),timestamp=now();
    const f={tenant:`ha06a_t_${suffix}`,rival:`ha06a_r_${suffix}`,admin:`ha06a_admin_${suffix}`,teacherA:`ha06a_teacher_a_${suffix}`,teacherB:`ha06a_teacher_b_${suffix}`,rivalAdmin:`ha06a_ra_${suffix}`,student:`ha06a_student_${suffix}`,faculty:`ha06a_fac_${suffix}`,rivalFaculty:`ha06a_rfac_${suffix}`,subject:`ha06a_sub_${suffix}`,rivalSubject:`ha06a_rsub_${suffix}`,periodA:`ha06a_pa_${suffix}`,periodB:`ha06a_pb_${suffix}`,rivalPeriod:`ha06a_rp_${suffix}`,offeringA:`ha06a_oa_${suffix}`,offeringB:`ha06a_ob_${suffix}`,rivalOffering:`ha06a_ro_${suffix}`,sectionA:`ha06a_sa_${suffix}`,sectionB:`ha06a_sb_${suffix}`};
    const templateConfig={knowledgeMode:'HYBRID',knowledgeSourceIds:['legacy-source-not-copied'],objective:'Objetivo plantilla',concepts:'Conceptos base'};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,timestamp,f.rival,`${f.rival}.fixture.invalid`]);
    for(const [id,tenant,role] of [[f.admin,f.tenant,'admin'],[f.teacherA,f.tenant,'docente'],[f.teacherB,f.tenant,'docente'],[f.student,f.tenant,'estudiante'],[f.rivalAdmin,f.rival,'admin']])
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`,[id,tenant,`${id}@fixture.invalid`,role,timestamp]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)`,[f.faculty,f.tenant,f.rivalFaculty,f.rival]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,'HA06A','Perfiles por edición',3,$4::jsonb)`,[f.subject,f.tenant,f.faculty,JSON.stringify(templateConfig)]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,'RIVAL','Rival',3,'{}'::jsonb)`,[f.rivalSubject,f.rival,f.rivalFaculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$3,'Periodo A',false,$5,$6),($2,$3,'Periodo B',false,$5,$6),($4,$7,'Rival',false,$5,$6)`,[f.periodA,f.periodB,f.tenant,f.rivalPeriod,timestamp,timestamp+86400000,f.rival]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'PREPARING',1,$2),($3,'PREPARING',1,$2)`,[f.tenant,timestamp,f.rival]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'PREPARING',1,$5,$6,$6),($7,$2,$3,$8,'PREPARING',1,$5,$6,$6),($9,$10,$11,$12,'PREPARING',1,$13,$6,$6)`,
      [f.offeringA,f.tenant,f.subject,f.periodA,f.admin,timestamp,f.offeringB,f.periodB,f.rivalOffering,f.rival,f.rivalSubject,f.rivalPeriod,f.rivalAdmin]);
    await pool.query(`INSERT INTO subject_tutor_reinforcement_policies(tenant_id,subject_id,revision,config,updated_at,offering_id,scope_resolution)
      VALUES($1,$2,1,'{"scope":"legacy"}'::jsonb,$3,NULL,'LEGACY_TEMPLATE'),($1,$2,1,'{"scope":"offering-a"}'::jsonb,$3,$4,'RESOLVED')`,[f.tenant,f.subject,timestamp,f.offeringA]);
    const policyScopes=await pool.query(`SELECT offering_id,scope_resolution,offering_scope_key,config FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 ORDER BY offering_scope_key`,[f.tenant,f.subject]);
    assert.deepEqual(policyScopes.rows.map((row:any)=>[row.offering_id,row.scope_resolution,row.offering_scope_key,row.config.scope]),[[null,'LEGACY_TEMPLATE','NULL:LEGACY_TEMPLATE','legacy'],[f.offeringA,'RESOLVED',`OFFER:${f.offeringA}`,'offering-a']], 'reinforcement policy uniqueness is safe for NULL template and per-offering rows');
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution) VALUES
      ($1,$2,$3,'A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'B',$8,'{}',$9,30,0,$10,'RESOLVED')`,[f.sectionA,f.tenant,f.subject,f.periodA,f.teacherA,f.offeringA,f.sectionB,f.periodB,f.teacherB,f.offeringB]);

    const service=new SubjectTutorService(pool as any,runtime as any);
    const admin={tenantId:f.tenant,userId:f.admin,role:'admin'},teacherA={tenantId:f.tenant,userId:f.teacherA,role:'docente'},teacherB={tenantId:f.tenant,userId:f.teacherB,role:'docente'},student={tenantId:f.tenant,userId:f.student,role:'estudiante'},rivalAdmin={tenantId:f.rival,userId:f.rivalAdmin,role:'admin'};
    assert.equal(TutorCreateProfileSchema.body.parse({name:'Legacy'}).offeringId,undefined,'omitted offeringId preserves the LEGACY request shape');
    assert.equal(TutorCreateProfileSchema.body.parse({name:'Scoped',offeringId:f.offeringA}).offeringId,f.offeringA);
    assert.throws(()=>TutorCreateProfileSchema.body.parse({name:'Scoped',offeringId:''}));

    const beforeSubject=(await pool.query('SELECT tutor_config FROM subjects WHERE tenant_id=$1 AND id=$2',[f.tenant,f.subject])).rows[0].tutor_config;
    const makeDefault=(principal:any,offeringId:string)=>withTenant(pool,f.tenant,client=>service.prepareDefaultForOfferingInTransaction(client as any,principal,f.subject,offeringId));
    const defaultA=await makeDefault(admin,f.offeringA),defaultB=await makeDefault(admin,f.offeringB);
    assert.equal(defaultA.created,true);assert.equal(defaultB.created,true);
    assert.notEqual(defaultA.profile.id,defaultB.profile.id,'each edition receives a distinct default profile');
    assert.equal(defaultA.profile.status,'DRAFT');assert.equal(defaultB.profile.status,'DRAFT');
    assert.deepEqual(defaultA.draft.config.knowledgeSourceIds,[],'source IDs are not copied before offering bindings exist');
    assert.equal(defaultA.draft.config.objective,'Objetivo plantilla');
    assert.equal((await makeDefault(admin,f.offeringA)).created,false,'retry is idempotent after a committed scoped default');
    const profileRows=await pool.query(`SELECT id,offering_id,scope_resolution,is_default,status FROM subject_tutor_profiles WHERE tenant_id=$1 AND id=ANY($2::varchar[]) ORDER BY offering_id`,[f.tenant,[defaultA.profile.id,defaultB.profile.id]]);
    assert.deepEqual(profileRows.rows.map((row:any)=>[row.offering_id,row.scope_resolution,row.is_default,row.status]),[[f.offeringA,'RESOLVED',true,'DRAFT'],[f.offeringB,'RESOLVED',true,'DRAFT']]);
    assert.deepEqual((await pool.query('SELECT tutor_config FROM subjects WHERE tenant_id=$1 AND id=$2',[f.tenant,f.subject])).rows[0].tutor_config,beforeSubject,'template singleton remains unchanged');
    const template=await pool.query(`SELECT offering_id,scope_resolution FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND is_default AND offering_id IS NULL`,[f.tenant,f.subject]);
    assert.deepEqual(template.rows,[{offering_id:null,scope_resolution:'LEGACY_TEMPLATE'}]);

    const legacyList=await service.listTutors(teacherA,f.subject);
    assert.equal(legacyList.tutors.length,1,'omitting offeringId continues to resolve only the legacy profile set');
    const scopedList=await service.listTutors(teacherA,f.subject,f.offeringA);
    assert.deepEqual(scopedList.tutors.map((row:any)=>row.id),[defaultA.profile.id]);
    await assert.rejects(service.listTutors(teacherA,f.subject,f.offeringB),{code:'NOT_FOUND'});
    await assert.rejects(service.getDraft(teacherA,f.subject,defaultB.profile.id),{code:'TUTOR_NOT_FOUND'});
    await assert.rejects(service.getDraft(rivalAdmin,f.subject,defaultA.profile.id),{code:'NOT_FOUND'});
    await assert.rejects(service.getDraft(student,f.subject,defaultA.profile.id),{code:'FORBIDDEN'});
    await assert.rejects(service.listTutors(student,f.subject,f.offeringA),{code:'NOT_FOUND'});

    const draft=(await service.getDraft(teacherA,f.subject,defaultA.profile.id)).draft;
    const updated={...draft.config,objective:'Objetivo edición A'};
    const saved=await service.saveDraft(teacherA,f.subject,defaultA.profile.id,updated,Number(draft.revision),Number(draft.baseVersionNumber));
    assert.equal(saved.draft.revision,2);
    await assert.rejects(service.saveDraft(teacherA,f.subject,defaultB.profile.id,{...draft.config,objective:'Cruce'},1,1),{code:'TUTOR_NOT_FOUND'});
    const activated=await service.activateDraft(teacherA,f.subject,defaultA.profile.id,2,crypto.randomUUID());
    assert.equal(activated.profile.status,'ACTIVE');assert.equal(activated.profile.currentVersionNumber,2);
    await assert.rejects(service.activateDraft(teacherA,f.subject,defaultA.profile.id,1,crypto.randomUUID()),{code:'TUTOR_DRAFT_NOT_FOUND'});
    const defaultBState=await service.getDraft(teacherB,f.subject,defaultB.profile.id);
    assert.equal(defaultBState.profile.status,'DRAFT');assert.equal(defaultBState.draft.revision,1);
    assert.equal((await pool.query('SELECT tutor_config FROM subjects WHERE tenant_id=$1 AND id=$2',[f.tenant,f.subject])).rows[0].tutor_config.objective,beforeSubject.objective,'activating an edition default never writes subjects.tutor_config');
    await assert.rejects(service.getConfig(student,f.subject,defaultA.profile.id),{code:'FORBIDDEN'});
  },{testUrl:TEST_URL});
});
