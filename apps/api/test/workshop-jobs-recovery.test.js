import { resolveSourceImports } from './helpers/source-module.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

async function source(path, imports = {}) {
  let script = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  for (const [module, replacement] of Object.entries(imports)) {
    script = script.replace(new RegExp(`import[^;]*from ['"]${module.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"];?`, 'g'), replacement);
  }
  return import(`data:text/javascript;base64,${Buffer.from(resolveSourceImports(script, new URL(path, import.meta.url))).toString('base64')}`);
}
const handlers = await source('../src/jobs/handlers.ts', {
  '../application/evaluation/evaluate-evidence.js': 'const EvaluateEvidenceUseCase = class {};',
  '../db/pool.js': 'const getDbPool = () => { throw new Error("DB forbidden in source test"); };',
  '../application/notifications/notification.service.js': 'const NotificationService = class {};',
  '../application/notifications/mail-adapter.js': 'const SmtpMailAdapter = class {};',
  '../application/integrations/lti-sync.service.js': 'const LtiSyncError = class extends Error {}; const LtiSyncService = class {};'
});
const { OutboxWorker } = await source('../src/jobs/outbox-worker.ts');
const { NotificationService } = await source('../src/application/notifications/notification.service.ts', {
  '../../db/tenant-context.js': `const withTenant = async (pool, tenantId, fn) => {
    const client = await pool.connect(); await client.query('BEGIN');
    try { const result = await fn(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  };`,
  './template-engine.js': 'const renderNotificationTemplate = () => { throw new Error("template unused"); };'
});

test('evaluation job forwards revision, distinguishes review/replay and propagates technical failures', async () => {
  let command;
  const invoke = result => handlers.createEvaluationJobHandler(async value => { command = value; return result; });
  const data = { tenantId: 'tenant', sessionId: 'session', studentId: 'student', sessionRevision: 9 };
  const result = await invoke({ evaluationId: 'eval', status: 'REVIEW_REQUIRED', technical: { kind: 'PEDAGOGICAL_REVIEW', reason: 'pending' } })(data);
  assert.equal(result.success, true);
  assert.equal(command.sessionRevision, 9);
  const stale = await invoke({ evaluationId: '', status: 'STALE_IGNORED', ignored: true, technical: { kind: 'SUCCESS', evaluationId: '' } })(data);
  assert.equal(stale.ignored, true);
  assert.equal(stale.evaluationProduced, false);
  for (const [kind, retryable] of [['TRANSIENT_FAILURE', true], ['PERMANENT_FAILURE', false]]) {
    await assert.rejects(invoke({ status: 'FAILED_TECHNICAL', technical: { kind, code: 'fixture', retryable } })(data),
      error => error.code === 'fixture' && error.retryable === retryable);
  }
  await assert.rejects(invoke({ status: 'FAILED_TECHNICAL' })(data));
});

test('evaluation job stops structural rejections but preserves database and infrastructure retries', async () => {
  const data = { tenantId: 'tenant', sessionId: 'session' };
  const run = error => handlers.createEvaluationJobHandler(async () => { throw error; })(data);
  for (const properties of [{ code: 'VALIDATION_ERROR' }, { code: 'FORBIDDEN' }, { code: 'NOT_FOUND' },
    { status: 400 }, { status: 403 }, { status: 404 }, { statusCode: 422 }]) {
    await assert.rejects(run(Object.assign(new Error('application rejection'), properties)),
      error => error instanceof handlers.JobExecutionError && error.retryable === false);
  }
  for (const properties of [{ code: '08006' }, { code: '42P01' }, { code: 'ECONNRESET' },
    { status: 429 }, { status: 500 }, { statusCode: 503 }, {}]) {
    const original = Object.assign(new Error('infrastructure failure'), properties);
    await assert.rejects(run(original), error => error === original);
  }
});

test('notify maps teacher intervention to persistent service with event idempotency', async () => {
  let params;
  const notify = handlers.createNotifyJobHandler({ enqueueNotification: async value => { params = value; return { notificationId: 'notif', deliveries: [{ id: 'd', channel: 'in_app', status: 'SENT' }] }; } });
  const result = await notify({ tenantId: 'tenant', eventId: 'evt', recipient: 'teacher', title: 'Review', message: 'Pending', sessionId: 's', interventionId: 'i' });
  assert.equal(params.userId, 'teacher');
  assert.equal(params.idempotencyKey, 'evt');
  assert.equal(params.body, 'Pending');
  assert.equal(params.category, 'intervencion');
  assert.equal(result.notificationId, 'notif');
  assert.equal(handlers.listRegisteredEventTypes().includes('notify'), true);
});

