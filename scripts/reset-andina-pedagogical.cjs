'use strict';

// Explicit, local-only executor for the R-01 Andina pedagogy reset. It plans
// exact row identities through real FK edges and selected JSON references.
// It never deletes files, users, academic structure, knowledge, credentials,
// quotas, cost records, or security audit rows.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const dotenv = require('dotenv');
const { Pool } = require('pg');
const academic = require('./seed-andina-academic.cjs');

const ROOT = path.resolve(__dirname, '..');
const TENANT = 'inst_andina';
const REHEARSAL_DATABASE = 'daniela_reset_rehearsal_20261211';
const ROOT_TABLES = ['competencies', 'concepts', 'learning_objectives', 'achievement_criteria'];
const PROTECTED_TABLES = [
  'tenants', 'users', 'auth_identities', 'auth_sessions', 'faculties', 'subjects',
  'academic_periods', 'subject_offerings', 'class_sections', 'enrollments',
  'files', 'knowledge_sources', 'knowledge_chunks', 'knowledge_source_bindings',
  'curriculum_catalog_sources', 'tenant_ai_configs', 'ai_quota_purpose_usage',
  'ai_quota_reservations', 'ai_quota_window_usage', 'ai_usage_rollups',
  'audit_events', 'security_audit_events'
];
const JSON_FIELDS = {
  workshops: ['config'],
  workshop_versions: ['config', 'tutor_prompt_spec', 'evaluator_prompt_spec'],
  workshop_version_items: ['config'],
  workshop_drafts: ['config', 'publication', 'context_snapshot', 'published_result'],
  workshop_generation_operations: ['request', 'result'],
  authoring_operations: ['candidate', 'diff', 'request_snapshot', 'checkpoints', 'progress'],
  authoring_preview_sessions: ['state'],
  authoring_preview_audits: ['payload'],
  authoring_preview_requests: ['result'],
  authoring_model_response_artifacts: ['content', 'prior_instruction'],
  curriculum_import_operations: ['proposal'],
  curriculum_import_parts: ['proposal'],
  outbox_events: ['payload'],
  notifications: ['link', 'metadata', 'body'],
  knowledge_source_bindings: ['owner_draft_id', 'metadata']
};
const PROTECTED_DEPENDENCIES = new Set([
  'tenants', 'users', 'auth_identities', 'auth_sessions', 'faculties', 'subjects',
  'academic_periods', 'subject_offerings', 'class_sections', 'enrollments',
  'files', 'knowledge_sources', 'knowledge_chunks', 'curriculum_catalog_sources',
  'tenant_ai_configs', 'ai_quota_purpose_usage', 'ai_quota_reservations',
  'ai_quota_window_usage', 'ai_usage_rollups', 'audit_events', 'security_audit_events'
]);
const PROFILE_TABLE = 'learning_profiles';
const RESET_APP_NAME = 'andina-pedagogical-scoped-reset';
const NON_REFERENCE_KEY_COLUMNS = new Set(['tenant_id','subject_id','offering_scope_key','profile_id','user_id','student_id','teacher_id','created_by_id','updated_by_id','approved_by_id']);
const RESET_INPUT_FILES = [
  'db/migrations/0139_pedagogical_n_to_m_model.sql',
  'db/datasets/andina/pedagogical-curricula.json',
  'db/datasets/andina/academic-baseline.json',
  'scripts/seed-andina-pedagogical.cjs',
  'scripts/seed-andina-academic.cjs',
  'scripts/reset-andina-pedagogical.cjs',
  'scripts/migrate-db.cjs'
];

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function inputFingerprints(){
  return Object.fromEntries(RESET_INPUT_FILES.map(file=>[file,sha256(fs.readFileSync(path.join(ROOT,file)))]));
}
function sourceRevision(){
  const commit=spawnSync('git',['-C',ROOT,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true});
  const branch=spawnSync('git',['-C',ROOT,'branch','--show-current'],{encoding:'utf8',windowsHide:true});
  if(commit.status!==0||branch.status!==0)throw Object.assign(new Error('No se pudo identificar la línea base Git para el manifiesto.'),{code:'PEDAGOGY_RESET_GIT_IDENTITY_MISSING'});
  return {commit:commit.stdout.trim(),branch:branch.stdout.trim()};
}
const quote = value => `"${String(value).replace(/"/g, '""')}"`;
const qualified = (schema, table) => `${quote(schema)}.${quote(table)}`;
const rowKey = (row, columns) => stable(columns.map(column => row[column]));
function refsIn(value, ids) {
  if (value === null || value === undefined) return false;
  const wanted = ids instanceof Set ? ids : new Set(ids.filter(Boolean).map(String));
  if (!wanted.size) return false;
  if (Array.isArray(value)) return value.some(item => refsIn(item, wanted));
  if (typeof value === 'object') return Object.values(value).some(item => refsIn(item, wanted));
  if (typeof value !== 'string') return false;
  if (wanted.has(value)) return true;
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return refsIn(JSON.parse(trimmed), wanted); } catch { /* plain-text snapshot */ }
  }
  const isIdCharacter = character => /[A-Za-z0-9_-]/.test(character || '');
  for (const id of wanted) {
    let offset = value.indexOf(id);
    while (offset >= 0) {
      const before = value[offset - 1];
      const after = value[offset + id.length];
      if (!isIdCharacter(before) && !isIdCharacter(after)) return true;
      offset = value.indexOf(id, offset + 1);
    }
  }
  return false;
}

async function fileChecksums(pool, tenantId) {
  const files = (await pool.query(`SELECT id,filename,size_bytes,sha256,storage_key FROM files WHERE tenant_id=$1 ORDER BY id`, [tenantId])).rows;
  if (!files.length) return [];
  const { LocalDiskBlobStore, decryptBuffer } = await import('../apps/api/dist/application/files/index.js');
  const storagePath = process.env.BLOB_STORAGE_PATH || path.resolve(ROOT, 'storage/blobs');
  const store = new LocalDiskBlobStore(storagePath);
  const result = [];
  for (const file of files) {
    const bytes = decryptBuffer(await store.get(file.storage_key));
    const digest = sha256(bytes);
    if (file.sha256 && String(file.sha256).trim() !== digest) {
      throw Object.assign(new Error(`El archivo fuente ${file.id} no supera la verificación de integridad.`), { code: 'PEDAGOGY_SOURCE_HASH_MISMATCH' });
    }
    if (bytes.length !== Number(file.size_bytes)) {
      throw Object.assign(new Error(`El archivo fuente ${file.id} tiene un tamaño distinto al registro protegido.`), { code: 'PEDAGOGY_SOURCE_SIZE_MISMATCH' });
    }
    result.push({ id: file.id, filename: file.filename, sizeBytes: Number(file.size_bytes), sha256: digest });
  }
  return result;
}

