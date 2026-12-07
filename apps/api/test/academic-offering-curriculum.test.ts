import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withTestDb } from './helpers/db.js';
import { PgAcademicRepository } from '../dist/infrastructure/pg/academic.repo.js';
import { Competency } from '@plataforma/domain';

const TEST_URL = process.env.TEST_DATABASE_URL;
const CURRICULUM_MIGRATION = '0118_mt_curriculum_offering_scope.sql';
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db/migrations');

function assertDisposableTarget() {
  assert.equal(process.env.TEST_DATABASE_URL, TEST_URL);
  assert.equal(process.env.DATABASE_URL, TEST_URL);
  assert.equal(new URL(TEST_URL).hostname, '127.0.0.1');
  assert.ok(new URL(TEST_URL).port && new URL(TEST_URL).port !== '5432', 'PostgreSQL debe usar el puerto temporal de BL-04');
  assert.equal(new URL(TEST_URL).pathname, '/plataforma_test_disposable');
}

async function applyMigrationsBeforeCurriculum(pool: any) {
  const files = fs.readdirSync(migrationsDir)
    .filter(name => name.endsWith('.sql') && name < CURRICULUM_MIGRATION)
    .sort();
  assert.ok(files.includes('0117_mt_roster_import_operation_receipts.sql'));
  for (const file of files) await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
}

async function applyCurriculumMigration(pool: any) {
  await pool.query(fs.readFileSync(path.join(migrationsDir, CURRICULUM_MIGRATION), 'utf8'));
}

async function seedCurriculumFixture(pool: any) {
  const suffix = crypto.randomBytes(5).toString('hex');
  const now = Date.now();
  const f = {
    tenantA: 'ha04a_ta_' + suffix,
    tenantB: 'ha04a_tb_' + suffix,
    teacherA: 'ha04a_teacher_a_' + suffix,
    teacherB: 'ha04a_teacher_b_' + suffix,
    facultyA: 'ha04a_faculty_a_' + suffix,
    facultyB: 'ha04a_faculty_b_' + suffix,
    subjectA: 'ha04a_subject_a_' + suffix,
    subjectA2: 'ha04a_subject_a2_' + suffix,
    subjectB: 'ha04a_subject_b_' + suffix,
    periodA1: 'ha04a_period_a1_' + suffix,
    periodA2: 'ha04a_period_a2_' + suffix,
    periodB1: 'ha04a_period_b1_' + suffix,
    offeringA1: 'ha04a_offering_a1_' + suffix,
    offeringA2: 'ha04a_offering_a2_' + suffix,
    offeringB1: 'ha04a_offering_b1_' + suffix,
    legacyCompetency: 'ha04a_legacy_comp_' + suffix,
    legacyConcept: 'ha04a_legacy_concept_' + suffix,
    legacyObjective: 'ha04a_legacy_objective_' + suffix,
    legacyCriterion: 'ha04a_legacy_criterion_' + suffix
  };

  await pool.query(
    'INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES ' +
      '($1,$1,$1,$2,$4,$4),($3,$3,$3,$5,$4,$4)',
    [f.tenantA, 'ha04a-a-' + suffix + '.fixture.invalid', f.tenantB, now, 'ha04a-b-' + suffix + '.fixture.invalid']
  );
  await pool.query(
    "INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES " +
      "($1,$2,$3,$1,'docente','local','ACTIVE',$5),($4,$6,$7,$4,'docente','local','ACTIVE',$5)",
    [f.teacherA, f.tenantA, 'teacher-a-' + suffix + '@fixture.invalid', f.teacherB, now, f.tenantB, 'teacher-b-' + suffix + '@fixture.invalid']
  );
  await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES ($1,$2,$1,$1),($3,$4,$3,$3)', [f.facultyA, f.tenantA, f.facultyB, f.tenantB]);
  await pool.query(
    'INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES ' +
      '($1,$2,$1,FALSE,$5,$6),($3,$2,$3,FALSE,$5,$6),($4,$7,$4,FALSE,$5,$6)',
    [f.periodA1, f.tenantA, f.periodA2, f.periodB1, now, now + 86400000, f.tenantB]
  );
  await pool.query(
    'INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES ' +
      '($1,$2,$3,$1,$1,3),($4,$5,$6,$4,$4,3),($7,$2,$3,$7,$7,3)',
    [f.subjectA, f.tenantA, f.facultyA, f.subjectB, f.tenantB, f.facultyB, f.subjectA2]
  );
  await pool.query(
    'INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES ' +
      "($1,$2,$3,$4,'PREPARING',1,$5,$8,$8),($6,$2,$3,$7,'PREPARING',1,$5,$8,$8),($9,$10,$11,$12,'PREPARING',1,$13,$8,$8)",
    [f.offeringA1, f.tenantA, f.subjectA, f.periodA1, f.teacherA, f.offeringA2, f.periodA2, now, f.offeringB1, f.tenantB, f.subjectB, f.periodB1, f.teacherB]
  );

  await pool.query(
    'INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES ($1,$2,$3,$4,$5)',
    [f.legacyCompetency, f.tenantA, f.subjectA, 'Competencia plantilla', 'Fila previa a HA04a']
  );
  await pool.query(
    'INSERT INTO concepts(id,tenant_id,subject_id,competency_id,name,description) VALUES ($1,$2,$3,$4,$5,$6)',
    [f.legacyConcept, f.tenantA, f.subjectA, f.legacyCompetency, 'Concepto plantilla', 'Relación previa a HA04a']
  );
  await pool.query(
    'INSERT INTO learning_objectives(id,tenant_id,subject_id,competency_id,text) VALUES ($1,$2,$3,$4,$5)',
    [f.legacyObjective, f.tenantA, f.subjectA, f.legacyCompetency, 'Objetivo plantilla']
  );
  await pool.query(
    'INSERT INTO achievement_criteria(id,tenant_id,subject_id,competency_id,text,min_independent_achievements) VALUES ($1,$2,$3,$4,$5,2)',
    [f.legacyCriterion, f.tenantA, f.subjectA, f.legacyCompetency, 'Criterio plantilla']
  );
  return f;
}

