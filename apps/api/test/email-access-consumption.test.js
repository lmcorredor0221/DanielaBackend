import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withAppRuntimeRole } from './helpers/app-role.js';

const quote = value => `"${value.replace(/"/g, '""')}"`;
const opaque = prefix => `${prefix}_${crypto.randomBytes(16).toString('hex')}`;

async function seedTenant(pool, platformSchemaName, tenantId, name) {
  const now = Date.now();
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,$1,$2,'','ACTIVE',$3,$3)`, [tenantId, name, now]);
  const poc = { enabled:true, startsAt:new Date(now - 60_000).toISOString(), endsAt:new Date(now + 24*60*60_000).toISOString(),
    channels:['EMAIL_OTP'], allowInstitutionalHandoff:false };
  await pool.query(`UPDATE ${quote(platformSchemaName)}.tenant_auth_policies
    SET poc_access=$2::jsonb,poc_access_version=2,version=version+1,updated_at=$3 WHERE tenant_id=$1`,
  [tenantId, JSON.stringify(poc), now]);
}

async function seedUser(pool, tenantId, id, email, role) {
  await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,$4,$5,'local','ACTIVE',$6)`, [id, tenantId, email, `User ${id}`, role, Date.now()]);
}

test('PA11-T02: prueba OTP, membresías, aislamiento y canje sesión+auditoría atómico', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenantA = `pa11a_${suffix}`;
    const tenantB = `pa11b_${suffix}`;
    const emailOne = `one-${suffix}@example.test`;
    const emailMany = `many-${suffix}@example.test`;
    const studentA = `pa11studenta_${suffix}`;
    const studentB = `pa11studentb_${suffix}`;
    await seedTenant(ownerPool, platformSchemaName, tenantA, 'PA11 tenant A');
    await seedTenant(ownerPool, platformSchemaName, tenantB, 'PA11 tenant B');
    await seedUser(ownerPool, tenantA, studentA, emailOne, 'estudiante');
    await seedUser(ownerPool, tenantA, `pa11manyA_${suffix}`, emailMany, 'estudiante');
    await seedUser(ownerPool, tenantB, studentB, emailMany, 'docente');

    await withAppRuntimeRole(testUrl, schemaName, async ({ pool }) => {
      const { EmailAccessService } = await import('../dist/application/auth/email-access.service.js');
      const { decryptAuthEmailDelivery } = await import('../dist/security/auth-email-delivery-codec.js');
      const authKey = crypto.randomBytes(32);
      const deliveryKey = crypto.randomBytes(32);
      const authConfig = {
        discoveryEnabled:true, publicAuthOrigins:['http://127.0.0.1:3000'], activeHmacKeyId:'pa11hmac',
        hmacKeyring:new Map([['pa11hmac', authKey]]),
        limits:{ ipPerMinute:20, emailPerHour:5, resendPerMinute:1, verifyPerFlow:5, globalSendsPerHour:1000 }
      };
      const deliveryKeyring = { activeKeyId:'pa11delivery', keys:new Map([['pa11delivery', deliveryKey]]) };
      const service = new EmailAccessService({ pool, authConfig, deliveryKeyring });
      const authSchema = quote(`${schemaName}_auth_access`);

      async function begin(email) {
        const contextId = opaque('ctx');
        const browserNonce = crypto.randomBytes(32).toString('base64url');
        const requested = await service.request({ email, channel:'EMAIL_OTP', contextId, browserNonce, tenantHint:tenantA });
        assert.equal(requested.status, 'CREATED');
        const row = (await ownerPool.query(`SELECT d.delivery_id,d.channel,d.payload_ciphertext,d.payload_key_id,d.expires_at
          FROM ${authSchema}.email_deliveries d WHERE d.flow_id=$1`, [requested.flowId])).rows[0];
        assert.ok(row, 'request creates a delivery only after policy/context gate');
        const plaintext = decryptAuthEmailDelivery(row.payload_ciphertext, row.payload_key_id, {
          flowId:requested.flowId, deliveryId:row.delivery_id, channel:row.channel, expiresAt:Number(row.expires_at)
        }, deliveryKeyring);
        const message = JSON.parse(plaintext.toString('utf8'));
        const otp = String(message.text).match(/\b\d{8}\b/)?.[0];
        assert.ok(otp, 'OTP exists only in the encrypted queue payload');
        return { flowId:requested.flowId, contextId, browserNonce, otp };
      }
      async function verify(flow) {
        return service.verify({ ...flow, challengeKeyId:'pa11hmac' });
      }

      const noMembershipFlow = await begin(`absent-${suffix}@example.test`);
      const noMembershipProof = await verify(noMembershipFlow);
      assert.equal(noMembershipProof.status, 'VERIFIED');
      const none = await service.memberships({ ...noMembershipFlow, proofTicket:noMembershipProof.proofTicket });
      assert.equal(none.status, 'OK');
      assert.deepEqual(none.memberships, []);

      const oneFlow = await begin(emailOne);
      const badOtp = oneFlow.otp === '00000000' ? '00000001' : '00000000';
      assert.equal((await verify({ ...oneFlow, otp:badOtp })).status, 'INVALID');
      const attemptsAfterFailure = await ownerPool.query(`SELECT attempt_count FROM ${authSchema}.email_flows WHERE flow_id=$1`, [oneFlow.flowId]);
      assert.equal(attemptsAfterFailure.rows[0].attempt_count, 1, 'un intento incorrecto queda contado por la capability durable');
      const oneProof = await verify(oneFlow);
      assert.equal(oneProof.status, 'VERIFIED');
      const oneMemberships = await service.memberships({ ...oneFlow, proofTicket:oneProof.proofTicket });
      assert.equal(oneMemberships.memberships.length, 1);
      assert.deepEqual(Object.keys(oneMemberships.memberships[0]).sort(), ['role','tenantId','tenantName','tenantSlug']);
      assert.equal(JSON.stringify(oneMemberships).includes(emailOne), false);
      assert.equal(JSON.stringify(oneMemberships).includes(studentA), false);

      const manyFlow = await begin(emailMany);
      const manyProof = await verify(manyFlow);
      assert.equal(manyProof.status, 'VERIFIED');
      const manyMemberships = await service.memberships({ ...manyFlow, proofTicket:manyProof.proofTicket });
      assert.equal(manyMemberships.memberships.length, 2);
      assert.deepEqual(manyMemberships.memberships.map(item => item.tenantId).sort(), [tenantA, tenantB].sort());
      assert.deepEqual(manyMemberships.memberships.map(item => item.role).sort(), ['docente','estudiante']);

      const mismatch = await service.memberships({ ...manyFlow, contextId:opaque('ctx'), proofTicket:manyProof.proofTicket });
      assert.notEqual(mismatch.status, 'OK', 'el ticket no puede consultarse con otro contextId');

      const rollbackFlow = await begin(emailOne);
      const rollbackProof = await verify(rollbackFlow);
      assert.equal(rollbackProof.status, 'VERIFIED');
      const triggerFn = quote(schemaName) + '.' + quote('pa11_fail_poc_session');
      await ownerPool.query(`CREATE FUNCTION ${triggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.auth_method='POC_ACCESS' THEN RAISE EXCEPTION 'fixture session insert failure'; END IF; RETURN NEW; END $$`);
      await ownerPool.query(`CREATE TRIGGER pa11_fail_poc_session BEFORE INSERT ON ${quote(schemaName)}.auth_sessions
        FOR EACH ROW EXECUTE FUNCTION ${triggerFn}()`);
      const failedSelect = await service.select({ tenantId:tenantA, flowId:rollbackFlow.flowId, contextId:rollbackFlow.contextId,
        browserNonce:rollbackFlow.browserNonce, proofTicket:rollbackProof.proofTicket, userAgent:'PA11 disposable test' });
      assert.equal(failedSelect.status, 'UNAVAILABLE', 'session error prevents session creation success');
      const afterRollback = await ownerPool.query(`SELECT state,normalized_email FROM ${authSchema}.email_flows WHERE flow_id=$1`, [rollbackFlow.flowId]);
      assert.equal(afterRollback.rows[0].state, 'VERIFIED', 'outer transaction rollback restores flow claim');
      assert.equal(afterRollback.rows[0].normalized_email, emailOne);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(schemaName)}.auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`, [tenantA, studentA])).rows[0].n, 0);
      await ownerPool.query(`DROP TRIGGER pa11_fail_poc_session ON ${quote(schemaName)}.auth_sessions`);
      await ownerPool.query(`DROP FUNCTION ${triggerFn}()`);

      const selected = await service.select({ tenantId:tenantA, flowId:rollbackFlow.flowId, contextId:rollbackFlow.contextId,
        browserNonce:rollbackFlow.browserNonce, proofTicket:rollbackProof.proofTicket, userAgent:'PA11 disposable test' });
      assert.equal(selected.status, 'SELECTED');
      assert.equal(selected.user.id, studentA);
      assert.equal(selected.user.role, 'estudiante');
      assert.ok(selected.session.absoluteExpiresAt <= Date.now() + 8*60*60_000);
      assert.ok(selected.session.expiresAt <= selected.session.absoluteExpiresAt);
      const finalFlow = await ownerPool.query(`SELECT state,normalized_email,proof_ticket_hash FROM ${authSchema}.email_flows WHERE flow_id=$1`, [rollbackFlow.flowId]);
      assert.equal(finalFlow.rows[0].state, 'CONSUMED');
      assert.equal(finalFlow.rows[0].normalized_email, null);
      assert.equal(finalFlow.rows[0].proof_ticket_hash, null);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(schemaName)}.auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`, [tenantA, studentA])).rows[0].n, 1);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(schemaName)}.audit_events WHERE tenant_id=$1 AND actor_id=$2 AND action='AUTH_EMAIL_OTP_LOGIN'`, [tenantA, studentA])).rows[0].n, 1);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(platformSchemaName)}.license_activations WHERE tenant_id=$1`, [tenantA])).rows[0].n, 0,
        'iniciar sesión por OTP no activa una licencia; esta nace en la primera interacción académica');
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(platformSchemaName)}.student_interaction_receipts WHERE tenant_id=$1`, [tenantA])).rows[0].n, 0);
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(schemaName)}.ai_calls WHERE tenant_id=$1`, [tenantA])).rows[0].n, 0,
        'la autenticación no consume ni registra llamadas de IA');

      const crossTenant = await service.select({ tenantId:tenantB, flowId:rollbackFlow.flowId, contextId:rollbackFlow.contextId,
        browserNonce:rollbackFlow.browserNonce, proofTicket:rollbackProof.proofTicket });
      assert.notEqual(crossTenant.status, 'SELECTED', 'un flujo consumido no permite sesión en otro tenant');
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM ${quote(schemaName)}.auth_sessions WHERE tenant_id=$1`, [tenantB])).rows[0].n, 0);
    });
  });
});