async function tableMetadata(pool) {
  const tables = await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`);
  const primaryKeys = await pool.query(`SELECT c.relname table_name,array_agg(a.attname::text ORDER BY k.ord) columns
      FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ord)
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum
      WHERE n.nspname='public' AND i.indisprimary GROUP BY c.relname`);
  const foreignKeys = await pool.query(`SELECT child.relname child_table,parent.relname parent_table,
        array_agg(child_col.attname::text ORDER BY keys.ord) child_columns,
        array_agg(parent_col.attname::text ORDER BY keys.ord) parent_columns,
        c.conname,constraint_schema.nspname child_schema
      FROM pg_constraint c
      JOIN pg_class child ON child.oid=c.conrelid
      JOIN pg_namespace constraint_schema ON constraint_schema.oid=child.relnamespace
      JOIN pg_class parent ON parent.oid=c.confrelid
      JOIN pg_namespace parent_schema ON parent_schema.oid=parent.relnamespace
      CROSS JOIN LATERAL unnest(c.conkey,c.confkey) WITH ORDINALITY keys(child_attnum,parent_attnum,ord)
      JOIN pg_attribute child_col ON child_col.attrelid=child.oid AND child_col.attnum=keys.child_attnum
      JOIN pg_attribute parent_col ON parent_col.attrelid=parent.oid AND parent_col.attnum=keys.parent_attnum
      WHERE c.contype='f' AND constraint_schema.nspname='public' AND parent_schema.nspname='public'
      GROUP BY child.relname,parent.relname,c.conname,constraint_schema.nspname`);
  const columns = new Map();
  for (const table of tables.rows.map(row => row.table_name)) {
    columns.set(table, new Set((await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1`, [table])).rows.map(row => row.column_name)));
  }
  return {
    tables: tables.rows.map(row => row.table_name),
    columns,
    pks: new Map(primaryKeys.rows.map(row => [row.table_name, row.columns])),
    fks: foreignKeys.rows
  };
}

function rowDigest(row, columns, table) {
  const omitted = table === PROFILE_TABLE ? new Set(['overall_mastery_percentage', 'updated_at']) : new Set();
  const projection = Object.fromEntries(columns.filter(column => !omitted.has(column)).sort().map(column => [column, row[column]]));
  return sha256(stable(projection));
}

async function survivorSnapshots(pool, metadata, targets) {
  const snapshots = [];
  for (const table of metadata.tables) {
    if (!metadata.columns.get(table)?.has('tenant_id') || !metadata.pks.has(table)) continue;
    const columns = [...metadata.columns.get(table)].sort();
    const targetRows = targets.get(table) || new Map();
    const rows = await readRows(pool, table, 'tenant_id IS NOT NULL');
    const survivors = [];
    for (const row of rows) {
      if (targetRows.has(rowKey(row, metadata.pks.get(table)))) continue;
      survivors.push({ key: Object.fromEntries(metadata.pks.get(table).map(column => [column, row[column]])), digest: rowDigest(row, columns, table) });
    }
    if (survivors.length) snapshots.push({ table, columns, rows: survivors });
  }
  return snapshots;
}

async function verifySurvivorSnapshots(pool, snapshots, alias = {}) {
  const metadata = await tableMetadata(pool);
  for (const snapshot of snapshots) {
    const table = alias[snapshot.table] || snapshot.table;
    if (!metadata.pks.has(table)) throw Object.assign(new Error(`Desapareció una tabla con datos fuera del alcance: ${snapshot.table}.`), { code: 'PEDAGOGY_RESET_SURVIVOR_TABLE_MISSING' });
    const rows = await readRows(pool, table, 'tenant_id IS NOT NULL');
    const byKey = new Map(rows.map(row => [rowKey(row, metadata.pks.get(table)), row]));
    for (const expected of snapshot.rows) {
      const key = rowKey(expected.key, metadata.pks.get(table));
      const actual = byKey.get(key);
      if (!actual) throw Object.assign(new Error(`Desapareció un registro fuera del alcance en ${snapshot.table}.`), { code: 'PEDAGOGY_RESET_SURVIVOR_MISSING' });
      const available = snapshot.columns.filter(column => metadata.columns.get(table).has(column));
      if (available.length !== snapshot.columns.length || rowDigest(actual, snapshot.columns, table) !== expected.digest) {
        throw Object.assign(new Error(`Cambió un registro fuera del alcance en ${snapshot.table}.`), { code: 'PEDAGOGY_RESET_SURVIVOR_CHANGED' });
      }
    }
  }
}

async function globalSnapshots(pool, metadata) {
  const snapshots=[];
  for(const table of metadata.tables){
    if(table==='schema_migrations'||metadata.columns.get(table)?.has('tenant_id'))continue;
    const rows=await readRows(pool,table,'TRUE');
    if(!rows.length)continue;
    if(metadata.pks.has(table)){
      const columns=[...metadata.columns.get(table)].sort();
      snapshots.push({table,columns,rows:rows.map(row=>({key:Object.fromEntries(metadata.pks.get(table).map(column=>[column,row[column]])),digest:rowDigest(row,columns,table)}))});
    }else{
      const columns=[...metadata.columns.get(table)].sort();
      snapshots.push({table,columns,rowCount:rows.length,digest:sha256(rows.map(row=>stable(Object.fromEntries(columns.map(column=>[column,row[column]])))).sort().join('\n'))});
    }
  }
  return snapshots;
}

