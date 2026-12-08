import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { PgAuthEmailFlowRepository } from '../dist/infrastructure/pg/auth-email-flow.repo.js';
import { AuthEmailDeliveryService } from '../dist/application/auth/auth-email-delivery.service.js';
import { AuthAccessRetentionService } from '../dist/application/auth/auth-access-retention.service.js';
import { startAuthAccessMailWorker } from '../dist/jobs/auth-access-mail-worker.js';

const key = Buffer.alloc(32, 42);
const keyring = { activeKeyId: 'fixture-key', keys: new Map([['fixture-key', key]]) };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const id = prefix => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const quote = value => `"${value.replace(/"/g, '""')}"`;

test('PA12-T01: retención acotada reutiliza expiraciones previas y reserva la purga global al worker', async () => {
  await withTestDb(async (ownerPool, { schemaName, testUrl }) => {
    const authSchema = quote(`${schemaName}_auth_access`);
    const baseNow = Date.now();
    const cleanupNow = baseNow + 600_001;
    const flow = {
      flowId: id('flow'), contextId: id('context'), normalizedEmail: 'retention@example.test', channel: 'EMAIL_OTP',
      challengeMac: hash('fixture-otp'), challengeKeyId: 'fixture-hmac', browserNonceHash: hash('fixture-nonce'),
      now: baseNow, expiresAt: baseNow + 600_000
    };
    const delivery = {
      deliveryId: id('delivery'), flowId: flow.flowId, channel: flow.channel, expiresAt: flow.expiresAt,
      now: baseNow, recipient: flow.normalizedEmail, subject: 'Fixture OTP', text: 'Never sent'
    };
    const emailDelivery = new AuthEmailDeliveryService(keyring);
    const retention = new AuthAccessRetentionService(emailDelivery, () => cleanupNow);

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const repo = new PgAuthEmailFlowRepository(pool);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        assert.equal((await repo.createInTransaction(client, flow)).status, 'CREATED');
        assert.equal((await emailDelivery.enqueueInTransaction(client, delivery)).status, 'ENQUEUED');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }

      const activeHash = hash('active-window');
      await pool.query(`SELECT ${authSchema}.consume_auth_access_attempt($1,$2,$3,$4,$5)`,
        ['IP_PER_MINUTE', activeHash, 20, 60_000, cleanupNow - 1_000]);

      const staleHashes = Array.from({ length: 101 }, (_, index) => hash(`expired-bucket-${index}`));
      const seed = await ownerPool.connect();
      try {
        await seed.query('BEGIN');
        await seed.query('SET LOCAL ROLE auth_access_capability');
        await seed.query(`INSERT INTO ${authSchema}.auth_access_attempts
          (purpose,bucket_hash,hit_count,window_started_at,expires_at,updated_at)
          SELECT 'IP_PER_MINUTE',value,1,$2::bigint-120000,$2::bigint-60000,$2::bigint-60000 FROM unnest($1::text[]) AS value`, [staleHashes, baseNow]);
        await seed.query('COMMIT');
      } catch (error) {
        await seed.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { seed.release(); }

      const flowDeadline = await ownerPool.connect();
      try {
        await flowDeadline.query('BEGIN');
        await flowDeadline.query('SET LOCAL ROLE auth_access_capability');
        await flowDeadline.query(`UPDATE ${authSchema}.email_flows SET pii_purge_after=$2 WHERE flow_id=$1`, [flow.flowId, cleanupNow + 1]);
        await flowDeadline.query('COMMIT');
      } catch (error) {
        await flowDeadline.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { flowDeadline.release(); }

      await assert.rejects(pool.query(`SELECT ${authSchema}.purge_expired_auth_access_attempts($1,100)`, [cleanupNow]), /permission denied|permiso denegado/i);
      await assert.rejects(pool.query(`SELECT bucket_hash FROM ${authSchema}.auth_access_attempts`), /permission denied|permiso denegado/i);

      const privilege = await ownerPool.query(`SELECT
        has_function_privilege('app_rw',$1,'EXECUTE') AS app_can_purge,
        has_function_privilege('auth_mail_executor',$1,'EXECUTE') AS worker_can_purge,
        has_table_privilege('app_rw',$2,'SELECT') AS app_can_read,
        has_table_privilege('auth_mail_executor',$2,'SELECT') AS worker_can_read`,
      [`${schemaName}_auth_access.purge_expired_auth_access_attempts(bigint,integer)`, `${schemaName}_auth_access.auth_access_attempts`]);
      assert.deepEqual(privilege.rows[0], { app_can_purge: false, worker_can_purge: true, app_can_read: false, worker_can_read: false });
      await assert.rejects(retention.purgeExpiredBatch(pool, schemaName, 101), /AUTH_ACCESS_RETENTION_BATCH_INVALID/);

      const worker = await ownerPool.connect();
      try {
        await worker.query('BEGIN');
        await worker.query('SET LOCAL ROLE auth_mail_executor');
        const invalid = await worker.query(`SELECT ${authSchema}.purge_expired_auth_access_attempts($1,101) AS result`, [cleanupNow]);
        assert.deepEqual(invalid.rows[0].result, { status: 'INVALID_ARGUMENT', removed: 0 });
        const first = await retention.purgeExpiredBatch(worker, schemaName, 100);
        assert.equal(first.status, 'OK');
        assert.equal(first.flows.expired, 1);
        assert.equal(first.flows.deleted, 0);
        assert.equal(first.payloads.removed, 1);
        assert.equal(first.attempts.removed, 100);
        await worker.query('COMMIT');
      } catch (error) {
        await worker.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { worker.release(); }

      const afterFirst = await ownerPool.query(`SELECT
        (SELECT count(*)::int FROM ${authSchema}.auth_access_attempts WHERE expires_at<=$1) AS expired_attempts,
        (SELECT count(*)::int FROM ${authSchema}.auth_access_attempts WHERE expires_at>$1) AS active_attempts,
        (SELECT state FROM ${authSchema}.email_flows WHERE flow_id=$2) AS flow_state,
        (SELECT challenge_mac FROM ${authSchema}.email_flows WHERE flow_id=$2) AS challenge_mac,
        (SELECT payload_ciphertext FROM ${authSchema}.email_deliveries WHERE delivery_id=$3) AS ciphertext,
        (SELECT payload_key_id FROM ${authSchema}.email_deliveries WHERE delivery_id=$3) AS payload_key_id`,
      [cleanupNow, flow.flowId, delivery.deliveryId]);
      assert.deepEqual(afterFirst.rows[0], {
        expired_attempts: 1, active_attempts: 1, flow_state: 'EXPIRED', challenge_mac: null,
        ciphertext: null, payload_key_id: null
      });

      const worker2 = await ownerPool.connect();
      try {
        await worker2.query('BEGIN');
        await worker2.query('SET LOCAL ROLE auth_mail_executor');
        const second = await new AuthAccessRetentionService(emailDelivery, () => cleanupNow + 2).purgeExpiredBatch(worker2, schemaName, 100);
        assert.equal(second.attempts.removed, 1);
        assert.equal(second.flows.deleted, 1);
        assert.equal(second.payloads.removed, 0);
        await worker2.query('COMMIT');
      } catch (error) {
        await worker2.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { worker2.release(); }

      const afterPiiPurge = await ownerPool.query(`SELECT count(*)::int AS count FROM ${authSchema}.email_flows WHERE flow_id=$1`, [flow.flowId]);
      assert.equal(afterPiiPurge.rows[0].count, 0, 'terminal flow PII is purged after its configured retention deadline');

      const worker3 = await ownerPool.connect();
      try {
        await worker3.query('BEGIN');
        await worker3.query('SET LOCAL ROLE auth_mail_executor');
        const third = await new AuthAccessRetentionService(emailDelivery, () => cleanupNow + 60_001).purgeExpiredBatch(worker3, schemaName, 100);
        assert.equal(third.attempts.removed, 1, 'an attempt expires after its own window');
        await worker3.query('COMMIT');
      } catch (error) {
        await worker3.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { worker3.release(); }

      const diagnostics = JSON.stringify(firstSafeDiagnostics());
      function firstSafeDiagnostics() {
        return AuthEmailDeliveryService.redactedDiagnostics({
          status: 'OK', removed: 1, email: flow.normalizedEmail, bucket_hash: activeHash, ciphertext: 'secret'
        });
      }
      assert.doesNotMatch(diagnostics, /retention@example\.test|bucket_hash|ciphertext|secret/i);
      assert.deepEqual(JSON.parse(diagnostics), { status: 'OK', removed: 1 });
    });
  });
});

test('PA12-T01: el worker ejecuta retención sin crear transporte ni reclamar entregas', async () => {
  const statements = [];
  let transportFactoryCalls = 0;
  const fakeClient = {
    async query(sql) {
      statements.push(String(sql));
      if (String(sql).includes('FROM pg_roles')) return { rows: [{
        session_user: 'auth_mail_executor_login', app_schema: 'public', can_login: true, is_superuser: false,
        bypass_rls: false, can_create_db: false, can_create_role: false, inherits: false, member: true,
        direct_roles: ['auth_mail_executor']
      }] };
      if (String(sql).includes('SELECT current_user')) return { rows: [{ current_user: 'auth_mail_executor', app_schema: 'public' }] };
      if (String(sql).includes('expire_email_flows')) return { rows: [{ result: { status: 'OK', expired: 0, deleted: 0 } }] };
      if (String(sql).includes('expire_auth_access_payloads')) return { rows: [{ result: { status: 'OK', removed: 0, expired: 0 } }] };
      if (String(sql).includes('purge_expired_auth_access_attempts')) return { rows: [{ result: { status: 'OK', removed: 0 } }] };
      return { rows: [] };
    },
    release() {}
  };
  const fakePool = { async connect() { return fakeClient; }, async end() {} };
  const runtime = await startAuthAccessMailWorker({
    pool: fakePool,
    env: {
      AUTH_ACCESS_MAIL_WORKER_ENABLED: 'true',
      AUTH_ACCESS_DISCOVERY_ENABLED: 'false',
      AUTH_ACCESS_MAIL_DATABASE_URL: (() => {
        const url = new URL(process.env.TEST_DATABASE_URL);
        url.username = 'auth_mail_executor_login';
        url.password = 'fixture';
        return url.href;
      })(),
      AUTH_MAIL_ENABLED: 'false'
    },
    now: () => 1_800_000_000_000,
    transportFactory() { transportFactoryCalls++; throw new Error('transport must not be created'); }
  });
  try {
    assert.equal(await runtime.processBatch(), 0);
  } finally { await runtime.stop(); }
  assert.equal(transportFactoryCalls, 0);
  assert.equal(statements.some(sql => sql.includes('claim_auth_email_delivery')), false);
  assert.equal(statements.some(sql => sql.includes('expire_email_flows')), true);
  assert.equal(statements.some(sql => sql.includes('expire_auth_access_payloads')), true);
  assert.equal(statements.some(sql => sql.includes('purge_expired_auth_access_attempts')), true);
});
