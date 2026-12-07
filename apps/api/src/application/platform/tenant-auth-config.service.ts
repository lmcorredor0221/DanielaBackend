import type { PilotAccessPolicy, PlatformTenantAuthClaimsPolicy, PlatformTenantAuthPolicy, PlatformTenantAuthPolicyPatch, PlatformTenantAuthProviderKind, PlatformTenantAuthProviderPatch } from '@plataforma/contracts';
import type { PlatformTenantSettingsRepository } from '@plataforma/domain';
import { createAppSecretCipher } from '../../security/crypto.js';
import { OidcError, validateOidcProviderMetadata } from '../../security/oidc-metadata.js';

export class PlatformTenantAuthConfigError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'PlatformTenantAuthConfigError'; }
}

const PILOT_ACCESS_DISABLED: PilotAccessPolicy = {
  enabled: false, startsAt: null, endsAt: null, channels: [], allowInstitutionalHandoff: false
};

export class PlatformTenantAuthConfigService {
  constructor(private readonly repository: PlatformTenantSettingsRepository, private readonly appKek?: string) {}

  async get(actorId: string, tenantId: string): Promise<{ policy: PlatformTenantAuthPolicy; providers: unknown[] } | null> {
    const raw = await this.repository.getAuthSettings(actorId, tenantId);
    if (raw.status === 'NOT_FOUND') return null;
    const policy = raw.policy as Record<string, unknown> | undefined;
    if (!policy) throw new Error('PLATFORM_AUTH_POLICY_UNAVAILABLE');
    return {
      policy: {
        tenantId: String(policy.tenantId || tenantId),
        version: Number(policy.version),
        mode: policy.mode as PlatformTenantAuthPolicy['mode'],
        ...(typeof policy.providerId === 'string' && policy.providerId ? { providerId: policy.providerId } : {}),
        updatedAt: Number(policy.updatedAt || 0),
        pocAccess: policy.pocAccess && typeof policy.pocAccess === 'object'
          ? policy.pocAccess as PilotAccessPolicy
          : PILOT_ACCESS_DISABLED
      },
      providers: Array.isArray(raw.providers) ? raw.providers : []
    };
  }

  async update(actorId: string, tenantId: string, patch: PlatformTenantAuthPolicyPatch): Promise<
    { policy: PlatformTenantAuthPolicy; revokedSessions: number } | null | { status: 'VERSION_CONFLICT'; version: number } |
    { status: 'PROVIDER_NOT_VALIDATED' | 'OIDC_ADMIN_LOGIN_REQUIRED' | 'INVALID_POC_ACCESS_POLICY' }
  > {
    const result = 'mode' in patch
      ? await this.repository.updateAuthPolicy({
        actorId, tenantId, expectedVersion: patch.expectedVersion, mode: patch.mode,
        providerId: patch.providerId, now: Date.now()
      })
      : await this.repository.updatePocAccessPolicy({
        actorId, tenantId, expectedVersion: patch.expectedVersion,
        pocAccess: patch.pocAccess as unknown as Record<string, unknown>, now: Date.now()
      });
    if (result.status === 'NOT_FOUND') return null;
    if (result.status === 'VERSION_CONFLICT') return { status: 'VERSION_CONFLICT', version: Number(result.version) };
    if (result.status === 'PROVIDER_NOT_VALIDATED') return { status: 'PROVIDER_NOT_VALIDATED' };
    if (result.status === 'OIDC_ADMIN_LOGIN_REQUIRED') return { status: 'OIDC_ADMIN_LOGIN_REQUIRED' };
    if (result.status === 'INVALID_POC_ACCESS_POLICY') return { status: 'INVALID_POC_ACCESS_POLICY' };
    if (result.status !== 'UPDATED') throw new Error('PLATFORM_AUTH_POLICY_UPDATE_UNCONFIRMED');
    return {
      policy: {
        tenantId: String(result.tenantId || tenantId), version: Number(result.version),
        mode: result.mode as PlatformTenantAuthPolicy['mode'],
        ...(typeof result.providerId === 'string' && result.providerId ? { providerId: result.providerId } : {}),
        updatedAt: Number(result.updatedAt),
        pocAccess: result.pocAccess && typeof result.pocAccess === 'object'
          ? result.pocAccess as PilotAccessPolicy
          : PILOT_ACCESS_DISABLED
      },
      revokedSessions: Number(result.revokedSessions || 0)
    };
  }

