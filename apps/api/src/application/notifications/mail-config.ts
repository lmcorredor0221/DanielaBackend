import { isNotificationSender, NotificationMailError, type SmtpConfig } from './mail-adapter.js';

/** Activation must not email the historical demo backlog. */
export function notificationEmailCutoff(env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (!env.NOTIFICATION_EMAIL_NOT_BEFORE) {
    if (env.NODE_ENV === 'production' && env.NOTIFICATION_MAIL_ENABLED === 'true') {
      throw new NotificationMailError('NOTIFICATION_EMAIL_CUTOFF_REQUIRED');
    }
    return undefined;
  }
  const cutoff = Date.parse(env.NOTIFICATION_EMAIL_NOT_BEFORE);
  if (!Number.isFinite(cutoff)) throw new NotificationMailError('NOTIFICATION_EMAIL_CUTOFF_INVALID');
  return cutoff;
}

/** Notification credentials are separate from the one-time access mail worker. */
export function notificationMailSettings(env: NodeJS.ProcessEnv = process.env): { smtp: SmtpConfig | null; from: string } {
  const from = env.SMTP_FROM?.trim() || 'Daniela AI <notificaciones@daniela.edu.co>';
  const enabled = env.NOTIFICATION_MAIL_ENABLED;
  if (enabled !== undefined && !['true', 'false'].includes(enabled)) throw new NotificationMailError('SMTP_ENABLED_INVALID');
  if (enabled === 'false' || (env.NODE_ENV === 'production' && enabled !== 'true') || !env.SMTP_HOST?.trim()) {
    if (enabled === 'true' && !env.SMTP_HOST?.trim()) throw new NotificationMailError('SMTP_HOST_REQUIRED');
    return { smtp: null, from };
  }
  if (!isNotificationSender(from) || (env.NODE_ENV === 'production' && !env.SMTP_FROM?.trim())) {
    throw new NotificationMailError('SMTP_FROM_INVALID');
  }
  const port = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      (env.NODE_ENV === 'production' && ![465, 587, 2525].includes(port)) ||
      (env.SMTP_SECURE !== undefined && env.SMTP_SECURE !== '' && env.SMTP_SECURE !== String(port === 465))) {
    throw new NotificationMailError('SMTP_PORT_OR_TLS_INVALID');
  }
  return { from, smtp: {
    host: env.SMTP_HOST.trim(), port, secure: port === 465,
    user: env.SMTP_USER, pass: env.SMTP_PASSWORD || env.SMTP_PASS,
    allowInsecureLocal: env.SMTP_ALLOW_INSECURE_LOCAL === 'true'
  } };
}
