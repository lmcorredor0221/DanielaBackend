import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { createRequire } from 'node:module';
import { ApplyRecoveryUseCase } from '../src/application/evaluation/apply-recovery.ts';

const require = createRequire(import.meta.url);
const { createBackup } = require('../../../ops/backup.cjs');
const { restoreBackup } = require('../../../ops/restore.cjs');
const TEST_URL = process.env.TEST_DATABASE_URL;
const now = 1794873600000;
const contentHash = 'a'.repeat(64);

function assertExactLocalTarget(url = TEST_URL) {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'postgres:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.notEqual(parsed.port, '5432', 'test database must use an ephemeral PostgreSQL port');
  assert.equal(parsed.pathname, '/plataforma_test_disposable');
  assert.equal(parsed.search, '');
  assert.equal(parsed.hash, '');
}

function makeIds(suffix) {
  return Object.fromEntries([
    'tenant', 'teacher', 'student', 'peer', 'faculty', 'period', 'subject', 'section',
    'competency', 'concept', 'objective', 'otherCompetency', 'otherConcept', 'otherObjective',
    'workshop', 'draft', 'assignment', 'session', 'otherSession', 'evidence', 'otherEvidence',
    'item', 'otherItem', 'plan'
  ].map(name => [name, `restore_${name}_${suffix}`]));
}