  async updateProvider(actorId: string, tenantId: string, providerId: string, patch: PlatformTenantAuthProviderPatch): Promise<
    { provider: Record<string, unknown> } | null | { status: 'VERSION_CONFLICT'; version?: number } | { status: 'ACTIVE_PROVIDER_SECRET_REQUIRED' }
  > {
    const snapshot = await this.repository.getAuthSettings(actorId, tenantId);
    if (snapshot.status === 'NOT_FOUND') return null;
    const providers = Array.isArray(snapshot.providers) ? snapshot.providers as Array<Record<string, unknown>> : [];
    const existing = providers.find(provider => String(provider.id) === providerId);
    if (existing && Number(existing.version) !== patch.expectedVersion) return { status: 'VERSION_CONFLICT', version: Number(existing.version) };
    const policy = snapshot.policy as Record<string, unknown> | undefined;
    const secretAction = patch.clientSecret.action;
    if (secretAction === 'clear' && policy?.mode !== 'LOCAL' && String(policy?.providerId || '') === providerId) {
      return { status: 'ACTIVE_PROVIDER_SECRET_REQUIRED' };
    }
    let encrypted: string | undefined;
    if (secretAction === 'replace') {
      if (!this.appKek) throw new PlatformTenantAuthConfigError('AUTH_SECRET_ENCRYPTION_UNAVAILABLE', 'APP_KEK no está configurada para cifrar credenciales OIDC.');
      try { encrypted = createAppSecretCipher(this.appKek).encrypt(patch.clientSecret.secret); }
      catch { throw new PlatformTenantAuthConfigError('AUTH_SECRET_ENCRYPTION_UNAVAILABLE', 'No fue posible cifrar la credencial OIDC.'); }
    }
    const existingPolicy = existing?.claimsPolicy && typeof existing.claimsPolicy === 'object'
      ? existing.claimsPolicy as PlatformTenantAuthClaimsPolicy
      : undefined;
    const claimsPolicy: PlatformTenantAuthClaimsPolicy = patch.claimsPolicy ?? existingPolicy ?? {
      providerKind: 'GENERIC_OIDC', jitMode: 'VERIFIED_EMAIL'
    };
    const providerKind: PlatformTenantAuthProviderKind = patch.providerKind ??
      (typeof existing?.providerKind === 'string' ? existing.providerKind as PlatformTenantAuthProviderKind : claimsPolicy.providerKind);
    if (providerKind !== claimsPolicy.providerKind) {
      throw new PlatformTenantAuthConfigError('INVALID_AUTH_CLAIMS_POLICY', 'El tipo de proveedor debe coincidir con la política de claims.');
    }
    const provider = {
      name: patch.name, client_id: patch.clientId, issuer_url: patch.issuer,
      domain_restriction: patch.domainRestriction, default_role: patch.defaultRole,
      enabled: patch.enabled, secret_action: secretAction,
      provider_kind: providerKind, claims_policy: claimsPolicy,
      ...(encrypted ? { secret_encrypted: encrypted } : {})
    };
    const result = await this.repository.upsertAuthProvider({
      actorId, tenantId, providerId, expectedVersion: patch.expectedVersion, provider, now: Date.now()
    });
    if (result.status === 'NOT_FOUND') return null;
    if (result.status === 'VERSION_CONFLICT') return { status: 'VERSION_CONFLICT', version: Number(result.version || 0) };
    if (result.status !== 'UPDATED') throw new Error('PLATFORM_AUTH_PROVIDER_UPDATE_UNCONFIRMED');
    const fresh = await this.repository.getAuthSettings(actorId, tenantId);
    const saved = Array.isArray(fresh.providers)
      ? (fresh.providers as Array<Record<string, unknown>>).find(item => String(item.id) === providerId)
      : undefined;
    const savedPolicy = saved?.claimsPolicy && typeof saved.claimsPolicy === 'object'
      ? saved.claimsPolicy as PlatformTenantAuthClaimsPolicy
      : undefined;
    const sameList = (left: unknown, right: unknown) => Array.isArray(left) && Array.isArray(right) &&
      JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
    const samePolicy = savedPolicy?.providerKind === claimsPolicy.providerKind && savedPolicy.jitMode === claimsPolicy.jitMode &&
      (claimsPolicy.providerKind === 'ENTRA'
        ? savedPolicy.providerKind === 'ENTRA' && sameList(savedPolicy.allowedDirectoryIds, claimsPolicy.allowedDirectoryIds)
        : claimsPolicy.providerKind === 'GOOGLE_WORKSPACE'
          ? savedPolicy.providerKind === 'GOOGLE_WORKSPACE' && sameList(savedPolicy.allowedHostedDomains, claimsPolicy.allowedHostedDomains)
          : true);
    if (!saved || Number(saved.version) !== Number(result.version) || saved.providerKind !== providerKind || !samePolicy) {
      throw new Error('PLATFORM_AUTH_PROVIDER_READBACK_MISMATCH');
    }
    return { provider: saved };
  }

