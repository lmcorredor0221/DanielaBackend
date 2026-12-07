import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

const quote = value => `"${value.replace(/"/g, '""')}"`;
const opaque = prefix => `${prefix}_${crypto.randomBytes(16).toString('hex')}`;

async function seedTenant(pool, platformSchemaName, tenantId, email, channel = 'EMAIL_LINK') {
  const now = Date.now();
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,$1,$2,'','ACTIVE',$3,$3)`, [tenantId, `PA14 ${tenantId}`, now]);
  const poc = {
    enabled: true,
    startsAt: new Date(now - 60_000).toISOString(),
    endsAt: new Date(now + 24 * 60 * 60_000).toISOString(),
    channels: [channel],
    allowInstitutionalHandoff: false
  };
  await pool.query(`UPDATE ${quote(platformSchemaName)}.tenant_auth_policies
    SET poc_access=$2::jsonb,poc_access_version=2,version=version+1,updated_at=$3 WHERE tenant_id=$1`,
  [tenantId, JSON.stringify(poc), now]);
  const userId = opaque('pa14student');
  await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,'PA14 Student','estudiante','local','ACTIVE',$4)`, [userId, tenantId, email, now]);
  return userId;
}

test('PA14-T01: enlace opaco, ligado a navegador/propósito, de un solo uso y tenant', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenantA = `pa14a_${suffix}`;
    const tenantB = `pa14b_${suffix}`;
    const email = `pa14-${suffix}@example.test`;
    const studentA = await seedTenant(ownerPool, platformSchemaName, tenantA, email);
    await seedTenant(ownerPool, platformSchemaName, tenantB, email, 'EMAIL_OTP');

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const { EmailAccessService } = await import('../dist/application/auth/email-access.service.js');
      const { decryptAuthEmailDelivery } = await import('../dist/security/auth-email-delivery-codec.js');
      const authKey = crypto.randomBytes(32);
      const deliveryKey = crypto.randomBytes(32);
      let currentTime = Date.now();
      const authConfig = {
        discoveryEnabled: true,
        publicAuthOrigins: ['http://127.0.0.1:3000'],
        activeHmacKeyId: 'pa14hmac',
        hmacKeyring: new Map([['pa14hmac', authKey]]),
        limits: { ipPerMinute: 20, emailPerHour: 5, resendPerMinute: 1, verifyPerFlow: 5, globalSendsPerHour: 1000 }
      };
      const deliveryKeyring = { activeKeyId: 'pa14delivery', keys: new Map([['pa14delivery', deliveryKey]]) };
      const service = new EmailAccessService({ pool, authConfig, deliveryKeyring, now: () => currentTime });
      const authSchema = quote(`${schemaName}_auth_access`);

      async function requestLink() {
        const contextId = opaque('ctx');
        const browserNonce = crypto.randomBytes(32).toString('base64url');
        const requested = await service.request({ email, channel: 'EMAIL_LINK', contextId, browserNonce, tenantHint: tenantA });
        assert.equal(requested.status, 'CREATED');
        const row = (await ownerPool.query(`SELECT d.delivery_id,d.channel,d.payload_ciphertext,d.payload_key_id,d.expires_at
          FROM ${authSchema}.email_deliveries d WHERE d.flow_id=$1`, [requested.flowId])).rows[0];
        assert.ok(row);
        assert.equal(row.channel, 'EMAIL_LINK');
        const plaintext = decryptAuthEmailDelivery(row.payload_ciphertext, row.payload_key_id, {
          flowId: requested.flowId, deliveryId: row.delivery_id, channel: row.channel, expiresAt: Number(row.expires_at)
        }, deliveryKeyring);
        const message = JSON.parse(plaintext.toString('utf8'));
        const linkText = String(message.text || '').match(/https?:\/\/[^\s]+/)?.[0]?.replace(/[.,!?]+$/, '');
        assert.ok(linkText, 'el correo cifrado incluye un enlace explícito');
        const link = new URL(linkText);
        assert.equal(link.origin, 'http://127.0.0.1:3000');
        assert.equal(link.search, '', 'el secreto no viaja en query');
        assert.match(link.hash, /^#\/login\?/);
        const query = new URLSearchParams(link.hash.slice(link.hash.indexOf('?') + 1));
        assert.equal(query.get('emailLinkFlowId'), requested.flowId);
        const token = query.get('emailLinkToken');
        assert.equal(/^[A-Za-z0-9_-]{43}$/.test(token || ''), true);
        const stored = (await ownerPool.query(`SELECT channel,challenge_mac,challenge_key_id,state,attempt_count
          FROM ${authSchema}.email_flows WHERE flow_id=$1`, [requested.flowId])).rows[0];
        assert.equal(stored.channel, 'EMAIL_LINK');
        assert.equal(stored.state, 'PENDING');
        assert.equal(stored.challenge_mac === token, false);
        assert.equal(stored.challenge_mac.length, 64);
        assert.equal(JSON.stringify({ stored, ciphertext: row.payload_ciphertext.toString('base64') }).includes(token), false,
          'el token sin cifrar no está en columnas ni en ciphertext');
        return { flowId: requested.flowId, contextId, browserNonce, token };
      }

      const flow = await requestLink();
      const wrongBrowser = await service.verifyLink({ ...flow, contextId: opaque('ctx') });
      assert.equal(wrongBrowser.status, 'INVALID', 'otro contexto no puede consumir el enlace');
      const wrongPurpose = await service.verify({
        flowId: flow.flowId, otp: '00000000', contextId: flow.contextId, browserNonce: flow.browserNonce, challengeKeyId: 'pa14hmac'
      });
      assert.equal(wrongPurpose.status, 'INVALID', 'el endpoint OTP no consume un flujo EMAIL_LINK');
      const proof = await service.verifyLink(flow);
      assert.equal(proof.status, 'VERIFIED');
      assert.ok(proof.proofTicket);
      const memberships = await service.memberships({ ...flow, proofTicket: proof.proofTicket });
      assert.equal(memberships.status, 'OK');
      assert.deepEqual(memberships.memberships.map(item => item.tenantId), [tenantA],
        'la política de B no permite resolver su membresía mediante EMAIL_LINK');
      const selected = await service.select({ tenantId: tenantA, ...flow, proofTicket: proof.proofTicket, userAgent: 'PA14 disposable test' });
      assert.equal(selected.status, 'SELECTED');
      assert.equal(selected.user.id, studentA);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(schemaName)}.audit_events
        WHERE tenant_id=$1 AND actor_id=$2 AND action='AUTH_EMAIL_LINK_LOGIN'`, [tenantA, studentA])).rows[0].n, 1);
      assert.notEqual((await service.verifyLink(flow)).status, 'VERIFIED', 'el enlace consumido no admite replay');

      const expiring = await requestLink();
      currentTime += 10 * 60_000 + 1;
      const expired = await service.verifyLink(expiring);
      assert.notEqual(expired.status, 'VERIFIED', 'el enlace vencido no crea proofTicket');
      const expiredState = await ownerPool.query(`SELECT state FROM ${authSchema}.email_flows WHERE flow_id=$1`, [expiring.flowId]);
      assert.equal(expiredState.rows[0].state, 'EXPIRED');
    });
  });
});
