import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { withTenant } from '../apps/api/dist/db/tenant-context.js';
import { PgSubjectOfferingRepository } from '../apps/api/dist/infrastructure/pg/subject-offering.repo.js';

const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
const stable = value => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};
const digest = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
const deterministicOfferingId = (tenantId, subjectId, periodId) =>
  `off_${crypto.createHash('sha256').update(`${tenantId}\0${subjectId}\0${periodId}`).digest('hex').slice(0, 32)}`;

function sourcePayload(tenantId, snapshot) {
  return {
    tenantId,
    sections: snapshot.sections.map(row => ({ id: row.id, subjectId: row.subject_id, periodId: row.period_id })).sort((a,b) => a.id.localeCompare(b.id)),
    enrollments: snapshot.enrollments.map(row => ({ id: row.id, subjectId: row.subject_id, sectionId: row.section_id ?? null })).sort((a,b) => a.id.localeCompare(b.id))
  };
}

function withoutPlanHash(plan) {
  const { planHash, ...payload } = plan;
  return payload;
}

function buildBatches(plan, batchSize) {
  const actions = [];
  const appendChunks = (kind, valueKey) => {
    for (const pair of plan.pairs) {
      const ids = pair[valueKey] || [];
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        actions.push({
          rowCount: Math.min(batchSize, ids.length - offset),
          pairs: [{ ...pair, sectionIds: kind === 'sections' ? ids.slice(offset, offset + batchSize) : [], enrollmentIds: kind === 'enrollments' ? ids.slice(offset, offset + batchSize) : [] }],
          unresolvedEnrollmentIds: []
        });
      }
    }
  };
  // Resolve every section before any enrollment so each enrollment batch can
  // validate its section against the persisted, resolved academic scope.
  appendChunks('sections', 'sectionIds');
  appendChunks('enrollments', 'enrollmentIds');
  for (let offset = 0; offset < plan.unresolvedEnrollmentIds.length; offset += batchSize) {
    const ids = plan.unresolvedEnrollmentIds.slice(offset, offset + batchSize);
    actions.push({ rowCount: ids.length, pairs: [], unresolvedEnrollmentIds: ids });
  }
  const batches = [];
  let current = { pairs: [], unresolvedEnrollmentIds: [], rowCount: 0 };
  for (const action of actions) {
    if (current.rowCount && current.rowCount + action.rowCount > batchSize) {
      const { rowCount, ...batch } = current;
      batches.push(batch);
      current = { pairs: [], unresolvedEnrollmentIds: [], rowCount: 0 };
    }
    current.pairs.push(...action.pairs);
    current.unresolvedEnrollmentIds.push(...action.unresolvedEnrollmentIds);
    current.rowCount += action.rowCount;
  }
  if (current.rowCount) {
    const { rowCount, ...batch } = current;
    batches.push(batch);
  }
  return batches;
}

