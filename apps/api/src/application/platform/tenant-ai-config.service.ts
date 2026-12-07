import crypto from 'node:crypto';
import type { PlatformTenantAiConfig, PlatformTenantAiConfigPatch } from '@plataforma/contracts';
import type { PlatformTenantSettingsRepository } from '@plataforma/domain';
import { createAppSecretCipher } from '../../security/crypto.js';
import { createTenantAiCredentialCodec } from '../../security/tenant-ai-credential-codec.js';
import type { TenantAiKeyring, TenantAiWriteFormat } from '../../config/app-kek.js';
import { validatePurposeQuotaAllocation } from '../../services/ai-config-validation.js';

export interface PlatformTenantAiCredentialOptions {
  appKek?: string;
  tenantAiKeyring?: TenantAiKeyring;
  writeFormat?: TenantAiWriteFormat;
}

export class PlatformTenantAiConfigError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'PlatformTenantAiConfigError';
  }
}

const DEFAULT_CONFIG = {
  activeProvider: 'deepseek' as const,
  providers: {
    deepseek: { model: 'deepseek-chat', credentialConfigured: false },
    openai: { model: 'gpt-4o-mini', credentialConfigured: false },
    gemini: { model: 'gemini-1.5-flash', credentialConfigured: false }
  },
  temperature: 0.3, maxOutputTokens: 400, forcePromptCache: true,
  quotas: { monthlyTokenLimit: 5_000_000, monthlyBudgetUsd: 100, dailyTokensPerUser: 100_000,
    tokensPerMinute: 50_000, purposeQuotaLimits: {}, alertThresholdPct: 80 }
};

function isMissing(record: Record<string, unknown>): boolean {
  return record.status === 'NOT_CONFIGURED';
}

function dto(tenantId: string, raw: Record<string, unknown>): PlatformTenantAiConfig | null {
  if (raw.status === 'NOT_FOUND') return null;
  if (isMissing(raw)) return { tenantId, version: 0, configured: false, ...DEFAULT_CONFIG, updatedAt: 0 };
  return {
    tenantId: String(raw.tenantId || tenantId), version: Number(raw.version), configured: Boolean(raw.configured),
    activeProvider: raw.activeProvider as PlatformTenantAiConfig['activeProvider'],
    providers: raw.providers as PlatformTenantAiConfig['providers'],
    temperature: Number(raw.temperature), maxOutputTokens: Number(raw.maxOutputTokens),
    forcePromptCache: Boolean(raw.forcePromptCache), quotas: raw.quotas as PlatformTenantAiConfig['quotas'],
    updatedAt: Number(raw.updatedAt)
  };
}

/** Global administration of tenant settings through the restricted SQL capabilities. */
export class PlatformTenantAiConfigService {
  private readonly writeFormat: TenantAiWriteFormat;
  constructor(private readonly repository: PlatformTenantSettingsRepository,
    private readonly credentialOptions: PlatformTenantAiCredentialOptions = {}) {
    this.writeFormat = credentialOptions.writeFormat ?? 'v1';
  }

  async get(actorId: string, tenantId: string): Promise<PlatformTenantAiConfig | null> {
    return dto(tenantId, await this.repository.getAiConfig(actorId, tenantId));
  }