  async validateProvider(actorId: string, tenantId: string, providerId: string, expectedVersion: number): Promise<
    { providerId: string; configVersion: number; status: 'VALID' | 'INVALID' | 'UNKNOWN'; checks: Array<{ code: string; status: 'PASS' | 'FAIL' | 'SKIPPED'; message: string }>; checkedAt: number } |
    null | { status: 'VERSION_CONFLICT' }
  > {
    const snapshot = await this.repository.getAuthSettings(actorId, tenantId);
    if (snapshot.status === 'NOT_FOUND') return null;
    const provider = Array.isArray(snapshot.providers)
      ? (snapshot.providers as Array<Record<string, unknown>>).find(item => String(item.id) === providerId)
      : undefined;
    if (!provider) return null;
    const configVersion = Number(provider.version);
    if (configVersion !== expectedVersion) return { status: 'VERSION_CONFLICT' };
    const checks: Array<{ code: string; status: 'PASS' | 'FAIL' | 'SKIPPED'; message: string }> = [];
    const hasCredential = provider.credentialConfigured === true;
    checks.push({ code: 'CLIENT_CREDENTIAL_CONFIGURED', status: hasCredential ? 'PASS' : 'FAIL',
      message: hasCredential ? 'Hay una credencial cifrada guardada.' : 'Guarda el client secret antes de validar el proveedor.' });
    let status: 'VALID' | 'INVALID' | 'UNKNOWN' = hasCredential ? 'UNKNOWN' : 'INVALID';
    if (hasCredential) {
      try {
        const metadata = await validateOidcProviderMetadata(String(provider.issuer || ''), String(provider.clientId || ''));
        const complete = metadata.hasAuthorization && metadata.hasToken && metadata.hasJwks;
        checks.push({ code: 'OIDC_DISCOVERY_METADATA', status: complete ? 'PASS' : 'FAIL',
          message: complete ? 'Issuer y endpoints OIDC requeridos verificados.' : 'La metadata no publica todos los endpoints requeridos.' });
        status = complete ? 'VALID' : 'INVALID';
      } catch (error) {
        const code = error instanceof OidcError ? error.code : 'OIDC_DISCOVERY_FAILED';
        const unknown = code === 'OIDC_DISCOVERY_FAILED';
        checks.push({ code: 'OIDC_DISCOVERY_METADATA', status: unknown ? 'SKIPPED' : 'FAIL',
          message: unknown ? 'No fue posible confirmar la metadata por un problema de conexión.' : 'El issuer o la metadata OIDC no son válidos.' });
        status = unknown ? 'UNKNOWN' : 'INVALID';
      }
    } else checks.push({ code: 'OIDC_DISCOVERY_METADATA', status: 'SKIPPED', message: 'Se omitió la consulta porque falta client secret.' });
    const checkedAt = Date.now();
    const recorded = await this.repository.recordAuthProviderValidation({ actorId, tenantId, providerId, expectedVersion, status, now: checkedAt });
    if (recorded.status === 'NOT_FOUND') return null;
    if (recorded.status === 'VERSION_CONFLICT') return { status: 'VERSION_CONFLICT' };
    if (recorded.status !== status) throw new Error('PLATFORM_AUTH_PROVIDER_VALIDATION_UNCONFIRMED');
    return { providerId, configVersion, status, checks, checkedAt: Number(recorded.checkedAt || checkedAt) };
  }
}
