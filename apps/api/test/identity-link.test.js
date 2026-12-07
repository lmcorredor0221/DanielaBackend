import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/db.js';
import { UserAccessInvitationService } from '../dist/application/user-access-invitation.service.js';
import { IdentityLinkService } from '../dist/application/identity-link.service.js';
import { withTenant } from '../dist/db/tenant-context.js';

function flowSnapshot(providerId, issuerUrl, clientId, now, overrides = {}) {
  return {
    stateHash: crypto.randomBytes(32).toString('hex'), authProviderId: providerId, issuerUrl, clientId,
    redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback', nonce: crypto.randomBytes(24).toString('base64url'),
    pkceVerifierEncrypted: 'fixture-encrypted-verifier', authPolicyVersion: 1, authProviderConfigVersion: 1,
    expiresAt: now + 10 * 60_000, createdAt: now, ...overrides
  };
}

test('ID03a-T01 OIDC_LINK fija provider/policy y consume una identidad verificada exactamente una vez', async () => {
  let isolatedUrl;
  const isolated = await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    isolatedUrl = testUrl;
    const columns = await ownerPool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='user_access_invitations'
          AND column_name=ANY($2::text[])`,
      [schemaName, ['auth_provider_id', 'auth_policy_version', 'auth_provider_config_version']]
    );
    assert.deepEqual([...new Set(columns.rows.map(row => row.column_name))].sort(), [
      'auth_provider_id', 'auth_policy_version', 'auth_provider_config_version'
    ].sort(), 'una invitación OIDC_LINK debe fijar proveedor y versiones al emitirse');

    const flowColumns = await ownerPool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='oidc_login_flows' AND column_name='link_invitation_id'`,
      [schemaName]
    );
    assert.equal(flowColumns.rowCount, 1, 'el flujo OIDC durable debe referenciar la invitación que autoriza el vínculo');

    const bindingForeignKey = await ownerPool.query(
      `SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
        WHERE t.relnamespace=$1::regnamespace AND t.relname='oidc_login_flows'
          AND c.conname='oidc_login_flows_link_invitation_provider_fk' AND c.contype='f'`,
      [schemaName]
    );
    assert.equal(bindingForeignKey.rowCount, 1, 'tenant/invitación/proveedor deben quedar atados por FK compuesta');

    const scopedUrl = new URL(testUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
    const apiPool = new pg.Pool({ connectionString: scopedUrl.href, max: 8 });
    try {
      const suffix = crypto.randomBytes(6).toString('hex');
      const tenantId = `id03at_${suffix}`;
      const adminId = `id03aa_${suffix}`;
      const targetId = `id03au_${suffix}`;
      const otherId = `id03ao_${suffix}`;
      const providerId = `id03ap_${suffix}`;
      const wrongProviderId = `id03aw_${suffix}`;
      const adminEmail = `admin-${suffix}@id03a.test`;
      const targetEmail = `target-${suffix}@id03a.test`;
      const now = Date.now();
      const issuerUrl = `https://issuer-${suffix}.example.test`;
      const clientId = `id03a-client-${suffix}`;
      const secretCipher = 'v1:fixture-ciphertext';
      await ownerPool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
         VALUES($1,$1,'ID03a tenant','id03a.test','ACTIVE',$2,$2)`, [tenantId, now]
      );
      await ownerPool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$3,$4,'Admin ID03a','admin','local','ACTIVE',$6),
               ($2,$3,$5,'Target ID03a','estudiante','oidc','ACTIVE',$6),
               ($7,$3,$8,'Other ID03a','estudiante','oidc','ACTIVE',$6)`,
        [adminId, targetId, tenantId, adminEmail, targetEmail, now, otherId, `other-${suffix}@id03a.test`]
      );
      await ownerPool.query(
        `INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at)
         VALUES($1,$3,'ID03a provider','OIDC',TRUE,FALSE,$4,$5,$6,'','estudiante',$7,$7,1,'VALID',$7),
               ($2,$3,'ID03a wrong provider','OIDC',TRUE,FALSE,'wrong-client',$5,'https://wrong.example.test','',
                'estudiante',$7,$7,1,'VALID',$7)`,
        [providerId, wrongProviderId, tenantId, clientId, secretCipher, issuerUrl, now]
      );
      const platform = `"${platformSchemaName.replace(/"/g, '""')}"`;
      await ownerPool.query(
        `UPDATE ${platform}.tenant_auth_policies SET mode='LOCAL_AND_OIDC',provider_id=$2,updated_at=$3 WHERE tenant_id=$1`,
        [tenantId, providerId, now]
      );
      const policy = await ownerPool.query(`SELECT version FROM ${platform}.tenant_auth_policies WHERE tenant_id=$1`, [tenantId]);
      const policyVersion = Number(policy.rows[0].version);
      let providerConfigVersion = 1;
      const runtimeAccess = await withTenant(apiPool, tenantId, async client => (await client.query(
        "SELECT current_user::text AS role, has_table_privilege(current_user, 'auth_providers', 'SELECT') AS can_read, has_table_privilege(current_user, 'auth_providers', 'UPDATE') AS can_update"
      )).rows[0]);
      assert.deepEqual(runtimeAccess, { role: 'app_rw', can_read: true, can_update: false },
        'la vinculación usa el rol runtime de sólo lectura sin exigir permisos de bloqueo/escritura');

      const invitations = new UserAccessInvitationService(apiPool);
      const links = new IdentityLinkService(apiPool);
      const invitation = await invitations.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
      assert.equal(invitation.status, 'ISSUED');
      const storedInvitation = (await ownerPool.query(
        `SELECT auth_provider_id,auth_policy_version,auth_provider_config_version,token_hash
           FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`, [tenantId, invitation.invitationId]
      )).rows[0];
      assert.deepEqual({ provider: storedInvitation.auth_provider_id, policy: Number(storedInvitation.auth_policy_version),
        config: Number(storedInvitation.auth_provider_config_version) }, { provider: providerId, policy: policyVersion, config: 1 });
      assert.notEqual(storedInvitation.token_hash, invitation.token, 'sólo se persiste el hash del bearer');

      const wrongFlow = flowSnapshot(providerId, issuerUrl, clientId, now, { authPolicyVersion: policyVersion,
        authProviderConfigVersion: 1 });
      const invalidToken = await links.prepareFlow({ tenantId, invitationId: invitation.invitationId,
        token: 'x'.repeat(43), flow: wrongFlow });
      assert.equal(invalidToken.status, 'INVALID');
      const prepared = await links.prepareFlow({ tenantId, invitationId: invitation.invitationId,
        token: invitation.token, flow: wrongFlow });
      assert.equal(prepared.status, 'PREPARED');
      assert.equal(prepared.authProviderId, providerId);
      assert.equal((await ownerPool.query(`SELECT link_invitation_id FROM oidc_login_flows WHERE tenant_id=$1 AND state_hash=$2`,
        [tenantId, wrongFlow.stateHash])).rows[0].link_invitation_id, invitation.invitationId);

      const wrongProviderFlow = flowSnapshot(wrongProviderId, issuerUrl, clientId, now, {
        authPolicyVersion: policyVersion, authProviderConfigVersion: 1
      });
      const providerMismatch = await links.prepareFlow({ tenantId, invitationId: invitation.invitationId,
        token: invitation.token, flow: wrongProviderFlow });
      assert.equal(providerMismatch.status, 'PROVIDER_CHANGED', 'el caller no puede sustituir el providerId fijado');

      const staleProvider = await invitations.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
      const staleProviderFlow = flowSnapshot(providerId, issuerUrl, clientId, now, {
        authPolicyVersion: policyVersion, authProviderConfigVersion: providerConfigVersion
      });
      await ownerPool.query('UPDATE auth_providers SET config_version=2 WHERE tenant_id=$1 AND id=$2', [tenantId, providerId]);
      providerConfigVersion = 2;
      assert.equal((await links.prepareFlow({ tenantId, invitationId: staleProvider.invitationId,
        token: staleProvider.token, flow: staleProviderFlow })).status, 'PROVIDER_CHANGED',
        'una configuración de proveedor modificada invalida una invitación ligada a la versión previa');

      const concurrentInvitation = await invitations.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
      assert.equal(concurrentInvitation.status, 'ISSUED');
      const concurrentFlows = [0,1].map(() => flowSnapshot(providerId, issuerUrl, clientId, now, {
        authPolicyVersion: policyVersion, authProviderConfigVersion: providerConfigVersion
      }));
      for (const flow of concurrentFlows) {
        assert.equal((await links.prepareFlow({ tenantId, invitationId: concurrentInvitation.invitationId,
          token: concurrentInvitation.token, flow })).status, 'PREPARED');
      }
      await ownerPool.query(`UPDATE oidc_login_flows SET consumed_at=$3 WHERE tenant_id=$1 AND state_hash=ANY($2::char(64)[])`,
        [tenantId, concurrentFlows.map(f => f.stateHash), now]);
      const consume = flow => withTenant(apiPool, tenantId, client => links.consumeInTransaction(client, {
        tenantId, invitationId: concurrentInvitation.invitationId, stateHash: flow.stateHash,
        authProviderId: providerId, issuerUrl, providerUserId: `stable-sub-${suffix}`, now
      }));
      const consumed = await Promise.all(concurrentFlows.map(consume));
      assert.deepEqual(consumed.map(x => x.status).sort(), ['CONSUMED','LINKED']);
      const identity = await ownerPool.query(
        `SELECT user_id,provider_user_id,auth_provider_id,issuer_url FROM auth_identities
          WHERE tenant_id=$1 AND provider_type='OIDC' AND auth_provider_id=$2 AND provider_user_id=$3`,
        [tenantId, providerId, `stable-sub-${suffix}`]
      );
      assert.equal(identity.rowCount, 1, 'dos callbacks no crean dos identidades');
      assert.equal(identity.rows[0].user_id, targetId, 'el destino proviene de la invitación, no del email del ID token');
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantId, concurrentInvitation.invitationId])).rows[0].status, 'CONSUMED');

      const linkedElsewhere = await invitations.issue({ tenantId, userId: otherId, actorId: adminId, purpose: 'OIDC_LINK' });
      assert.equal(linkedElsewhere.status, 'ISSUED');
      const elsewhereFlow = flowSnapshot(providerId, issuerUrl, clientId, now, {
        authPolicyVersion: policyVersion, authProviderConfigVersion: providerConfigVersion
      });
      assert.equal((await links.prepareFlow({ tenantId, invitationId: linkedElsewhere.invitationId,
        token: linkedElsewhere.token, flow: elsewhereFlow })).status, 'PREPARED');
      await ownerPool.query(`UPDATE oidc_login_flows SET consumed_at=$3 WHERE tenant_id=$1 AND state_hash=$2`,
        [tenantId, elsewhereFlow.stateHash, now]);
      const alreadyLinked = await withTenant(apiPool, tenantId, client => links.consumeInTransaction(client, {
        tenantId, invitationId: linkedElsewhere.invitationId, stateHash: elsewhereFlow.stateHash,
        authProviderId: providerId, issuerUrl, providerUserId: `stable-sub-${suffix}`, now
      }));
      assert.equal(alreadyLinked.status, 'IDENTITY_ALREADY_LINKED', 'un sub ya vinculado no se asigna a otro usuario');
      assert.equal((await ownerPool.query(`SELECT status FROM user_access_invitations WHERE tenant_id=$1 AND id=$2`,
        [tenantId, linkedElsewhere.invitationId])).rows[0].status, 'PENDING');

      const expired = await invitations.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
      await ownerPool.query(`UPDATE user_access_invitations SET created_at=$3,updated_at=$3,expires_at=$4 WHERE tenant_id=$1 AND id=$2`,
        [tenantId, expired.invitationId, now - 60_000, now - 1]);
      assert.equal((await links.prepareFlow({ tenantId, invitationId: expired.invitationId, token: expired.token,
        flow: flowSnapshot(providerId, issuerUrl, clientId, now, { authPolicyVersion: policyVersion, authProviderConfigVersion: providerConfigVersion }) })).status, 'EXPIRED');

      const revoked = await invitations.issue({ tenantId, userId: otherId, actorId: adminId, purpose: 'OIDC_LINK' });
      assert.equal((await invitations.revoke({ tenantId, invitationId: revoked.invitationId, actorId: adminId })).status, 'REVOKED');
      assert.equal((await links.prepareFlow({ tenantId, invitationId: revoked.invitationId, token: revoked.token,
        flow: flowSnapshot(providerId, issuerUrl, clientId, now, { authPolicyVersion: policyVersion, authProviderConfigVersion: providerConfigVersion }) })).status, 'REVOKED');

      const legacyId = `uai_legacy_${suffix}`;
      const legacyTokenHash = crypto.createHash('sha256').update(`legacy-${suffix}`).digest('hex');
      await ownerPool.query(
        `INSERT INTO user_access_invitations(id,tenant_id,user_id,purpose,token_hash,status,created_by,created_at,updated_at,expires_at)
         VALUES($1,$2,$3,'OIDC_LINK',$4,'PENDING',$5,$6,$6,$7)`,
        [legacyId, tenantId, otherId, legacyTokenHash, adminId, now, now + 60_000]
      );
      assert.equal((await links.prepareFlow({ tenantId, invitationId: legacyId, token: 'x'.repeat(43),
        flow: flowSnapshot(providerId, issuerUrl, clientId, now, { authPolicyVersion: policyVersion, authProviderConfigVersion: providerConfigVersion }) })).status,
      'UNBOUND_LEGACY_INVITATION');

      await ownerPool.query(`UPDATE ${platform}.tenant_auth_policies SET version=version+1,updated_at=$2 WHERE tenant_id=$1`,
        [tenantId, now + 1]);
      const stalePolicy = await invitations.issue({ tenantId, userId: targetId, actorId: adminId, purpose: 'OIDC_LINK' });
      assert.equal(stalePolicy.status, 'ISSUED');
      const staleFlow = flowSnapshot(providerId, issuerUrl, clientId, now + 2, { authPolicyVersion: policyVersion,
        authProviderConfigVersion: providerConfigVersion });
      assert.equal((await links.prepareFlow({ tenantId, invitationId: stalePolicy.invitationId, token: stalePolicy.token,
        flow: staleFlow })).status, 'POLICY_CHANGED');
    } finally { await apiPool.end(); }
  });
  const probe = new pg.Client({ connectionString: isolatedUrl });
  try {
    await probe.connect();
    const leftovers = await probe.query(
      'SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[])',
      [[isolated.schemaName, `${isolated.schemaName}_platform_control`, `${isolated.schemaName}_auth_access`]]
    );
    assert.deepEqual(leftovers.rows, [], 'el esquema efímero app/control/auth_access debe eliminarse al finalizar');
  } finally { await probe.end(); }
});