async function seedLifecycle(pool, f) {
  await pool.query("INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,'Restore fixture','restore.invalid',$2,$2)", [f.tenant, now]);
  for (const [id, role] of [[f.teacher, 'docente'], [f.student, 'estudiante'], [f.peer, 'estudiante']]) {
    await pool.query('INSERT INTO users(id,tenant_id,email,name,role,created_at) VALUES($1,$2,$3,$1,$4,$5)', [id, f.tenant, `${id}@fixture.invalid`, role, now]);
  }
  await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1)', [f.faculty, f.tenant]);
  await pool.query('INSERT INTO academic_periods(id,tenant_id,name,start_date,end_date) VALUES($1,$2,$1,$3,$4)', [f.period, f.tenant, now, now + 86400000]);
  await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name) VALUES($1,$2,$3,$1,$1)', [f.subject, f.tenant, f.faculty]);
  await pool.query(`INSERT INTO subject_tutor_reinforcement_policies
    (tenant_id,subject_id,revision,config,updated_by,updated_at,offering_id,scope_resolution)
    VALUES($1,$2,1,'{}',$3,$4,NULL,'LEGACY_TEMPLATE')`, [f.tenant, f.subject, f.teacher, now]);
  await pool.query("INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'G1',$4,'[]',$5)", [f.section, f.tenant, f.subject, f.period, f.teacher]);
  for (const [competency, concept, objective] of [[f.competency, f.concept, f.objective], [f.otherCompetency, f.otherConcept, f.otherObjective]]) {
    await pool.query('INSERT INTO competencies(id,tenant_id,subject_id,name) VALUES($1,$2,$3,$1)', [competency, f.tenant, f.subject]);
    await pool.query("INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,$1,'Lifecycle concept')", [concept, f.tenant, f.subject]);
    await pool.query("INSERT INTO learning_objectives(id,tenant_id,subject_id,text) VALUES($1,$2,$3,'Lifecycle objective')", [objective, f.tenant, f.subject]);
    await pool.query("INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)", [f.tenant, f.subject, competency, concept]);
    await pool.query("INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4)", [f.tenant, f.subject, objective, competency]);
  }
  const config = { title: 'Recovery workshop', phases: [{ name: 'Practice', items: [{ question: '2 + 2', expectedSolution: '4' }] }] };
  await pool.query("INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config) VALUES($1,$2,$3,'Recovery','PUBLISHED',1,$4)", [f.workshop, f.tenant, f.subject, config]);
  for (const version of [1, 2]) {
    await pool.query("INSERT INTO workshop_versions(id,tenant_id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash) VALUES($1,$2,$3,$4,$5,$6,'Restore fixture',$7,'Tutor fixture','Evaluator fixture',$8)", [`${f.workshop}_v${version}`, f.tenant, f.workshop, version, now, f.teacher, { ...config, version }, contentHash]);
  }
  await pool.query('INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,config,version,created_at,updated_at) VALUES($1,$2,$3,$4,$5,7,$6,$6)', [f.draft, f.tenant, f.teacher, f.subject, config, now]);
  await pool.query("INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,due_date,status) VALUES($1,$2,$3,$4,1,100,true,'Híbrida',$5,'PUBLISHED')", [f.assignment, f.tenant, f.workshop, f.section, now]);
  for (const [session, evidence, status] of [[f.session, f.evidence, 'COMPLETED'], [f.otherSession, f.otherEvidence, 'ACTIVE']]) {
    await pool.query("INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log,version) VALUES($1,$2,$3,$4,1,1,2,1,2,1,$5,$6,$6,$7,9)", [session, f.tenant, f.student, f.assignment, status, now, JSON.stringify([{ role: 'student', content: 'Answer: 4' }])]);
    await pool.query("INSERT INTO evidence_records(id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,help_received,tutor_intervention,outcome_after_intervention,created_at) VALUES($1,$2,$3,$4,$5,$6,'Practice','4','one hint','Guide question','Correct',$7)", [evidence, f.tenant, session, f.student, f.assignment, f.competency, now]);
  }
  await pool.query("INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,status,ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,confirmed_level,final_score,teacher_note,reviewed_by_id,reviewed_at,created_at,decision,policy_version) VALUES($1,$2,$3,$4,$5,'APPROVED',2,90,3.9,'Reviewed fixture',3,4.2,'Teacher accepted',$6,$7,$7,'APPROVED','1.0.0')", [`${f.session}_evaluation`, f.tenant, f.assignment, f.student, f.session, f.teacher, now]);
  await pool.query("INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,status,ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,confirmed_level,final_score,teacher_note,reviewed_by_id,reviewed_at,created_at,decision,policy_version) VALUES($1,$2,$3,$4,$5,'PUBLISHED',2,90,4.2,'Published fixture',2,4.2,NULL,$6,$7,$7,'APPROVED','1.0.0')", [`${f.otherSession}_evaluation`, f.tenant, f.assignment, f.student, f.otherSession, f.teacher, now]);
  await pool.query('INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at) VALUES($1,$2,$3,$4,$5,0,true,$6)', [`${f.session}_grade_zero`, f.tenant, f.assignment, f.student, f.section, now]);
  await pool.query('INSERT INTO grades(id,tenant_id,assignment_id,student_id,section_id,score,is_published,published_at) VALUES($1,$2,$3,$4,$5,4.2,true,$6)', [`${f.otherSession}_grade`, f.tenant, f.assignment, f.peer, f.section, now]);
  await pool.query('INSERT INTO assessment_policy_versions VALUES($1,$2,1,$3,$4,$5)', [f.tenant, `${f.tenant}_policy`, { kind: 'fixture' }, f.teacher, now]);
  for (const [version, item] of [[1, f.item], [2, f.otherItem]]) {
    await pool.query(`INSERT INTO workshop_version_items(tenant_id,workshop_id,version_number,item_id,subject_id,offering_scope_key,phase_index,item_index,max_points,config)
      VALUES($1,$2,$3,$4,$5,'NULL:LEGACY_TEMPLATE',0,0,5,$6)`, [f.tenant, f.workshop, version, item, f.subject, {}]);
  }
  await pool.query(`INSERT INTO workshop_item_competencies VALUES($1,$2,1,$3,$4,'NULL:LEGACY_TEMPLATE',$5)`, [f.tenant, f.workshop, f.item, f.subject, f.competency]);
  await pool.query(`INSERT INTO workshop_item_objectives VALUES($1,$2,1,$3,$4,'NULL:LEGACY_TEMPLATE',$5)`, [f.tenant, f.workshop, f.item, f.subject, f.objective]);
  await pool.query(`INSERT INTO workshop_item_concepts VALUES($1,$2,1,$3,$4,'NULL:LEGACY_TEMPLATE',$5)`, [f.tenant, f.workshop, f.item, f.subject, f.concept]);
  await pool.query('INSERT INTO workshop_approvals VALUES($1,$2,7,$3,$4,$5)', [f.tenant, f.draft, contentHash, f.teacher, now]);
  await pool.query("INSERT INTO workshop_generation_operations VALUES($1,$2,$3,7,'generation',$4,'AI','SUCCEEDED','{}','{}',$5,$5)", [f.tenant, `${f.tenant}_generation`, f.draft, contentHash, now]);
  await pool.query("INSERT INTO workshop_item_results VALUES($1,$2,$3,1,$4,'AWAITING_INITIAL_RESPONSE',0,0,1,5,NULL,$5,'{}',$6)", [f.tenant, f.session, f.workshop, f.item, f.evidence, now]);
  await pool.query("INSERT INTO workshop_help_deliveries VALUES($1,$2,$3,$4,1,1,'HINT',$5,'hint','Fixture hint',$6)", [f.tenant, `${f.tenant}_hint`, f.session, f.item, f.teacher, now]);
  await pool.query("INSERT INTO workshop_item_responses VALUES($1,$2,$3,$4,0,'response','4','{}',$5)", [f.tenant, `${f.tenant}_response`, f.session, f.item, now]);
  await pool.query("INSERT INTO workshop_interventions VALUES($1,$2,$3,$4,1,'OPEN','Fixture reason',NULL,NULL,$5,NULL)", [f.tenant, `${f.tenant}_intervention`, f.session, f.item, now]);
  await pool.query("INSERT INTO remediation_plans VALUES($1,$2,$3,$4,$5,9,'ACTIVE','[]','{}',$6)", [f.tenant, f.plan, f.student, f.subject, f.session, now]);
  await pool.query('INSERT INTO workshop_assignment_recipients VALUES($1,$2,$3,$4,$5)', [f.tenant, f.assignment, f.student, f.plan, { roots: [{ sourceItemId: f.item }] }]);
  await pool.query("INSERT INTO grade_revisions VALUES($1,$2,$3,1,4.2,4.2,'{}','Teacher review',$4,$5)", [f.tenant, `${f.tenant}_revision`, f.session, f.teacher, now]);
  await pool.query('INSERT INTO recovery_credits VALUES($1,$2,$3,$4,$5,9,9,1,1,NULL,$6)', [f.tenant, `${f.tenant}_credit`, f.session, f.item, f.otherSession, now]);
  await pool.query("INSERT INTO recovery_budget_reservations VALUES($1,$2,$3,'PERIOD',$3,1,1,1)", [f.tenant, f.student, f.period]);
  await pool.query("INSERT INTO ai_calls(id,tenant_id,user_id,agent_type,provider,model,input_tokens,output_tokens,created_at,workflow_id,workflow_type,usage_stage,usage_source,call_status) VALUES($1,$2,$3,'evaluator','fixture','local',0,0,$4,'fixture_flow','WORKSHOP','evaluation','FIXTURE','COMPLETED')", [`${f.tenant}_ai_call`, f.tenant, f.teacher, now]);
  await pool.query("INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at) VALUES($1,$2,'lti.grade.sync',$3,'PENDING',$4)", [`${f.tenant}_outbox`, f.tenant, { idempotencyKey: 'grade-revision-1' }, now]);
  await pool.query("INSERT INTO lti_sync_deliveries(tenant_id,id,grade_id,grade_revision,grade_revision_id,assignment_id,student_id,idempotency_key,status,payload,attempts,created_at,updated_at,acknowledged_at,remote_ack) VALUES($1,$2,$3,1,$4,$5,$6,$7,'ACKNOWLEDGED',$8,1,$9,$9,$9,$10)", [f.tenant, `${f.tenant}_delivery`, `${f.session}_grade`, `${f.tenant}_revision`, f.assignment, f.student, `${f.tenant}_ack`, { score: 0 }, now, { ack: 'fixture-ack' }]);
}