async function verifyGlobalSnapshots(pool,snapshots){
  const metadata=await tableMetadata(pool);
  for(const snapshot of snapshots){
    if(!metadata.columns.has(snapshot.table))throw Object.assign(new Error(`Desapareció una tabla global fuera del alcance: ${snapshot.table}.`),{code:'PEDAGOGY_RESET_GLOBAL_TABLE_MISSING'});
    const rows=await readRows(pool,snapshot.table,'TRUE');
    if(snapshot.rows){
      if(!metadata.pks.has(snapshot.table))throw Object.assign(new Error(`Cambió la clave de una tabla global: ${snapshot.table}.`),{code:'PEDAGOGY_RESET_GLOBAL_KEY_CHANGED'});
      const available=snapshot.columns.filter(column=>metadata.columns.get(snapshot.table).has(column));
      if(available.length!==snapshot.columns.length)throw Object.assign(new Error(`Cambió una columna de datos globales en ${snapshot.table}.`),{code:'PEDAGOGY_RESET_GLOBAL_SCHEMA_CHANGED'});
      const byKey=new Map(rows.map(row=>[rowKey(row,metadata.pks.get(snapshot.table)),row]));
      for(const expected of snapshot.rows){
        const actual=byKey.get(rowKey(expected.key,metadata.pks.get(snapshot.table)));
        if(!actual||rowDigest(actual,snapshot.columns,snapshot.table)!==expected.digest)throw Object.assign(new Error(`Cambió un registro global fuera del alcance en ${snapshot.table}.`),{code:'PEDAGOGY_RESET_GLOBAL_ROW_CHANGED'});
      }
    }else{
      const columns=snapshot.columns.filter(column=>metadata.columns.get(snapshot.table).has(column));
      const digest=sha256(rows.map(row=>stable(Object.fromEntries(columns.map(column=>[column,row[column]])))).sort().join('\n'));
      if(columns.length!==snapshot.columns.length||rows.length!==snapshot.rowCount||digest!==snapshot.digest)throw Object.assign(new Error(`Cambió una tabla global sin clave primaria: ${snapshot.table}.`),{code:'PEDAGOGY_RESET_GLOBAL_TABLE_CHANGED'});
    }
  }
}

async function readRows(pool, table, where, values=[]) {
  return (await pool.query(`SELECT to_jsonb(t) AS row FROM public.${quote(table)} t WHERE ${where}`, values)).rows.map(result => result.row);
}

function makeTargets(metadata) {
  return new Map(metadata.tables.map(table => [table, new Map()]));
}

function addTarget(targets, metadata, table, row, fromTable='root') {
  if (!row || !metadata.pks.has(table)) throw Object.assign(new Error(`No se puede representar con clave primaria el registro dependiente de ${fromTable} en ${table}.`), { code: 'PEDAGOGY_RESET_UNKEYED_DEPENDENCY' });
  if (row.tenant_id && row.tenant_id !== TENANT) throw Object.assign(new Error(`La fila ${table} cruza tenant desde ${fromTable}; se bloquea la purga.`), { code: 'PEDAGOGY_RESET_CROSS_TENANT_DEPENDENCY' });
  if (!row.tenant_id) throw Object.assign(new Error(`La dependencia ${table} no acredita tenant propio; se bloquea la purga selectiva.`), { code: 'PEDAGOGY_RESET_UNSCOPED_DEPENDENCY' });
  if (PROTECTED_DEPENDENCIES.has(table)) throw Object.assign(new Error(`La dependencia ${table} está protegida; el reset no puede borrarla.`), { code: 'PEDAGOGY_RESET_PROTECTED_DEPENDENCY' });
  const key = rowKey(row, metadata.pks.get(table));
  const tableRows = targets.get(table);
  if (tableRows.has(key)) return false;
  tableRows.set(key, row);
  return true;
}

async function scanJsonTable(pool, metadata, targets, table, matchIds, extraWhere='') {
  if (!metadata.columns.has(table) || !metadata.pks.has(table)) return [];
  const fields = (JSON_FIELDS[table] || []).filter(field => metadata.columns.get(table).has(field));
  if (!fields.length) return [];
  const scoped = metadata.columns.get(table).has('tenant_id');
  const where = scoped ? `tenant_id IS NOT NULL${extraWhere ? ` AND (${extraWhere})` : ''}` : extraWhere || 'TRUE';
  const rows = await readRows(pool, table, where);
  const matched = [];
  for (const row of rows) {
    if (fields.some(field => refsIn(row[field], matchIds))) {
      if (!scoped || row.tenant_id !== TENANT) throw Object.assign(new Error(`La referencia JSON de ${table} no se puede atribuir exclusivamente a ${TENANT}.`), { code: 'PEDAGOGY_RESET_UNSCOPED_JSON_REFERENCE' });
      if (addTarget(targets, metadata, table, row)) matched.push(row);
    }
  }
  return matched;
}

async function deriveFkClosure(pool, metadata, targets) {
  const queue = [];
  for (const [table, rows] of targets) for (const row of rows.values()) queue.push({ table, row });
  const seen = new Set();
  while (queue.length) {
    const { table: parentTable, row: parent } = queue.shift();
    const parentKey = `${parentTable}:${rowKey(parent, metadata.pks.get(parentTable))}`;
    if (seen.has(parentKey)) continue;
    seen.add(parentKey);
    for (const fk of metadata.fks.filter(item => item.parent_table === parentTable)) {
      const values = fk.parent_columns.map(column => parent[column]);
      if (values.some(value => value === null || value === undefined)) continue;
      const predicate = fk.child_columns.map((column,index) => `${quote(column)} IS NOT DISTINCT FROM $${index+1}`).join(' AND ');
      const children = await readRows(pool, fk.child_table, predicate, values);
      for (const child of children) {
        if (child.tenant_id && child.tenant_id !== TENANT) throw Object.assign(new Error(`La FK ${fk.conname} cruza el tenant ${TENANT} hacia ${child.tenant_id}.`), { code: 'PEDAGOGY_RESET_CROSS_TENANT_DEPENDENCY' });
        if (addTarget(targets, metadata, fk.child_table, child, parentTable)) queue.push({ table: fk.child_table, row: child });
      }
    }
  }
}

function targetPkValues(targets, metadata) {
  const result = {};
  for (const [table, rows] of targets) if (rows.size) {
    result[table] = [...rows.values()].map(row => Object.fromEntries(metadata.pks.get(table).map(column => [column,row[column]])));
  }
  return result;
}