  async update(actorId: string, tenantId: string, patch: PlatformTenantAiConfigPatch): Promise<PlatformTenantAiConfig | null | { status: 'VERSION_CONFLICT'; version: number }> {
    const beforeRaw = await this.repository.getAiConfig(actorId, tenantId);
    if (beforeRaw.status === 'NOT_FOUND') return null;
    const before = dto(tenantId, beforeRaw)!;
    const quotas = { ...before.quotas, ...(patch.quotas || {}) };
    // The quota-purpose object follows AiService's existing semantics: when
    // present it is a full replacement (including an explicit empty object).
    const purposeQuotaLimits = patch.quotas?.purposeQuotaLimits ?? before.quotas.purposeQuotaLimits;
    validatePurposeQuotaAllocation(purposeQuotaLimits as any, {
      monthlyTokenLimit: quotas.monthlyTokenLimit,
      monthlyBudgetUsd: quotas.monthlyBudgetUsd,
      dailyTokensPerUser: quotas.dailyTokensPerUser
    });

    const selectedProvider = patch.activeProvider || before.activeProvider;
    const credentialFlags = {
      deepseek: before.providers.deepseek.credentialConfigured,
      openai: before.providers.openai.credentialConfigured,
      gemini: before.providers.gemini.credentialConfigured
    };
    const fields: Record<string, unknown> = {};
    if (patch.activeProvider !== undefined) fields.active_provider = patch.activeProvider;
    if (patch.models) for (const provider of ['deepseek', 'openai', 'gemini'] as const) {
      const model = patch.models[provider];
      if (model !== undefined) fields[`${provider}_model`] = model;
    }
    if (patch.credentials) for (const provider of ['deepseek', 'openai', 'gemini'] as const) {
      const mutation = patch.credentials[provider];
      if (!mutation || mutation.action === 'preserve') continue;
      if (mutation.action === 'clear') {
        fields[`${provider}_api_key_enc`] = null;
        credentialFlags[provider] = false;
      } else {
        const field = `${provider}_api_key_enc`;
        if (this.writeFormat === 'aiv2') {
          if (!this.credentialOptions.tenantAiKeyring) throw new PlatformTenantAiConfigError(503, 'TENANT_AI_KEYRING_UNAVAILABLE', 'El cifrado de credenciales IA no está configurado; no se guardaron cambios.');
          fields[field] = createTenantAiCredentialCodec({ keyring: this.credentialOptions.tenantAiKeyring,
            legacyAppKek: this.credentialOptions.appKek }).encrypt(mutation.secret, { tenantId, provider, field });
        } else {
          if (!this.credentialOptions.appKek) throw new PlatformTenantAiConfigError(503, 'APP_KEK_UNAVAILABLE', 'El cifrado compartido de credenciales no está configurado; no se guardaron cambios.');
          fields[field] = createAppSecretCipher(this.credentialOptions.appKek).encrypt(mutation.secret);
        }
        credentialFlags[provider] = true;
      }
    }
    // Do not let an accidental clear make the currently selected provider
    // unusable when no alternative active provider is selected and configured.
    if (!credentialFlags[selectedProvider as keyof typeof credentialFlags]) {
      const explicitlyChangingProvider = patch.activeProvider !== undefined && patch.activeProvider !== before.activeProvider;
      const selectedSecretReplaced = patch.credentials?.[selectedProvider as keyof typeof credentialFlags]?.action === 'replace';
      const beforeWasUsable = before.providers[before.activeProvider as keyof typeof before.providers]?.credentialConfigured;
      if (beforeWasUsable && !explicitlyChangingProvider && !selectedSecretReplaced) {
        throw new PlatformTenantAiConfigError(422, 'ACTIVE_PROVIDER_CREDENTIAL_REQUIRED', 'Conserva la credencial del proveedor activo o cambia primero a otro proveedor con credencial.');
      }
    }
    if (patch.temperature !== undefined) fields.temperature = patch.temperature;
    if (patch.maxOutputTokens !== undefined) fields.max_output_tokens = patch.maxOutputTokens;
    if (patch.forcePromptCache !== undefined) fields.force_prompt_cache = patch.forcePromptCache;
    if (patch.quotas) {
      if (patch.quotas.monthlyTokenLimit !== undefined) fields.monthly_token_limit = patch.quotas.monthlyTokenLimit;
      if (patch.quotas.monthlyBudgetUsd !== undefined) fields.monthly_budget_usd = patch.quotas.monthlyBudgetUsd;
      if (patch.quotas.dailyTokensPerUser !== undefined) fields.daily_tokens_per_user = patch.quotas.dailyTokensPerUser;
      if (patch.quotas.tokensPerMinute !== undefined) fields.tokens_per_minute = patch.quotas.tokensPerMinute;
      if (patch.quotas.purposeQuotaLimits !== undefined) fields.purpose_quota_limits = purposeQuotaLimits;
      if (patch.quotas.alertThresholdPct !== undefined) fields.alert_threshold_pct = patch.quotas.alertThresholdPct;
    }

    const configId = `taic_${crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 24)}`;
    const updated = await this.repository.updateAiConfig({ actorId, tenantId, expectedVersion: patch.expectedVersion,
      configId, patch: fields, now: Math.max(Date.now(), before.updatedAt + 1) });
    if (updated.status === 'VERSION_CONFLICT') return { status: 'VERSION_CONFLICT', version: Number(updated.version) };
    if (updated.status === 'NOT_FOUND') return null;
    return dto(tenantId, updated);
  }
}
