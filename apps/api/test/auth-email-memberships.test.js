import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';
import { PgAuthEmailFlowRepository } from '../dist/infrastructure/pg/auth-email-flow.repo.js';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const randomId = prefix => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const now = () => Date.now();
const quote = value => `"${value.replace(/"/g, '""')}"`;

async function seedTenant(pool, platformSchemaName, input) {
  const timestamp = now();
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$6)`, [input.id, input.slug, input.name, `${input.slug}.invalid`, input.status ?? 'ACTIVE', timestamp]);
  if (input.pilotEnabled !== false) {
    const policy = {
      enabled: true,
      startsAt: new Date(timestamp - 60_000).toISOString(),
      endsAt: new Date(timestamp + 86_400_000).toISOString(),
      channels: ['EMAIL_OTP'],
      allowInstitutionalHandoff: false
    };
    await pool.query(`UPDATE ${quote(platformSchemaName)}.tenant_auth_policies
      SET poc_access=$2::jsonb,poc_access_version=2,version=version+1,updated_at=$3 WHERE tenant_id=$1`,
    [input.id, JSON.stringify(policy), timestamp]);
  }
}

async function seedUser(pool, tenantId, email, role = 'estudiante', status = 'ACTIVE') {
  const id = randomId('user');
  await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,'Fixture user',$4,'local',$5,$6)`, [id, tenantId, email, role, status, now()]);
  return id;
}

async function createPending(repo, email, time = now()) {
  const input = {
    flowId: randomId('flow'), contextId: randomId('context'), normalizedEmail: email.trim().toLowerCase(),
    channel: 'EMAIL_OTP', challengeMac: hash('otp-secret-for-fixture'), challengeKeyId: 'fixture-key-v1',
    browserNonceHash: hash('browser-nonce-fixture'), tenantHint: null, now: time, expiresAt: time + 600_000
  };
  const result = await repo.create(input);
  assert.equal(result.status, 'CREATED');
  assert.equal(Object.hasOwn(result, 'normalizedEmail'), false);
  return { input, proofTicketHash: hash('proof-ticket-fixture'), proofKeyId: 'proof-key-v1' };
}

async function verifyFlow(repo, created, time = now()) {
  const result = await repo.verify({
    flowId: created.input.flowId, contextId: created.input.contextId, channel: 'EMAIL_OTP',
    challengeMac: created.input.challengeMac, browserNonceHash: created.input.browserNonceHash,
    proofTicketHash: created.proofTicketHash, proofKeyId: created.proofKeyId, now: time
  });
  return result;
}

function membershipArgs(created, time = now()) {
  return {
    flowId: created.input.flowId, contextId: created.input.contextId,
    proofTicketHash: created.proofTicketHash, browserNonceHash: created.input.browserNonceHash, now: time
  };
}

