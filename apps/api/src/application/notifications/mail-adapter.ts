import nodemailer from 'nodemailer';

export interface EmailMessage {
  from: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
}

export interface MailPort {
  sendMail(message: EmailMessage): Promise<{ messageId: string; response: string }>;
}

export interface SmtpConfig {
  host: string;
  port: number;
  user?: string;
  pass?: string;
  secure?: boolean;
  /** Only an explicit loopback fixture may use plaintext. */
  allowInsecureLocal?: boolean;
  tlsCa?: string;
  tlsServername?: string;
  timeoutMs?: number;
}

export class NotificationMailError extends Error {
  constructor(readonly code: string, readonly smtpCode?: number) {
    super(code);
    this.name = 'NotificationMailError';
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
const MAILBOX = /^[^\s<>@,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const MESSAGE_KEYS = new Set(['from', 'to', 'subject', 'text', 'html']);

export function isNotificationSender(value: string): boolean {
  if (/[\r\n]/.test(value)) return false;
  const named = value.match(/^[^<>]+<([^<>]+)>$/);
  return MAILBOX.test(named ? named[1] : value);
}

/** Authenticated SMTP with mandatory TLS and bounded, redacted failures. */
export class SmtpMailAdapter implements MailPort {
  private readonly transporter: ReturnType<typeof nodemailer.createTransport> | null;

  constructor(config: SmtpConfig | null) {
    this.transporter = null;
    if (!config?.host) return;
    const local = LOOPBACK.has(config.host);
    const insecureFixture = config.allowInsecureLocal === true && local && process.env.NODE_ENV !== 'production';
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
        (!insecureFixture && (!config.user || !config.pass)) ||
        (config.allowInsecureLocal && !insecureFixture)) {
      throw new NotificationMailError('SMTP_CONFIG_INVALID');
    }
    const secure = config.secure ?? config.port === 465;
    const timeout = config.timeoutMs ?? 10_000;
    this.transporter = nodemailer.createTransport({
      host: config.host, port: config.port, secure,
      requireTLS: !insecureFixture && !secure,
      ...(config.user && config.pass ? { auth: { user: config.user, pass: config.pass } } : {}),
      tls: { rejectUnauthorized: true, servername: config.tlsServername || config.host,
        ...(config.tlsCa ? { ca: config.tlsCa } : {}) },
      connectionTimeout: timeout, greetingTimeout: timeout, socketTimeout: timeout,
      logger: false, debug: false,
      disableFileAccess: true, disableUrlAccess: true
    });
  }

  async verifyTransport(): Promise<void> {
    if (!this.transporter) throw new NotificationMailError('NOT_CONFIGURED');
    try { await this.transporter.verify(); }
    catch { throw new NotificationMailError('SMTP_UNAVAILABLE_OR_UNTRUSTED'); }
  }

  async sendMail(message: EmailMessage): Promise<{ messageId: string; response: string }> {
    if (!this.transporter) throw new NotificationMailError('NOT_CONFIGURED');
    if (!Object.keys(message).every(key => MESSAGE_KEYS.has(key)) ||
        !isNotificationSender(message.from) || !MAILBOX.test(message.to) ||
        !message.subject || message.subject.length > 998 || /[\r\n]/.test(message.subject) ||
        (typeof message.text !== 'string' && typeof message.html !== 'string') ||
        (message.text !== undefined && typeof message.text !== 'string') ||
        (message.html !== undefined && typeof message.html !== 'string')) {
      throw new NotificationMailError('SMTP_MESSAGE_INVALID', 550);
    }
    try {
      const result = await this.transporter.sendMail({
        from: message.from, to: message.to, subject: message.subject,
        ...(message.text !== undefined ? { text: message.text } : {}),
        ...(message.html !== undefined ? { html: message.html } : {}),
        disableFileAccess: true, disableUrlAccess: true
      });
      return { messageId: result.messageId, response: 'accepted' };
    } catch (error: unknown) {
      const smtpCode = (error as { responseCode?: number })?.responseCode;
      // Preserve explicit refusal for the durable retry policy. A lost final
      // acknowledgement remains UNKNOWN, never a blind duplicate delivery.
      throw new NotificationMailError(Number.isInteger(smtpCode) ? `SMTP_REJECTED_${smtpCode}` : 'SMTP_OUTCOME_UNKNOWN',
        Number.isInteger(smtpCode) ? smtpCode : undefined);
    }
  }
}
