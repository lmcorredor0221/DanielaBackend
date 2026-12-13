import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';

test('fresh database has one typed N:M curriculum schema with tenant RLS and immutable workshop snapshots', { timeout: 180000 }, async () => {
  await withTestDb(async pool => {
    const expected=[
      'curriculum_revisions','pedagogical_policy_versions','competency_concepts','objective_competencies','objective_concepts',
      'criterion_competencies','criterion_objectives','criterion_concepts','workshop_item_competencies','workshop_item_objectives',
      'workshop_item_concepts','workshop_item_curriculum_criteria'
    ];
    const relations=(await pool.query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1::text[])`,[expected])).rows;
    assert.equal(relations.length,expected.length);
    assert.ok(relations.every(row=>row.relrowsecurity&&row.relforcerowsecurity));
    const columns=await pool.query(`SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema()
      AND table_name=ANY($1::text[])`,[['concepts','learning_objectives','curriculum_criteria']]);
    assert.ok(columns.rows.every(row=>row.column_name!=='competency_id'));
    assert.equal((await pool.query(`SELECT to_regclass('achievement_criteria') IS NULL old_criteria,
      to_regclass('workshop_item_curriculum') IS NULL old_cartesian`)).rows[0].old_criteria,true);
    assert.equal((await pool.query(`SELECT to_regclass('workshop_item_curriculum') IS NULL old_cartesian`)).rows[0].old_cartesian,true);
    const snapshots=(await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema()
      AND table_name='workshop_versions' AND column_name=ANY($1::text[])`,[['curriculum_revision','curriculum_snapshot','pedagogical_policy_snapshot']])).rows;
    assert.equal(snapshots.length,3);

    const suffix=crypto.randomBytes(5).toString('hex'),tenant=`tw_nm_${suffix}`,teacher=`tw_user_${suffix}`,faculty=`tw_fac_${suffix}`,subject=`tw_sub_${suffix}`;
    const now=Date.now();
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)`,[tenant,`${tenant}.fixture.invalid`,now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'docente','local','ACTIVE',$4)`,[teacher,tenant,`${teacher}@fixture.invalid`,now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)`,[faculty,tenant]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)`,[subject,tenant,faculty]);
    const comps=[`tw_c1_${suffix}`,`tw_c2_${suffix}`],concept=`tw_k_${suffix}`;
    await pool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$3,$4,'C1'),($2,$3,$4,'C2')`,[...comps,tenant,subject]);
    await pool.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,'K','Concept fixture')`,[concept,tenant,subject]);
    for(const competency of comps) await pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
      VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)`,[tenant,subject,competency,concept]);
    const rows=(await pool.query(`SELECT competency_id FROM competency_concepts WHERE tenant_id=$1 AND concept_id=$2 ORDER BY competency_id`,[tenant,concept])).rows;
    assert.deepEqual(rows.map(row=>row.competency_id),comps.sort());
  });
});
