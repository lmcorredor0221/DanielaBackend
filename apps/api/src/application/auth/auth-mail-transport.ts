import nodemailer from 'nodemailer';
import type { EmailMessage, MailPort } from '../notifications/mail-adapter.js';
import type { AuthMailTransportConfig } from '../../config/auth-access-config.js';

export type AuthMailReadiness =
  | { ready: true }
  | { ready: false; reasonCode: string };

export type AuthMailFailureOutcome = 'FAILED' | 'UNKNOWN';

export class AuthMailTransportError extends Error {
  constructor(
    readonly code: 'AUTH_MAIL_NOT_READY' | 'AUTH_MAIL_MESSAGE_INVALID' | 'AUTH_MAIL_DELIVERY_FAILED' | 'AUTH_MAIL_DELIVERY_UNKNOWN',
    readonly outcome: AuthMailFailureOutcome = 'FAILED'
  ) {
    super(code);
    this.name = 'AuthMailTransportError';
  }
}

type ConfiguredAuthMail = Extract<AuthMailTransportConfig, { status: 'configured' }>;
type NodemailerTransport = ReturnType<typeof nodemailer.createTransport>;
interface AuthSmtpOptions {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { rejectUnauthorized: true; servername: string; ca?: string };
  logger: false;
  debug: false;
}
type AuthSmtpFactory = (options: AuthSmtpOptions) => NodemailerTransport;

const MAILBOX = /^[^\s<>@,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const MESSAGE_KEYS = new Set(['from', 'to', 'subject', 'text', 'html']);

function configured(config: AuthMailTransportConfig): config is ConfiguredAuthMail {
  return config.status === 'configured';
}

function isValidMessage(message: EmailMessage, expectedFrom: string): boolean {
  const record = message as EmailMessage & Record<string, unknown>;
  return Object.keys(record).every(key => MESSAGE_KEYS.has(key)) &&
    message.from === expectedFrom &&
    MAILBOX.test(message.to) &&
    !/[\r\n]/.test(message.subject) &&
    message.subject.length > 0 && message.subject.length <= 998 &&
    (typeof message.text === 'string' || typeof message.html === 'string') &&
    !(message.text !== undefined && typeof message.text !== 'string') &&
    !(message.html !== undefined && typeof message.html !== 'string');
}

function deliveryOutcome(error: unknown): AuthMailFailureOutcome {
  if (!error || typeof error !== 'object') return 'FAILED';
  const detail = error as { responseCode?: unknown };
  // Nodemailer may report a socket timeout as command CONN even while waiting
  // for DATA acceptance. Without a final SMTP response, assume delivery is
  // ambiguous and never permit a blind retry.
  return Number.isInteger(detail.responseCode) ? 'FAILED' : 'UNKNOWN';
}

/**
 * Dedicated, non-persistent transport for one-time authentication messages.
 * It intentionally has no dependency on NotificationService or tenant mail
 * preferences and never logs the provider error or the message content.
 */
export class AuthMailTransport implements MailPort {
  private readonly transporter: NodemailerTransport | null;
  private readonly mailConfig: ConfiguredAuthMail | null;
  private readonly unavailableReasonCode: string;
  private verified = false;

  constructor(config: AuthMailTransportConfig, createTransport: AuthSmtpFactory = options => nodemailer.createTransport(options)) {
    this.mailConfig = configured(config) ? config : null;
    this.unavailableReasonCode = config.status === 'configured' ? 'SMTP_UNAVAILABLE_OR_UNTRUSTED' : config.reasonCode;
    this.transporter = this.mailConfig
      ? createTransport({
          host: this.mailConfig.host,
          port: this.mailConfig.port,
          secure: this.mailConfig.port === 465,
          requireTLS: this.mailConfig.port === 587,
          auth: { user: this.mailConfig.user, pass: this.mailConfig.pass },
          connectionTimeout: this.mailConfig.connectionTimeoutMs,
          greetingTimeout: this.mailConfig.greetingTimeoutMs,
          socketTimeout: this.mailConfig.socketTimeoutMs,
          tls: {
            rejectUnauthorized: true,
            servername: this.mailConfig.tlsServername,
            ...(this.mailConfig.tlsCa ? { ca: this.mailConfig.tlsCa } : {})
          },
          logger: false,
          debug: false
        })
      : null;
  }

  async verifyTransport(): Promise<AuthMailReadiness> {
    if (!this.transporter) {
      this.verified = false;
      return { ready: false, reasonCode: this.unavailableReasonCode };
    }
    try {
      await this.transporter.verify();
      this.verified = true;
      return { ready: true };
    } catch {
      this.verified = false;
      return { ready: false, reasonCode: 'SMTP_UNAVAILABLE_OR_UNTRUSTED' };
    }
  }

  async sendMail(message: EmailMessage): Promise<{ messageId: string; response: string }> {
    if (!this.transporter || !this.mailConfig || !this.verified) {
      throw new AuthMailTransportError('AUTH_MAIL_NOT_READY');
    }
    if (!isValidMessage(message, this.mailConfig.from)) {
      throw new AuthMailTransportError('AUTH_MAIL_MESSAGE_INVALID');
    }

    try {
      const result = await this.transporter.sendMail({
        from: this.mailConfig.from,
        to: message.to,
        subject: message.subject,
        ...(message.text !== undefined ? { text: message.text } : {}),
        ...(message.html !== undefined ? { html: message.html } : {}),
        disableFileAccess: true,
        disableUrlAccess: true
      });
      return { messageId: result.messageId, response: 'accepted' };
    } catch (error) {
      this.verified = false;
      const outcome = deliveryOutcome(error);
      throw new AuthMailTransportError(
        outcome === 'UNKNOWN' ? 'AUTH_MAIL_DELIVERY_UNKNOWN' : 'AUTH_MAIL_DELIVERY_FAILED',
        outcome
      );
    }
  }

}