async function seedHa10bHistory(pool, f) {
  await pool.query(`INSERT INTO section_teacher_assignments
    (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
    VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5)`,
  [f.tenant, `${f.tenant}_teacher_current`, f.section, f.teacher, now - 1000]);
  await pool.query(`INSERT INTO section_teacher_assignments
    (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,valid_to,reason,created_by,created_at)
    VALUES($1,$2,$3,$4,'HISTORICAL_ACCESS','ADMIN_APPROVED',$5,$6,'Restore fixture historical review',$7,$8)`,
  [f.tenant, `${f.tenant}_teacher_history`, f.section, f.teacher, now - 20_000, now - 10_000, f.teacher, now]);
  await pool.query('UPDATE class_sections SET historical_access_revision=2,retired_at=$3 WHERE tenant_id=$1 AND id=$2',
    [f.tenant, f.section, now + 1]);
  await pool.query('UPDATE subjects SET retired_at=$3 WHERE tenant_id=$1 AND id=$2', [f.tenant, f.subject, now + 1]);
}

async function seedMigrationLedger(pool, appliedAt) {
  await pool.query(`CREATE TABLE schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    checksum VARCHAR(64) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('INSERT INTO schema_migrations(version,checksum,applied_at) VALUES($1,$2,$3),($4,$5,$6)', [
    '0001_baseline', '1'.repeat(64), appliedAt,
    '0002_core', '2'.repeat(64), appliedAt
  ]);
}

function safeBlobPath(root, storageKey) {
  const name = storageKey.replace(/\.\./g, '').replace(/[\\/]/g, '_');
  const rootPath = path.resolve(root);
  const target = path.resolve(rootPath, name);
  assert.equal(path.dirname(target), rootPath, 'blob must resolve directly under its isolated storage root');
  return target;
}

async function assertSchemaRemoved(schemaName) {
  const client = new pg.Client({ connectionString: TEST_URL, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    const result = await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schemaName]);
    assert.equal(result.rowCount, 0, `temporary schema ${schemaName} must be removed`);
  } finally {
    await client.end();
  }
}

async function snapshotSchema(pool, schemaName) {
  const tables = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema=$1 AND table_type='BASE TABLE' ORDER BY table_name", [schemaName])).rows;
  const snapshot = {};
  for (const { table_name: table } of tables) {
    snapshot[table] = (await pool.query(`SELECT to_jsonb(t)::text AS row FROM "${schemaName}"."${table}" t ORDER BY 1`)).rows.map(row => row.row);
  }
  return snapshot;
}

async function assertSchemaUnchanged(pool, schemaName, before) {
  assert.deepEqual(await snapshotSchema(pool, schemaName), before, 'rejected restore must leave migration seeds and tenant data unchanged');
}

function cloneArtifact(sourceManifest, destination) {
  fs.cpSync(path.dirname(sourceManifest), destination, { recursive: true, errorOnExist: true, force: false });
  return path.join(destination, path.basename(sourceManifest));
}

test('HA10b-T02 / TT12-L2 restores teacher history and lifecycle snapshots; damaged backups are rejected atomically', { timeout: 180000 }, async t => {
  assertExactLocalTarget();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tt12-l2-'));
  const resolvedTempRoot = fs.realpathSync(tempRoot);
  assert.equal(path.dirname(resolvedTempRoot), fs.realpathSync(os.tmpdir()));
  const fixture = makeIds(crypto.randomBytes(3).toString('hex'));
  const temporarySchemas = [];
  const recoveryMetrics = {};

  try {
    let backup;
    await withTestDb(async (sourcePool, source) => {
      temporarySchemas.push(source.schemaName);
      await seedMigrationLedger(sourcePool, new Date(now));
      await seedLifecycle(sourcePool, fixture);
      await seedHa10bHistory(sourcePool, fixture);
      const sourceBlobDir = path.join(resolvedTempRoot, 'source-blobs');
      fs.mkdirSync(sourceBlobDir, { recursive: true });
      const blobBytes = Buffer.from('synthetic encrypted document bytes');
      const storageKey = `tenant_${fixture.tenant}/fixture.enc`;
      fs.writeFileSync(safeBlobPath(sourceBlobDir, storageKey), blobBytes, { flag: 'wx' });
      const digest = crypto.createHash('sha256').update(blobBytes).digest('hex');
      await sourcePool.query('INSERT INTO files(id,tenant_id,uploaded_by,filename,mime_type,size_bytes,storage_key,created_at,sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [`${fixture.tenant}_file`, fixture.tenant, fixture.teacher, 'lesson.pdf', 'application/pdf', blobBytes.length, storageKey, now, digest]);

      const backupStartedAt = performance.now();
      const result = await createBackup(TEST_URL, path.join(resolvedTempRoot, 'backups'), { schemaName: source.schemaName, blobDir: sourceBlobDir });
      recoveryMetrics.backupMs = Number((performance.now() - backupStartedAt).toFixed(3));
      assert.equal(result.metadata.version, '2.1.0');
      assert.ok(result.metadata.tables.subject_tutor_reinforcement_policies.columns.some(column =>
        column.name === 'offering_scope_key' && column.generated === true), 'snapshot declares generated columns without treating them as insertable');
      for (const table of ['workshop_versions', 'evidence_records', 'final_evaluations', 'grades', 'grade_revisions', 'recovery_credits', 'workshop_approvals', 'files', 'outbox_events', 'ai_calls', 'lti_sync_deliveries', 'subject_tutor_reinforcement_policies']) {
        assert.ok(result.metadata.tables[table], `manifest must cover ${table}`);
        assert.ok(result.metadata.tables[table].count > 0, `fixture must seed ${table}`);
      }
      assert.equal(result.metadata.blobs.length, 1);
      assert.equal(result.metadata.blobs[0].sha256, digest);
      backup = { ...result, blobBytes, sourceBlobDir, storageKey };
    }, { testUrl: TEST_URL });

    await t.test('restores exact lifecycle evidence, zero grade, approved review, recovery, delivery, AI usage and blob', async () => {
      await withTestDb(async (targetPool, target) => {
        temporarySchemas.push(target.schemaName);
        const targetLedgerTime = new Date(now + 60000);
        await seedMigrationLedger(targetPool, targetLedgerTime);
        const triggerBefore = await targetPool.query(`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND t.tgname='trg_subject_default_tutor_profile'`,[target.schemaName]);
        const restoreStartedAt = performance.now();
        const restored = await restoreBackup(backup.manifestPath, TEST_URL, { schemaName: target.schemaName, blobDir: path.join(resolvedTempRoot, 'target-blobs') });
        recoveryMetrics.restoreMs = Number((performance.now() - restoreStartedAt).toFixed(3));
        recoveryMetrics.restoredRows = restored.totalRows;
        recoveryMetrics.tables = Object.keys(restored.tables).length;
        recoveryMetrics.blobs = restored.blobs;
        const schema = `"${target.schemaName}"`;
        assert.ok(restored.totalRows > 0);
        assert.equal(Number((await targetPool.query(`SELECT score FROM ${schema}.grades WHERE id=$1`, [`${fixture.session}_grade_zero`])).rows[0].score), 0);
        assert.deepEqual((await targetPool.query(`SELECT status,final_score,teacher_note FROM ${schema}.final_evaluations WHERE session_id=$1`, [fixture.session])).rows.map(row => ({ ...row, final_score: Number(row.final_score) })), [{ status: 'APPROVED', final_score: 4.2, teacher_note: 'Teacher accepted' }]);
        assert.equal((await targetPool.query(`SELECT teacher_note FROM ${schema}.final_evaluations WHERE session_id=$1`, [fixture.otherSession])).rows[0].teacher_note, null);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.workshop_versions WHERE workshop_id=$1`, [fixture.workshop])).rows[0].count), 2);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.evidence_records WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 2);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.recovery_credits WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.workshop_approvals WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.ai_calls WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.outbox_events WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.lti_sync_deliveries WHERE tenant_id=$1 AND status='ACKNOWLEDGED'`, [fixture.tenant])).rows[0].count), 1);
        assert.deepEqual((await targetPool.query(`SELECT offering_id,scope_resolution,offering_scope_key FROM ${schema}.subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2`, [fixture.tenant, fixture.subject])).rows,
          [{ offering_id: null, scope_resolution: 'LEGACY_TEMPLATE', offering_scope_key: 'NULL:LEGACY_TEMPLATE' }],
          'generated primary-key value is recomputed by PostgreSQL and verified after restore');
        const restoredHistory=(await targetPool.query(`SELECT grant_kind,source,valid_from,valid_to,revoked_at FROM ${schema}.section_teacher_assignments WHERE tenant_id=$1 ORDER BY grant_kind,id`,[fixture.tenant])).rows;
        assert.deepEqual(restoredHistory.map(row=>({...row,valid_from:Number(row.valid_from),valid_to:row.valid_to==null?null:Number(row.valid_to),revoked_at:row.revoked_at==null?null:Number(row.revoked_at)})),[
          {grant_kind:'CURRENT_ASSIGNMENT',source:'SECTION_WRITE',valid_from:now-1000,valid_to:null,revoked_at:null},
          {grant_kind:'HISTORICAL_ACCESS',source:'ADMIN_APPROVED',valid_from:now-20_000,valid_to:now-10_000,revoked_at:null}
        ],'restore keeps teacher assignment/grant intervals exact and does not infer or duplicate history');
        const restoredRetirement=(await targetPool.query(`SELECT s.retired_at AS subject_retired,c.retired_at AS section_retired,c.historical_access_revision AS revision FROM ${schema}.subjects s JOIN ${schema}.class_sections c ON c.tenant_id=s.tenant_id AND c.subject_id=s.id WHERE s.tenant_id=$1 AND s.id=$2`,[fixture.tenant,fixture.subject])).rows[0];
        assert.equal(Number(restoredRetirement.subject_retired),now+1);
        assert.equal(Number(restoredRetirement.section_retired),now+1);
        assert.equal(Number(restoredRetirement.revision),2);
        assert.equal((await targetPool.query(`SELECT min(applied_at) AS applied_at FROM ${schema}.schema_migrations`)).rows[0].applied_at.toISOString(), targetLedgerTime.toISOString(), 'matching migration checksums keep the target ledger timestamp unchanged');
        const repeatedRestore = await restoreBackup(backup.manifestPath, TEST_URL, { schemaName: target.schemaName, blobDir: path.join(resolvedTempRoot, 'target-blobs') });
        assert.deepEqual((await targetPool.query(`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND t.tgname='trg_subject_default_tutor_profile'`,[target.schemaName])).rows,triggerBefore.rows,'Restoring profiles must leave future automatic provisioning enabled');
        assert.equal(repeatedRestore.totalRows, restored.totalRows, 'retrying the same restore verifies existing rows and blob without duplicates');
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.section_teacher_assignments WHERE tenant_id=$1`,[fixture.tenant])).rows[0].count),2,'repeat restore cannot duplicate history/grants');
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.files WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1);
        const replay = await new ApplyRecoveryUseCase(targetPool).execute({ tenantId: fixture.tenant, remediationSessionId: fixture.otherSession, actorId: fixture.teacher });
        assert.equal(replay.replayed, true, 'recovered credit opportunity returns through the idempotent replay branch');
        assert.equal(replay.credits.length, 1);
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.recovery_credits WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1, 'credit replay cannot append a duplicate');
        assert.equal(Number((await targetPool.query(`SELECT count(*) FROM ${schema}.outbox_events WHERE tenant_id=$1`, [fixture.tenant])).rows[0].count), 1, 'credit replay cannot enqueue duplicate effects');
        assert.deepEqual(fs.readFileSync(safeBlobPath(path.join(resolvedTempRoot, 'target-blobs'), backup.storageKey)), backup.blobBytes);
        const manifest = JSON.parse(fs.readFileSync(backup.manifestPath, 'utf8'));
        const expectedRows = Object.values(manifest.tables).reduce((sum, item) => sum + item.count, 0);
        assert.equal(restored.totalRows, expectedRows);
      }, { testUrl: TEST_URL });
    });

    await t.test('rejects a table hash mismatch before restoring rows', async () => {
      const dir = path.join(resolvedTempRoot, 'bad-table-hash');
      const manifestPath = cloneArtifact(backup.manifestPath, dir);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const tablePath = path.join(dir, manifest.tables.users.file);
      fs.appendFileSync(tablePath, ' ');
      await withTestDb(async (pool, target) => {
        temporarySchemas.push(target.schemaName);
        await seedMigrationLedger(pool, new Date(now + 60000));
        const before = await snapshotSchema(pool, target.schemaName);
        await assert.rejects(() => restoreBackup(manifestPath, TEST_URL, { schemaName: target.schemaName, blobDir: path.join(resolvedTempRoot, 'bad-table-blobs') }), /checksum|hash/i);
        await assertSchemaUnchanged(pool, target.schemaName, before);
      }, { testUrl: TEST_URL });
    });

    await t.test('rejects a corrupted blob before restoring rows', async () => {
      const dir = path.join(resolvedTempRoot, 'bad-blob');
      const manifestPath = cloneArtifact(backup.manifestPath, dir);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      fs.appendFileSync(path.join(dir, manifest.blobs[0].file), 'corrupt');
      await withTestDb(async (pool, target) => {
        temporarySchemas.push(target.schemaName);
        await seedMigrationLedger(pool, new Date(now + 60000));
        const before = await snapshotSchema(pool, target.schemaName);
        await assert.rejects(() => restoreBackup(manifestPath, TEST_URL, { schemaName: target.schemaName, blobDir: path.join(resolvedTempRoot, 'bad-blob-target') }), /checksum|hash|size/i);
        await assertSchemaUnchanged(pool, target.schemaName, before);
      }, { testUrl: TEST_URL });
    });

    await t.test('rejects missing referenced artifact files before restoring rows', async () => {
      const dir = path.join(resolvedTempRoot, 'missing-table');
      const manifestPath = cloneArtifact(backup.manifestPath, dir);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      fs.rmSync(path.join(dir, manifest.tables.users.file));
      await withTestDb(async (pool, target) => {
        temporarySchemas.push(target.schemaName);
        await seedMigrationLedger(pool, new Date(now + 60000));
        const before = await snapshotSchema(pool, target.schemaName);
        await assert.rejects(() => restoreBackup(manifestPath, TEST_URL, { schemaName: target.schemaName, blobDir: path.join(resolvedTempRoot, 'missing-target') }), /missing|not found|no encontrado/i);
        await assertSchemaUnchanged(pool, target.schemaName, before);
      }, { testUrl: TEST_URL });
    });

    await t.test('rolls back every row and newly staged blob on foreign-key failure', async () => {
      const dir = path.join(resolvedTempRoot, 'bad-fk');
      const manifestPath = cloneArtifact(backup.manifestPath, dir);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const usersInfo = manifest.tables.users;
      const usersPath = path.join(dir, usersInfo.file);
      const rows = JSON.parse(fs.readFileSync(usersPath, 'utf8'));
      rows[0].tenant_id = `${fixture.tenant}_missing`;
      const bytes = Buffer.from(JSON.stringify(rows, null, 2), 'utf8');
      fs.writeFileSync(usersPath, bytes);
      usersInfo.sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      usersInfo.count = rows.length;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      const targetBlobDir = path.join(resolvedTempRoot, 'bad-fk-target-blobs');
      await withTestDb(async (pool, target) => {
        temporarySchemas.push(target.schemaName);
        await seedMigrationLedger(pool, new Date(now + 60000));
        const before = await snapshotSchema(pool, target.schemaName);
        const triggerBefore=(await pool.query(`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND t.tgname='trg_subject_default_tutor_profile'`,[target.schemaName])).rows;
        await assert.rejects(() => restoreBackup(manifestPath, TEST_URL, { schemaName: target.schemaName, blobDir: targetBlobDir }), /foreign key|violates|foránea|viola/i);
        assert.deepEqual((await pool.query(`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND t.tgname='trg_subject_default_tutor_profile'`,[target.schemaName])).rows,triggerBefore,'Rollback restores the provisioning trigger as well as rows');
        await assertSchemaUnchanged(pool, target.schemaName, before);
        assert.equal(fs.existsSync(safeBlobPath(targetBlobDir, backup.storageKey)), false);
      }, { testUrl: TEST_URL });
    });
    t.diagnostic(`Synthetic local fixture: ${JSON.stringify({ ...recoveryMetrics, scope: 'two isolated schemas in plataforma_test_disposable' })}`);
  } finally {
    for (const schemaName of temporarySchemas) await assertSchemaRemoved(schemaName);
    const resolvedAfter = fs.realpathSync(tempRoot);
    assert.equal(resolvedAfter, resolvedTempRoot);
    assert.equal(path.dirname(resolvedAfter), fs.realpathSync(os.tmpdir()));
    fs.rmSync(resolvedAfter, { recursive: true, force: true });
  }
});