function dependencyOrder(targets, metadata) {
  const nodes = new Map();
  const outgoing = new Map();
  const incomingCount = new Map();
  const idFor = (table,row) => `${table}:${rowKey(row,metadata.pks.get(table))}`;
  for (const [table,rows] of targets) for (const row of rows.values()) {
    const id=idFor(table,row);nodes.set(id,{table,row});outgoing.set(id,new Set());incomingCount.set(id,0);
  }
  for (const fk of metadata.fks) {
    const parents=targets.get(fk.parent_table);const children=targets.get(fk.child_table);
    if(!parents?.size||!children?.size)continue;
    const index=new Map();
    for(const parent of parents.values())index.set(stable(fk.parent_columns.map(col=>parent[col])),idFor(fk.parent_table,parent));
    for(const child of children.values()){
      const parentId=index.get(stable(fk.child_columns.map(col=>child[col])));
      const childId=idFor(fk.child_table,child);
      // A delete order must visit the FK child before its parent.
      if(parentId&&parentId!==childId&&!outgoing.get(childId).has(parentId)){outgoing.get(childId).add(parentId);incomingCount.set(parentId,incomingCount.get(parentId)+1)}
      if(parentId&&parentId===childId){outgoing.get(parentId).add(childId);incomingCount.set(childId,incomingCount.get(childId)+1)}
    }
  }
  const ready=[...nodes.keys()].filter(id=>incomingCount.get(id)===0);
  const order=[];
  while(ready.length){const id=ready.pop();order.push(nodes.get(id));for(const next of outgoing.get(id)){incomingCount.set(next,incomingCount.get(next)-1);if(incomingCount.get(next)===0)ready.push(next)}}
  if(order.length!==nodes.size){const cycle=[...nodes.keys()].filter(id=>incomingCount.get(id)>0).map(id=>nodes.get(id).table);throw Object.assign(new Error(`Dependencias cíclicas sin orden seguro: ${[...new Set(cycle)].join(', ')}.`),{code:'PEDAGOGY_RESET_FK_CYCLE'})}
  return order;
}