export async function createBackfillPlan(pool, { tenantId, actorId, repository = new PgSubjectOfferingRepository() }) {
  if (!tenantId || !actorId) fail(422, 'ACADEMIC_BACKFILL_CONTEXT_INVALID', 'Indica explícitamente tenant y actor institucional.');
  return withTenant(pool, tenantId, async client => {
    if (!await repository.assertBackfillActor(client, tenantId, actorId)) fail(403, 'FORBIDDEN', 'El actor debe ser un administrador institucional activo del tenant allowlisted.');
    const snapshot = await repository.backfillSnapshot(client, tenantId);
    const issues = [];
    const offeringsByPair = new Map(snapshot.offerings.map(row => [`${row.subject_id}\0${row.period_id}`, row]));
    const sectionsById = new Map(snapshot.sections.map(row => [row.id, row]));
    const pairs = new Map();
    const pairForSection = new Map();

    for (const section of snapshot.sections) {
      const key = `${section.subject_id}\0${section.period_id}`;
      const existing = offeringsByPair.get(key);
      if (section.offering_id && (section.scope_resolution !== 'RESOLVED' || !existing || existing.id !== section.offering_id)) {
        issues.push({ code: 'SECTION_SCOPE_CONTRADICTION', entityId: section.id, action: 'NO_CHANGE' });
        continue;
      }
      if (!section.offering_id && !['LEGACY_TEMPLATE', 'UNRESOLVED'].includes(section.scope_resolution)) {
        issues.push({ code: 'SECTION_SCOPE_UNRESOLVED', entityId: section.id, action: 'NO_CHANGE' });
        continue;
      }
      const offeringId = existing?.id || deterministicOfferingId(tenantId, section.subject_id, section.period_id);
      const pair = pairs.get(key) || { subjectId: section.subject_id, periodId: section.period_id, offeringId, sectionIds: [], enrollmentIds: [] };
      if (pair.offeringId !== offeringId) {
        issues.push({ code: 'OFFERING_ID_CONTRADICTION', entityId: section.id, action: 'NO_CHANGE' });
        continue;
      }
      pair.sectionIds.push(section.id);
      pairs.set(key, pair);
      pairForSection.set(section.id, pair);
    }

    const unresolvedEnrollmentIds = [];
    for (const enrollment of snapshot.enrollments) {
      if (!enrollment.section_id) {
        if (enrollment.offering_id) issues.push({ code: 'ENROLLMENT_WITHOUT_SECTION_HAS_OFFERING', entityId: enrollment.id, action: 'NO_CHANGE' });
        else unresolvedEnrollmentIds.push(enrollment.id);
        continue;
      }
      const section = sectionsById.get(enrollment.section_id);
      const pair = pairForSection.get(enrollment.section_id);
      if (!section || !pair || section.subject_id !== enrollment.subject_id) {
        issues.push({ code: 'ENROLLMENT_SCOPE_CONTRADICTION', entityId: enrollment.id, action: 'NO_CHANGE' });
        continue;
      }
      if (enrollment.offering_id && (enrollment.offering_id !== pair.offeringId || enrollment.scope_resolution !== 'RESOLVED')) {
        issues.push({ code: 'ENROLLMENT_SCOPE_CONTRADICTION', entityId: enrollment.id, action: 'NO_CHANGE' });
        continue;
      }
      pair.enrollmentIds.push(enrollment.id);
    }

    const normalizedPairs = [...pairs.values()].map(pair => ({
      ...pair,
      sectionIds: pair.sectionIds.sort(),
      enrollmentIds: pair.enrollmentIds.sort()
    })).sort((a,b) => `${a.subjectId}\0${a.periodId}`.localeCompare(`${b.subjectId}\0${b.periodId}`));
    const plan = {
      schemaVersion: 1,
      tenantId,
      actorId,
      generatedAt: new Date().toISOString(),
      offeringMode: snapshot.offeringMode,
      baseRevision: snapshot.offeringRevision,
      sourceHash: digest(sourcePayload(tenantId, snapshot)),
      pairs: normalizedPairs,
      unresolvedEnrollmentIds: unresolvedEnrollmentIds.sort(),
      issues,
      counts: {
        sections: normalizedPairs.reduce((count, pair) => count + pair.sectionIds.length, 0),
        enrollmentsMapped: normalizedPairs.reduce((count, pair) => count + pair.enrollmentIds.length, 0),
        enrollmentsWithoutSection: unresolvedEnrollmentIds.length,
        contradictions: issues.length
      },
      applyAllowed: snapshot.offeringMode !== 'ACTIVE'
    };
    plan.planHash = digest(plan);
    return plan;
  });
}

export async function applyBackfillPlan(pool, plan, {
  allowedTenantId, confirmHash, expectedRevision, batchSize = 100, maxBatches = Number.POSITIVE_INFINITY,
  repository = new PgSubjectOfferingRepository()
} = {}) {
  if (!plan || plan.schemaVersion !== 1 || !Array.isArray(plan.pairs) || !Array.isArray(plan.unresolvedEnrollmentIds)) fail(422, 'ACADEMIC_BACKFILL_PLAN_INVALID', 'El archivo de plan no tiene el formato esperado.');
  if (digest(withoutPlanHash(plan)) !== plan.planHash || confirmHash !== plan.planHash) fail(409, 'ACADEMIC_BACKFILL_PLAN_HASH_MISMATCH', 'El hash confirmado no coincide con el plan persistido.');
  if (!allowedTenantId || plan.tenantId !== allowedTenantId) fail(403, 'ACADEMIC_BACKFILL_TENANT_NOT_ALLOWLISTED', 'El tenant confirmado no coincide con el tenant allowlisted en el plan.');
  if (plan.offeringMode === 'ACTIVE' || !plan.applyAllowed) fail(409, 'ACADEMIC_BACKFILL_GATE_ACTIVE', 'El gate ACTIVE impide el backfill estructural.');
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) fail(422, 'ACADEMIC_BACKFILL_REVISION_REQUIRED', 'Confirma la revisión académica actual para aplicar o reanudar.');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) fail(422, 'ACADEMIC_BACKFILL_BATCH_INVALID', 'El tamaño de lote debe estar entre 1 y 100 filas.');
  if (!Number.isInteger(maxBatches) && maxBatches !== Number.POSITIVE_INFINITY) fail(422, 'ACADEMIC_BACKFILL_BATCH_INVALID', 'maxBatches debe ser un entero positivo.');
  if (maxBatches < 1) fail(422, 'ACADEMIC_BACKFILL_BATCH_INVALID', 'maxBatches debe ser positivo.');

  const groups = buildBatches(plan, batchSize);
  let revision = expectedRevision;
  const totals = { offeringsCreated: 0, sectionsResolved: 0, enrollmentsResolved: 0, enrollmentsUnresolved: 0 };
  const snapshot = await withTenant(pool, plan.tenantId, client => repository.backfillSnapshot(client, plan.tenantId));
  if (digest(sourcePayload(plan.tenantId, snapshot)) !== plan.sourceHash) fail(409, 'ACADEMIC_BACKFILL_SOURCE_CHANGED', 'Las columnas fuente cambiaron desde el dry-run; genera un plan nuevo.');
  if (snapshot.offeringRevision !== expectedRevision) fail(409, 'ACADEMIC_BACKFILL_REVISION_CONFLICT', 'La revisión actual no coincide con la confirmada para esta ejecución.');

  const limit = Math.min(groups.length, maxBatches);
  for (const batch of groups.slice(0, limit)) {
    const result = await withTenant(pool, plan.tenantId, client => repository.applyBackfillBatch(client, plan.tenantId, plan.actorId, revision, batch));
    revision = result.resultingRevision;
    for (const [key,value] of Object.entries(result.counts)) totals[key] += value;
  }
  const processedBatches = limit;
  return { complete: processedBatches >= groups.length, processedBatches, totalBatches: groups.length, counts: totals, nextExpectedRevision: revision, sourceHash: plan.sourceHash, planHash: plan.planHash };
}

