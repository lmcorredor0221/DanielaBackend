import type pg from 'pg';
import type { EmailMessage, MailPort } from '../notifications/mail-adapter.js';
import {
  decryptAuthEmailDelivery,
  encryptAuthEmailDelivery,
  type AuthEmailDeliveryContext,
  type AuthEmailDeliveryKeyring
} from '../../security/auth-email-delivery-codec.js';

export interface EnqueueAuthEmailDeliveryInput extends AuthEmailDeliveryContext {
  now: number;
  recipient: string;
  subject: string;
  text?: string;
  html?: string;
}

export interface ClaimedAuthEmailDelivery extends AuthEmailDeliveryContext {
  deliveryId: string;
  recipient: string;
  payloadCiphertext: Buffer;
  payloadKeyId: string;
  leaseId: string;
}

export type AuthEmailDeliveryOutcome = 'SENT' | 'UNKNOWN' | 'FAILED';
export interface AuthEmailDeliveryCompletion {
  outcome: AuthEmailDeliveryOutcome;
  safeErrorCode?: string;
}

export interface AuthEmailDeliveryCleanupDiagnostics {
  status: 'OK' | 'INVALID_ARGUMENT' | 'UNAVAILABLE';
  expired?: number;
  deleted?: number;
  removed?: number;
}

