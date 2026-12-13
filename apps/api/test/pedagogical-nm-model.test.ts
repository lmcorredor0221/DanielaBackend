import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { applyCurriculumRelations, listCurriculumCatalog } from '../src/application/curriculum-catalog.service.js';

test('PDM-T01: el catálogo N:M conserva enlaces independientes, alcance y revisión concurrente', { timeout: 180000 }, async () => {
  await withTestDb(async pool => {
    const suffix = crypto.randomBytes(5).toString('hex'); const now = Date.now();
    const f = {
      tenant:`pdm_t_${suffix}`, otherTenant:`pdm_ot_${suffix}`, user:`pdm_u_${suffix}`,
      faculty:`pdm_f_${suffix}`, subject:`pdm_s_${suffix}`,
      c1:`pdm_c1_${suffix}`, c2:`pdm_c2_${suffix}`, k1:`pdm_k1_${suffix}`, k2:`pdm_k2_${suffix}`,
      o1:`pdm_o1_${suffix}`, r1:`pdm_r1_${suffix}`
    };
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES
      ($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,now,f.otherTenant,`${f.otherTenant}.fixture.invalid`]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'docente','local','ACTIVE',$4)`,[f.user,f.tenant,`${f.user}@fixture.invalid`,now]);
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)',[f.faculty,f.tenant]);
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)',[f.subject,f.tenant,f.faculty]);
    await pool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,'C1'),($4,$2,$3,'C2')`,[f.c1,f.tenant,f.subject,f.c2]);
    await pool.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,'K1','fixture'),($4,$2,$3,'K2','fixture')`,[f.k1,f.tenant,f.subject,f.k2]);
    await pool.query('INSERT INTO learning_objectives(id,tenant_id,subject_id,text) VALUES($1,$2,$3,$4)',[f.o1,f.tenant,f.subject,'O1']);
    await pool.query('INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text) VALUES($1,$2,$3,$4)',[f.r1,f.tenant,f.subject,'R1']);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.current_tenant_id',$1,true)",[f.tenant]);
      await client.query('SET LOCAL ROLE app_rw');
      const scope = {offeringId:null,scopeResolution:'LEGACY_TEMPLATE' as const};
      const revision = await applyCurriculumRelations(client,{tenantId:f.tenant,subjectId:f.subject,scope,kind:'concepts',entryId:f.k1,actorId:f.user,expectedRevision:0,relations:{competencyIds:[f.c1,f.c2]}});
      assert.equal(revision,1);
      await applyCurriculumRelations(client,{tenantId:f.tenant,subjectId:f.subject,scope,kind:'objectives',entryId:f.o1,actorId:f.user,expectedRevision:1,relations:{competencyIds:[f.c1,f.c2],conceptIds:[f.k1,f.k2]}});
      await applyCurriculumRelations(client,{tenantId:f.tenant,subjectId:f.subject,scope,kind:'criteria',entryId:f.r1,actorId:f.user,expectedRevision:2,relations:{competencyIds:[f.c2],objectiveIds:[f.o1],conceptIds:[f.k2],contextConceptIds:[f.k1]}});
      await assert.rejects(
        applyCurriculumRelations(client,{tenantId:f.tenant,subjectId:f.subject,scope,kind:'objectives',entryId:f.o1,actorId:f.user,expectedRevision:1,relations:{competencyIds:[f.c1]}}),
        (error:any)=>error.code==='CURRICULUM_REVISION_CONFLICT' && error.status===409
      );
      const catalog=await listCurriculumCatalog(client,{tenantId:f.tenant,subjectId:f.subject,scope});
      assert.deepEqual(catalog.concepts.find((x:any)=>x.id===f.k1)?.competencyIds.sort(),[f.c1,f.c2].sort());
      assert.deepEqual(catalog.objectives.find((x:any)=>x.id===f.o1)?.competencyIds.sort(),[f.c1,f.c2].sort());
      assert.deepEqual(catalog.objectives.find((x:any)=>x.id===f.o1)?.conceptIds.sort(),[f.k1,f.k2].sort());
      const criterion=catalog.curriculumCriteria.find((x:any)=>x.id===f.r1);
      assert.deepEqual(criterion?.competencyIds,[f.c2]);
      assert.deepEqual(criterion?.objectiveIds,[f.o1]);
      assert.deepEqual(criterion?.conceptIds,[f.k2]);
      assert.deepEqual(criterion?.contextConceptIds,[f.k1]);
      assert.equal(catalog.revision,3);
      await assert.rejects(
        client.query(`INSERT INTO objective_concepts(tenant_id,subject_id,offering_scope_key,objective_id,concept_id)
          VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)`,[f.tenant,f.subject,f.o1,`pdm_other_tenant_${suffix}`]),
        (error:any)=>error.code==='23503'
      );
      await client.query('ROLLBACK');
    } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
    finally { client.release(); }
  });
});

test('PDM-T02: el DDL retira la relación singular y la tupla cartesiana', { timeout: 180000 }, async () => {
  await withTestDb(async pool => {
    const result=await pool.query(`SELECT
      to_regclass('achievement_criteria') IS NULL AS old_criteria_absent,
      to_regclass('workshop_item_curriculum') IS NULL AS old_tuple_absent,
      to_regclass('curriculum_criteria') IS NOT NULL AS new_criteria_present,
      to_regclass('competency_concepts') IS NOT NULL AS n_to_m_present,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='concepts' AND column_name='competency_id') AS singular_parent_present`);
    assert.deepEqual(result.rows[0],{
      old_criteria_absent:true,old_tuple_absent:true,new_criteria_present:true,n_to_m_present:true,singular_parent_present:false
    });
  });
});
