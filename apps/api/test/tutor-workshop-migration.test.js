import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';

// Public local fixture only: never inherit DATABASE_URL, dotenv or a remote host.
const TEST_URL = process.env.TEST_DATABASE_URL;
const migrations = new URL('../../../db/migrations/', import.meta.url);
const require = createRequire(import.meta.url);
const { runMigrations, calculateChecksum } = require('../../../scripts/migrate-db.cjs');
const tables = ['assessment_policy_versions', 'workshop_version_items', 'workshop_item_curriculum',
  'workshop_approvals', 'workshop_generation_operations', 'workshop_item_results', 'workshop_help_deliveries',
  'workshop_item_responses', 'workshop_interventions', 'remediation_plans', 'workshop_assignment_recipients',
  'grade_revisions', 'recovery_credits', 'recovery_budget_reservations'];
const immutable = ['assessment_policy_versions', 'workshop_help_deliveries', 'workshop_item_responses',
  'grade_revisions', 'recovery_credits', 'workshop_approvals'];
const legacyTables = ['subjects', 'workshops', 'workshop_versions', 'workshop_drafts', 'workshop_assignments',
  'learning_sessions', 'evidence_records', 'final_evaluations', 'grades'];
const now = 1794873600000;
const hash = 'a'.repeat(64);
const flatLegacyConfig = {
  title: 'Legacy flat snapshot',
  phases: [{ name: 'Flat legacy phase', question: '2+2', expectedSolution: '4' }]
};

