import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AuthAccessContextSchema,
  PilotAccessMembershipsSchema,
  PilotAccessRequestSchema,
  PilotAccessSelectSchema,
  PilotAccessVerifySchema,
  PilotGrantRedeemSchema,
  PlatformTenantAuthPolicyPatchSchema,
  PlatformTenantAuthPolicySchema
} from '@plataforma/contracts';

test('PA01-T01 - contratos de acceso piloto conservan autoridad y contexto del flujo', () => {
  const request = { email: ' Docente@Example.edu ', channel: 'EMAIL_OTP' };
  assert.equal(PilotAccessRequestSchema.body.safeParse(request).success, true, 'la solicitud no requiere tenant');
  assert.equal(PilotAccessRequestSchema.body.safeParse({ ...request, role: 'admin' }).success, false);
  assert.equal(PilotAccessRequestSchema.body.safeParse({ ...request, userId: 'usr_arbitrary' }).success, false);

  const flow = { flowId: 'flow_test_001', contextId: 'ctx_test_001' };
  assert.equal(PilotAccessMembershipsSchema.query.safeParse(flow).success, true);
  assert.equal(PilotAccessMembershipsSchema.query.safeParse({ ...flow, email: request.email }).success, false);
  assert.equal(PilotAccessMembershipsSchema.query.safeParse({ ...flow, role: 'admin' }).success, false);
  assert.equal(PilotAccessMembershipsSchema.query.safeParse({ flowId: flow.flowId }).success, false);

  assert.equal(PilotAccessVerifySchema.body.safeParse({ flowId: flow.flowId, otp: '00123456' }).success, true);
  assert.equal(PilotAccessVerifySchema.body.safeParse({ flowId: flow.flowId, otp: '1234567' }).success, false);
  assert.equal(PilotAccessSelectSchema.body.safeParse({ tenantId: 'tenant-a', ...flow }).success, true);
  assert.equal(PilotAccessSelectSchema.body.safeParse({ tenantId: 'tenant-a', ...flow, userId: 'usr_a' }).success, false);
  const grant = { tenantId: 'tenant-a', invitationId: 'invite_001', email: request.email.trim(), token: 'x'.repeat(43), csrfToken: 'y'.repeat(43) };
  assert.equal(PilotGrantRedeemSchema.body.safeParse(grant).success, true);
  assert.equal(PilotGrantRedeemSchema.body.safeParse({ ...grant, role: 'admin' }).success, false);

  assert.equal(AuthAccessContextSchema.query.safeParse({ tenant: 'universidad-andina' }).success, true);
  const publicContext = {
    tenantId: 'tenant-a', name: 'Institución A', branding: { color: '#3344aa', tagline: 'Aprender' }, methods: ['LOCAL', 'EMAIL_OTP'], csrfToken: 'z'.repeat(43)
  };
  assert.equal(AuthAccessContextSchema.response.safeParse(publicContext).success, true);
  assert.equal(AuthAccessContextSchema.response.safeParse({ ...publicContext, email: request.email }).success, false);

  const ssoPatch = { expectedVersion: 3, mode: 'LOCAL' };
  const parsedSso = PlatformTenantAuthPolicyPatchSchema.body.parse(ssoPatch);
  assert.equal('pocAccess' in parsedSso, false, 'omitir overlay no crea ni reinicia política en un PATCH SSO');

  const pocAccess = {
    enabled: true, startsAt: '2027-01-01T00:00:00.000Z', endsAt: '2027-04-01T00:00:00.000Z',
    channels: ['EMAIL_OTP'], allowInstitutionalHandoff: false
  };
  assert.equal(PlatformTenantAuthPolicyPatchSchema.body.safeParse({ expectedVersion: 3, pocAccess }).success, true);
  assert.equal(PlatformTenantAuthPolicyPatchSchema.body.safeParse({ ...ssoPatch, pocAccess }).success, false, 'el PATCH mixto se rechaza');
  assert.equal(PlatformTenantAuthPolicyPatchSchema.body.safeParse({ expectedVersion: 3, pocAccess: { ...pocAccess, role: 'admin' } }).success, false);
  assert.equal(PlatformTenantAuthPolicyPatchSchema.body.safeParse({ expectedVersion: 3, pocAccess: { ...pocAccess, channels: ['SMTP'] } }).success, false);
  assert.equal(PlatformTenantAuthPolicyPatchSchema.body.safeParse({ expectedVersion: 3, pocAccess: { ...pocAccess, startsAt: '2027-01-01T00:00:00-05:00' } }).success, false, 'las fechas de escritura deben ser UTC');
  assert.equal(PlatformTenantAuthPolicyPatchSchema.body.safeParse({ expectedVersion: 3, pocAccess: { ...pocAccess, endsAt: '2027-08-01T00:00:00.000Z' } }).success, false, 'la vigencia no puede exceder 180 días');

  const oldPolicy = PlatformTenantAuthPolicySchema.response.parse({ tenantId: 'tenant-a', version: 1, mode: 'LOCAL', updatedAt: 0 });
  assert.deepEqual(oldPolicy.pocAccess, {
    enabled: false, startsAt: null, endsAt: null, channels: [], allowInstitutionalHandoff: false
  }, 'lectura de una política antigua expande el overlay a disabled');
});