async function buildManifest(pool, { expectedDatabase = 'plataforma_pedagogica' } = {}) {
  const targetInfo=(await pool.query(`SELECT current_database() database,inet_server_addr()::text host,inet_server_port() port`)).rows[0];
  if(targetInfo.database!==expectedDatabase||!['127.0.0.1/32','127.0.0.1'].includes(targetInfo.host)||![5432,5433].includes(Number(targetInfo.port))) throw Object.assign(new Error(`Destino bloqueado: se esperaba ${expectedDatabase} en loopback.`),{code:'PEDAGOGY_RESET_TARGET_BLOCKED'});
  const migration=(await pool.query(`SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1`)).rows[0]?.version;
  if(migration!=='0138_curriculum_import_outbox_allowlist') throw Object.assign(new Error(`Se esperaba el esquema anterior a 0139; última migración: ${migration||'desconocida'}.`),{code:'PEDAGOGY_RESET_SCHEMA_STATE'});
  const metadata=await tableMetadata(pool);
  const tenant=(await pool.query('SELECT id,status FROM tenants WHERE id=$1',[TENANT])).rows[0];
  if(!tenant||tenant.status!=='ACTIVE')throw Object.assign(new Error('Universidad Andina no existe o no está activa.'),{code:'PEDAGOGY_RESET_TENANT_MISSING'});
  const courseSubjects=new Set(require('../db/datasets/andina/pedagogical-curricula.json').courses.map(course=>course.subjectId));
  const targets=makeTargets(metadata);
  const subjectIds=new Set();
  for(const table of ROOT_TABLES){
    for(const row of await readRows(pool,table,'tenant_id=$1',[TENANT])){
      if(!courseSubjects.has(row.subject_id))throw Object.assign(new Error(`La materia ${row.subject_id} no está cubierta por el seed reconstruido; no se purga.`),{code:'PEDAGOGY_RESET_SEED_COVERAGE_GAP'});
      subjectIds.add(row.subject_id);addTarget(targets,metadata,table,row);
    }
  }
  if(![...courseSubjects].every(subjectId=>subjectIds.has(subjectId)))throw Object.assign(new Error('El manifiesto contiene una materia sin currículo actual; se requiere revisar la cobertura antes del corte.'),{code:'PEDAGOGY_RESET_SEED_SCOPE_MISMATCH'});
  const rootIds=[...ROOT_TABLES.flatMap(table=>[...targets.get(table).values()].map(row=>row.id))];
  const rootSet=new Set(rootIds);
  const oldJoinRows=await readRows(pool,'workshop_item_curriculum','tenant_id=$1',[TENANT]);
  const linkedWorkshopIds=new Set(oldJoinRows.filter(row=>[row.competency_id,row.objective_id,row.concept_id].some(id=>rootSet.has(id))).map(row=>row.workshop_id));
  for(const row of oldJoinRows)addTarget(targets,metadata,'workshop_item_curriculum',row);
  for(const row of await readRows(pool,'workshops','tenant_id=$1',[TENANT]))if(linkedWorkshopIds.has(row.id)||refsIn(row.config,rootIds))addTarget(targets,metadata,'workshops',row);
  for(const row of await readRows(pool,'workshop_drafts','tenant_id=$1',[TENANT]))if(targets.get('workshops').has(stable([row.id]))||linkedWorkshopIds.has(row.source_workshop_id)||Object.values(JSON_FIELDS.workshop_drafts).some(field=>refsIn(row[field],rootIds)))addTarget(targets,metadata,'workshop_drafts',row);
  const subjectList=[...subjectIds];
  for(const row of await readRows(pool,'curriculum_import_operations','tenant_id=$1 AND subject_id=ANY($2::varchar[])',[TENANT,subjectList]))addTarget(targets,metadata,'curriculum_import_operations',row);
  for(const row of await readRows(pool,'analytics_section_competencies','tenant_id=$1 AND competency_id=ANY($2::varchar[])',[TENANT,[...targets.get('competencies').values()].map(row=>row.id)]))addTarget(targets,metadata,'analytics_section_competencies',row);
  const referenceIds = () => {
    const ids = new Set(rootIds);
    for (const [table, rows] of targets) for (const row of rows.values()) {
      for (const column of metadata.pks.get(table) || []) if (!NON_REFERENCE_KEY_COLUMNS.has(column) && typeof row[column] === 'string') ids.add(row[column]);
    }
    return ids;
  };
  let changed = true;
  while (changed) {
    changed = false;
    const ids = referenceIds();
    for (const table of Object.keys(JSON_FIELDS)) {
      const found = await scanJsonTable(pool, metadata, targets, table, ids);
      if (found.length) changed = true;
    }
    const before = [...targets.values()].reduce((sum, rows) => sum + rows.size, 0);
    await deriveFkClosure(pool,metadata,targets);
    const after = [...targets.values()].reduce((sum, rows) => sum + rows.size, 0);
    if (after > before) changed = true;
  }
  const refIds = referenceIds();

  // pg-boss has no tenant column. A job is selected only when its payload names
  // a unique affected ID and explicitly identifies Andina; ambiguous matches block.
  const bossRows=[];
  const bossExists=(await pool.query(`SELECT to_regclass('pgboss.job') relation`)).rows[0].relation;
  if(bossExists){
    const jobs=(await pool.query(`SELECT to_jsonb(j) AS row FROM pgboss.job j WHERE name=ANY($1::text[])`,[['andina_authoring_curriculum_import','andina_authoring_evaluate_evidence','andina_authoring_generation','andina_authoring_reinforcement_validation_ready']])).rows.map(x=>x.row);
    for(const job of jobs){
      if(!refsIn(job.data,[...refIds]))continue;
      const namesTenant = value => {
        if (!value || typeof value !== 'object') return false;
        if (Array.isArray(value)) return value.some(namesTenant);
        return Object.entries(value).some(([key, child]) => (['tenantId','tenant_id','institutionId','institution_id'].includes(key) && child === TENANT) || namesTenant(child));
      };
      if(!namesTenant(job.data))throw Object.assign(new Error(`pg-boss job ${job.id} menciona IDs afectados sin un campo tenant explícito.`),{code:'PEDAGOGY_RESET_AMBIGUOUS_JOB'});
      if(job.state==='active')throw Object.assign(new Error(`pg-boss job ${job.id} está activo; detén/drena el worker antes de purgar.`),{code:'PEDAGOGY_RESET_ACTIVE_JOB'});
      bossRows.push({table:'pgboss.job',id:job.id,name:job.name,state:job.state});
    }
    const archiveExists=(await pool.query(`SELECT to_regclass('pgboss.archive') relation`)).rows[0].relation;
    if(archiveExists){
      const archived=(await pool.query(`SELECT to_jsonb(j) AS row FROM pgboss.archive j WHERE name=ANY($1::text[])`,[['andina_authoring_curriculum_import','andina_authoring_evaluate_evidence','andina_authoring_generation','andina_authoring_reinforcement_validation_ready']])).rows.map(x=>x.row);
      for(const job of archived){
        if(!refsIn(job.data,[...refIds]))continue;
        const namesTenant=value=>value&&typeof value==='object'&&(Array.isArray(value)?value.some(namesTenant):Object.entries(value).some(([key,child])=>(['tenantId','tenant_id','institutionId','institution_id'].includes(key)&&child===TENANT)||namesTenant(child)));
        if(!namesTenant(job.data))throw Object.assign(new Error(`pg-boss archive ${job.id} menciona IDs afectados sin un campo tenant explícito.`),{code:'PEDAGOGY_RESET_AMBIGUOUS_JOB'});
        bossRows.push({table:'pgboss.archive',id:job.id,name:job.name,state:job.state});
      }
    }
  }

  const outside=await pool.query(`SELECT t.id tenant,
    (SELECT count(*) FROM competencies x WHERE x.tenant_id=t.id)+
    (SELECT count(*) FROM concepts x WHERE x.tenant_id=t.id)+
    (SELECT count(*) FROM learning_objectives x WHERE x.tenant_id=t.id)+
    (SELECT count(*) FROM achievement_criteria x WHERE x.tenant_id=t.id)+
    (SELECT count(*) FROM workshop_item_curriculum x WHERE x.tenant_id=t.id) legacy_rows
    FROM tenants t WHERE t.id<>$1 AND (
      EXISTS(SELECT 1 FROM competencies x WHERE x.tenant_id=t.id) OR
      EXISTS(SELECT 1 FROM concepts x WHERE x.tenant_id=t.id) OR
      EXISTS(SELECT 1 FROM learning_objectives x WHERE x.tenant_id=t.id) OR
      EXISTS(SELECT 1 FROM achievement_criteria x WHERE x.tenant_id=t.id) OR
      EXISTS(SELECT 1 FROM workshop_item_curriculum x WHERE x.tenant_id=t.id)) ORDER BY t.id`,[TENANT]);
  if(outside.rowCount)throw Object.assign(new Error(`Hay modelo curricular antiguo fuera del alcance (${outside.rows.map(row=>row.tenant).join(', ')}); la migración global queda bloqueada.`),{code:'PEDAGOGY_RESET_GLOBAL_DDL_BLOCKED'});

  const profiles=(targets.get('competency_mastery_records')?.size)
    ? [...new Set([...targets.get('competency_mastery_records').values()].map(row=>row.profile_id))]
    : [];
  const profileUpdates=[];
  for(const profileId of profiles){
    const targeted=targets.get('competency_mastery_records');
    const allMastery=await readRows(pool,'competency_mastery_records','tenant_id=$1 AND profile_id=$2',[TENANT,profileId]);
    const remaining=allMastery.filter(row=>!targeted.has(rowKey(row,metadata.pks.get('competency_mastery_records'))));
    const levels=remaining.map(row=>row.current_level===null?0:Number(row.current_level));
    profileUpdates.push({profileId,remainingRecords:levels.length,overallMasteryPercentage:levels.length?Math.round(levels.reduce((a,b)=>a+(b/3)*100,0)/levels.length):0});
  }
  const fileHashes=await fileChecksums(pool,TENANT);
  const survivorState=await survivorSnapshots(pool,metadata,targets);
  const globalState=await globalSnapshots(pool,metadata);
  const inputs=inputFingerprints();
  const git=sourceRevision();
  const protectedState=survivorState.filter(snapshot=>PROTECTED_TABLES.includes(snapshot.table)).map(snapshot=>({table:snapshot.table,rows:snapshot.rows.length,digest:sha256(stable(snapshot.rows))}));
  const outsideTarget=(await pool.query(`SELECT id FROM tenants WHERE id<>$1 ORDER BY id`,[TENANT])).rows.map(row=>row.id);
  const keys=targetPkValues(targets,metadata);
  const rows=Object.fromEntries(Object.entries(keys).map(([table,values])=>[table,values.length]));
  if(keys.files||keys.knowledge_sources||keys.knowledge_chunks||keys.curriculum_catalog_sources)throw Object.assign(new Error('El manifiesto alcanzó archivos o fuentes protegidas; se bloquea el reset.'),{code:'PEDAGOGY_RESET_SOURCE_DEPENDENCY'});
  const deleteRows=dependencyOrder(targets,metadata).map(({table,row})=>({table,key:Object.fromEntries(metadata.pks.get(table).map(column=>[column,row[column]]))}));
  for(const job of bossRows)deleteRows.unshift({table:job.table,key:{id:job.id}});
  return {
    manifestVersion:1,
    target:{database:targetInfo.database,host:targetInfo.host,port:Number(targetInfo.port),tenantId:TENANT,lastMigration:migration},
    source:{...git,inputFingerprints:inputs},
    courseSubjects:[...subjectIds].sort(),
    rootCounts:Object.fromEntries(ROOT_TABLES.map(table=>[table,targets.get(table).size])),
    workshops:[...targets.get('workshops').values()].map(row=>({id:row.id,title:row.title})),
    tableCounts:rows,
    targetKeys:keys,
    retiredReferenceIds:[...refIds].sort(),
    deleteRows,
    profileUpdates,
    pgBossJobs:bossRows,
    protectedTenantIds:outsideTarget,
    protectedState,
    survivorState,
    globalState,
    sourceFiles:fileHashes,
    sourceFilesDeleted:0,
    createdAtUtc:new Date().toISOString()
  };
}