function assertExactLocalTarget() {
  const url = new URL(TEST_URL);
  assert.equal(url.protocol, 'postgres:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.notEqual(url.port, '5432', 'test database must use an ephemeral PostgreSQL port');
  assert.equal(url.pathname, '/plataforma_test_disposable');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
}

function scopedUrl(connectionString, schemaName) {
  assert.match(schemaName, /^test_\d+_[a-f0-9]+$/);
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schemaName},public`);
  return url.toString();
}

const ids = suffix => Object.fromEntries(['tenant', 'teacher', 'student', 'peer', 'faculty', 'period', 'subject',
  'section', 'competency', 'concept', 'objective', 'other_competency', 'other_concept', 'other_objective',
  'workshop', 'draft', 'assignment', 'session', 'other_session', 'evidence', 'other_evidence', 'item', 'other_item',
  'plan'].map(name => [name, `upgrade_${name}_${suffix}`]));

async function seedLegacy(pool, f) {
  await pool.query("INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,'Upgrade fixture','upgrade.invalid',$2,$2)", [f.tenant, now]);
  for (const [id, role] of [[f.teacher, 'docente'], [f.student, 'estudiante'], [f.peer, 'estudiante']]) {
    await pool.query('INSERT INTO users(id,tenant_id,email,name,role,created_at) VALUES($1,$2,$3,$1,$4,$5)', [id, f.tenant, `${id}@fixture.invalid`, role, now]);
  }
  await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)', [f.faculty, f.tenant]);
  await pool.query('INSERT INTO academic_periods(id,tenant_id,name,start_date,end_date) VALUES($1,$2,$1,$3,$4)', [f.period, f.tenant, now, now + 86400000]);
  await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name) VALUES($1,$2,$3,$1,$1)', [f.subject, f.tenant, f.faculty]);
  await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'G1',$4,'[]',$5)", [f.section, f.tenant, f.subject, f.period, f.teacher]);
  for (const [competency, concept, objective] of [[f.competency, f.concept, f.objective], [f.other_competency, f.other_concept, f.other_objective]]) {
    await pool.query('INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,$1)', [competency, f.tenant, f.subject]);
    await pool.query("INSERT INTO concepts(id,tenant_id,subject_id,competency_id,name,description) VALUES($1,$2,$3,$4,$1,'Legacy concept')", [concept, f.tenant, f.subject, competency]);
    await pool.query("INSERT INTO learning_objectives(id,tenant_id,subject_id,competency_id,text) VALUES($1,$2,$3,$4,'Legacy objective')", [objective, f.tenant, f.subject, competency]);
  }
  const config = { title: 'Legacy immutable workshop', phases: [{ name: 'Legacy phase', items: [{ question: '2+2', expectedSolution: '4' }] }], maxHints: 3, effortTolerancePercent: 50 };
  await pool.query("INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,'Legacy','PUBLISHED',1,$4)", [f.workshop, f.tenant, f.subject, config]);
  for (const version of [1, 2]) {
    await pool.query("INSERT INTO workshop_versions(id,tenant_id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash) VALUES($1,$2,$3,$4,$5,$6,'Legacy',$7,'Tutor legacy','Evaluator legacy',$8)", [`${f.workshop}_v${version}`, f.tenant, f.workshop, version, now, f.teacher, { ...config, version }, hash]);
  }
  await pool.query("INSERT INTO workshop_versions(id,tenant_id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash) VALUES($1,$2,$3,3,$4,$5,'Legacy flat snapshot',$6,'Tutor legacy','Evaluator legacy',$7)", [`${f.workshop}_v3`, f.tenant, f.workshop, now, f.teacher, flatLegacyConfig, hash]);
  await pool.query('INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,config,version,created_at,updated_at) VALUES($1,$2,$3,$4,$5,7,$6,$6)', [f.draft, f.tenant, f.teacher, f.subject, { ...config, title: 'Unsanctioned draft' }, now]);
  await pool.query("INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,due_date,status) VALUES($1,$2,$3,$4,1,100,true,'Híbrida',$5,'PUBLISHED')", [f.assignment, f.tenant, f.workshop, f.section, now]);
  for (const [session, evidence, status] of [[f.session, f.evidence, 'COMPLETED'], [f.other_session, f.other_evidence, 'ACTIVE']]) {
    await pool.query("INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log,version) VALUES($1,$2,$3,$4,1,1,2,1,2,1,$5,$6,$6,$7,9)", [session, f.tenant, f.student, f.assignment, status, now, JSON.stringify([{ role: 'student', content: 'Legacy answer 4' }])]);
    await pool.query("INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,help_received,tutor_intervention,outcome_after_intervention,created_at) VALUES($1,$2,$3,$4,$5,$6,'Legacy phase','4','one hint','Legacy hint','Correct',$7)", [evidence, f.tenant, session, f.student, f.assignment, f.competency, now]);
  }
  await pool.query("INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,status,ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,confirmed_level,final_score,teacher_note,reviewed_by_id,reviewed_at,created_at,decision,policy_version) VALUES($1,$2,$3,$4,$5,'APPROVED',2,90,3.9,'Legacy rationale',3,4.2,'Legacy approved grade',$6,$7,$7,'APPROVED','1.0.0')", [`${f.session}_evaluation`, f.tenant, f.assignment, f.student, f.session, f.teacher, now]);
  await pool.query('INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at) VALUES($1,$2,$3,$4,$5,4.2,true,$6)', [`${f.session}_grade`, f.tenant, f.assignment, f.student, f.section, now]);
}

async function snapshotLegacy(pool) {
  const snapshot = {};
  for (const table of legacyTables) {
    const additions = table === 'subjects' ? ['grade_level','default_section_capacity','retired_at'] : table === 'learning_sessions' ? ['scoring_policy', 'policy_snapshot', 'component_assessment_revision'] : table === 'workshop_drafts' ? ['content_hash', 'creation_mode', 'title', 'status', 'publication', 'context_snapshot', 'published_result', 'source_workshop_id', 'base_published_version','deleted_at','deleted_by_id','offering_id','scope_resolution','offering_scope_key'] : table === 'final_evaluations' ? ['review_revision','reviewed_session_revision'] : table === 'grades' ? ['grade_revision_id','grade_revision','base_score','base_revision_id'] : table === 'class_sections' ? ['capacity_override'] : table === 'workshops' ? ['offering_id', 'scope_resolution', 'offering_scope_key'] : [];
    snapshot[table] = (await pool.query(`SELECT to_jsonb(t)-$1::text[] AS data FROM ${table} t ORDER BY id`, [additions])).rows.map(row => row.data);
  }
  return snapshot;
}

async function seedLifecycle(pool, f) {
  await pool.query('INSERT INTO assessment_policy_versions VALUES($1,$2,1,$3,$4,$5)', [f.tenant, `${f.tenant}_policy`, { kind: 'fixture' }, f.teacher, now]);
  for (const [version, item] of [[1, f.item], [2, f.other_item]]) {
    await pool.query('INSERT INTO workshop_version_items VALUES($1,$2,$3,$4,$5,0,0,5,$6)', [f.tenant, f.workshop, version, item, f.subject, {}]);
  }
  await pool.query('INSERT INTO workshop_item_curriculum VALUES($1,$2,1,$3,$4,$5,$6,$7)', [f.tenant, f.workshop, f.item, f.subject, f.competency, f.objective, f.concept]);
  await pool.query('INSERT INTO workshop_approvals VALUES($1,$2,7,$3,$4,$5)', [f.tenant, f.draft, hash, f.teacher, now]);
  await pool.query("INSERT INTO workshop_generation_operations VALUES($1,$2,$3,7,'generation',$4,'AI','SUCCEEDED','{}','{}',$5,$5)", [f.tenant, `${f.tenant}_generation`, f.draft, hash, now]);
  await pool.query("INSERT INTO workshop_item_results VALUES($1,$2,$3,1,$4,'AWAITING_INITIAL_RESPONSE',0,0,1,5,NULL,$5,'{}',$6)", [f.tenant, f.session, f.workshop, f.item, f.evidence, now]);
  await pool.query("INSERT INTO workshop_help_deliveries VALUES($1,$2,$3,$4,1,1,'HINT',$5,'hint','Fixture hint',$6)", [f.tenant, `${f.tenant}_hint`, f.session, f.item, f.teacher, now]);
  await pool.query("INSERT INTO workshop_item_responses VALUES($1,$2,$3,$4,0,'response','4','{}',$5)", [f.tenant, `${f.tenant}_response`, f.session, f.item, now]);
  await pool.query("INSERT INTO workshop_interventions VALUES($1,$2,$3,$4,1,'OPEN','Fixture reason',NULL,NULL,$5,NULL)", [f.tenant, `${f.tenant}_intervention`, f.session, f.item, now]);
  await pool.query("INSERT INTO remediation_plans VALUES($1,$2,$3,$4,$5,1,'ACTIVE','[]','{}',$6)", [f.tenant, f.plan, f.student, f.subject, f.session, now]);
  await pool.query("INSERT INTO workshop_assignment_recipients VALUES($1,$2,$3,$4,'{}')", [f.tenant, f.assignment, f.student, f.plan]);
  await pool.query("INSERT INTO grade_revisions VALUES($1,$2,$3,1,4.2,4.2,'{}','Fixture review',$4,$5)", [f.tenant, `${f.tenant}_revision`, f.session, f.teacher, now]);
  await pool.query('INSERT INTO recovery_credits VALUES($1,$2,$3,$4,$5,1,1,1,1,NULL,$6)', [f.tenant, `${f.tenant}_credit`, f.session, f.item, f.other_session, now]);
  await pool.query("INSERT INTO recovery_budget_reservations VALUES($1,$2,$3,'PERIOD',$3,1,1,1)", [f.tenant, f.student, f.period]);
}

async function asTenant(pool, tenant, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_rw');
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.current_tenant_id',$1,true)", [tenant]);
    assert.equal((await client.query('SELECT current_user AS role')).rows[0].role, 'app_rw');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

test('TT12-L3 runner upgrade 0015→0022 preserves legacy data and enforces tenant/append-only boundaries', { timeout: 120000 }, async t => {
  assertExactLocalTarget();
  const inspector = new pg.Client({ connectionString: TEST_URL, connectionTimeoutMillis: 3000 });
  let schema;
  const roleQuery = "SELECT oid,rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolcanlogin FROM pg_roles WHERE rolname='app_rw'";
  try {
    await inspector.connect();
    assert.equal((await inspector.query('SELECT current_database() AS db')).rows[0].db, 'plataforma_test_disposable');
    const roles = (await inspector.query(roleQuery)).rows;
    assert.equal(roles.length, 1, 'Existing app_rw required: this test never provisions cluster roles');
    assert.equal(roles[0].rolsuper, false);
    assert.equal(roles[0].rolbypassrls, false);
    await withTestDb(async (pool, context) => {
      schema = context.schemaName;
      assert.match(schema, /^test_\d+_[a-f0-9]+$/);
      assert.equal((await pool.query('SELECT current_schema() AS schema')).rows[0].schema, schema);
      const legacy = (await readdir(migrations)).filter(name => /^\d{4}_.+\.sql$/.test(name) && Number(name.slice(0, 4)) <= 15).sort();
      assert.equal(legacy.filter(name => name.startsWith('0013_')).length, 2);
      await pool.query(`CREATE TABLE schema_migrations (
        version VARCHAR(64) PRIMARY KEY,
        checksum VARCHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      for (const name of legacy) {
        const sql = await readFile(new URL(name, migrations), 'utf8');
        await pool.query(sql);
        await pool.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)', [name.replace(/\.sql$/, ''), calculateChecksum(sql)]);
      }
      const a = ids('a'), b = ids('b');
      await seedLegacy(pool, a);
      await seedLegacy(pool, b);
      await pool.query('UPDATE final_evaluations SET final_score=4.8');
      await pool.query('UPDATE grades SET score=4.8');
      const before = await snapshotLegacy(pool);
      const allMigrations = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
      const upgrade = await runMigrations(scopedUrl(TEST_URL, schema));
      assert.equal(upgrade.totalFiles, allMigrations.length);
      assert.equal(upgrade.appliedCount, allMigrations.length - legacy.length, 'runner applies every migration after 0015 exactly once');
      const replay = await runMigrations(scopedUrl(TEST_URL, schema));
      assert.equal(replay.appliedCount, 0, 'upgrade replay applies no migrations twice');
      const ledgerCount = Number((await pool.query('SELECT count(*) FROM schema_migrations')).rows[0].count);
      assert.equal(ledgerCount, allMigrations.length, 'upgrade ledger contains each migration exactly once');
      const sql16 = await readFile(new URL('0016_tutor_workshop_lifecycle.sql', migrations), 'utf8');
      const sql17 = await readFile(new URL('0017_grade_revisions_precision.sql', migrations), 'utf8');
      t.diagnostic(`Runner upgraded 0015→current: ${upgrade.appliedCount} migrations; replay=0; 0016/0017 SHA256=${createHash('sha256').update(sql16).digest('hex')}/${createHash('sha256').update(sql17).digest('hex')}`);

      await t.test('legacy configs, pinned versions, sessions, approved evaluations, grades and drafts remain identical', async () => {
        assert.deepEqual(await snapshotLegacy(pool), before);
        const flatVersion = (await pool.query('SELECT config FROM workshop_versions WHERE version_number=3 ORDER BY tenant_id')).rows;
        assert.equal(flatVersion.length, 2);
        assert.deepEqual(flatVersion.map(row => row.config), [flatLegacyConfig, flatLegacyConfig], 'flat legacy version JSON remains semantically unchanged');
        const sessions = (await pool.query('SELECT scoring_policy,policy_snapshot FROM learning_sessions')).rows;
        assert.ok(sessions.length > 0);
        assert.ok(sessions.every(row => row.scoring_policy === 'RUBRIC_LEGACY' && row.policy_snapshot === null));
        const drafts = (await pool.query('SELECT content_hash,creation_mode FROM workshop_drafts')).rows;
        assert.ok(drafts.every(row => row.content_hash === null && row.creation_mode === null));
        const draftDefaults = (await pool.query('SELECT title,status,publication,context_snapshot,published_result,source_workshop_id,base_published_version FROM workshop_drafts')).rows;
        assert.ok(draftDefaults.every(row => row.title === 'Unsanctioned draft' && row.status === 'DRAFT' && JSON.stringify(row.publication) === '{}' && row.context_snapshot === null && row.published_result === null && row.source_workshop_id === null && row.base_published_version === null), '0018 must derive the draft title from its legacy config and leave publication/history fields unapproved');
        assert.ok((await pool.query('SELECT grade_level FROM subjects')).rows.every(row => row.grade_level === null));
        for (const table of tables) assert.equal(Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count), 0, `${table}: no retroactive data or approval`);
      });

      await t.test('all fourteen new tables enable and FORCE RLS', async () => {
        const relations = (await pool.query('SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])', [schema, tables])).rows;
        assert.equal(relations.length, 14);
        assert.ok(relations.every(row => row.relrowsecurity && row.relforcerowsecurity));
      });

      await seedLifecycle(pool, a);
      await seedLifecycle(pool, b);
      await t.test('app_rw sees own rows and cannot read foreign or contextless lifecycle rows', async () => {
        for (const [own, foreign] of [[a, b], [b, a]]) {
          await asTenant(pool, own.tenant, async client => {
            for (const table of tables) {
              const rows = (await client.query(`SELECT tenant_id FROM ${table}`)).rows;
              assert.ok(rows.length > 0, `${table}: own fixture must exist`);
              assert.ok(rows.every(row => row.tenant_id === own.tenant), `${table}: foreign row leaked`);
              assert.equal((await client.query(`SELECT tenant_id FROM ${table} WHERE tenant_id=$1`, [foreign.tenant])).rowCount, 0);
            }
          });
        }
        await asTenant(pool, '', async client => {
          for (const table of tables) assert.equal((await client.query(`SELECT tenant_id FROM ${table}`)).rowCount, 0, table);
        });
      });

      await t.test('append-only tables deny UPDATE and DELETE; foreign INSERT is blocked', async () => {
        for (const table of immutable) {
          await assert.rejects(asTenant(pool, a.tenant, client => client.query(`UPDATE ${table} SET tenant_id=tenant_id`)), { code: '42501' }, `${table} UPDATE`);
          await assert.rejects(asTenant(pool, a.tenant, client => client.query(`DELETE FROM ${table}`)), { code: '42501' }, `${table} DELETE`);
        }
        await assert.rejects(asTenant(pool, a.tenant, client => client.query("INSERT INTO assessment_policy_versions VALUES($1,'forged',2,'{}',$2,$3)", [b.tenant, b.teacher, now])), { code: '42501' });
      });

      await t.test('composite foreign keys reject wrong tenant, curriculum, evidence session and plan student', async () => {
        const cases = [
          ["INSERT INTO assessment_policy_versions VALUES($1,'bad_author',2,'{}',$2,$3)", [a.tenant, b.teacher, now]],
          ["INSERT INTO workshop_version_items VALUES($1,$2,1,'bad_item',$3,0,1,5,'{}')", [a.tenant, b.workshop, a.subject]],
          ["INSERT INTO workshop_version_items VALUES($1,$2,1,'bad_subject',$3,0,1,5,'{}')", [a.tenant, a.workshop, b.subject]],
          ['INSERT INTO workshop_item_curriculum VALUES($1,$2,1,$3,$4,$5,$6,$7)', [a.tenant, a.workshop, a.item, a.subject, a.competency, a.other_objective, a.other_concept]],
          ["INSERT INTO workshop_approvals VALUES($1,$2,8,$3,$4,$5)", [a.tenant, b.draft, hash, a.teacher, now]],
          ["INSERT INTO workshop_generation_operations VALUES($1,'bad_generation',$2,1,'bad',$3,'AI','PENDING','{}',NULL,$4,$4)", [a.tenant, b.draft, hash, now]],
          ['UPDATE workshop_item_results SET evidence_id=$1 WHERE tenant_id=$2 AND session_id=$3', [a.other_evidence, a.tenant, a.session]],
          ["INSERT INTO workshop_help_deliveries VALUES($1,'bad_help',$2,$3,2,2,'HINT',$4,'bad','Fixture',$5)", [a.tenant, b.session, b.item, a.teacher, now]],
          ["INSERT INTO workshop_item_responses VALUES($1,'bad_response',$2,$3,1,'bad','4','{}',$4)", [a.tenant, b.session, b.item, now]],
          ["INSERT INTO workshop_interventions VALUES($1,'bad_intervention',$2,$3,2,'OPEN','Fixture',NULL,$4,$5,NULL)", [a.tenant, a.session, a.item, b.teacher, now]],
          ["INSERT INTO remediation_plans VALUES($1,'bad_plan',$2,$3,$4,2,'ACTIVE','[]','{}',$5)", [a.tenant, a.peer, a.subject, a.session, now]],
          ["INSERT INTO workshop_assignment_recipients VALUES($1,$2,$3,$4,'{}')", [a.tenant, a.assignment, a.peer, b.plan]],
          ['UPDATE workshop_assignment_recipients SET student_id=$1 WHERE tenant_id=$2 AND remediation_plan_id=$3', [a.peer, a.tenant, a.plan]],
          ["INSERT INTO grade_revisions VALUES($1,'bad_revision',$2,2,4,4,'{}','Fixture',$3,$4)", [a.tenant, a.session, b.teacher, now]],
          ["INSERT INTO recovery_credits VALUES($1,'bad_credit',$2,$3,$4,1,2,1,1,NULL,$5)", [a.tenant, a.session, a.item, b.other_session, now]],
          ["INSERT INTO recovery_budget_reservations VALUES($1,$2,$3,'PERIOD',$3,1,1,1)", [a.tenant, a.student, b.period]]
        ];
        for (const [statement, params] of cases) await assert.rejects(pool.query(statement, params), { code: '23503' }, statement);
      });

      await t.test('an item from another published version cannot attach to the pinned session', async () => {
        await assert.rejects(pool.query("INSERT INTO workshop_item_results VALUES($1,$2,$3,2,$4,'AWAITING_INITIAL_RESPONSE',0,0,1,5,NULL,NULL,'{}',$5)", [a.tenant, a.session, a.workshop, a.other_item, now]), { code: '23514' });
      });
      await t.test('TT06 runner-applied 0017 preserves existing 4.8 and protects immutable review history',async()=>{
        const preserved=(await pool.query('SELECT score,base_score,grade_revision FROM grades')).rows;assert.equal(preserved.length,2);assert.ok(preserved.every(x=>Number(x.score)===4.8&&Number(x.base_score)===4.8&&x.grade_revision===0));
        await pool.query('UPDATE grades SET score=3.3333 WHERE tenant_id=$1',[a.tenant]);assert.equal((await pool.query('SELECT score FROM grades WHERE tenant_id=$1',[a.tenant])).rows[0].score,'3.3333');
        const rel=(await pool.query('SELECT c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2',[schema,'evaluation_review_events'])).rows[0];assert.deepEqual(rel,{relrowsecurity:true,relforcerowsecurity:true});
        for(const own of [a,b])await pool.query("INSERT INTO evaluation_review_events VALUES($1,$2,$3,1,'MODIFY',$4,'Historical review fixture','{}','{}',$5)",[own.tenant,`${own.session}_review`,`${own.session}_evaluation`,own.teacher,now]);
        await asTenant(pool,a.tenant,async client=>{const rows=(await client.query('SELECT tenant_id FROM evaluation_review_events')).rows;assert.deepEqual(rows,[{tenant_id:a.tenant}]);});
        for(const table of ['evaluation_runs','evaluation_review_events']) {
          await assert.rejects(asTenant(pool,a.tenant,client=>client.query(`UPDATE ${table} SET tenant_id=tenant_id`)),{code:'42501'},`${table} UPDATE`);
          await assert.rejects(asTenant(pool,a.tenant,client=>client.query(`DELETE FROM ${table}`)),{code:'42501'},`${table} DELETE`);
        }
        t.diagnostic('Runner-applied 0017 preserves legacy 4.8 and supports exact 3.3333 precision; immutable review history remains protected.');
      });
      assert.deepEqual((await inspector.query(roleQuery)).rows, roles, 'Cluster role attributes must remain unchanged');
    }, { testUrl: TEST_URL, migrate: false });
  } finally {
    try {
      if (schema) {
        const exists = (await inspector.query('SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS leftover', [schema])).rows[0].leftover;
        assert.equal(exists, false, 'Ephemeral upgrade schema must be removed');
        t.diagnostic(`Cleanup verified by read: ${schema} absent; no working database touched.`);
      }
    } finally { await inspector.end(); }
  }
});
