process.env.NODE_ENV = 'test';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { PilotAccessGrantService } from '../dist/application/pilot-access-grant.service.js';
import { UserAccessInvitationService } from '../dist/application/user-access-invitation.service.js';
import { IdentityLinkService } from '../dist/application/identity-link.service.js';
import { PgUserRepository } from '../dist/infrastructure/pg/user.repo.js';
import { withTenant } from '../dist/db/tenant-context.js';

function flowSnapshot(providerId, issuerUrl, clientId, now) {
  return {
    stateHash: crypto.randomBytes(32).toString('hex'), authProviderId: providerId, issuerUrl, clientId,
    redirectUri: 'http://127.0.0.1:3100/api/auth/oidc/callback', nonce: crypto.randomBytes(24).toString('base64url'),
    pkceVerifierEncrypted: 'PA15 fixture encrypted verifier', authPolicyVersion: 1,
    authProviderConfigVersion: 1, expiresAt: now + 600_000, createdAt: now
  };
}

test('PA15-T01: ADMIN_HANDOFF se vincula al mismo userId OIDC sin alterar identidad ni estado PoC', async () => {
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const scoped = new URL(testUrl);
    scoped.searchParams.set('options', `-c search_path=${schemaName},public`);
    const apiPool = new pg.Pool({ connectionString: scoped.href, max: 6 });
    const suffix = crypto.randomBytes(5).toString('hex');
    const now = Date.now();
    const tenantA = `pa15a_${suffix}`;
    const tenantB = `pa15b_${suffix}`;
    const adminA = `pa15aa_${suffix}`;
    const userA = `pa15ua_${suffix}`;
    const userB = `pa15ub_${suffix}`;
    const email = `pa15-${suffix}@example.test`;
    const providerId = `pa15p_${suffix}`;
    const issuerUrl = `https://issuer-${suffix}.example.test`;
    const clientId = `pa15-client-${suffix}`;
    const poc = { enabled: true, startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 86_400_000).toISOString(), channels: [], allowInstitutionalHandoff: true };
    try {
      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'PA15 A','a.pa15.test','ACTIVE',$3,$3),($2,$2,'PA15 B','b.pa15.test','ACTIVE',$3,$3)`,
        [tenantA, tenantB, now]);
      await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$3,$8,'Admin PA15','admin','local','ACTIVE',$6),
              ($2,$3,$4,'Student PA15 A','estudiante','local','ACTIVE',$6),
              ($5,$7,$4,'Student PA15 B','estudiante','local','ACTIVE',$6)`,
        [adminA, userA, tenantA, email, userB, now, tenantB, `admin-${suffix}@example.test`]);
      await ownerPool.query(`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,
        client_secret_encrypted,issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,
        validation_status,validated_at,provider_kind,claims_policy)
        VALUES($1,$2,'PA15 loopback OIDC','OIDC',TRUE,FALSE,$3,'v1:pa15-fixture-ciphertext',$4,NULL,'estudiante',$5,$5,1,
          'VALID',$5,'GENERIC_OIDC','{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb)`,
        [providerId, tenantA, clientId, issuerUrl, now]);
      await ownerPool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies
        SET mode='LOCAL_AND_OIDC',provider_id=$2,version=1,poc_access=$3::jsonb,poc_access_version=1,updated_at=$4
        WHERE tenant_id=$1`, [tenantA, providerId, JSON.stringify(poc), now]);
      await ownerPool.query(`UPDATE "${platformSchemaName}".tenant_auth_policies
        SET poc_access=$2::jsonb,poc_access_version=1,updated_at=$3 WHERE tenant_id=$1`,
        [tenantB, JSON.stringify(poc), now]);

      const grants = new PilotAccessGrantService(apiPool, undefined, () => now);
      const pilot = await grants.issue({ tenantId: tenantA, userId: userA, actorId: adminA });
      assert.equal(pilot.status, 'ISSUED');
      const redeemed = await grants.redeem({ tenantId: tenantA, invitationId: pilot.invitationId, email, token: pilot.token });
      assert.equal(redeemed.status, 'REDEEMED');
      assert.equal(redeemed.user.id, userA);

      const identityBefore = (await ownerPool.query(`SELECT id,email,role,status FROM users
        WHERE tenant_id=$1 AND id=$2`, [tenantA, userA])).rows[0];
      const userCountBefore = Number((await ownerPool.query(`SELECT count(*)::int AS n FROM users
        WHERE tenant_id=ANY($1::varchar[])`, [[tenantA, tenantB]])).rows[0].n);
      const invites = new UserAccessInvitationService(apiPool);
      const link = await invites.issue({ tenantId: tenantA, userId: userA, actorId: adminA, purpose: 'OIDC_LINK' });
      assert.equal(link.status, 'ISSUED');
      const links = new IdentityLinkService(apiPool);
      const flow = flowSnapshot(providerId, issuerUrl, clientId, now + 1);
      assert.equal((await links.prepareFlow({ tenantId: tenantA, invitationId: link.invitationId,
        token: link.token, flow })).status, 'PREPARED');
      await ownerPool.query(`UPDATE oidc_login_flows SET consumed_at=$3
        WHERE tenant_id=$1 AND state_hash=$2`, [tenantA, flow.stateHash, now + 2]);
      const result = await withTenant(apiPool, tenantA, client => links.consumeInTransaction(client, {
          tenantId: tenantA, invitationId: link.invitationId, stateHash: flow.stateHash,
          authProviderId: providerId, issuerUrl, providerUserId: `stable-sub-${suffix}`, now: now + 3
        }));
      assert.deepEqual(result, { status: 'LINKED', userId: userA });

      const linkedRows = await ownerPool.query(`SELECT user_id FROM auth_identities
        WHERE tenant_id=$1 AND auth_provider_id=$2 AND provider_user_id=$3`,
        [tenantA, providerId, `stable-sub-${suffix}`]);
      assert.deepEqual(linkedRows.rows, [{ user_id: userA }], 'la identidad OIDC se agrega al usuario invitado existente');
      const identityAfter = (await ownerPool.query(`SELECT id,email,role,status FROM users
        WHERE tenant_id=$1 AND id=$2`, [tenantA, userA])).rows[0];
      assert.deepEqual(identityAfter, identityBefore, 'rol, email, estado e id no cambian al vincular SSO');
      assert.equal(Number((await ownerPool.query(`SELECT count(*)::int AS n FROM users
        WHERE tenant_id=ANY($1::varchar[])`, [[tenantA, tenantB]])).rows[0].n), userCountBefore,
        'el vínculo no crea ni fusiona usuarios entre instituciones');
      assert.equal((await ownerPool.query(`SELECT count(*)::int AS n FROM auth_identities
        WHERE tenant_id=$1 AND user_id=$2 AND provider_type='OIDC'`, [tenantB, userB])).rows[0].n, 0,
        'el mismo correo en B permanece independiente');

      const userRepo = new PgUserRepository(apiPool);
      const accessState = await userRepo.getAccessStatesByUserIds(tenantA, [{ id: userA, status: 'ACTIVE' }]);
      assert.equal(accessState[userA], 'SSO_LINKED');
      const pilotState = await grants.getLatestState({ tenantId: tenantA, userId: userA });
      assert.equal(pilotState.status, 'CONSUMED', 'la concesión PoC conserva su estado independiente');
      assert.equal((await grants.getLatestState({ tenantId: tenantB, userId: userB })), null,
        'el estado PoC de tenant A no se filtra a B');
    } finally { await apiPool.end(); }
  });
});