function manifestBody(manifest) { const {manifestSha256,...body}=manifest;return body; }
function hashManifest(manifest) { const body={...manifestBody(manifest)};delete body.createdAtUtc;return sha256(stable(body)); }

async function otherDatabaseClients(pool) {
  const rows=(await pool.query(`SELECT pid,application_name,state FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend' AND application_name<>$1`,[RESET_APP_NAME])).rows;
  if(rows.length)throw Object.assign(new Error(`Hay ${rows.length} conexión(es) a la base local; cierra la API, workers y clientes antes del corte.`),{code:'PEDAGOGY_RESET_DATABASE_IN_USE'});
}

async function deleteExact(client, table, key, metadata) {
  let schema='public';let name=table;
  if(table==='pgboss.job'||table==='pgboss.archive'){schema='pgboss';name=table.split('.')[1];}
  const columns=Object.keys(key);
  const predicate=columns.map((column,index)=>`${quote(column)} IS NOT DISTINCT FROM $${index+1}`).join(' AND ');
  const result=await client.query(`DELETE FROM ${qualified(schema,name)} WHERE ${predicate}`,columns.map(column=>key[column]));
  if(result.rowCount!==1)throw Object.assign(new Error(`La fila objetivo ${table} desapareció o no es única; la transacción se revierte.`),{code:'PEDAGOGY_RESET_ROW_CHANGED'});
  return result.rowCount;
}

async function assertNoLegacyReferences(pool, targetIds) {
  const metadata=await tableMetadata(pool);
  for(const table of Object.keys(JSON_FIELDS)){
    if(!metadata.columns.has(table)||!metadata.pks.has(table))continue;
    const fields=JSON_FIELDS[table].filter(field=>metadata.columns.get(table).has(field));
    if(!fields.length||!metadata.columns.get(table).has('tenant_id'))continue;
    const rows=await readRows(pool,table,'tenant_id=$1',[TENANT]);
    if(rows.some(row=>fields.some(field=>refsIn(row[field],targetIds))))throw Object.assign(new Error(`Quedó una referencia JSON activa a IDs retirados en ${table}.`),{code:'PEDAGOGY_RESET_RESIDUAL_JSON_REFERENCE'});
  }
  const bossExists=(await pool.query(`SELECT to_regclass('pgboss.job') relation`)).rows[0].relation;
  if(bossExists){
    for(const table of ['pgboss.job','pgboss.archive']){
      const exists=(await pool.query('SELECT to_regclass($1) relation',[table])).rows[0].relation;
      if(!exists)continue;
      const rows=(await pool.query(`SELECT to_jsonb(j) AS row FROM ${table} j WHERE name=ANY($1::text[])`,[['andina_authoring_curriculum_import','andina_authoring_evaluate_evidence','andina_authoring_generation','andina_authoring_reinforcement_validation_ready']])).rows.map(x=>x.row);
      if(rows.some(row=>refsIn(row.data,targetIds)))throw Object.assign(new Error(`Quedó un trabajo pg-boss con referencias retiradas en ${table}.`),{code:'PEDAGOGY_RESET_RESIDUAL_JOB'});
    }
  }
}

