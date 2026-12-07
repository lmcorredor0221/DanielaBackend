import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlatformTenantAuthClaimsPolicySchema,
  PlatformTenantAuthProviderPatchSchema,
  PlatformTenantAuthProvidersSchema
} from '@plataforma/contracts';
import {
  resolveVerifiedExternalIdentity,
  validateIdentityClaimsPolicy
} from '../dist/security/identity-claims-policy.js';

test('ID01a-T01 políticas OIDC tipadas usan IDs estables, restringen pertenencia y no asignan roles', () => {
  const entraDirectory = '00000000-0000-4000-8000-000000000001';
  const entraOid = '00000000-0000-4000-8000-000000000002';
  const entraPolicy = { providerKind: 'ENTRA', allowedDirectoryIds: [entraDirectory], jitMode: 'DISABLED' };
  assert.equal(PlatformTenantAuthClaimsPolicySchema.safeParse(entraPolicy).success, true);

  const entraClaims = {
    iss: `https://login.microsoftonline.com/${entraDirectory}/v2.0`, sub: 'entra-sub-1',
    tid: entraDirectory, oid: entraOid, email: 'contacto@example.test', email_verified: false
  };
  const entra = resolveVerifiedExternalIdentity(entraPolicy, entraClaims);
  assert.equal(entra?.providerUserId, `entra:${entraDirectory}:${entraOid}`);
  assert.equal(entra?.jitAllowed, false);
  assert.equal(entra?.emailVerified, false);
  assert.equal(Object.hasOwn(entra ?? {}, 'role'), false);
  assert.equal(validateIdentityClaimsPolicy(entraPolicy, { ...entraClaims, tid: '00000000-0000-4000-8000-000000000099' }).code, 'ENTRA_DIRECTORY_NOT_ALLOWED');
  assert.equal(resolveVerifiedExternalIdentity(entraPolicy, { ...entraClaims, oid: 'not-an-object-id' }), null);

  const googlePolicy = { providerKind: 'GOOGLE_WORKSPACE', allowedHostedDomains: ['example.edu'], jitMode: 'DISABLED' };
  assert.equal(PlatformTenantAuthClaimsPolicySchema.safeParse(googlePolicy).success, true);
  const googleClaims = { iss: 'https://accounts.google.com', sub: 'google-sub-1', hd: 'example.edu', email: 'persona@example.edu', email_verified: false };
  const google = resolveVerifiedExternalIdentity(googlePolicy, googleClaims);
  assert.equal(google?.providerUserId, 'google-sub-1');
  assert.equal(google?.jitAllowed, false);
  assert.equal(validateIdentityClaimsPolicy(googlePolicy, { ...googleClaims, hd: 'attacker.example.edu' }).code, 'GOOGLE_DOMAIN_NOT_ALLOWED');
  assert.equal(resolveVerifiedExternalIdentity(googlePolicy, { ...googleClaims, sub: '' }), null);
  assert.equal(PlatformTenantAuthClaimsPolicySchema.safeParse({ ...googlePolicy, allowedHostedDomains: ['@example.edu'] }).success, false);

  const genericPolicy = { providerKind: 'GENERIC_OIDC', jitMode: 'VERIFIED_EMAIL' };
  const genericClaims = { iss: 'https://idp.example.test', sub: 'stable-subject', email: ' FIRST@example.test ', email_verified: true };
  const genericA = resolveVerifiedExternalIdentity(genericPolicy, genericClaims);
  const genericB = resolveVerifiedExternalIdentity(genericPolicy, { ...genericClaims, email: 'changed@example.test' });
  assert.equal(genericA?.providerUserId, 'stable-subject');
  assert.equal(genericB?.providerUserId, 'stable-subject');
  assert.equal(genericA?.jitAllowed, true);
  assert.equal(resolveVerifiedExternalIdentity(genericPolicy, { ...genericClaims, email_verified: false })?.jitAllowed, false);
  assert.equal(resolveVerifiedExternalIdentity({ providerKind: 'GENERIC_OIDC', jitMode: 'DISABLED' }, genericClaims)?.jitAllowed, false);

  const legacyPatch = {
    expectedVersion: 1, name: 'OIDC anterior', clientId: 'client', issuer: 'https://idp.example.test',
    domainRestriction: '', defaultRole: 'estudiante', enabled: true, clientSecret: { action: 'preserve' }
  };
  assert.equal(PlatformTenantAuthProviderPatchSchema.body.safeParse(legacyPatch).success, true);
  const metadataPatch = PlatformTenantAuthProviderPatchSchema.body.safeParse({ ...legacyPatch, providerKind: 'ENTRA', claimsPolicy: entraPolicy });
  assert.equal(metadataPatch.success, true, 'ID01b: la política tipada puede guardarse porque ya cuenta con persistencia y readback');

  const legacyDto = {
    tenantId: 'tenant-a', id: 'provider-a', version: 1, name: 'OIDC anterior', type: 'OIDC', clientId: 'client',
    issuer: 'https://idp.example.test', domainRestriction: '', defaultRole: 'estudiante', enabled: true,
    credentialConfigured: true, validationStatus: 'VALID', updatedAt: 1
  };
  assert.equal(PlatformTenantAuthProvidersSchema.response.safeParse([legacyDto]).success, true);
  assert.equal(PlatformTenantAuthProvidersSchema.response.safeParse([{ ...legacyDto, providerKind: 'ENTRA' }]).success, false);
  assert.equal(PlatformTenantAuthProvidersSchema.response.safeParse([{ ...legacyDto, providerKind: 'ENTRA', claimsPolicy: entraPolicy }]).success, true);
});
