// Does not read .env or print credentials. Default verifies TLS/AUTH only.
// --send --to <owned-address> explicitly sends one non-academic test message.
import { parseArgs } from 'node:util';
import { SmtpMailAdapter, notificationMailSettings } from '../apps/api/dist/application/notifications/index.js';

try {
  const { values } = parseArgs({ options: { send: { type: 'boolean', default: false }, to: { type: 'string' } } });
  if (values.send && (!values.to || !/^[^\s<>@,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(values.to))) throw new Error('CONTROLLED_RECIPIENT_REQUIRED');
  const { smtp, from } = notificationMailSettings();
  const mail = new SmtpMailAdapter(smtp);
  await mail.verifyTransport();
  if (!values.send) {
    console.log(JSON.stringify({ status: 'TLS_AUTH_VERIFIED', emailsSent: 0 }));
  } else {
    const timestamp = new Date().toISOString();
    const sent = await mail.sendMail({ from, to: values.to,
      subject: `Daniela: prueba técnica de notificaciones ${timestamp}`,
      text: `Esta es una prueba técnica autorizada del envío de notificaciones de Daniela mediante Brevo.\n\nNo contiene datos académicos.\nAcceso a Daniela: https://daniela.ruwastudio.co\nReferencia: ${timestamp}`
    });
    console.log(JSON.stringify({ status: 'ACCEPTED_BY_SMTP', messageId: sent.messageId, timestamp,
      recipient: values.to, emailsSent: 1, deliveryVerification: 'PENDING_PROVIDER_LOG_OR_INBOX' }));
  }
} catch (error) {
  const known = /^(SMTP_[A-Z0-9_]+|NOT_CONFIGURED|CONTROLLED_RECIPIENT_REQUIRED)$/;
  console.error(JSON.stringify({ status: 'FAILED', code: known.test(error?.message || '') ? error.message : 'MAIL_SMOKE_FAILED' }));
  process.exitCode = 1;
}
