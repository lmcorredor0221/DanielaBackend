'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const dotenv = require('dotenv');
const academic = require('./seed-andina-academic.cjs');
const academicBaseline = require('../db/datasets/andina/academic-baseline.json');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST = path.join(ROOT, 'db/datasets/andina/pedagogical-curricula.json');
const MANIFEST_ID = 'andina-pedagogical-curricula-v1';
const RELATION_FIELDS = [
  ['concepts', 'competencyIds', 'competencies'],
  ['learningObjectives', 'competencyIds', 'competencies'],
  ['learningObjectives', 'conceptIds', 'concepts'],
  ['curriculumCriteria', 'competencyIds', 'competencies'],
  ['curriculumCriteria', 'objectiveIds', 'learningObjectives'],
  ['curriculumCriteria', 'conceptIds', 'concepts'],
  ['curriculumCriteria', 'contextConceptIds', 'concepts']
];

function referenceId(link) { return typeof link === 'string' ? link : link?.id; }

function validateManifest(data) {
  if (data?.schemaVersion !== 1 || data?.datasetId !== MANIFEST_ID || data?.tenantId !== 'inst_andina'
      || !Array.isArray(data.courses) || !data.courses.length) throw new Error('Manifiesto pedagógico Andina inválido.');
  const courseIds = new Set();
  const subjectIds = new Set();
  for (const course of data.courses) {
    if (!course?.id || !course?.subjectId || courseIds.has(course.id) || subjectIds.has(course.subjectId)
        || !Array.isArray(course.competencies) || !Array.isArray(course.concepts)
        || !Array.isArray(course.learningObjectives) || !Array.isArray(course.curriculumCriteria)
        || !Array.isArray(course.sources) || !course.policy || typeof course.policy !== 'object') {
      throw new Error(`Curso curricular inválido o duplicado: ${course?.id || '(sin ID)'}.`);
    }
    courseIds.add(course.id); subjectIds.add(course.subjectId);
    const sets = Object.fromEntries(['competencies','concepts','learningObjectives','curriculumCriteria'].map(key => [key, new Set()]));
    const allIds = new Set();
    for (const key of Object.keys(sets)) for (const row of course[key]) {
      const label = key === 'competencies' || key === 'concepts' ? row.name : row.text;
      if (!row?.id || !label || allIds.has(row.id)) throw new Error(`${course.id}: ${key} contiene una entidad sin ID/texto o duplicada.`);
      allIds.add(row.id); sets[key].add(row.id);
    }
    for (const [collection, field, target] of RELATION_FIELDS) for (const row of course[collection]) {
      const refs = row[field] || [];
      if (!Array.isArray(refs)) throw new Error(`${course.id}: ${row.id}.${field} debe ser una lista.`);
      const ids = refs.map(referenceId);
      if (new Set(ids).size !== ids.length || ids.some(id => !sets[target].has(id))) throw new Error(`${course.id}: ${row.id}.${field} contiene enlaces repetidos o externos.`);
      for (const link of refs.filter(x => typeof x === 'object')) {
        if (!['EXPLICIT','INFERRED'].includes(link.origin || 'EXPLICIT')
            || (link.origin === 'INFERRED' && !String(link.evidence || '').trim())
            || (link.confidence !== undefined && (!Number.isFinite(link.confidence) || link.confidence < 0 || link.confidence > 1))) {
          throw new Error(`${course.id}: procedencia inválida para la relación ${row.id} → ${link.id}.`);
        }
      }
    }
    for (const source of course.sources) if (!['BIBLIOGRAPHY','COURSE_DOCUMENT'].includes(source?.kind) || !String(source?.citation || '').trim()
        || !String(source?.evidence || '').trim() || String(source.evidence).length>600
        || !Number.isFinite(source.confidence) || source.confidence<0 || source.confidence>1) {
      throw new Error(`${course.id}: fuente bibliográfica o documental inválida.`);
    }
  }
  return true;
}

function loadManifest(file = MANIFEST) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  validateManifest(data);
  return data;
}

function selectCourses(manifest, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
    throw new Error('Indica --courses con uno o más IDs exactos; no se acepta una selección vacía.');
  }
  const unknown = ids.filter(id => !manifest.courses.some(course => course.id === id || course.subjectId === id));
  if (unknown.length) throw new Error(`Cursos desconocidos: ${unknown.join(', ')}.`);
  return ids.map(id => manifest.courses.find(course => course.id === id || course.subjectId === id));
}

