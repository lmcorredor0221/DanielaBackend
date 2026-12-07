import test from 'node:test';
import assert from 'node:assert/strict';
import type { PlatformPrincipalDto, TenantStatus } from '@plataforma/contracts';
import { canPlatform } from '../src/platform/platform-policy.js';
import { canTransitionTenantStatus, transitionTenantStatus } from '../src/platform/tenant-lifecycle.js';
import { Tenant } from '../src/tenant/tenant.entity.js';

const active: PlatformPrincipalDto = {
  id: 'platform-1', username: 'operator', displayName: 'Operator', role: 'platform_admin',
  status: 'ACTIVE', credentialVersion: 1, createdAt: 1, updatedAt: 1
};

test('platform admin permissions are explicit, active-only, and independent from tenant roles', () => {
  assert.equal(canPlatform(active, 'platform:tenant:create'), true);
  assert.equal(canPlatform(active, 'platform:licenses:manage'), true);
  assert.equal(canPlatform(active, 'platform:costs:manage'), true);
  assert.equal(canPlatform(active, '*'), false);
  assert.equal(canPlatform({ ...active, status: 'LOCKED' }, 'platform:tenant:create'), false);
  assert.equal(canPlatform({ ...active, role: 'admin' as 'platform_admin' }, 'platform:tenant:create'), false);
  assert.equal(canPlatform(null, 'platform:tenant:read'), false);
});

test('tenant lifecycle preserves pilot semantics and requires explicit allowed transitions', () => {
  const states: TenantStatus[] = ['PROVISIONING', 'ACTIVE', 'PILOT', 'SUSPENDED', 'ARCHIVED'];
  assert.equal(states.length, 5);
  assert.equal(canTransitionTenantStatus('PROVISIONING', 'ACTIVE'), true);
  assert.equal(canTransitionTenantStatus('PILOT', 'ACTIVE'), true);
  assert.equal(canTransitionTenantStatus('ACTIVE', 'PROVISIONING'), false);
  assert.equal(transitionTenantStatus('SUSPENDED', 'ACTIVE'), 'ACTIVE');
  assert.throws(() => transitionTenantStatus('ACTIVE', 'PROVISIONING'), /TENANT_STATUS_TRANSITION_NOT_ALLOWED/);
});

test('new tenant can be provisioned locally before a domain is configured', () => {
  const tenant = Tenant.create({
    id: 'new-local-tenant', slug: 'new-local-tenant', name: 'Institución local', domain: '',
    dataProtectionMode: 'STANDARD', zeroDataRetention: false, status: 'PROVISIONING',
    branding: { name: 'Institución local', tagline: '', color: '#315eea', welcomeMessage: '', legalNotice: '',
      emailFooter: '', languages: ['es'], defaultUiLang: 'es', defaultTutorLang: 'es', defaultWorkshopLang: 'es' },
    regional: { timezone: 'America/Bogota', locale: 'es-CO', dateFormat: 'DD/MM/YYYY', timeFormat: '24h',
      decimalSeparator: ',', currency: 'COP' }
  });
  assert.equal(tenant.status, 'PROVISIONING');
  assert.equal(tenant.domain, '');
});