const MAILBOX = /^[^\s<>@,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function validMessage(input: EnqueueAuthEmailDeliveryInput): boolean {
  return MAILBOX.test(input.recipient) && input.recipient.length <= 320 &&
    input.subject.length > 0 && input.subject.length <= 998 && !/[\r\n]/.test(input.subject) &&
    (typeof input.text === 'string' || typeof input.html === 'string') &&
    (input.text === undefined || input.text.length <= 12_000) &&
    (input.html === undefined || input.html.length <= 12_000);
}

/**
 * Auth email delivery lives outside the tenant outbox. All database access is
 * through PA10b capabilities. The API enqueue method accepts a caller-owned
 * PoolClient and intentionally never begins or commits a transaction.
 */
export class AuthEmailDeliveryService {
  constructor(private readonly keyring: AuthEmailDeliveryKeyring | null) {}

  /** Allowlist only aggregate cleanup fields; never forwards identifiers or payload material. */
  static redactedDiagnostics(value: unknown): AuthEmailDeliveryCleanupDiagnostics {
    let input = value;
    if (typeof input === 'string') {
      try { input = JSON.parse(input); } catch { input = null; }
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { status: 'UNAVAILABLE' };
    const record = input as Record<string, unknown>;
    const status = record.status === 'OK' || record.status === 'INVALID_ARGUMENT' ? record.status : 'UNAVAILABLE';
    const counts: Partial<Pick<AuthEmailDeliveryCleanupDiagnostics, 'expired' | 'deleted' | 'removed'>> = {};
    for (const key of ['expired', 'deleted', 'removed'] as const) {
      const count = record[key];
      if (Number.isSafeInteger(count) && (count as number) >= 0 && (count as number) <= 500) counts[key] = count as number;
    }
    return { status, ...counts };
  }

  async enqueueInTransaction(client: pg.PoolClient, input: EnqueueAuthEmailDeliveryInput): Promise<{ status: string; deliveryId?: string }> {
    if (!validMessage(input)) throw new Error('AUTH_EMAIL_DELIVERY_MESSAGE_INVALID');
    if (!this.keyring) throw new Error('AUTH_EMAIL_DELIVERY_KEYRING_UNAVAILABLE');
    const payload = Buffer.from(JSON.stringify({
      to: input.recipient.trim().toLowerCase(), subject: input.subject,
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.html !== undefined ? { html: input.html } : {})
    }));
    const encrypted = encryptAuthEmailDelivery(payload, input, this.keyring);
    const auth = await this.authSchema(client);
    const result = await client.query<{ result: { status: string; deliveryId?: string } }>(
      `SELECT ${auth}.enqueue_auth_email_delivery($1,$2,$3,$4,$5,$6,$7) AS result`,
      [input.deliveryId, input.flowId, input.channel, encrypted.ciphertext, encrypted.keyId,
        input.now, input.expiresAt]
    );
    return result.rows[0]?.result ?? { status: 'UNAVAILABLE' };
  }

  async claimBatch(
    client: pg.PoolClient,
    input: { now: number; batchSize: number; leaseId: string; leaseMs: number },
    appSchema: string
  ): Promise<ClaimedAuthEmailDelivery[]> {
    const auth = await this.authSchema(client, appSchema);
    const result = await client.query<{
      delivery_id: string; flow_id: string; channel: 'EMAIL_OTP' | 'EMAIL_LINK'; recipient: string;
      payload_ciphertext: Buffer; payload_key_id: string; expires_at: string | number; lease_id: string;
    }>(`SELECT * FROM ${auth}.claim_auth_email_delivery($1,$2,$3,$4)`,
    [input.now, input.batchSize, input.leaseId, input.leaseMs]);
    return result.rows.map(row => ({
      deliveryId: row.delivery_id,
      flowId: row.flow_id,
      channel: row.channel,
      recipient: row.recipient,
      payloadCiphertext: row.payload_ciphertext,
      payloadKeyId: row.payload_key_id,
      expiresAt: Number(row.expires_at),
      leaseId: row.lease_id
    }));
  }

  async deliver(
    delivery: ClaimedAuthEmailDelivery,
    transport: MailPort,
    from: string,
    now = Date.now()
  ): Promise<AuthEmailDeliveryCompletion> {
    if (delivery.expiresAt <= now) return { outcome: 'FAILED', safeErrorCode: 'PAYLOAD_EXPIRED' };
    if (!this.keyring) return { outcome: 'FAILED', safeErrorCode: 'DELIVERY_KEYRING_UNAVAILABLE' };
    let message: EmailMessage;
    try {
      const plaintext = decryptAuthEmailDelivery(delivery.payloadCiphertext, delivery.payloadKeyId, delivery, this.keyring);
      const payload = JSON.parse(plaintext.toString('utf8')) as Record<string, unknown>;
      if (payload.to !== delivery.recipient || typeof payload.subject !== 'string' ||
          (typeof payload.text !== 'string' && typeof payload.html !== 'string')) {
        return { outcome: 'FAILED', safeErrorCode: 'PAYLOAD_INVALID' };
      }
      message = {
        from, to: payload.to, subject: payload.subject,
        ...(typeof payload.text === 'string' ? { text: payload.text } : {}),
        ...(typeof payload.html === 'string' ? { html: payload.html } : {})
      };
    } catch {
      return { outcome: 'FAILED', safeErrorCode: 'PAYLOAD_DECRYPT_FAILED' };
    }

    try {
      await transport.sendMail(message);
      return { outcome: 'SENT' };
    } catch (error) {
      const known = error as { outcome?: unknown; code?: unknown };
      const outcome: AuthEmailDeliveryOutcome = known?.outcome === 'FAILED' ? 'FAILED' : 'UNKNOWN';
      const code = typeof known?.code === 'string' && /^AUTH_MAIL_[A-Z0-9_]{1,40}$/.test(known.code)
        ? known.code.slice(0, 48)
        : (outcome === 'UNKNOWN' ? 'SMTP_RESULT_UNKNOWN' : 'SMTP_DELIVERY_FAILED');
      return { outcome, safeErrorCode: code };
    }
  }

  async reconcile(client: pg.PoolClient, delivery: Pick<ClaimedAuthEmailDelivery, 'deliveryId' | 'leaseId'>,
    completion: AuthEmailDeliveryCompletion, now: number, appSchema: string): Promise<{ status: string }> {
    const auth = await this.authSchema(client, appSchema);
    const result = await client.query<{ result: { status: string } }>(
      `SELECT ${auth}.finish_auth_email_delivery($1,$2,$3,$4,$5) AS result`,
      [delivery.deliveryId, delivery.leaseId, completion.outcome, completion.safeErrorCode ?? null, now]
    );
    return result.rows[0]?.result ?? { status: 'UNAVAILABLE' };
  }

  async requestResend(client: pg.PoolClient, flowId: string, now = Date.now()): Promise<{ status: string }> {
    const auth = await this.authSchema(client);
    const result = await client.query<{ result: { status: string } }>(
      `SELECT ${auth}.request_auth_email_resend($1,$2) AS result`, [flowId, now]
    );
    return result.rows[0]?.result ?? { status: 'UNAVAILABLE' };
  }

  async expire(client: pg.PoolClient, now: number, batchSize: number, appSchema: string): Promise<{ flows: unknown; payloads: unknown }> {
    const auth = await this.authSchema(client, appSchema);
    const flows = await client.query<{ result: unknown }>(`SELECT ${auth}.expire_email_flows($1,$2) AS result`, [now, batchSize]);
    const payloads = await client.query<{ result: unknown }>(`SELECT ${auth}.expire_auth_access_payloads($1,$2) AS result`, [now, batchSize]);
    return { flows: flows.rows[0]?.result, payloads: payloads.rows[0]?.result };
  }

  private async authSchema(client: pg.PoolClient, schemaOverride?: string): Promise<string> {
    const result = schemaOverride === undefined
      ? await client.query<{ schema_name: string | null }>('SELECT current_schema() AS schema_name')
      : null;
    const appSchema = schemaOverride ?? result?.rows[0]?.schema_name ?? null;
    if (!appSchema || !/^[a-z_][a-z0-9_]{0,62}$/.test(appSchema) || `${appSchema}_auth_access`.length > 63) {
      throw new Error('AUTH_EMAIL_DELIVERY_SCHEMA_UNAVAILABLE');
    }
    return quoteIdentifier(`${appSchema}_auth_access`);
  }
}
