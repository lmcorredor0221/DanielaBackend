import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';

test('curriculum scope stores N:M links and rejects cross-offering references', { timeout: 180000 }, async () => {
  await withTestDb(async pool => {
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`curr_t_${suffix}`,otherTenant:`curr_ot_${suffix}`,teacher:`curr_u_${suffix}`,otherTeacher:`curr_ou_${suffix}`,faculty:`curr_f_${suffix}`,
      otherFaculty:`curr_of_${suffix}`,subject:`curr_s_${suffix}`,otherSubject:`curr_os_${suffix}`,period1:`curr_p1_${suffix}`,
      period2:`curr_p2_${suffix}`,otherPeriod:`curr_op_${suffix}`,offer1:`curr_o1_${suffix}`,offer2:`curr_o2_${suffix}`,otherOffer:`curr_oo_${suffix}`,
      competency1:`curr_c1_${suffix}`,competency2:`curr_c2_${suffix}`,otherCompetency:`curr_oc_${suffix}`,concept:`curr_k_${suffix}`,
      otherConcept:`curr_ok_${suffix}`};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES
      ($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,now,f.otherTenant,`${f.otherTenant}.fixture.invalid`]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
      ($1,$2,$3,$1,'docente','local','ACTIVE',$5),($4,$6,$7,$4,'docente','local','ACTIVE',$5)`,
      [f.teacher,f.tenant,`${f.teacher}@fixture.invalid`,f.otherTeacher,now,f.otherTenant,`${f.otherTeacher}@fixture.invalid`]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)`,[f.faculty,f.tenant,f.otherFaculty,f.otherTenant]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES
      ($1,$2,$3,$1,$1,3),($4,$5,$6,$4,$4,3)`,[f.subject,f.tenant,f.faculty,f.otherSubject,f.otherTenant,f.otherFaculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
      ($1,$2,$1,FALSE,$6,$7),($3,$2,$3,FALSE,$6,$7),($4,$5,$4,FALSE,$6,$7)`,[f.period1,f.tenant,f.period2,f.otherPeriod,f.otherTenant,now,now+86400000]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'PREPARING',1,$5,$8,$8),($6,$2,$3,$7,'PREPARING',1,$5,$8,$8),($9,$10,$11,$12,'PREPARING',1,$13,$8,$8)`,
      [f.offer1,f.tenant,f.subject,f.period1,f.teacher,f.offer2,f.period2,now,f.otherOffer,f.otherTenant,f.otherSubject,f.otherPeriod,f.otherTeacher]);
    await pool.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,offering_id,scope_resolution) VALUES
      ($1,$2,$3,'C1',$4,'RESOLVED'),($5,$2,$3,'C2',$6,'RESOLVED'),($7,$8,$9,'CB',$10,'RESOLVED')`,
      [f.competency1,f.tenant,f.subject,f.offer1,f.competency2,f.offer2,f.otherCompetency,f.otherTenant,f.otherSubject,f.otherOffer]);
    await pool.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
      VALUES($1,$2,$3,'K','Concept fixture',$4,'RESOLVED'),($5,$6,$7,'KB','Foreign concept fixture',$8,'RESOLVED')`,[f.concept,f.tenant,f.subject,f.offer1,f.otherConcept,f.otherTenant,f.otherSubject,f.otherOffer]);
    await pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
      VALUES($1,$2,$3,$4,$5)`,[f.tenant,f.subject,`OFFER:${f.offer1}`,f.competency1,f.concept]);
    await assert.rejects(pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
      VALUES($1,$2,$3,$4,$5)`,[f.tenant,f.subject,`OFFER:${f.offer1}`,f.competency2,f.concept]),(error:any)=>error.code==='23503');
    await assert.rejects(pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
      VALUES($1,$2,$3,$4,$5)`,[f.otherTenant,f.otherSubject,`OFFER:${f.otherOffer}`,f.otherCompetency,f.concept]),(error:any)=>error.code==='23503');
    const model=await pool.query(`SELECT to_regclass('achievement_criteria') IS NULL old_criteria_absent,
      to_regclass('workshop_item_curriculum') IS NULL old_cartesian_absent,
      to_regclass('curriculum_criteria') IS NOT NULL new_criteria_present,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='concepts' AND column_name='competency_id') singular_parent_present`);
    assert.deepEqual(model.rows[0],{old_criteria_absent:true,old_cartesian_absent:true,new_criteria_present:true,singular_parent_present:false});
  });
});