test('PA10a-T02: membresías 0/1/N, claim revalida política y consumo se comparte con la transacción caller', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenantA = `pa10b_a_${suffix}`;
    const tenantB = `pa10b_b_${suffix}`;
    const emailMany = `many-${suffix}@example.test`;
    const emailOne = `one-${suffix}@example.test`;
    await seedTenant(ownerPool, platformSchemaName, { id: tenantA, slug: `${tenantA}-slug`, name: 'PA10a A' });
    await seedTenant(ownerPool, platformSchemaName, { id: tenantB, slug: `${tenantB}-slug`, name: 'PA10a B' });
    await seedUser(ownerPool, tenantA, emailMany, 'estudiante');
    await seedUser(ownerPool, tenantB, emailMany, 'docente');
    await seedUser(ownerPool, tenantA, emailOne, 'estudiante');

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const repo = new PgAuthEmailFlowRepository(pool);
      const empty = await createPending(repo, `missing-${suffix}@example.test`);
      assert.equal((await verifyFlow(repo, empty)).status, 'VERIFIED');
      const emptyResult = await repo.listMemberships(membershipArgs(empty));
      assert.equal(emptyResult.status, 'OK');
      assert.deepEqual(emptyResult.memberships, []);

      const one = await createPending(repo, emailOne);
      assert.equal((await verifyFlow(repo, one)).status, 'VERIFIED');
      const oneResult = await repo.listMemberships(membershipArgs(one));
      assert.equal(oneResult.memberships.length, 1);

      const many = await createPending(repo, emailMany);
      assert.equal((await verifyFlow(repo, many)).status, 'VERIFIED');
      const manyResult = await repo.listMemberships(membershipArgs(many));
      assert.deepEqual(manyResult.memberships.map(item => item.tenantId).sort(), [tenantA, tenantB].sort());

      const currentTime = now();
      const disabledPolicy = {
        enabled: false, startsAt: null, endsAt: null, channels: [], allowInstitutionalHandoff: false
      };
      await ownerPool.query(`UPDATE ${quote(platformSchemaName)}.tenant_auth_policies
        SET poc_access=$2::jsonb,poc_access_version=poc_access_version+1,version=version+1,updated_at=$3 WHERE tenant_id=$1`,
      [tenantB, JSON.stringify(disabledPolicy), currentTime]);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const rejected = await repo.claimMembershipInTransaction(client, { ...membershipArgs(many, currentTime), tenantId: tenantB });
        assert.equal(rejected.status, 'MEMBERSHIP_NOT_ELIGIBLE', 'policy change after listing is revalidated at claim');
        await client.query('ROLLBACK');
      } finally { client.release(); }

      const rollbackClaim = await createPending(repo, emailOne);
      assert.equal((await verifyFlow(repo, rollbackClaim)).status, 'VERIFIED');
      const rollbackMemberships = await repo.listMemberships(membershipArgs(rollbackClaim));
      assert.equal(rollbackMemberships.memberships.length, 1);
      assert.equal(rollbackMemberships.memberships[0]?.tenantId, tenantA);
      const rollbackClient = await pool.connect();
      try {
        await rollbackClient.query('BEGIN');
        const claimed = await repo.claimMembershipInTransaction(rollbackClient, { ...membershipArgs(rollbackClaim), tenantId: tenantA });
        assert.equal(claimed.status, 'CLAIMED');
        assert.equal(claimed.userId, oneResult.memberships[0]?.userId);
        const revokeClient = await ownerPool.connect();
        try {
          await revokeClient.query('BEGIN');
          await revokeClient.query("SET LOCAL lock_timeout='150ms'");
          await assert.rejects(
            revokeClient.query('UPDATE users SET status=$3 WHERE tenant_id=$1 AND id=$2', [tenantA, claimed.userId, 'INACTIVE']),
            error => error.code === '55P03'
          );
          await revokeClient.query('ROLLBACK');
        } catch (error) {
          await revokeClient.query('ROLLBACK').catch(() => {});
          throw error;
        } finally { revokeClient.release(); }
        await rollbackClient.query('ROLLBACK');
      } finally { rollbackClient.release(); }
      const rollbackState = await ownerPool.query(`SELECT state,normalized_email FROM ${quote(`${schemaName}_auth_access`)}.email_flows WHERE flow_id=$1`, [rollbackClaim.input.flowId]);
      assert.equal(rollbackState.rows[0]?.state, 'VERIFIED', 'outer rollback restores flow claim for atomic session creation');
      assert.equal(rollbackState.rows[0]?.normalized_email, emailOne);

      const revokedFlow = await createPending(repo, emailOne);
      assert.equal((await verifyFlow(repo, revokedFlow)).status, 'VERIFIED');
      assert.equal((await repo.listMemberships(membershipArgs(revokedFlow))).memberships.length, 1);
      await ownerPool.query('UPDATE users SET status=$3 WHERE tenant_id=$1 AND id=$2', [tenantA, oneResult.memberships[0].userId, 'INACTIVE']);
      const revokedClient = await pool.connect();
      try {
        await revokedClient.query('BEGIN');
        const revoked = await repo.claimMembershipInTransaction(revokedClient, { ...membershipArgs(revokedFlow), tenantId: tenantA });
        assert.equal(revoked.status, 'MEMBERSHIP_NOT_ELIGIBLE', 'claim revalidates user status after membership listing');
        await revokedClient.query('ROLLBACK');
      } finally { revokedClient.release(); }
      await ownerPool.query('UPDATE users SET status=$3 WHERE tenant_id=$1 AND id=$2', [tenantA, oneResult.memberships[0].userId, 'ACTIVE']);

      const concurrent = await createPending(repo, emailOne);
      assert.equal((await verifyFlow(repo, concurrent)).status, 'VERIFIED');
      const claim = async () => {
        const txClient = await pool.connect();
        try {
          await txClient.query('BEGIN');
          const result = await repo.claimMembershipInTransaction(txClient, { ...membershipArgs(concurrent), tenantId: tenantA });
          await txClient.query('COMMIT');
          return result;
        } catch (error) {
          await txClient.query('ROLLBACK').catch(() => {});
          throw error;
        } finally { txClient.release(); }
      };
      const claims = await Promise.all([claim(), claim()]);
      assert.equal(claims.filter(result => result.status === 'CLAIMED').length, 1);
      assert.equal(claims.filter(result => result.status !== 'CLAIMED').length, 1);
      const consumed = await ownerPool.query(`SELECT state,normalized_email,proof_ticket_hash FROM ${quote(`${schemaName}_auth_access`)}.email_flows WHERE flow_id=$1`, [concurrent.input.flowId]);
      assert.equal(consumed.rows[0]?.state, 'CONSUMED');
      assert.equal(consumed.rows[0]?.normalized_email, null);
      assert.equal(consumed.rows[0]?.proof_ticket_hash, null);
      assert.equal((await repo.listMemberships(membershipArgs(concurrent))).status, 'NOT_VERIFIED');

      const suspendFlow = await createPending(repo, emailOne);
      assert.equal((await verifyFlow(repo, suspendFlow)).status, 'VERIFIED');
      assert.equal((await repo.listMemberships(membershipArgs(suspendFlow))).memberships.length, 1);
      await ownerPool.query('UPDATE tenants SET status=$2 WHERE id=$1', [tenantA, 'SUSPENDED']);
      const suspendClient = await pool.connect();
      try {
        await suspendClient.query('BEGIN');
        const suspended = await repo.claimMembershipInTransaction(suspendClient, {
          ...membershipArgs(suspendFlow), tenantId: tenantA
        });
        assert.equal(suspended.status, 'MEMBERSHIP_NOT_ELIGIBLE', 'claim revalidates tenant status after membership listing');
        await suspendClient.query('ROLLBACK');
      } finally { suspendClient.release(); }
    });
  });
});
