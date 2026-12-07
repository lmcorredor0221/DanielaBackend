import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { PgAuthEmailFlowRepository } from '../dist/infrastructure/pg/auth-email-flow.repo.js';
import { AuthEmailDeliveryService } from '../dist/application/auth/auth-email-delivery.service.js';

const key = Buffer.alloc(32, 17);
const keyring = { activeKeyId: 'delivery-v1', keys: new Map([['delivery-v1', key]]) };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const id = prefix => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const quote = value => `"${value.replace(/"/g, '""')}"`;

function flowInput(now) {
  return {
    flowId: id('flow'), contextId: id('context'), normalizedEmail: 'learner@example.test', channel: 'EMAIL_OTP',
    challengeMac: hash('fixture-otp'), challengeKeyId: 'fixture-hmac', browserNonceHash: hash('fixture-nonce'),
    now, expiresAt: now + 600_000
  };
}

function deliveryInput(flow, now) {
  return {
    deliveryId: id('delivery'), flowId: flow.flowId, channel: flow.channel, expiresAt: flow.expiresAt, now,
    recipient: flow.normalizedEmail, subject: 'Código de acceso', text: 'Código temporal de fixture'
  };
}

test('PA10b-T01: el flow y la entrega cifrada comparten transacción, son idempotentes y expiran sin retry ciego', async () => {
  await withTestDb(async (ownerPool, { schemaName, testUrl }) => {
    const now = Date.now();
    const authSchema = quote(`${schemaName}_auth_access`);
    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const repository = new PgAuthEmailFlowRepository(pool);
      const service = new AuthEmailDeliveryService(keyring);

      const rolledBack = flowInput(now);
      const rollbackClient = await pool.connect();
      try {
        await rollbackClient.query('BEGIN');
        assert.equal((await repository.createInTransaction(rollbackClient, rolledBack)).status, 'CREATED');
        const skipped = await service.enqueueInTransaction(rollbackClient, deliveryInput(rolledBack, now));
        assert.equal(skipped.status, 'ENQUEUED');
        await rollbackClient.query('ROLLBACK');
      } finally { rollbackClient.release(); }
      const rollbackCounts = await ownerPool.query(`SELECT
        (SELECT count(*)::int FROM ${authSchema}.email_flows WHERE flow_id=$1) AS flows,
        (SELECT count(*)::int FROM ${authSchema}.email_deliveries WHERE flow_id=$1) AS deliveries`, [rolledBack.flowId]);
      assert.deepEqual(rollbackCounts.rows[0], { flows: 0, deliveries: 0 }, 'rollback removes both records');

      const flow = flowInput(now);
      const delivery = deliveryInput(flow, now);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        assert.equal((await repository.createInTransaction(client, flow)).status, 'CREATED');
        assert.equal((await service.enqueueInTransaction(client, delivery)).status, 'ENQUEUED');
        assert.equal((await service.enqueueInTransaction(client, delivery)).status, 'ALREADY_ENQUEUED');
        await client.query('COMMIT');
      } finally { client.release(); }

      const stored = await ownerPool.query(`SELECT d.delivery_id,d.status,d.payload_ciphertext,d.payload_key_id,
        f.normalized_email FROM ${authSchema}.email_deliveries d JOIN ${authSchema}.email_flows f USING(flow_id) WHERE d.flow_id=$1`, [flow.flowId]);
      assert.equal(stored.rows.length, 1);
      assert.equal(stored.rows[0].status, 'PENDING');
      assert.ok(Buffer.isBuffer(stored.rows[0].payload_ciphertext));
      assert.notEqual(stored.rows[0].payload_ciphertext.toString('utf8').includes('learner@example.test'), true);
      assert.equal(stored.rows[0].payload_key_id, 'delivery-v1');

      await assert.rejects(pool.query(`SELECT flow_id FROM ${authSchema}.email_flows`), /permission denied|permiso denegado/i);
      await assert.rejects(pool.query(`SELECT delivery_id FROM ${authSchema}.email_deliveries`), /permission denied|permiso denegado/i);

      const worker = await ownerPool.connect();
      try {
        await worker.query('BEGIN');
        const appSchema = (await worker.query('SELECT current_schema() AS schema_name')).rows[0]?.schema_name;
        assert.equal(appSchema, schemaName, 'capture fixture schema before assuming the worker role');
        await worker.query('SET LOCAL ROLE auth_mail_executor');
        const claims = await service.claimBatch(worker, { now: now + 1, batchSize: 10, leaseId: id('lease'), leaseMs: 30_000 }, appSchema);
        assert.equal(claims.length, 1);
        assert.equal(claims[0].recipient, 'learner@example.test');
        const sent = [];
        const result = await service.deliver(claims[0], { async sendMail(message) { sent.push(message); throw new Error('simulated disconnect'); } }, 'daniela@example.test', now + 2);
        assert.deepEqual(result, { outcome: 'UNKNOWN', safeErrorCode: 'SMTP_RESULT_UNKNOWN' });
        assert.equal(sent.length, 1);
        assert.equal((await service.reconcile(worker, claims[0], result, now + 3, appSchema)).status, 'UNKNOWN');
        const automaticRetry = await service.claimBatch(worker, { now: now + 4, batchSize: 10, leaseId: id('lease'), leaseMs: 30_000 }, appSchema);
        assert.equal(automaticRetry.length, 0, 'UNKNOWN is never automatically retried');
        await worker.query('COMMIT');
      } finally { worker.release(); }

      const cooldownClient = await pool.connect();
      try { assert.equal((await service.requestResend(cooldownClient, flow.flowId, now + 30_000)).status, 'COOLDOWN'); }
      finally { cooldownClient.release(); }
      const resendClient = await pool.connect();
      try {
        assert.equal((await service.requestResend(resendClient, flow.flowId, now + 60_001)).status, 'QUEUED');
      } finally { resendClient.release(); }

      const expiryClient = await ownerPool.connect();
      try {
        await expiryClient.query('BEGIN');
        const appSchema = (await expiryClient.query('SELECT current_schema() AS schema_name')).rows[0]?.schema_name;
        assert.equal(appSchema, schemaName, 'capture fixture schema before assuming the worker role');
        await expiryClient.query('SET LOCAL ROLE auth_mail_executor');
        await service.expire(expiryClient, flow.expiresAt + 1, 100, appSchema);
        await expiryClient.query('COMMIT');
      } finally { expiryClient.release(); }
      const expired = await ownerPool.query(`SELECT d.status,d.payload_ciphertext,d.payload_key_id,f.state
        FROM ${authSchema}.email_deliveries d JOIN ${authSchema}.email_flows f USING(flow_id) WHERE d.flow_id=$1`, [flow.flowId]);
      assert.equal(expired.rows[0]?.state, 'EXPIRED');
      assert.equal(expired.rows[0]?.payload_ciphertext, null);
      assert.equal(expired.rows[0]?.payload_key_id, null);
    });
  });
});
