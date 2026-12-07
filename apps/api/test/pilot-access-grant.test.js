import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { PilotAccessGrantService } from '../dist/application/pilot-access-grant.service.js';
import { UserAccessInvitationService } from '../dist/application/user-access-invitation.service.js';

function quoteIdentifier(value) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid schema identifier');
  return `"${value}"`;
}

async function withFixture(run) {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const scoped = new URL(testUrl);
    scoped.searchParams.set('options', `-c search_path=${schemaName},public`);
    const apiPool = new pg.Pool({ connectionString: scoped.href, max: 10 });
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenant = { a: `pa05a_${suffix}`, b: `pa05b_${suffix}`, c: `pa05c_${suffix}` };
    const user = {
      adminA: `pa05aa_${suffix}`, adminB: `pa05ab_${suffix}`, adminC: `pa05ac_${suffix}`,
      studentA: `pa05sa_${suffix}`, teacherA: `pa05ta_${suffix}`, inactiveA: `pa05ia_${suffix}`, adminTargetA: `pa05xa_${suffix}`,
      studentB: `pa05sb_${suffix}`, studentC: `pa05sc_${suffix}`
    };
    const emails = {
      studentA: `pa05-student-${suffix}@example.test`, teacherA: `pa05-teacher-${suffix}@example.test`,
      inactiveA: `pa05-inactive-${suffix}@example.test`, adminTargetA: `pa05-admin-target-${suffix}@example.test`,
      studentB: `pa05-student-b-${suffix}@example.test`, studentC: `pa05-student-c-${suffix}@example.test`
    };
    const now = Date.now();
    let clock = now;
    const pilot = new PilotAccessGrantService(apiPool, undefined, () => clock);
    const local = new UserAccessInvitationService(apiPool, undefined, () => clock);
    try {
      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,branding,regional,created_at,updated_at)
        VALUES ($1,$1,'PA05 A','a.pa05.test','ACTIVE','{}','{}',$4,$4),
               ($2,$2,'PA05 B','b.pa05.test','ACTIVE','{}','{}',$4,$4),
               ($3,$3,'PA05 C','c.pa05.test','ACTIVE','{}','{}',$4,$4)`, [tenant.a, tenant.b, tenant.c, now]);
      await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES ($1,$4,'admin-a@pa05.test','PA05 Admin A','admin','local','ACTIVE',$9),
               ($2,$5,'admin-b@pa05.test','PA05 Admin B','admin','local','ACTIVE',$9),
               ($3,$6,'admin-c@pa05.test','PA05 Admin C','admin','local','ACTIVE',$9),
               ($7,$4,$10,'Student A','estudiante','local','ACTIVE',$9),
               ($8,$4,$11,'Teacher A','docente','local','ACTIVE',$9),
               ($12,$4,$13,'Inactive A','estudiante','local','INACTIVE',$9),
               ($14,$4,$15,'Admin target A','admin','local','ACTIVE',$9),
               ($16,$5,$17,'Student B','estudiante','local','ACTIVE',$9),
               ($18,$6,$19,'Student C','estudiante','local','ACTIVE',$9)`,
        [user.adminA, user.adminB, user.adminC, tenant.a, tenant.b, tenant.c, user.studentA, user.teacherA, now,
          emails.studentA, emails.teacherA, user.inactiveA, emails.inactiveA, user.adminTargetA, emails.adminTargetA,
          user.studentB, emails.studentB, user.studentC, emails.studentC]);
      const poc = { enabled: true, startsAt: new Date(now - 60_000).toISOString(),
        endsAt: new Date(now + 3 * 24 * 60 * 60_000).toISOString(), channels: [], allowInstitutionalHandoff: true };
      await ownerPool.query(`UPDATE ${quoteIdentifier(platformSchemaName)}.tenant_auth_policies
        SET poc_access=$2::jsonb,poc_access_version=4,updated_at=$3 WHERE tenant_id=ANY($1::varchar[])`,
        [[tenant.a, tenant.b, tenant.c], JSON.stringify(poc), now]);
      await run({ ownerPool, schemaName, platformSchemaName, tenant, user, emails, now, pilot, local,
        setClock: value => { clock = value; } });
    } finally {
      await apiPool.end();
    }
  });
}

