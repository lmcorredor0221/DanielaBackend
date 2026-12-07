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

test('PA10a-T01: capabilities aislan tablas, exigen proof y listan sólo membresías activas elegibles', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenantA = `pa10a_a_${suffix}`;
    const tenantB = `pa10a_b_${suffix}`;
    const tenantDisabled = `pa10a_off_${suffix}`;
    const email = `pilot-${suffix}@example.test`;
    await seedTenant(ownerPool, platformSchemaName, { id: tenantA, slug: `${tenantA}-slug`, name: 'PA10a A' });
    await seedTenant(ownerPool, platformSchemaName, { id: tenantB, slug: `${tenantB}-slug`, name: 'PA10a B' });
    await seedTenant(ownerPool, platformSchemaName, { id: tenantDisabled, slug: `${tenantDisabled}-slug`, name: 'PA10a disabled', pilotEnabled: false });
    const userA = await seedUser(ownerPool, tenantA, email, 'estudiante');
    const userB = await seedUser(ownerPool, tenantB, email, 'docente');
    await seedUser(ownerPool, tenantDisabled, email, 'estudiante');
    await seedUser(ownerPool, tenantA, `admin-${suffix}@example.test`, 'admin');
    await seedUser(ownerPool, tenantB, `inactive-${suffix}@example.test`, 'estudiante', 'INACTIVE');

    const roleShape = await ownerPool.query(`SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,
      pg_has_role('app_rw','auth_access_capability','MEMBER') AS app_has_capability,
      pg_has_role('platform_rw','auth_access_capability','MEMBER') AS platform_has_capability
      FROM pg_roles r WHERE r.rolname='auth_access_capability'`);
    assert.deepEqual(roleShape.rows[0], {
      rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false,
      app_has_capability: false, platform_has_capability: false
    });
    const authSchema = `${schemaName}_auth_access`;

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const repo = new PgAuthEmailFlowRepository(pool);
      await assert.rejects(pool.query(`SELECT flow_id FROM ${quote(authSchema)}.email_flows`), error => error.code === '42501');
      await assert.rejects(pool.query('SET ROLE auth_access_capability'), error => error.code === '42501');
      await assert.rejects(pool.query(`SELECT ${quote(platformSchemaName)}.read_pilot_policy_for_verified_flow($1,$2,$3,$4,$5,$6,FALSE)`,
        [randomId('flow'), randomId('context'), hash('ticket'), hash('nonce'), tenantA, now()]), error => error.code === '42501');

      const created = await createPending(repo, email);
      const wrong = await repo.verify({
        flowId: created.input.flowId, contextId: created.input.contextId, channel: 'EMAIL_OTP',
        challengeMac: hash('wrong-fixture-code'), browserNonceHash: created.input.browserNonceHash,
        proofTicketHash: created.proofTicketHash, proofKeyId: created.proofKeyId, now: now()
      });
      assert.equal(wrong.status, 'INVALID');
      assert.equal(wrong.attemptsRemaining, 4);
      const verified = await verifyFlow(repo, created);
      assert.equal(verified.status, 'VERIFIED');

      const wrongTicket = await repo.listMemberships({ ...membershipArgs(created), proofTicketHash: hash('different-ticket') });
      assert.equal(wrongTicket.status, 'NOT_VERIFIED');
      assert.deepEqual(wrongTicket.memberships, []);
      const wrongContext = await repo.listMemberships({ ...membershipArgs(created), contextId: randomId('other-context') });
      assert.equal(wrongContext.status, 'NOT_VERIFIED');
      const result = await repo.listMemberships(membershipArgs(created));
      assert.equal(result.status, 'OK');
      const memberships = result.memberships;
      assert.deepEqual(memberships.map(item => item.tenantId).sort(), [tenantA, tenantB].sort());
      assert.equal(memberships.find(item => item.tenantId === tenantA)?.userId, userA);
      assert.equal(memberships.find(item => item.tenantId === tenantB)?.userId, userB);
      assert.equal(memberships.find(item => item.tenantId === tenantA)?.role, 'estudiante');
      assert.equal(memberships.find(item => item.tenantId === tenantB)?.role, 'docente');
      assert.equal(JSON.stringify(result).includes(email), false);
      assert.equal(JSON.stringify(result).includes(tenantDisabled), false);

      const scopedClient = await pool.connect();
      try {
        await scopedClient.query('BEGIN');
        await scopedClient.query("SELECT set_config('app.tenant_id',$1,true)", [tenantA]);
        const visible = await scopedClient.query('SELECT id FROM users WHERE lower(email)=$1', [email]);
        assert.deepEqual(visible.rows.map(row => row.id), [userA], 'existing app RLS continues to isolate tenant rows');
        await scopedClient.query('ROLLBACK');
      } finally { scopedClient.release(); }
    });
  });
});