async function verifyRebuilt(pool, manifest) {
  if(stable(inputFingerprints())!==stable(manifest.source?.inputFingerprints))throw Object.assign(new Error('Cambió un archivo del procedimiento entre el dry-run y la verificación final.'),{code:'PEDAGOGY_RESET_INPUT_CHANGED'});
  const migration=(await pool.query("SELECT version FROM schema_migrations WHERE version='0139_pedagogical_n_to_m_model'")).rowCount;
  if(!migration)throw Object.assign(new Error('La migración pedagógica 0139 no está aplicada.'),{code:'PEDAGOGY_RESET_MIGRATION_MISSING'});
  const metadata=await tableMetadata(pool);
  if(metadata.pks.has('workshop_item_curriculum')||metadata.columns.get('concepts').has('competency_id')
      ||metadata.columns.get('learning_objectives').has('competency_id')||metadata.columns.get('curriculum_criteria').has('competency_id')){
    throw Object.assign(new Error('El esquema nuevo conserva estructura curricular retirada.'),{code:'PEDAGOGY_RESET_LEGACY_SCHEMA_PRESENT'});
  }
  const outside=(await pool.query(`SELECT id FROM tenants WHERE id<>$1 ORDER BY id`,[TENANT])).rows.map(row=>row.id);
  if(stable(outside)!==stable(manifest.protectedTenantIds))throw Object.assign(new Error('Cambió el conjunto de tenants fuera del alcance.'),{code:'PEDAGOGY_RESET_TENANT_SET_CHANGED'});
  await verifySurvivorSnapshots(pool,manifest.survivorState,{achievement_criteria:'curriculum_criteria'});
  await verifyGlobalSnapshots(pool,manifest.globalState);
  const files=await fileChecksums(pool,TENANT);
  if(sha256(stable(files))!==sha256(stable(manifest.sourceFiles)))throw Object.assign(new Error('Cambió el contenido o metadato de un archivo fuente preservado.'),{code:'PEDAGOGY_RESET_SOURCE_CHANGED'});
  await assertNoLegacyReferences(pool,manifest.retiredReferenceIds);

  const data=require('../db/datasets/andina/pedagogical-curricula.json');
  const relationSpecs=[
    ['competency_concepts',course=>course.concepts.reduce((n,row)=>n+(row.competencyIds||[]).length,0)],
    ['objective_competencies',course=>course.learningObjectives.reduce((n,row)=>n+(row.competencyIds||[]).length,0)],
    ['objective_concepts',course=>course.learningObjectives.reduce((n,row)=>n+(row.conceptIds||[]).length,0)],
    ['criterion_competencies',course=>course.curriculumCriteria.reduce((n,row)=>n+(row.competencyIds||[]).length,0)],
    ['criterion_objectives',course=>course.curriculumCriteria.reduce((n,row)=>n+(row.objectiveIds||[]).length,0)],
    ['criterion_concepts',course=>course.curriculumCriteria.reduce((n,row)=>n+(row.conceptIds||[]).length+(row.contextConceptIds||[]).length,0)]
  ];
  const courses=[];
  for(const course of data.courses){
    const scope='NULL:LEGACY_TEMPLATE';
    const expected={competencies:course.competencies.length,concepts:course.concepts.length,learning_objectives:course.learningObjectives.length,curriculum_criteria:course.curriculumCriteria.length};
    const actual={};
    for(const [table,count] of Object.entries(expected)){
      const result=await pool.query(`SELECT count(*)::int count FROM public.${quote(table)} WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,[TENANT,course.subjectId,scope]);
      actual[table]=result.rows[0].count;
      if(actual[table]!==count)throw Object.assign(new Error(`Conteo curricular distinto al seed en ${table}/${course.subjectId}: ${actual[table]} != ${count}.`),{code:'PEDAGOGY_RESET_SEED_COUNT_MISMATCH'});
    }
    const relations={};
    for(const [table,expectedCount] of relationSpecs){
      const actualCount=(await pool.query(`SELECT count(*)::int count FROM public.${quote(table)} WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='ACTIVE'`,[TENANT,course.subjectId,scope])).rows[0].count;
      const expectedValue=expectedCount(course);relations[table]={expected:expectedValue,actual:actualCount};
      if(actualCount!==expectedValue)throw Object.assign(new Error(`Relaciones distintas al seed en ${table}/${course.subjectId}: ${actualCount} != ${expectedValue}.`),{code:'PEDAGOGY_RESET_RELATION_COUNT_MISMATCH'});
    }
    const policy=(await pool.query(`SELECT count(*)::int count FROM pedagogical_policy_versions WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,[TENANT,course.subjectId,scope])).rows[0].count;
    if(policy!==1)throw Object.assign(new Error(`Se esperaba una política versionada para ${course.subjectId}.`),{code:'PEDAGOGY_RESET_POLICY_MISSING'});
    courses.push({subjectId:course.subjectId,entities:actual,relations,policyVersions:policy});
  }
  const orphanChecks=await pool.query(`
    SELECT 'objective_competencies' relation,count(*)::int orphans FROM objective_competencies r
      LEFT JOIN competencies p ON p.tenant_id=r.tenant_id AND p.subject_id=r.subject_id AND p.offering_scope_key=r.offering_scope_key AND p.id=r.competency_id WHERE p.id IS NULL
    UNION ALL SELECT 'objective_concepts',count(*)::int FROM objective_concepts r
      LEFT JOIN concepts p ON p.tenant_id=r.tenant_id AND p.subject_id=r.subject_id AND p.offering_scope_key=r.offering_scope_key AND p.id=r.concept_id WHERE p.id IS NULL
    UNION ALL SELECT 'criterion_objectives',count(*)::int FROM criterion_objectives r
      LEFT JOIN learning_objectives p ON p.tenant_id=r.tenant_id AND p.subject_id=r.subject_id AND p.offering_scope_key=r.offering_scope_key AND p.id=r.objective_id WHERE p.id IS NULL`);
  if(orphanChecks.rows.some(row=>row.orphans!==0))throw Object.assign(new Error('La reconstrucción contiene relaciones huérfanas.'),{code:'PEDAGOGY_RESET_ORPHAN_RELATION'});
  return {schema:'0139_pedagogical_n_to_m_model',courses,orphans:orphanChecks.rows};
}

