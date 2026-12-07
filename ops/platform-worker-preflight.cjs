'use strict';

// Read-only PgBoss inspection. This command deliberately does not load dotenv and has no
// DATABASE_URL fallback. Startup is pinned to a read-only PostgreSQL session.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const DEFAULT_PAGE_SIZE = 250;
const DEFAULT_MAX_QUEUES = 1000;
const DEFAULT_MAX_JOBS_PER_QUEUE = 5000;
const INTERNAL_QUEUE = '__pgboss__send-it';

function assertSafeTarget(connectionString) {
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    throw new Error('PGBOSS_PREFLIGHT_DATABASE_URL es obligatoria; no se usa DATABASE_URL como sustituto.');
  }
  let target;
  try { target = new URL(connectionString); } catch { throw new Error('La conexión de preflight debe ser una URL PostgreSQL válida.'); }
  if (!['postgres:', 'postgresql:'].includes(target.protocol)) throw new Error('El preflight requiere PostgreSQL.');
  const database = decodeURIComponent(target.pathname.replace(/^\//, ''));
  if (LOCAL_HOSTS.has(target.hostname.toLowerCase()) && database !== 'plataforma_test_disposable') {
    throw new Error('Por seguridad, el preflight local solo permite plataforma_test_disposable.');
  }
  return { database, local: LOCAL_HOSTS.has(target.hostname.toLowerCase()) };
}

function makeFinding(code, queue, detail) {
  return { code, queue, detail };
}

async function listQueues(boss, pageSize, maxQueues) {
  const queues = [];
  let after;
  let truncated = false;
  while (true) {
    const limit = Math.min(pageSize, maxQueues - queues.length);
    const page = await boss.getQueues(undefined, { limit, ...(after ? { after } : {}) });
    if (!page.length) break;
    queues.push(...page);
    if (page.length < limit) break;
    after = page[page.length - 1].name;
    if (queues.length >= maxQueues) { truncated = true; break; }
  }
  return { queues, truncated };
}

async function listQueuedJobs(boss, queueName, { pageSize, maxJobs }) {
  const jobs = [];
  let after;
  let truncated = false;
  while (true) {
    const limit = Math.min(pageSize, maxJobs - jobs.length);
    if (limit <= 0) { truncated = true; break; }
    const page = await boss.findJobs(queueName, { queued: true, limit, ...(after ? { after } : {}) });
    jobs.push(...page);
    if (page.length < limit) break;
    after = page[page.length - 1].id;
    if (jobs.length >= maxJobs) { truncated = true; break; }
  }
  return { jobs, truncated };
}

/** Inspect queue metadata and created/retry payloads. Never claims, changes, retries or deletes jobs. */
async function inspectWorkerBacklog(boss, {
  eventTypes,
  queuePrefix = '',
  pageSize = DEFAULT_PAGE_SIZE,
  maxQueues = DEFAULT_MAX_QUEUES,
  maxJobsPerQueue = DEFAULT_MAX_JOBS_PER_QUEUE
}) {
  if (!Array.isArray(eventTypes) || eventTypes.length === 0 || eventTypes.some(type => typeof type !== 'string' || !type.trim())) {
    throw new Error('Se requiere la lista de eventTypes registrados para evaluar el enrutamiento.');
  }
  if (![pageSize, maxQueues, maxJobsPerQueue].every(value => Number.isInteger(value) && value > 0)) {
    throw new Error('Los límites de lectura deben ser enteros positivos.');
  }

  const knownQueues = new Set(eventTypes.map(type => `${queuePrefix}${type}`));
  const findings = [];
  const queueResult = await listQueues(boss, pageSize, maxQueues);
  const summaries = [];
  let queuedJobsInspected = 0;

  if (queueResult.truncated) findings.push(makeFinding('QUEUE_SCAN_LIMIT_REACHED', null, 'La lista de colas excedió el límite seguro de lectura.'));
  // findJobs({queued:true}) cannot see active jobs. getQueues() counters are cached, so they
  // cannot prove that active count is zero. Always require operator confirmation before startup.
  findings.push(makeFinding('ACTIVE_STATE_NOT_ENUMERABLE', null,
    'La API pública pasiva no expone los payloads active. Detén todos los consumers y confirma que el trabajo en curso terminó o que el lease ya se recuperó antes de iniciar el worker objetivo.'));

  for (const queue of queueResult.queues) {
    const summary = {
      name: queue.name,
      cachedCounts: { queued: Number(queue.queuedCount || 0), active: Number(queue.activeCount || 0), failed: Number(queue.failedCount || 0) },
      inspectedQueued: 0,
      legacyGroupCount: 0,
      internal: queue.name === INTERNAL_QUEUE
    };
    summaries.push(summary);

    // PgBoss's scheduling queue carries its own internal payload contract, not application events.
    if (summary.internal) continue;
    const { jobs, truncated } = await listQueuedJobs(boss, queue.name, { pageSize, maxJobs: maxJobsPerQueue });
    summary.inspectedQueued = jobs.length;
    queuedJobsInspected += jobs.length;
    if (truncated) findings.push(makeFinding('JOB_SCAN_LIMIT_REACHED', queue.name, `La lectura alcanzó el máximo seguro de ${maxJobsPerQueue} jobs.`));

    if (!knownQueues.has(queue.name) && jobs.length > 0) {
      findings.push(makeFinding('QUEUE_WITHOUT_REGISTERED_HANDLER', queue.name, `${jobs.length} job(s) created/retry no tienen un consumidor registrado en el código actual.`));
      continue;
    }
    if (!knownQueues.has(queue.name)) continue;

    for (const job of jobs) {
      const data = job?.data && typeof job.data === 'object' ? job.data : {};
      const tenantId = typeof data.tenantId === 'string' ? data.tenantId.trim() : '';
      const eventId = typeof data.eventId === 'string' ? data.eventId.trim() : '';
      if (!tenantId || !eventId) {
        findings.push(makeFinding('UNROUTABLE_JOB_PAYLOAD', queue.name, `El job ${job.id} no incluye tenantId y eventId válidos.`));
        continue;
      }
      if (!job.groupId) {
        summary.legacyGroupCount++;
        findings.push(makeFinding('LEGACY_JOB_WITHOUT_TENANT_GROUP', queue.name, `El job ${job.id} requiere asignación de group.id derivado de tenantId mediante API pública, con worker detenido.`));
      } else if (job.groupId !== tenantId) {
        findings.push(makeFinding('JOB_GROUP_TENANT_MISMATCH', queue.name, `El job ${job.id} tiene group.id distinto de data.tenantId.`));
      }
    }
  }

  const blockers = new Set(['QUEUE_SCAN_LIMIT_REACHED', 'JOB_SCAN_LIMIT_REACHED', 'QUEUE_WITHOUT_REGISTERED_HANDLER',
    'UNROUTABLE_JOB_PAYLOAD', 'LEGACY_JOB_WITHOUT_TENANT_GROUP', 'JOB_GROUP_TENANT_MISMATCH']);
  const status = findings.some(item => blockers.has(item.code)) ? 'BLOCKED' : 'REVIEW_REQUIRED';
  return { status, readOnly: true, queuesScanned: queueResult.queues.length, queuedJobsInspected, findings, queues: summaries };
}

async function runCli() {
  const connectionString = process.env.PGBOSS_PREFLIGHT_DATABASE_URL;
  const target = assertSafeTarget(connectionString);
  const schema = process.env.PGBOSS_PREFLIGHT_SCHEMA;
  if (!schema || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error('PGBOSS_PREFLIGHT_SCHEMA debe nombrar explícitamente el schema instalado de PgBoss.');
  }
  const { PgBoss } = await import('pg-boss');
  const { listRegisteredEventTypes } = await import('../apps/api/dist/jobs/handlers.js');
  const boss = new PgBoss({
    connectionString,
    schema,
    migrate: false,
    createSchema: false,
    registerInstance: false,
    supervise: false,
    schedule: false,
    useListenNotify: false,
    openTelemetry: { enabled: false },
    options: '-c default_transaction_read_only=on -c statement_timeout=15000'
  });
  boss.on('error', () => {});
  try {
    await boss.start();
    const report = await inspectWorkerBacklog(boss, {
      eventTypes: listRegisteredEventTypes(), queuePrefix: process.env.OUTBOX_QUEUE_PREFIX || ''
    });
    process.stdout.write(`${JSON.stringify({ ...report, target: { database: target.database, localDisposable: target.local }, schema }, null, 2)}\n`);
    if (report.status !== 'READY') process.exitCode = 2;
  } finally {
    await boss.stop({ graceful: false });
  }
}

if (require.main === module) {
  runCli().catch(() => {
    process.stderr.write('Preflight falló de forma segura; verifica la conexión, el schema y los permisos de lectura sin compartir secretos.\n');
    process.exitCode = 2;
  });
}

module.exports = { assertSafeTarget, inspectWorkerBacklog };