async function withCurriculumFixture(run: (pool: any, f: any) => Promise<void>) {
  assertDisposableTarget();
  await withTestDb(async pool => {
    await applyMigrationsBeforeCurriculum(pool);
    const f = await seedCurriculumFixture(pool);
    await applyCurriculumMigration(pool);
    await run(pool, f);
  }, { testUrl: TEST_URL, migrate: false });
}

test('HA04a-T01: la migración conserva el catálogo preexistente como plantilla legacy', { timeout: 180000 }, async () => {
  await withCurriculumFixture(async (pool, f) => {
    const rows = await pool.query(
      'SELECT table_name, offering_id, scope_resolution, retired_at FROM (' +
        "SELECT 'competencies' AS table_name, offering_id, scope_resolution, retired_at FROM competencies WHERE id = $1 UNION ALL " +
        "SELECT 'concepts', offering_id, scope_resolution, retired_at FROM concepts WHERE id = $2 UNION ALL " +
        "SELECT 'learning_objectives', offering_id, scope_resolution, retired_at FROM learning_objectives WHERE id = $3 UNION ALL " +
        "SELECT 'achievement_criteria', offering_id, scope_resolution, retired_at FROM achievement_criteria WHERE id = $4" +
        ') curriculum ORDER BY table_name',
      [f.legacyCompetency, f.legacyConcept, f.legacyObjective, f.legacyCriterion]
    );
    assert.equal(rows.rows.length, 4);
    assert.ok(rows.rows.every((row: any) => row.offering_id === null));
    assert.ok(rows.rows.every((row: any) => row.scope_resolution === 'LEGACY_TEMPLATE'));
    assert.ok(rows.rows.every((row: any) => row.retired_at === null));
  });
});

test('HA04a-T02: el repositorio lista competencias por plantilla y oferta exacta', { timeout: 180000 }, async () => {
  await withCurriculumFixture(async (pool, f) => {
    const repo = new PgAcademicRepository(pool);
    const compA1 = new Competency('ha04a_comp_a1_' + f.tenantA, f.tenantA, f.subjectA, 'Competencia compartida', 'Oferta 1', f.offeringA1, 'RESOLVED');
    const compA2 = new Competency('ha04a_comp_a2_' + f.tenantA, f.tenantA, f.subjectA, 'Competencia compartida', 'Oferta 2', f.offeringA2, 'RESOLVED');
    const compB1 = new Competency('ha04a_comp_b1_' + f.tenantB, f.tenantB, f.subjectB, 'Competencia compartida', 'Tenant B', f.offeringB1, 'RESOLVED');
    await repo.saveCompetency(compA1);
    await repo.saveCompetency(compA2);
    await repo.saveCompetency(compB1);
    await pool.query(
      "INSERT INTO competencies(id,tenant_id,subject_id,name,scope_resolution) VALUES ($1,$2,$3,'Ambigua','UNRESOLVED')",
      ['ha04a_unresolved_' + f.tenantA, f.tenantA, f.subjectA]
    );
    const legacy = await repo.listCompetenciesBySubject(f.tenantA, f.subjectA);
    const explicitLegacy = await repo.listCompetenciesBySubject(f.tenantA, f.subjectA, { offeringId: null });
    const offerA1 = await repo.listCompetenciesBySubject(f.tenantA, f.subjectA, { offeringId: f.offeringA1 });
    const offerA2 = await repo.listCompetenciesBySubject(f.tenantA, f.subjectA, { offeringId: f.offeringA2 });
    assert.deepEqual(legacy.map((x: Competency) => x.id), [f.legacyCompetency]);
    assert.deepEqual(explicitLegacy.map((x: Competency) => x.id), [f.legacyCompetency]);
    assert.deepEqual(offerA1.map((x: Competency) => x.id), [compA1.id]);
    assert.deepEqual(offerA2.map((x: Competency) => x.id), [compA2.id]);
    await assert.rejects(
      repo.saveCompetency(new Competency('ha04a_bad_offer_' + f.tenantA, f.tenantA, f.subjectA, 'Invalid offer', undefined, f.offeringB1, 'RESOLVED')),
      (error: any) => error.code === '23503'
    );
  });
});