async function runCli(argv=process.argv.slice(2),env=process.env){
  const dry=argv.includes('--dry-run'),apply=argv.includes('--apply'),verify=argv.includes('--verify'),local=argv.includes('--local');
  const rehearsal=argv.includes('--rehearsal');
  const value=name=>{const index=argv.indexOf(name);return index<0?'':String(argv[index+1]||'')};
  const modeCount=[dry,apply,verify].filter(Boolean).length;
  const allowed=new Set(['--dry-run','--apply','--verify','--local','--rehearsal','--out','--manifest','--backup','--backup-sha256','--manifest-sha256']);
  const valued=new Set(['--out','--manifest','--backup','--backup-sha256','--manifest-sha256']);
  if(modeCount!==1||!local||argv.some((arg,index)=>!allowed.has(arg)&&!(index>0&&valued.has(argv[index-1])))
      ||(dry&&(!argv.includes('--out')||argv.includes('--manifest')||argv.includes('--backup')||argv.includes('--backup-sha256')||argv.includes('--manifest-sha256')))
      ||(apply&&(!argv.includes('--manifest')||!argv.includes('--manifest-sha256')||!argv.includes('--backup')||!argv.includes('--backup-sha256')||argv.includes('--out')))
      ||(verify&&(!argv.includes('--manifest')||!argv.includes('--manifest-sha256')||argv.includes('--backup')||argv.includes('--backup-sha256')||argv.includes('--out')))){
    throw new Error('Uso: --dry-run --local --out <ruta-fuera-del-repo> | --apply --local --manifest <ruta> --manifest-sha256 <hash> --backup <pg_dump> --backup-sha256 <hash> | --verify --local --manifest <ruta> --manifest-sha256 <hash>. Apply requiere ANDINA_PEDAGOGY_RESET_CONFIRM=inst_andina:<hash>.');
  }
  const localEnv=dotenv.parse(fs.readFileSync(path.join(ROOT,'.env')));
  for(const [key,value] of Object.entries(localEnv))if(process.env[key]===undefined)process.env[key]=value;
  const connectionString=rehearsal?env.ANDINA_PEDAGOGICAL_REHEARSAL_DATABASE_URL:localEnv.DATABASE_URL;
  if(rehearsal){
    let target;try{target=new URL(connectionString||'')}catch{throw new Error('El ensayo requiere ANDINA_PEDAGOGICAL_REHEARSAL_DATABASE_URL explícita.')}
    const database=decodeURIComponent(target.pathname.replace(/^\//,''));
    if(!['postgres:','postgresql:'].includes(target.protocol)||target.hostname!=='127.0.0.1'||!target.username||!target.password||target.search||target.hash||database!==REHEARSAL_DATABASE||![5432,5433].includes(Number(target.port||5432)))throw Object.assign(new Error(`El ensayo sólo permite la base local exacta ${REHEARSAL_DATABASE}.`),{code:'PEDAGOGY_RESET_REHEARSAL_TARGET_BLOCKED'});
  }else academic.validateTarget(connectionString,{confirmTenant:TENANT,localMode:true});
  const expectedDatabase=rehearsal?REHEARSAL_DATABASE:'plataforma_pedagogica';
  const pool=new Pool({connectionString,max:1,application_name:RESET_APP_NAME});
  try{
    if(dry){
      const out=path.resolve(value('--out'));
      if(!value('--out')||out===ROOT||out.startsWith(ROOT+path.sep))throw new Error('El manifiesto debe guardarse fuera del repositorio.');
      await pool.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const manifest=await buildManifest(pool,{expectedDatabase});
      await pool.query('ROLLBACK');
      manifest.manifestSha256=hashManifest(manifest);
      fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,JSON.stringify(manifest,null,2)+'\n',{encoding:'utf8',flag:'wx'});
      process.stdout.write(`${JSON.stringify({dryRun:true,manifestPath:out,manifestSha256:manifest.manifestSha256,target:manifest.target,courseSubjects:manifest.courseSubjects,rootCounts:manifest.rootCounts,tableCounts:manifest.tableCounts,workshops:manifest.workshops,pgBossJobs:manifest.pgBossJobs,protectedTenantIds:manifest.protectedTenantIds,protectedState:manifest.protectedState,sourceFiles:manifest.sourceFiles,sourceFilesDeleted:0})}\n`);
      return;
    }
    const manifestPath=path.resolve(value('--manifest'));
    if(manifestPath===ROOT||manifestPath.startsWith(ROOT+path.sep))throw new Error('El manifiesto debe estar fuera del repositorio.');
    const stored=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
    const expected=value('--manifest-sha256');
    if(stored.manifestSha256!==expected||hashManifest(stored)!==expected)throw Object.assign(new Error('El manifiesto no coincide con su SHA-256.'),{code:'PEDAGOGY_RESET_MANIFEST_HASH_MISMATCH'});
    if(verify){
      const result=await verifyRebuilt(pool,stored);
      process.stdout.write(`${JSON.stringify({verified:true,tenantId:TENANT,manifestSha256:expected,protectedRows:stored.survivorState.reduce((n,item)=>n+item.rows.length,0),sourceFiles:stored.sourceFiles.length,...result})}\n`);
      return;
    }
    if(env.ANDINA_PEDAGOGY_RESET_CONFIRM!==`${TENANT}:${expected}`)throw Object.assign(new Error('Falta la confirmación exacta del manifiesto.'),{code:'PEDAGOGY_RESET_CONFIRMATION_MISMATCH'});
    const backupPath=path.resolve(value('--backup'));
    if(!fs.existsSync(backupPath)||backupPath===ROOT||backupPath.startsWith(ROOT+path.sep))throw new Error('Se requiere un respaldo pg_dump existente fuera del repositorio.');
    const backupDigest=sha256(fs.readFileSync(backupPath));
    if(backupDigest!==value('--backup-sha256')||fs.statSync(backupPath).size<1024)throw Object.assign(new Error('El respaldo no coincide con su SHA-256 o está vacío.'),{code:'PEDAGOGY_RESET_BACKUP_INVALID'});
    const restoreTool=path.join(env.DANIELA_PG_BIN||'C:\\Program Files\\PostgreSQL\\18\\bin','pg_restore.exe');
    const archive=spawnSync(restoreTool,['--list',backupPath],{encoding:'utf8',windowsHide:true});
    if(archive.status!==0||!archive.stdout?.includes('TABLE public competencies')||!archive.stdout?.includes('TABLE DATA public competencies'))throw Object.assign(new Error('El archivo pg_dump no supera pg_restore --list o no contiene la tabla curricular esperada.'),{code:'PEDAGOGY_RESET_BACKUP_UNREADABLE'});
    await otherDatabaseClients(pool);
    const client=await pool.connect();
    try{
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('andina-pedagogical-scoped-reset-v1'))");
      const current=await buildManifest(client,{expectedDatabase});current.manifestSha256=hashManifest(current);
      if(current.manifestSha256!==expected)throw Object.assign(new Error('La base cambió desde el dry-run; genera y revisa un manifiesto nuevo.'),{code:'PEDAGOGY_RESET_MANIFEST_STALE'});
      const metadata=await tableMetadata(client);
      let deleted=0;
      for(const item of stored.deleteRows){deleted+=await deleteExact(client,item.table,item.key,metadata);}
      for(const profile of stored.profileUpdates)await client.query('UPDATE learning_profiles SET overall_mastery_percentage=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2',[TENANT,profile.profileId,profile.overallMasteryPercentage,Date.now()]);
      for(const table of ROOT_TABLES){const check=await client.query(`SELECT count(*)::int count FROM public.${quote(table)} WHERE tenant_id=$1 AND subject_id=ANY($2::varchar[])`,[TENANT,stored.courseSubjects]);if(check.rows[0].count!==0)throw new Error(`No se retiraron todas las filas antiguas de ${table}.`);}
      await verifySurvivorSnapshots(client,stored.survivorState);
      await verifyGlobalSnapshots(client,stored.globalState);
      if(await fileChecksums(client,TENANT).then(rows=>sha256(stable(rows)))!==sha256(stable(stored.sourceFiles)))throw new Error('Cambió el contenido de un archivo fuente protegido.');
      await client.query('COMMIT');
      const receipt={applied:true,atUtc:new Date().toISOString(),tenantId:TENANT,manifestSha256:expected,backupSha256:backupDigest,deletedRows:deleted,tableCounts:stored.tableCounts,sourceFilesDeleted:0,protectedFingerprintsVerified:true};
      process.stdout.write(`${JSON.stringify(receipt)}\n`);
    }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
  }finally{await pool.end();}
}

if(require.main===module)runCli().catch(error=>{console.error(`[pedagogical-reset] ${error.code||'ERROR'}: ${error.message}`);process.exitCode=1;});
module.exports={stable,refsIn,hashManifest,tableMetadata,buildManifest,dependencyOrder,verifySurvivorSnapshots,verifyGlobalSnapshots,verifyRebuilt,runCli};