test('worker consumes pg-boss arrays; permanent failures are cancelled and transient failures thrown', async () => {
  handlers.registerHandler('permanent_fixture', async () => { throw new handlers.JobExecutionError('BAD_CONFIG', false); });
  handlers.registerHandler('transient_fixture', async () => { throw new handlers.JobExecutionError('PROVIDER', true); });
  const work = new Map(), cancelled = [];
  const boss = { createQueue: async () => {}, work: async (name, options, fn) => work.set(name, fn), cancel: async (...args) => cancelled.push(args) };
  await handlers.registerBossWorkers(boss);
  await work.get('permanent_fixture')([{ id: 'job', data: {} }]);
  assert.deepEqual(cancelled, [['permanent_fixture', 'job']]);
  await assert.rejects(work.get('transient_fixture')([{ id: 'job2', data: {} }]), /PROVIDER/);
});

function outboxHarness({ commitFailure = false, sendFailure = false, retry = 0 } = {}) {
  const row = { id: 'event', tenant_id: 'tenant', event_type: 'notify', payload: { tenantId: 'forged', eventId: 'forged', revision: 1 }, retry_count: retry, status: 'PENDING' };
  const calls = [], jobs = new Map();
  let failCommit = commitFailure, rollbacks = 0;
  const pool = { connect: async () => {
    let next,open=false;
    return { release() {}, async query(sql, values = []) {
      if(sql.startsWith('BEGIN'))open=true;
      if(sql.includes('SELECT status FROM tenants WHERE id = $1 FOR SHARE'))return {rows:[{status:'ACTIVE'}]};
      if (sql.includes('SELECT id')) return { rows: row.status === 'PENDING' ? [{ ...row }] : [] };
      if (sql.startsWith('UPDATE')) next = sql.includes("status = 'PUBLISHED'") ? { status: 'PUBLISHED' } : { status: values[0], retry_count: values[1], last_error: values[2] };
      if (sql.startsWith('COMMIT')) { if (failCommit && next?.status === 'PUBLISHED') { failCommit = false; throw new Error('commit disconnected'); } Object.assign(row, next);open=false; }
      if (sql.startsWith('ROLLBACK')) { if(open)rollbacks++;open=false; next = undefined; }
      return { rows: [], rowCount: 1 };
    } };
  } };
  const boss = { send: async (queue, data, options) => {
    calls.push({ queue, data, options });
    if (sendFailure) throw new Error('queue unavailable');
    if (jobs.has(options.id)) return null;
    jobs.set(options.id, data); return options.id;
  }, getJobById: async (queue, id) => jobs.has(id) ? { id, data: jobs.get(id) } : null };
  return { row, calls, jobs, pool, boss, get rollbacks() { return rollbacks; } };
}

test('outbox restart after enqueue/commit gap deduplicates and uses authoritative tenant/event', async () => {
  const h = outboxHarness({ commitFailure: true });
  const worker = new OutboxWorker(h.pool, h.boss, {tenantId:'tenant'});
  await assert.rejects(worker.processBatch(), /commit disconnected/);
  assert.equal(h.rollbacks, 1);
  assert.equal(await worker.processBatch(), 1);
  assert.equal(h.jobs.size, 1);
  assert.equal(h.calls[0].data.tenantId, 'tenant');
  assert.equal(h.calls[0].data.eventId, 'event');
  assert.equal(h.calls[0].options.id, h.calls[1].options.id);
  assert.equal(h.row.status, 'PUBLISHED');
});

test('outbox send failure has bounded retry and never marks unknown null send published', async () => {
  const h = outboxHarness({ sendFailure: true, retry: 2 });
  await assert.rejects(new OutboxWorker(h.pool, h.boss, { maxRetries: 3,tenantId:'tenant' }).processBatch());
  assert.equal(h.row.status, 'FAILED');
  assert.equal(h.row.retry_count, 3);
  const missing = outboxHarness();
  missing.boss.send = async () => null;
  await assert.rejects(new OutboxWorker(missing.pool, missing.boss,{tenantId:'tenant'}).processBatch());
  assert.equal(missing.row.status, 'PENDING');
});