test('HA04a-T03: las relaciones curriculares no cruzan tenant, materia ni oferta y el retiro conserva filas', { timeout: 180000 }, async () => {
  await withCurriculumFixture(async (pool, f) => {
    const compA1 = 'ha04a_rel_comp_a1_' + f.tenantA;
    const compA2 = 'ha04a_rel_comp_a2_' + f.tenantA;
    const compB1 = 'ha04a_rel_comp_b1_' + f.tenantB;
    await pool.query(
      "INSERT INTO competencies(id,tenant_id,subject_id,name,offering_id,scope_resolution) VALUES " +
        "($1,$2,$3,'Rel A1',$4,'RESOLVED'),($5,$2,$3,'Rel A2',$6,'RESOLVED'),($7,$8,$9,'Rel B1',$10,'RESOLVED')",
      [compA1, f.tenantA, f.subjectA, f.offeringA1, compA2, f.offeringA2, compB1, f.tenantB, f.subjectB, f.offeringB1]
    );
    await pool.query(
      'INSERT INTO concepts(id,tenant_id,subject_id,competency_id,name,description,offering_id,scope_resolution) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      ['ha04a_valid_concept_' + f.tenantA, f.tenantA, f.subjectA, compA1, 'Valid', 'Same scope', f.offeringA1, 'RESOLVED']
    );
    await pool.query(
      'INSERT INTO learning_objectives(id,tenant_id,subject_id,competency_id,text,offering_id,scope_resolution) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['ha04a_valid_objective_' + f.tenantA, f.tenantA, f.subjectA, compA1, 'Same scope objective', f.offeringA1, 'RESOLVED']
    );
    await pool.query(
      'INSERT INTO achievement_criteria(id,tenant_id,subject_id,competency_id,text,min_independent_achievements,offering_id,scope_resolution) VALUES ($1,$2,$3,$4,$5,2,$6,$7)',
      ['ha04a_valid_criterion_' + f.tenantA, f.tenantA, f.subjectA, compA1, 'Same scope criterion', f.offeringA1, 'RESOLVED']
    );
    await assert.rejects(
      pool.query(
        'INSERT INTO concepts(id,tenant_id,subject_id,competency_id,name,description,offering_id,scope_resolution) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        ['ha04a_cross_offering_' + f.tenantA, f.tenantA, f.subjectA, compA2, 'Cross offer', 'Must fail', f.offeringA1, 'RESOLVED']
      ),
      (error: any) => error.code === '23503'
    );
    await assert.rejects(
      pool.query(
        'INSERT INTO concepts(id,tenant_id,subject_id,competency_id,name,description) VALUES ($1,$2,$3,$4,$5,$6)',
        ['ha04a_cross_subject_' + f.tenantA, f.tenantA, f.subjectA2, compA1, 'Cross subject', 'Must fail']
      ),
      (error: any) => error.code === '23503'
    );
    await assert.rejects(
      pool.query(
        'INSERT INTO learning_objectives(id,tenant_id,subject_id,competency_id,text,offering_id,scope_resolution) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        ['ha04a_cross_tenant_' + f.tenantA, f.tenantA, f.subjectA, compB1, 'Must fail', f.offeringA1, 'RESOLVED']
      ),
      (error: any) => error.code === '23503'
    );
    await assert.rejects(
      pool.query(
        'INSERT INTO achievement_criteria(id,tenant_id,subject_id,competency_id,text,offering_id,scope_resolution) VALUES ($1,$2,$3,$4,$5,NULL,$6)',
        ['ha04a_bad_resolution_' + f.tenantA, f.tenantA, f.subjectA, compA1, 'Must fail', 'RESOLVED']
      ),
      (error: any) => error.code === '23514'
    );
    await pool.query('UPDATE competencies SET retired_at = $2 WHERE id = $1', [compA1, Date.now()]);
    const retired = await pool.query('SELECT retired_at FROM competencies WHERE id = $1', [compA1]);
    const child = await pool.query('SELECT id FROM concepts WHERE id = $1', ['ha04a_valid_concept_' + f.tenantA]);
    assert.equal(retired.rowCount, 1);
    assert.ok(Number(retired.rows[0].retired_at) > 0);
    assert.equal(child.rowCount, 1);
    await assert.rejects(
      pool.query('DELETE FROM competencies WHERE id = $1', [compA1]),
      (error: any) => error.code === '23503' || error.code === '23001'
    );
  });
});
