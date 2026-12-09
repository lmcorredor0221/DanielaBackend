import crypto from 'node:crypto';
import type pg from 'pg';
import type { AuthAccessConfig, AuthAccessPurpose } from '../config/auth-access-config.js';

const PURPOSES: Record<AuthAccessPurpose, { limitKey: keyof AuthAccessConfig['limits']; windowMs: number }> = {
  IP_PER_MINUTE: { limitKey: 'ipPerMinute', windowMs: 60_000 },
  EMAIL_PER_HOUR: { limitKey: 'emailPerHour', windowMs: 3_600_000 },
  RESEND_PER_MINUTE: { limitKey: 'resendPerMinute', windowMs: 60_000 },
  FLOW_VERIFY: { limitKey: 'verifyPerFlow', windowMs: 86_400_000 },
  GLOBAL_SENDS_PER_HOUR: { limitKey: 'globalSendsPerHour', windowMs: 3_600_000 }
};

export function normalizeRateKey(purpose: AuthAccessPurpose, value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('AUTH_ACCESS_RATE_KEY_REQUIRED');
  const normalized = purpose === 'EMAIL_PER_HOUR' || purpose === 'RESEND_PER_MINUTE'
    ? value.trim().toLowerCase()
    : value.trim();
  if (normalized.length > 512 || /[\r\n\0]/.test(normalized)) throw new Error('AUTH_ACCESS_RATE_KEY_INVALID');
  return normalized;
}

export interface AuthAccessLimitResult {
  allowed: boolean;
  count: number;
  remaining: number;
  resetAt: number;
}

export class AuthAccessLimitUnavailableError extends Error {
  readonly code = 'AUTH_ACCESS_LIMIT_UNAVAILABLE';
  readonly statusCode = 503;
  readonly reasonCode: 'HMAC_KEYRING_MISSING' | 'DATABASE_COUNTER_UNAVAILABLE';

  constructor(reasonCode: 'HMAC_KEYRING_MISSING' | 'DATABASE_COUNTER_UNAVAILABLE') {
    super('Durable auth access limits are unavailable');
    this.name = 'AuthAccessLimitUnavailableError';
    this.reasonCode = reasonCode;
  }
}

/** Durable counter facade. Storage failures fail closed and never use the legacy fail-open limiter. */
export class AuthAccessLimits {
  constructor(
    private readonly pool: pg.Pool,
    private readonly config: AuthAccessConfig,
    private readonly clock: () => number = Date.now
  ) {}

  async consume(purpose: AuthAccessPurpose, rawKey: string): Promise<AuthAccessLimitResult> {
    const policy = PURPOSES[purpose];
    if (!policy) throw new Error('AUTH_ACCESS_PURPOSE_INVALID');
    const keys = [...this.config.hmacKeyring.entries()];
    if (!keys.length || !this.config.activeHmacKeyId) {
      console.error(JSON.stringify({ event: 'auth_access_limits_unavailable', reason: 'HMAC_KEYRING_MISSING', purpose }));
      throw new AuthAccessLimitUnavailableError('HMAC_KEYRING_MISSING');
    }

    const sourceKey = purpose === 'GLOBAL_SENDS_PER_HOUR' ? 'global' : normalizeRateKey(purpose, rawKey);
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('AUTH_ACCESS_CLOCK_INVALID');
    const limit = this.config.limits[policy.limitKey];
    let client: pg.PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      const schemaResult = await client.query<{ schema_name: string }>('SELECT current_schema() AS schema_name');
      const appSchema = schemaResult.rows[0]?.schema_name;
      if (!appSchema || !/^[a-z_][a-z0-9_]{0,62}$/i.test(appSchema)) throw new Error('AUTH_ACCESS_SCHEMA_INVALID');
      const authSchema = `${appSchema}_auth_access`;
      if (authSchema.length > 63) throw new Error('AUTH_ACCESS_SCHEMA_INVALID');
      const quotedSchema = `"${authSchema.replace(/"/g, '""')}"`;
      let combined: AuthAccessLimitResult = { allowed: true, count: 0, remaining: limit, resetAt: now + policy.windowMs };
      for (const [keyId, key] of keys) {
        const digest = crypto.createHmac('sha256', key).update(`${keyId}\0${purpose}\0${sourceKey}`).digest('hex');
        const response = await client.query<{ consume_auth_access_attempt: AuthAccessLimitResult }>(
          `SELECT ${quotedSchema}.consume_auth_access_attempt($1,$2,$3,$4,$5) AS consume_auth_access_attempt`,
          [purpose, digest, limit, policy.windowMs, now]
        );
        const result = response.rows[0]?.consume_auth_access_attempt;
        if (!result || typeof result.allowed !== 'boolean') throw new Error('AUTH_ACCESS_LIMIT_RESPONSE_INVALID');
        combined = {
          allowed: combined.allowed && result.allowed,
          count: Math.max(combined.count, Number(result.count)),
          remaining: Math.min(combined.remaining, Number(result.remaining)),
          resetAt: Math.max(combined.resetAt, Number(result.resetAt))
        };
      }
      await client.query('COMMIT');
      return combined;
    } catch (error: any) {
      if (client) {
        try { await client.query('ROLLBACK'); } catch { /* preserve fail-closed result */ }
      }
      const sqlState = typeof error?.code === 'string' && /^[A-Z0-9_]{1,10}$/.test(error.code) ? error.code : undefined;
      console.error(JSON.stringify({ event: 'auth_access_limits_unavailable', reason: 'DATABASE_COUNTER_UNAVAILABLE', purpose, ...(sqlState ? { sqlState } : {}) }));
      throw new AuthAccessLimitUnavailableError('DATABASE_COUNTER_UNAVAILABLE');
    } finally {
      client?.release();
    }
  }
}