async function applyCourse(pool, course, tenantId = 'inst_andina') {
  const client = await pool.connect();
  const counts = { inserted: {}, skipped: {} };
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.current_tenant_id',$1,true)", [tenantId]);
    await client.query('SET LOCAL ROLE app_rw');
    const tenant = (await client.query("SELECT id,status FROM tenants WHERE id=$1 FOR SHARE", [tenantId])).rows[0];
    const subject = (await client.query('SELECT id FROM subjects WHERE tenant_id=$1 AND id=$2 FOR SHARE', [tenantId, course.subjectId])).rows[0];
    if (!tenant || tenant.status !== 'ACTIVE' || !subject) throw Object.assign(new Error('El tenant o la materia deben existir y estar activos; el seed no crea usuarios ni estructura académica.'), { code: 'PEDAGOGICAL_SEED_SCOPE_MISSING' });
    const curatorId=academicBaseline.responsibleAdministratorUserId;
    const curator=(await client.query("SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND role='admin' AND status='ACTIVE' FOR SHARE",[tenantId,curatorId])).rows[0];
    if(!curator)throw Object.assign(new Error('La cuenta administradora estable del manifiesto no existe o no está activa; el seed no creará usuarios.'),{code:'PEDAGOGICAL_SEED_CURATOR_MISSING'});
    const migrationLedger = (await client.query("SELECT to_regclass('schema_migrations') AS relation")).rows[0]?.relation;
    if (migrationLedger) {
      const installed = await client.query("SELECT version FROM schema_migrations WHERE version='0139_pedagogical_n_to_m_model'");
      if (!installed.rowCount) throw Object.assign(new Error('La migración 0139 debe estar aplicada antes de sembrar el currículo.'), { code: 'PEDAGOGICAL_SCHEMA_REQUIRED' });
    } else if (!(await client.query("SELECT to_regclass('curriculum_revisions') AS relation")).rows[0]?.relation) {
      throw Object.assign(new Error('La migración 0139 debe estar aplicada antes de sembrar el currículo.'), { code: 'PEDAGOGICAL_SCHEMA_REQUIRED' });
    }

    await academic.seedPedagogicalCurriculum(client, tenantId, course.subjectId, course, counts);
    for (const source of course.sources) {
      const existing = await client.query(`SELECT id FROM curriculum_catalog_sources WHERE tenant_id=$1 AND subject_id=$2
        AND offering_id IS NULL AND kind=$3
        AND lower(regexp_replace(btrim(citation),'[[:space:]]+',' ','g'))=lower(regexp_replace(btrim($4),'[[:space:]]+',' ','g'))
        AND retired_at IS NULL LIMIT 1`, [tenantId, course.subjectId, source.kind, source.citation]);
      if (existing.rowCount) { counts.skipped.curriculum_catalog_sources = (counts.skipped.curriculum_catalog_sources || 0) + 1; continue; }
      const sourceId = `ccs_${crypto.createHash('sha256').update(`${tenantId}\0${course.subjectId}\0${source.kind}\0${source.citation}`).digest('hex').slice(0,32)}`;
      await client.query(`INSERT INTO curriculum_catalog_sources(tenant_id,id,subject_id,offering_id,kind,citation,evidence,confidence,created_by,created_at)
        VALUES($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9)`, [tenantId, sourceId, course.subjectId, source.kind, source.citation, source.evidence, source.confidence, curatorId, Date.now()]);
      counts.inserted.curriculum_catalog_sources = (counts.inserted.curriculum_catalog_sources || 0) + 1;
    }
    const policyId = `pp_${crypto.createHash('sha256').update(`${tenantId}\0${course.subjectId}`).digest('hex').slice(0,28)}`;
    await client.query(`INSERT INTO pedagogical_policy_versions(tenant_id,id,subject_id,offering_scope_key,revision,policy,status,approved_by_id,created_at)
      VALUES($1,$2,$3,'NULL:LEGACY_TEMPLATE',1,$4::jsonb,'DRAFT',NULL,$5) ON CONFLICT(tenant_id,id) DO NOTHING`,
    [tenantId, policyId, course.subjectId, JSON.stringify(course.policy), Date.now()]);
    await client.query('COMMIT');
    return { courseId: course.id, subjectId: course.subjectId, counts };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function applyCourses(pool, courses) {
  const applied = [];
  for (const course of courses) applied.push(await applyCourse(pool, course));
  return { success: true, datasetId: MANIFEST_ID, courses: applied };
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes('--dry-run'); const apply = argv.includes('--apply'); const local = argv.includes('--local');
  const courseIndex = argv.indexOf('--courses'); const ids = courseIndex >= 0 ? String(argv[courseIndex + 1] || '').split(',').map(x => x.trim()).filter(Boolean) : [];
  const allowed = new Set(['--dry-run','--apply','--local','--courses']);
  if (dryRun === apply || !local || argv.some((arg,index) => !allowed.has(arg) && !(index > 0 && argv[index-1] === '--courses')) || courseIndex < 0) {
    throw new Error('Uso: node scripts/seed-andina-pedagogical.cjs --dry-run|--apply --local --courses <id,...>; apply requiere ANDINA_PEDAGOGY_CONFIRM=inst_andina.');
  }
  if (apply && env.ANDINA_PEDAGOGY_CONFIRM !== 'inst_andina') throw new Error('Escritura bloqueada: define ANDINA_PEDAGOGY_CONFIRM=inst_andina para identificar el único tenant permitido.');
  const manifest = loadManifest(); const courses = selectCourses(manifest, ids);
  const envPath = path.join(ROOT, '.env'); const localEnv = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath)) : {};
  const target = academic.validateTarget(localEnv.DATABASE_URL, { confirmTenant: 'inst_andina', localMode: true });
  if (target.database !== 'plataforma_pedagogica' || !['5432','5433'].includes(String(target.port))) throw new Error('Destino bloqueado: sólo la base local plataforma_pedagogica en loopback.');
  if (dryRun) { process.stdout.write(`${JSON.stringify({dryRun:true,target,datasetId:manifest.datasetId,courses:courses.map(c=>({id:c.id,subjectId:c.subjectId,entities:[c.competencies.length,c.concepts.length,c.learningObjectives.length,c.curriculumCriteria.length],sources:c.sources.length}))})}\n`); return; }
  const pool = new Pool({ connectionString: localEnv.DATABASE_URL, max: 2 });
  try { const result = await applyCourses(pool, courses); process.stdout.write(`${JSON.stringify({target,...result})}\n`); }
  finally { await pool.end(); }
}

if (require.main === module) runCli().catch(error => { console.error(`[pedagogical-seed] ${error.code || 'ERROR'}: ${error.message}`); process.exitCode = 1; });

module.exports = { validateManifest, loadManifest, selectCourses, applyCourse, applyCourses, runCli };
