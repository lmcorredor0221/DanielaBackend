import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { applyBackfillPlan, createBackfillPlan } from '../../../scripts/backfill-academic-offerings.mjs';

const TEST_URL = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function snapshot(pool) {
  const tables = ['subjects','workshops','workshop_versions','workshop_assignments','learning_sessions','evidence_records','final_evaluations','grades'];
  const result = {};
  for (const table of tables) {
    result[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY id`)).rows.map(row => row.row);
  }
  return result;
}

test('HA02-T02: backfill estructural conserva currículo, prompts, sesiones, evidencias y notas históricas', { timeout: 180000 }, async t => {
  assert.equal(process.env.TEST_DATABASE_URL,TEST_URL);
  assert.equal(process.env.DATABASE_URL,TEST_URL);
  await withTestDb(async (pool,context) => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const now = Date.now();
    const ids = Object.fromEntries(['tenant','admin','teacher','student','faculty','period','subject','section','competency','workshop','version','assignment','session','evidence','evaluation','grade'].map(key => [key,`ha02_${key}_${suffix}`]));
    await pool.query("INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,'HA02 fixture','ha02.invalid',$2,$2)",[ids.tenant,now]);
    await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,'admin','local','ACTIVE',$4),($5,$2,$6,$5,'docente','local','ACTIVE',$4),($7,$2,$8,$7,'estudiante','local','ACTIVE',$4)",[ids.admin,ids.tenant,`${ids.admin}@fixture.invalid`,now,ids.teacher,`${ids.teacher}@fixture.invalid`,ids.student,`${ids.student}@fixture.invalid`]);
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)',[ids.faculty,ids.tenant]);
    await pool.query('INSERT INTO academic_periods(id,tenant_id,name,start_date,end_date) VALUES($1,$2,$1,$3,$4)',[ids.period,ids.tenant,now,now+86400000]);
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$1,$1,3)',[ids.subject,ids.tenant,ids.faculty]);
    await pool.query('INSERT INTO academic_tenant_settings(tenant_id,updated_at) VALUES($1,$2)',[ids.tenant,now]);
    await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count) VALUES($1,$2,$3,'G1',$4,'[]',$5,30,1)",[ids.section,ids.tenant,ids.subject,ids.period,ids.teacher]);
    await pool.query("INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)",[`ha02_enrollment_${suffix}`,ids.tenant,ids.student,ids.subject,ids.section,now]);
    await pool.query('INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,$1)',[ids.competency,ids.tenant,ids.subject]);
    const config = { title:'Historial congelado', phases:[{name:'Fase',items:[{question:'x+1=2',expectedSolution:'x=1'}]}] };
    const contentHash = 'b'.repeat(64);
    await pool.query("INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,'Taller inmutable','PUBLISHED',1,$4)",[ids.workshop,ids.tenant,ids.subject,config]);
    await pool.query("INSERT INTO workshop_versions(id,tenant_id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash) VALUES($1,$2,$3,1,$4,$5,'publicada',$6,'Tutor prompt histórico','Evaluator prompt histórico',$7)",[ids.version,ids.tenant,ids.workshop,now,ids.teacher,config,contentHash]);
    await pool.query("INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,due_date,status) VALUES($1,$2,$3,$4,1,100,true,'Híbrida',$5,'PUBLISHED')",[ids.assignment,ids.tenant,ids.workshop,ids.section,now+86400000]);
    await pool.query("INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log,version) VALUES($1,$2,$3,$4,1,1,2,1,2,1,'COMPLETED',$5,$5,'[{\"role\":\"student\",\"content\":\"respuesta histórica\"}]',9)",[ids.session,ids.tenant,ids.student,ids.assignment,now]);
    await pool.query("INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,help_received,tutor_intervention,outcome_after_intervention,created_at) VALUES($1,$2,$3,$4,$5,$6,'Fase histórica','x=1','pista 1','pregunta socrática','Correcto',$7)",[ids.evidence,ids.tenant,ids.session,ids.student,ids.assignment,ids.competency,now]);
    await pool.query("INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,status,ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,confirmed_level,final_score,teacher_note,reviewed_by_id,reviewed_at,created_at,decision,policy_version) VALUES($1,$2,$3,$4,$5,'APPROVED',2,90,3.9,'Rationale histórica',3,4.2,'Calificación confirmada',$6,$7,$7,'APPROVED','1.0.0')",[ids.evaluation,ids.tenant,ids.assignment,ids.student,ids.session,ids.teacher,now]);
    await pool.query('INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at) VALUES($1,$2,$3,$4,$5,4.2,true,$6)',[ids.grade,ids.tenant,ids.assignment,ids.student,ids.section,now]);

    const before = await snapshot(pool);
    const beforeHash = digest(before);
    const licenseBefore = Number((await pool.query(`SELECT count(*) FROM "${context.platformSchemaName}".tenant_license_periods WHERE tenant_id=$1`,[ids.tenant])).rows[0].count);
    const activationsBefore = Number((await pool.query(`SELECT count(*) FROM "${context.platformSchemaName}".license_activations WHERE tenant_id=$1`,[ids.tenant])).rows[0].count);
    const plan = await createBackfillPlan(pool,{tenantId:ids.tenant,actorId:ids.admin});
    assert.equal(plan.counts.sections,1);
    const result = await applyBackfillPlan(pool,plan,{allowedTenantId:ids.tenant,confirmHash:plan.planHash,expectedRevision:0,batchSize:1});
    assert.equal(result.complete,true);
    assert.equal(digest(await snapshot(pool)),beforeHash,'prompts, versión, respuestas, evidencia, evaluación y calificación permanecen bit a bit iguales al JSON canónico');
    assert.equal(Number((await pool.query('SELECT count(*) FROM subject_offerings WHERE tenant_id=$1',[ids.tenant])).rows[0].count),1,'se crea sólo la envoltura estructural esperada');
    assert.equal(Number((await pool.query('SELECT count(*) FROM workshops WHERE tenant_id=$1',[ids.tenant])).rows[0].count),before.workshops.length,'no clona talleres');
    assert.equal(Number((await pool.query('SELECT count(*) FROM learning_sessions WHERE tenant_id=$1',[ids.tenant])).rows[0].count),before.learning_sessions.length,'no crea sesiones');
    assert.equal(Number((await pool.query('SELECT count(*) FROM "'+context.platformSchemaName+'".tenant_license_periods WHERE tenant_id=$1',[ids.tenant])).rows[0].count),licenseBefore,'no crea contratos de licencia');
    assert.equal(Number((await pool.query('SELECT count(*) FROM "'+context.platformSchemaName+'".license_activations WHERE tenant_id=$1',[ids.tenant])).rows[0].count),activationsBefore,'no crea activaciones de licencia');
    const version = (await pool.query('SELECT content_hash,tutor_prompt_spec,evaluator_prompt_spec FROM workshop_versions WHERE id=$1',[ids.version])).rows[0];
    assert.deepEqual(version,{content_hash:contentHash,tutor_prompt_spec:'Tutor prompt histórico',evaluator_prompt_spec:'Evaluator prompt histórico'});
    t.diagnostic(`Hash histórico SHA-256 ${beforeHash}; prompts, evaluaciones, notas y sesiones sin delta; 0 contratos/activaciones añadidos.`);
  },{testUrl:TEST_URL});
});