function argsFrom(argv) {
  const result = {};
  for (let i=0; i<argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [key, inline] = argv[i].slice(2).split('=',2);
    result[key] = inline ?? (argv[i+1] && !argv[i+1].startsWith('--') ? argv[++i] : true);
  }
  return result;
}

function assertDisposableCliTarget() {
  const testUrl = process.env.TEST_DATABASE_URL;
  const databaseUrl = process.env.DATABASE_URL;
  if (!testUrl || !databaseUrl || testUrl !== databaseUrl) fail(403, 'ACADEMIC_BACKFILL_DISPOSABLE_DB_REQUIRED', 'El CLI sólo acepta TEST_DATABASE_URL y DATABASE_URL idénticas y explícitas.');
  const parsed = new URL(testUrl);
  const name = decodeURIComponent(parsed.pathname.replace(/^\//,''));
  if (!['127.0.0.1','localhost','::1'].includes(parsed.hostname) || !/(test|disposable|isolated)/i.test(name) || name === 'plataforma_pedagogica') {
    fail(403, 'ACADEMIC_BACKFILL_DISPOSABLE_DB_REQUIRED', 'El destino debe ser una base local claramente identificada como desechable.');
  }
  return testUrl;
}

async function main() {
  const command = process.argv[2];
  const args = argsFrom(process.argv.slice(3));
  if (args.help || command === '--help') {
    console.log('Uso: backfill-academic-offerings.mjs plan --tenant ID --actor ADMIN | apply|resume --tenant ID --actor ADMIN --plan-file PATH --confirm-hash SHA256 --expected-revision N [--batch-size 1..100] [--max-batches N]');
    return;
  }
  if (!['plan','apply','resume'].includes(command)) fail(422, 'ACADEMIC_BACKFILL_COMMAND_INVALID', 'Comando esperado: plan, apply o resume.');
  const tenantId = String(args.tenant || '');
  const actorId = String(args.actor || '');
  const pool = new pg.Pool({ connectionString: assertDisposableCliTarget(), max: 2 });
  try {
    if (command === 'plan') {
      const plan = await createBackfillPlan(pool, { tenantId, actorId });
      process.stdout.write(`${JSON.stringify(plan,null,2)}\n`);
      return;
    }
    if (!args['plan-file'] || !args['confirm-hash']) fail(422, 'ACADEMIC_BACKFILL_CONFIRMATION_REQUIRED', 'apply/resume exige --plan-file y --confirm-hash.');
    const planPath = path.resolve(String(args['plan-file']));
    const plan = JSON.parse(fs.readFileSync(planPath,'utf8'));
    if (plan.actorId !== actorId) fail(403, 'FORBIDDEN', 'El actor confirmado no coincide con el plan allowlisted.');
    const result = await applyBackfillPlan(pool, plan, {
      allowedTenantId: tenantId, confirmHash: String(args['confirm-hash']),
      expectedRevision: Number(args['expected-revision']),
      batchSize: Number(args['batch-size'] || 100),
      maxBatches: args['max-batches'] ? Number(args['max-batches']) : Number.POSITIVE_INFINITY
    });
    process.stdout.write(`${JSON.stringify({command,result},null,2)}\n`);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(JSON.stringify({status:error.status||500,code:error.code||'ACADEMIC_BACKFILL_FAILED',message:error.message}));
    process.exitCode = 1;
  });
}
