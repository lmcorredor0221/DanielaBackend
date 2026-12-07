import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import * as argon2 from '@node-rs/argon2';
import { withTestDb } from './helpers/db.js';
import { hashAccessToken } from '../dist/security/one-time-access-secret.js';
import { UserAccessInvitationService } from '../dist/application/user-access-invitation.service.js';
import { PilotAccessGrantService } from '../dist/application/pilot-access-grant.service.js';
import { withTenant } from '../dist/db/tenant-context.js';

test('ID02b-T01 invitaciones institucionales: política tenant, ciclo de vida y canje atómico', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const scoped = new URL(testUrl);
    scoped.searchParams.set('options', `-c search_path=${schemaName},public`);
    const apiPool = new pg.Pool({ connectionString: scoped.href, max: 8 });
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenantA = `id02ba_${suffix}`;
    const tenantB = `id02bb_${suffix}`;
    const adminA = `id02baa_${suffix}`;
    const adminB = `id02bab_${suffix}`;
    const providerB = `id02bprov_${suffix}`;
    const providerA = `id02bprova_${suffix}`;
    const now = Date.now();
    let clock = now;
    const service = new UserAccessInvitationService(apiPool, undefined, () => clock);
    const pilotService = new PilotAccessGrantService(apiPool, undefined, () => clock);
    const userIds = {
      first: `id02bu1_${suffix}`, second: `id02bu2_${suffix}`, revoke: `id02bu3_${suffix}`,
      expired: `id02bu4_${suffix}`, inactive: `id02bu5_${suffix}`, local: `id02bu6_${suffix}`,
      double: `id02bu7_${suffix}`, oidc: `id02bu8_${suffix}`
    };
    const passwords = {
      first: `ID02b-first-${suffix}-password`, second: `ID02b-second-${suffix}-password`,
      double: `ID02b-double-${suffix}-password`
    };
    const tokens = [];
    const previousConsole = { log: console.log, warn: console.warn, error: console.error };
    const capturedLogs = [];
    console.log = (...args) => capturedLogs.push(args.map(String).join(' '));
    console.warn = (...args) => capturedLogs.push(args.map(String).join(' '));
    console.error = (...args) => capturedLogs.push(args.map(String).join(' '));

    try {
      await ownerPool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
         VALUES ($1,$1,'ID02b Tenant A','a.id02b.test','ACTIVE',$3,$3),($2,$2,'ID02b Tenant B','b.id02b.test','ACTIVE',$3,$3)`,
        [tenantA, tenantB, now]
      );
      await ownerPool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES ($1,$3,$4,'Admin A','admin','local','ACTIVE',$7),
                ($2,$5,$6,'Admin B','admin','local','ACTIVE',$7),
                ($8,$3,$9,'Target 1','estudiante','local','ACTIVE',$7),
                ($10,$3,$11,'Target 2','estudiante','local','ACTIVE',$7),
                ($12,$3,$13,'Target revoke','estudiante','local','ACTIVE',$7),
                ($14,$3,$15,'Target expired','estudiante','local','ACTIVE',$7),
                ($16,$3,$17,'Target inactive','estudiante','local','INACTIVE',$7),
                ($18,$3,$19,'Target local','estudiante','local','ACTIVE',$7),
                ($20,$3,$21,'Target double','estudiante','local','ACTIVE',$7),
                ($22,$5,$23,'Target OIDC','estudiante','oidc','ACTIVE',$7)`,
        [adminA, adminB, tenantA, `admin-a-${suffix}@id02b.test`, tenantB, `admin-b-${suffix}@id02b.test`, now,
          userIds.first, `first-${suffix}@id02b.test`, userIds.second, `second-${suffix}@id02b.test`,
          userIds.revoke, `revoke-${suffix}@id02b.test`, userIds.expired, `expired-${suffix}@id02b.test`,
          userIds.inactive, `inactive-${suffix}@id02b.test`, userIds.local, `local-${suffix}@id02b.test`,
          userIds.double, `double-${suffix}@id02b.test`, userIds.oidc, `oidc-${suffix}@id02b.test`]
      );
      await ownerPool.query(
        `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at)
         VALUES ($1,$2,'OIDC fixture B','OIDC',TRUE,FALSE,'id02b-client-b','v1:fixture-ciphertext',
            'https://id02b-b.example.test/issuer','example.test','estudiante',$4,$4,1,'VALID',$4),
                ($3,$5,'OIDC fixture A','OIDC',TRUE,FALSE,'id02b-client-a','v1:fixture-ciphertext',
            'https://id02b-a.example.test/issuer','example.test','docente',$4,$4,1,'VALID',$4)`,
        [providerB, tenantB, providerA, now, tenantA]
      );
      await ownerPool.query(
        `UPDATE ${quoteIdentifier(platformSchemaName)}.tenant_auth_policies
         SET mode='OIDC',provider_id=$2,updated_at=$3 WHERE tenant_id=$1`, [tenantB, providerB, now]
      );
      const pilotPolicy = { enabled: true, startsAt: new Date(now - 60_000).toISOString(),
        endsAt: new Date(now + 3 * 24 * 60 * 60_000).toISOString(), channels: [], allowInstitutionalHandoff: true };
      await ownerPool.query(
        `UPDATE ${quoteIdentifier(platformSchemaName)}.tenant_auth_policies
         SET poc_access=$2::jsonb,poc_access_version=4,updated_at=$3 WHERE tenant_id=$1`,
        [tenantA, JSON.stringify(pilotPolicy), now]
      );
      await ownerPool.query(
        `INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
         VALUES ($1,$2,$3,'LOCAL',$4,$5,$6,$6)`,
        [`ident_existing_${suffix}`, tenantA, userIds.local, `local-${suffix}@id02b.test`, await argon2.hash('Existing-local-password-2026'), now]
      );

      const policyChecks = await withTenant(apiPool, tenantA, async client => {
        const own = await client.query(`SELECT tenant_auth_purpose_allowed($1,'LOCAL_SETUP') AS local_ok,
          tenant_auth_purpose_allowed($1,'OIDC_LINK') AS oidc_ok,
          tenant_auth_purpose_allowed($2,'LOCAL_SETUP') AS cross_ok`, [tenantA, tenantB]);
        return own.rows[0];
      });
      assert.deepEqual(policyChecks, { local_ok: true, oidc_ok: false, cross_ok: false }, 'capability sólo revela propósito permitido del tenant contextual');
      const oidcPolicy = await withTenant(apiPool, tenantB, client => client.query(
        `SELECT tenant_auth_purpose_allowed($1,'LOCAL_SETUP') AS local_ok,
          tenant_auth_purpose_allowed($1,'OIDC_LINK') AS oidc_ok`, [tenantB]
      ));
      assert.deepEqual(oidcPolicy.rows[0], { local_ok: false, oidc_ok: true }, 'OIDC-only nunca habilita LOCAL');
      const sqlGuards = await ownerPool.query(`
        SELECT c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls,
          has_table_privilege('app_rw',c.oid,'SELECT') AS app_select,
          has_table_privilege('app_rw',c.oid,'INSERT') AS app_insert,
          has_table_privilege('app_rw',c.oid,'UPDATE') AS app_update,
          has_table_privilege('app_rw',c.oid,'DELETE') AS app_delete
        FROM pg_class c WHERE c.oid='user_access_invitations'::regclass
      `);
      assert.deepEqual(sqlGuards.rows[0], { rls: true, force_rls: true, app_select: true, app_insert: true, app_update: true, app_delete: false });
      const functionAcl = await ownerPool.query(`
        SELECT has_function_privilege('app_rw',p.oid,'EXECUTE') AS app_execute,
          has_function_privilege('platform_rw',p.oid,'EXECUTE') AS platform_rw_execute,
          EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                  WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
        FROM pg_proc p WHERE p.oid='tenant_auth_purpose_allowed(text,text)'::regprocedure
      `);
      assert.deepEqual(functionAcl.rows[0], { app_execute: true, platform_rw_execute: false, public_execute: false });

      const manualGrant = await pilotService.issue({ tenantId: tenantA, userId: userIds.first, actorId: adminA });
      assert.equal(manualGrant.status, 'ISSUED');
      assert.equal(manualGrant.purpose, 'POC_LOGIN');
      assert.equal(manualGrant.pilotPolicyVersion, 4);
      const manualStored = await ownerPool.query(
        `SELECT purpose,created_by,pilot_policy_version,proof_channel,token_hash
         FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenantA, manualGrant.invitationId]
      );
      assert.deepEqual(manualStored.rows[0], {
        purpose: 'POC_LOGIN', created_by: adminA, pilot_policy_version: 4,
        proof_channel: 'ADMIN_HANDOFF', token_hash: hashAccessToken(manualGrant.token, { purpose: 'POC_LOGIN', contextId: manualGrant.invitationId })
      });
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='user_access_invitations' AND column_name='issued_by'`, [schemaName])).rows[0].n, 0,
        'created_by ya conserva el actor emisor; no se duplica con issued_by');
      assert.equal((await service.redeemLocal({ tenantId: tenantA, invitationId: manualGrant.invitationId,
        token: manualGrant.token, password: passwords.first })).status, 'PURPOSE_MISMATCH',
        'un grant POC_LOGIN nunca configura contraseña mediante el endpoint LOCAL_SETUP');
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND user_id=$2`,
        [tenantA, userIds.first])).rows[0].n, 0, 'POC_LOGIN no crea identidad local ni password hash');

      assert.equal((await service.issue({ tenantId: tenantA, userId: userIds.second, actorId: userIds.first, purpose: 'LOCAL_SETUP' })).status, 'ACTOR_NOT_ALLOWED');
      const first = await service.issue({ tenantId: tenantA, userId: userIds.first, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(first.status, 'ISSUED');
      assert.match(first.invitationId, /^uai_[a-f0-9]{32}$/);
      assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
      tokens.push(first.token);
      const stored = await ownerPool.query(
        `SELECT token_hash,status,purpose FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenantA, first.invitationId]
      );
      assert.equal(stored.rows[0].status, 'PENDING');
      assert.equal(stored.rows[0].purpose, 'LOCAL_SETUP');
      assert.notEqual(stored.rows[0].token_hash, first.token, 'persistir sólo digest');
      assert.equal(stored.rows[0].token_hash, hashAccessToken(first.token, { purpose: 'LOCAL_SETUP', contextId: first.invitationId }));

      const second = await service.issue({ tenantId: tenantA, userId: userIds.second, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(second.status, 'ISSUED');
      tokens.push(second.token);
      const wrongSecret = await service.redeemLocal({ tenantId: tenantA, invitationId: first.invitationId, token: second.token, password: passwords.first });
      assert.equal(wrongSecret.status, 'INVALID', 'ID y secreto deben corresponder');
      const firstRedeem = await service.redeemLocal({ tenantId: tenantA, invitationId: first.invitationId, token: first.token, password: passwords.first });
      assert.equal(firstRedeem.status, 'REDEEMED');
      const firstIdentity = await ownerPool.query(
        `SELECT password_hash FROM auth_identities WHERE tenant_id=$1 AND user_id=$2 AND provider_type='LOCAL'`, [tenantA, userIds.first]
      );
      assert.equal(await argon2.verify(firstIdentity.rows[0].password_hash, passwords.first), true);
      const replay = await service.redeemLocal({ tenantId: tenantA, invitationId: first.invitationId, token: first.token, password: passwords.first });
      assert.equal(replay.status, 'CONSUMED');

      const revoked = await service.issue({ tenantId: tenantA, userId: userIds.revoke, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(revoked.status, 'ISSUED'); tokens.push(revoked.token);
      assert.deepEqual(await service.revoke({ tenantId: tenantA, invitationId: revoked.invitationId, actorId: adminA }), { status: 'REVOKED' });
      assert.equal((await service.redeemLocal({ tenantId: tenantA, invitationId: revoked.invitationId, token: revoked.token, password: passwords.first })).status, 'REVOKED');

      const expired = await service.issue({ tenantId: tenantA, userId: userIds.expired, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(expired.status, 'ISSUED'); tokens.push(expired.token);
      clock = expired.expiresAt + 1;
      assert.equal((await service.redeemLocal({ tenantId: tenantA, invitationId: expired.invitationId, token: crypto.randomBytes(32).toString('base64url'), password: passwords.first })).status, 'INVALID', 'secreto incorrecto no muta invitación expirada');
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenantA, expired.invitationId])).rows[0].status, 'PENDING');
      assert.equal((await service.redeemLocal({ tenantId: tenantA, invitationId: expired.invitationId, token: expired.token, password: passwords.first })).status, 'EXPIRED');

      assert.equal((await service.issue({ tenantId: tenantA, userId: userIds.inactive, actorId: adminA, purpose: 'LOCAL_SETUP' })).status, 'USER_INACTIVE');
      assert.equal((await service.issue({ tenantId: tenantA, userId: userIds.local, actorId: adminA, purpose: 'LOCAL_SETUP' })).status, 'LOCAL_ALREADY_CONFIGURED');
      assert.equal((await service.issue({ tenantId: tenantB, userId: userIds.oidc, actorId: adminB, purpose: 'LOCAL_SETUP' })).status, 'AUTH_METHOD_NOT_ALLOWED');
      const oidcLink = await service.issue({ tenantId: tenantB, userId: userIds.oidc, actorId: adminB, purpose: 'OIDC_LINK' });
      assert.equal(oidcLink.status, 'ISSUED'); tokens.push(oidcLink.token);
      const oidcBinding = await ownerPool.query(
        `SELECT auth_provider_id,auth_policy_version,auth_provider_config_version
           FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenantB, oidcLink.invitationId]
      );
      assert.deepEqual(oidcBinding.rows[0], { auth_provider_id: providerB, auth_policy_version: 1, auth_provider_config_version: 1 },
        'OIDC_LINK captura la configuración del proveedor del tenant sin datos del caller');
      const crossTenant = await service.redeemLocal({ tenantId: tenantA, invitationId: oidcLink.invitationId, token: oidcLink.token, password: passwords.first });
      assert.equal(crossTenant.status, 'NOT_FOUND', 'no revelar ni canjear invitación de otro tenant');
      assert.equal((await service.redeemLocal({ tenantId: tenantB, invitationId: oidcLink.invitationId, token: oidcLink.token, password: passwords.first })).status, 'PURPOSE_MISMATCH');
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_identities WHERE tenant_id=$1 AND user_id=$2 AND provider_type='LOCAL'`, [tenantB, userIds.oidc])).rows[0].n, 0);

      const double = await service.issue({ tenantId: tenantA, userId: userIds.double, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(double.status, 'ISSUED'); tokens.push(double.token);
      const doubleResults = await Promise.all([
        service.redeemLocal({ tenantId: tenantA, invitationId: double.invitationId, token: double.token, password: passwords.double }),
        service.redeemLocal({ tenantId: tenantA, invitationId: double.invitationId, token: double.token, password: passwords.double })
      ]);
      assert.deepEqual(doubleResults.map(result => result.status).sort(), ['CONSUMED','REDEEMED'], 'el lock garantiza canje exactamente una vez');

      const reissuedFirst = await service.issue({ tenantId: tenantA, userId: userIds.revoke, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(reissuedFirst.status, 'ISSUED'); tokens.push(reissuedFirst.token);
      const reissuedSecond = await service.issue({ tenantId: tenantA, userId: userIds.revoke, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(reissuedSecond.status, 'ISSUED'); tokens.push(reissuedSecond.token);
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenantA, reissuedFirst.invitationId])).rows[0].status, 'REVOKED');
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND entity='USER_ACCESS_INVITATION' AND action='USER_ACCESS_INVITATION_REVOKED'`, [tenantA])).rows[0].n >= 2, true, 'revocación explícita y reemisión auditadas');

      const dbContent = await ownerPool.query(
        `SELECT i.token_hash,a.metadata::text AS metadata FROM user_access_invitations i JOIN audit_events a ON a.tenant_id=i.tenant_id AND a.entity_id=i.id WHERE i.tenant_id=$1`, [tenantA]
      );
      const storedText = JSON.stringify(dbContent.rows);
      for (const token of tokens) assert.equal(storedText.includes(token), false, 'bearer ausente de DB y auditoría');
      for (const password of Object.values(passwords)) assert.equal(storedText.includes(password), false, 'contraseña ausente de DB y auditoría');
      const captured = capturedLogs.join('\n');
      for (const token of tokens) assert.equal(captured.includes(token), false, 'bearer ausente de logs');
      for (const password of Object.values(passwords)) assert.equal(captured.includes(password), false, 'contraseña ausente de logs');

      const forcedMode = await service.issue({ tenantId: tenantA, userId: userIds.second, actorId: adminA, purpose: 'LOCAL_SETUP' });
      assert.equal(forcedMode.status, 'ISSUED', 'el caller no proporciona el booleano de elegibilidad');
      tokens.push(forcedMode.token);
      await ownerPool.query(`UPDATE ${quoteIdentifier(platformSchemaName)}.tenant_auth_policies SET mode='OIDC',provider_id=$2,updated_at=$3 WHERE tenant_id=$1`, [tenantA, providerA, now]);
      assert.equal((await service.redeemLocal({ tenantId: tenantA, invitationId: forcedMode.invitationId, token: forcedMode.token, password: passwords.second })).status, 'AUTH_METHOD_NOT_ALLOWED', 'redeem vuelve a comprobar la política vigente');
    } finally {
      console.log = previousConsole.log;
      console.warn = previousConsole.warn;
      console.error = previousConsole.error;
      await apiPool.end();
    }
  });
});

function quoteIdentifier(value) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid schema identifier');
  return `"${value}"`;
}