test('PA05-T01: concesión manual por tenant, un uso, política y compatibilidad de propósito', async () => {
  await withFixture(async ({ ownerPool, schemaName, tenant, user, emails, now, pilot, local, setClock, ...fixture }) => {
    assert.equal((await pilot.issue({ tenantId: tenant.a, userId: user.studentA, actorId: user.studentA })).status, 'ACTOR_NOT_ALLOWED');
    assert.equal((await pilot.issue({ tenantId: tenant.a, userId: user.inactiveA, actorId: user.adminA })).status, 'USER_INACTIVE');
    assert.equal((await pilot.issue({ tenantId: tenant.a, userId: user.adminTargetA, actorId: user.adminA })).status, 'ROLE_NOT_ALLOWED');

    const first = await pilot.issue({ tenantId: tenant.a, userId: user.studentA, actorId: user.adminA });
    assert.equal(first.status, 'ISSUED');
    assert.match(first.invitationId, /^uai_[a-f0-9]{32}$/);
    assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
    const firstRow = (await ownerPool.query(`SELECT purpose,created_by,pilot_policy_version,proof_channel,token_hash
      FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenant.a, first.invitationId])).rows[0];
    assert.deepEqual(firstRow, { purpose: 'POC_LOGIN', created_by: user.adminA, pilot_policy_version: 4,
      proof_channel: 'ADMIN_HANDOFF', token_hash: firstRow.token_hash });
    assert.notEqual(firstRow.token_hash, first.token);
    const hashed = (await import('../dist/security/one-time-access-secret.js')).hashAccessToken(first.token,
      { purpose: 'POC_LOGIN', contextId: first.invitationId });
    assert.equal(firstRow.token_hash, hashed);

    const second = await pilot.issue({ tenantId: tenant.a, userId: user.studentA, actorId: user.adminA });
    assert.equal(second.status, 'ISSUED');
    assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
      [tenant.a, first.invitationId])).rows[0].status, 'REVOKED', 'reemisión revoca sólo la concesión PoC pendiente anterior');
    assert.deepEqual(await pilot.revoke({ tenantId: tenant.a, invitationId: second.invitationId, actorId: user.adminA }), { status: 'REVOKED' });
    assert.equal((await pilot.redeem({ tenantId: tenant.a, invitationId: second.invitationId, email: emails.studentA,
      token: second.token })).status, 'REVOKED');

    const usable = await pilot.issue({ tenantId: tenant.a, userId: user.studentA, actorId: user.adminA });
    assert.equal((await pilot.redeem({ tenantId: tenant.b, invitationId: usable.invitationId, email: emails.studentA,
      token: usable.token })).status, 'NOT_FOUND', 'no descubre grants de otro tenant');
    assert.equal((await pilot.redeem({ tenantId: tenant.a, invitationId: usable.invitationId, email: emails.teacherA,
      token: usable.token })).status, 'INVALID', 'el correo recibido debe coincidir con la cuenta preaprovisionada');
    const wrongToken = `${usable.token.slice(0, -1)}${usable.token.endsWith('A') ? 'B' : 'A'}`;
    assert.equal((await pilot.redeem({ tenantId: tenant.a, invitationId: usable.invitationId, email: emails.studentA,
      token: wrongToken })).status, 'INVALID');
    const redeemed = await pilot.redeem({ tenantId: tenant.a, invitationId: usable.invitationId,
      email: `  ${emails.studentA.toUpperCase()}  `, token: usable.token, userAgent: 'PA05 fixture' });
    assert.equal(redeemed.status, 'REDEEMED');
    assert.equal(redeemed.user.id, user.studentA);
    assert.equal(redeemed.user.role, 'estudiante');
    assert.ok(redeemed.session.absoluteExpiresAt <= Date.now() + 8 * 60 * 60_000);
    assert.equal(typeof redeemed.refreshToken, 'string');
    const session = (await ownerPool.query(`SELECT auth_method,proof_channel,poc_policy_version,absolute_expires_at,expires_at
      FROM auth_sessions WHERE tenant_id=$1 AND id=$2`, [tenant.a, redeemed.session.id])).rows[0];
    assert.equal(session.auth_method, 'POC_ACCESS');
    assert.equal(session.proof_channel, 'ADMIN_HANDOFF');
    assert.equal(Number(session.poc_policy_version), 4);
    assert.equal(Number(session.absolute_expires_at), Number(session.expires_at));
    assert.equal(JSON.stringify(session).includes(redeemed.refreshToken), false, 'DB conserva sólo el hash del refresh token');
    const invitationAudit = await ownerPool.query(`SELECT i.token_hash,a.metadata::text AS metadata
      FROM user_access_invitations i LEFT JOIN audit_events a ON a.tenant_id=i.tenant_id AND a.entity_id=i.id
      WHERE i.tenant_id=$1 AND i.id=$2`, [tenant.a, usable.invitationId]);
    assert.equal(JSON.stringify(invitationAudit.rows).includes(usable.token), false, 'bearer ausente de la invitación y auditoría');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND user_id=$2`,
      [tenant.a, user.studentA])).rows[0].n, 0, 'no crea auth_identity, contraseña ni verificación de correo');
    assert.equal((await pilot.redeem({ tenantId: tenant.a, invitationId: usable.invitationId,
      email: emails.studentA, token: usable.token })).status, 'CONSUMED', 'el replay no crea segunda sesión');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
      [tenant.a, user.studentA])).rows[0].n, 1);

    const localInvitation = await local.issue({ tenantId: tenant.a, userId: user.teacherA, actorId: user.adminA, purpose: 'LOCAL_SETUP' });
    assert.equal((await pilot.redeem({ tenantId: tenant.a, invitationId: localInvitation.invitationId,
      email: emails.teacherA, token: localInvitation.token })).status, 'PURPOSE_MISMATCH', 'el handler POC nunca acepta LOCAL_SETUP');
    assert.equal((await local.redeemLocal({ tenantId: tenant.a, invitationId: usable.invitationId,
      token: usable.token, password: 'PA05-fixture-password-2026' })).status, 'PURPOSE_MISMATCH',
      'LOCAL_SETUP tampoco consume ni cambia contraseña con un grant POC');

    const policyChanged = await pilot.issue({ tenantId: tenant.a, userId: user.teacherA, actorId: user.adminA });
    await ownerPool.query(`UPDATE ${quoteIdentifier(fixture.platformSchemaName)}.tenant_auth_policies
      SET poc_access_version=poc_access_version+1 WHERE tenant_id=$1`, [tenant.a]);
    assert.equal((await pilot.redeem({ tenantId: tenant.a, invitationId: policyChanged.invitationId,
      email: emails.teacherA, token: policyChanged.token })).status, 'PILOT_ACCESS_NOT_ALLOWED');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
      [tenant.a, user.teacherA])).rows[0].n, 0, 'la versión anterior de política no crea sesión');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='user_access_invitations' AND column_name='issued_by'`, [schemaName])).rows[0].n, 0,
      'created_by evita una columna duplicada del emisor');

    const expiring = await pilot.issue({ tenantId: tenant.b, userId: user.studentB, actorId: user.adminB });
    assert.equal(expiring.status, 'ISSUED');
    setClock(expiring.expiresAt + 1);
    assert.equal((await pilot.redeem({ tenantId: tenant.b, invitationId: expiring.invitationId,
      email: emails.studentB, token: expiring.token })).status, 'EXPIRED');
    assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
      [tenant.b, expiring.invitationId])).rows[0].status, 'EXPIRED');
  });
});

test('PA05-T01: doble canje y carreras con usuario, tenant y política se serializan sin sesión huérfana', async () => {
  await withFixture(async ({ ownerPool, platformSchemaName, tenant, user, emails, pilot }) => {
    const concurrent = await pilot.issue({ tenantId: tenant.a, userId: user.studentA, actorId: user.adminA });
    const double = await Promise.all([
      pilot.redeem({ tenantId: tenant.a, invitationId: concurrent.invitationId, email: emails.studentA, token: concurrent.token }),
      pilot.redeem({ tenantId: tenant.a, invitationId: concurrent.invitationId, email: emails.studentA, token: concurrent.token })
    ]);
    assert.deepEqual(double.map(result => result.status).sort(), ['CONSUMED', 'REDEEMED']);
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
      [tenant.a, user.studentA])).rows[0].n, 1);

    const deactivation = await pilot.issue({ tenantId: tenant.a, userId: user.teacherA, actorId: user.adminA });
    const userBlocker = await ownerPool.connect();
    await userBlocker.query('BEGIN');
    await userBlocker.query(`UPDATE users SET status='INACTIVE' WHERE tenant_id=$1 AND id=$2`, [tenant.a, user.teacherA]);
    const deactivationAttempt = pilot.redeem({ tenantId: tenant.a, invitationId: deactivation.invitationId,
      email: emails.teacherA, token: deactivation.token }).then(value => ({ value }), error => ({ error }));
    const userWait = await waitForLock(ownerPool, 'FROM users');
    await userBlocker.query('COMMIT');
    userBlocker.release();
    const deactivationResult = await deactivationAttempt;
    if (deactivationResult.error) throw deactivationResult.error;
    assert.equal(userWait, true);
    assert.equal(deactivationResult.value.status, 'USER_INACTIVE');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
      [tenant.a, user.teacherA])).rows[0].n, 0);

    const suspension = await pilot.issue({ tenantId: tenant.c, userId: user.studentC, actorId: user.adminC });
    const tenantBlocker = await ownerPool.connect();
    await tenantBlocker.query('BEGIN');
    await tenantBlocker.query(`UPDATE tenants SET status='SUSPENDED' WHERE id=$1`, [tenant.c]);
    const suspensionAttempt = pilot.redeem({ tenantId: tenant.c, invitationId: suspension.invitationId,
      email: emails.studentC, token: suspension.token }).then(value => ({ value }), error => ({ error }));
    const tenantWait = await waitForLock(ownerPool, 'FROM tenants');
    await tenantBlocker.query('COMMIT');
    tenantBlocker.release();
    const suspensionResult = await suspensionAttempt;
    if (suspensionResult.error) throw suspensionResult.error;
    assert.equal(tenantWait, true);
    assert.equal(suspensionResult.value.status, 'TENANT_INACTIVE');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
      [tenant.c, user.studentC])).rows[0].n, 0);

    const policyRace = await pilot.issue({ tenantId: tenant.b, userId: user.studentB, actorId: user.adminB });
    const policyBlocker = await ownerPool.connect();
    await policyBlocker.query('BEGIN');
    await policyBlocker.query(`UPDATE ${quoteIdentifier(platformSchemaName)}.tenant_auth_policies
      SET poc_access=jsonb_set(poc_access,'{enabled}','false'::jsonb),poc_access_version=poc_access_version+1 WHERE tenant_id=$1`, [tenant.b]);
    const policyAttempt = pilot.redeem({ tenantId: tenant.b, invitationId: policyRace.invitationId,
      email: emails.studentB, token: policyRace.token }).then(value => ({ value }), error => ({ error }));
    const policyWait = await waitForLock(ownerPool, 'app_tenant_auth_policy');
    await policyBlocker.query('COMMIT');
    policyBlocker.release();
    const policyResult = await policyAttempt;
    if (policyResult.error) throw policyResult.error;
    assert.equal(policyWait, true);
    assert.equal(policyResult.value.status, 'PILOT_ACCESS_NOT_ALLOWED');
    assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`,
      [tenant.b, user.studentB])).rows[0].n, 0);
  });
});

async function waitForLock(ownerPool, fragment) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const waiting = await ownerPool.query(`SELECT wait_event_type,query FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>pg_backend_pid() AND state<>'idle' AND query NOT ILIKE '%pg_stat_activity%'`);
    if (waiting.rows.some(row => row.wait_event_type === 'Lock' && String(row.query).toLowerCase().includes(fragment.toLowerCase()))) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}