function notificationHarness(mailError, { failAcknowledgement = false } = {}) {
  const notifications = new Map(), deliveries = new Map(), transactions = [];
  let sends = 0;
  const pool = { connect: async () => ({ release() {}, async query(sql, values = []) {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) transactions.push(sql);
    if (sql.includes('SELECT id, email')) return { rows: [{ id: values[0], email: 'controlled@fixture.invalid' }] };
    if (sql.includes('SELECT email_enabled')) return { rows: [] };
    if (sql.includes('INSERT INTO notifications')) {
      const exists = notifications.has(values[0]);
      if (!exists) notifications.set(values[0], { id: values[0], tenant_id: values[1], title: values[3], body: values[4] });
      return { rowCount: exists ? 0 : 1, rows: [] };
    }
    if (sql.includes('INSERT INTO notification_deliveries')) {
      if (!deliveries.has(values[0])) deliveries.set(values[0], { id: values[0], tenant_id: values[1], notification_id: values[2],
        channel: values[3], recipient: values[4], status: values[5], attempts: values[6] });
    }
    if (sql.includes('SELECT d.id,d.channel')) return { rows: [...deliveries.values()].filter(row => row.tenant_id === values[0] && row.notification_id === values[1]).map(row => ({ ...row })) };
    if (sql.includes('SELECT d.*,n.title')) {
      const row = deliveries.get(values[1]);
      return { rows: row ? [{ ...row, title: notifications.get(row.notification_id).title, body: notifications.get(row.notification_id).body }] : [] };
    }
    if (sql.includes("SET status='SENDING'")) { const row = deliveries.get(values[1]); row.status = 'SENDING'; row.attempts++; }
    if (sql.includes('SET status=$1::varchar(32),last_error=$2')) {
      if (failAcknowledgement) { failAcknowledgement = false; throw new Error('acknowledgement disconnected'); }
      const row = deliveries.get(values[4]); if (row.status === 'SENDING') { row.status = values[0]; row.last_error = values[1]; }
    }
    return { rows: [], rowCount: 1 };
  } }) };
  const mail = { sendMail: async () => {
    sends++;
    assert.equal(transactions.at(-1), 'COMMIT', 'local notification and claim must commit before external send');
    assert.equal([...deliveries.values()].find(row => row.channel === 'in_app')?.status, 'SENT');
    if (mailError) throw mailError;
    return { messageId: 'fixture', response: '250' };
  } };
  return { service: new NotificationService(pool, mail), notifications, deliveries, get sends() { return sends; } };
}
const notification = { tenantId: 'tenant', userId: 'teacher', idempotencyKey: 'event', title: 'Review', body: 'Pending' };

test('durable notification persists before mail and replay does not duplicate local or email effects', async () => {
  const h = notificationHarness();
  const first = await h.service.enqueueNotification(notification);
  const replay = await h.service.enqueueNotification(notification);
  assert.equal(first.notificationId, replay.notificationId);
  assert.equal(h.notifications.size, 1);
  assert.equal(h.deliveries.size, 2);
  assert.equal(h.sends, 1);
  assert.ok(replay.deliveries.every(row => row.status === 'SENT'));
});

test('SMTP transient refusal retries at most three times while keeping in-app persisted', async () => {
  const h = notificationHarness(Object.assign(new Error('temporary'), { smtpCode: 450 }));
  const handler = handlers.createNotifyJobHandler(h.service);
  const event = { tenantId: 'tenant', recipient: 'teacher', eventId: 'event', message: 'Pending' };
  for (const retryable of [true, true, false, false]) await assert.rejects(handler(event), error => error.retryable === retryable);
  assert.equal(h.sends, 3);
  assert.equal(h.notifications.size, 1);
  assert.equal([...h.deliveries.values()].find(row => row.channel === 'email').attempts, 3);
});

test('SMTP uncertain outcome and permanent refusal remain observable without automatic resend', async () => {
  for (const [error, expected] of [[new Error('connection disappeared'), 'UNKNOWN'], [Object.assign(new Error('disabled'), { code: 'NOT_CONFIGURED' }), 'FAILED'], [Object.assign(new Error('bad recipient'), { smtpCode: 550 }), 'FAILED']]) {
    const h = notificationHarness(error);
    await h.service.enqueueNotification(notification);
    const replay = await h.service.enqueueNotification(notification);
    const mail = replay.deliveries.find(row => row.channel === 'email');
    assert.equal(mail.status, expected);
    assert.equal(mail.retryable, false);
    assert.equal(h.sends, 1);
    assert.equal(h.notifications.size, 1);
  }
});

test('restart after remote mail accepted but local acknowledgement failed never resends', async () => {
  const h = notificationHarness(undefined, { failAcknowledgement: true });
  await assert.rejects(h.service.enqueueNotification(notification), /acknowledgement disconnected/);
  const replay = await h.service.enqueueNotification(notification);
  assert.equal(replay.deliveries.find(row => row.channel === 'email').status, 'SENDING');
  assert.equal(h.sends, 1);
  assert.equal(h.notifications.size, 1);
  await assert.rejects(handlers.createNotifyJobHandler(h.service)({ tenantId: 'tenant', recipient: 'teacher', eventId: 'event' }),
    error => error.retryable === false);
  assert.equal(h.sends, 1);
});
