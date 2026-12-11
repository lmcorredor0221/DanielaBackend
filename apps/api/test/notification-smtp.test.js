import test from 'node:test';
import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';
import { authSmtpTlsMaterial } from './fixtures/auth-smtp-tls.js';
import { SmtpMailAdapter } from '../dist/application/notifications/mail-adapter.js';
import { notificationMailSettings, notificationEmailCutoff } from '../dist/application/notifications/mail-config.js';
import { createNotifyJobHandler } from '../dist/jobs/handlers.js';
import { INSTITUTIONAL_OUTBOX_EVENT_TYPES, INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES } from '../dist/jobs/institutional-outbox-dispatcher.js';

const material = await authSmtpTlsMaterial();
const fixtureSecret = 'local-smtp-test-password';
const message = { from: 'Daniela <contacto@example.test>', to: 'recipient@example.test', subject: 'Aviso de Daniela', text: 'Notificación de prueba' };

async function smtpFixture(t, options = {}) {
  const received = [];
  const server = new SMTPServer({
    name: 'localhost', ...material, secure: options.secure === true,
    disabledCommands: options.noStartTls ? ['STARTTLS'] : [],
    authOptional: false,
    onAuth(auth, session, callback) {
      if (auth.username !== 'fixture' || auth.password !== fixtureSecret || !session.secure) return callback(new Error('private provider detail'));
      callback(null, { user: 'fixture' });
    },
    onRcptTo(_address, _session, callback) {
      callback(options.rejection ? Object.assign(new Error('private provider detail'), { responseCode: options.rejection }) : undefined);
    },
    onData(stream, _session, callback) {
      const chunks = [];
      stream.on('data', value => chunks.push(value));
      stream.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        if (!options.loseAck) callback(null, 'queued');
      });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { received, config: {
    host: '127.0.0.1', port: server.server.address().port, user: 'fixture', pass: fixtureSecret,
    secure: options.secure === true, tlsServername: 'localhost', tlsCa: material.cert, timeoutMs: 1000
  } };
}

test('notification SMTP authenticates with STARTTLS and implicit TLS; preserves a single recipient and MIME', async t => {
  for (const secure of [false, true]) {
    const fixture = await smtpFixture(t, { secure });
    const mail = new SmtpMailAdapter(fixture.config);
    await mail.verifyTransport();
    const result = await mail.sendMail(message);
    assert.equal(result.response, 'accepted');
    assert.ok(result.messageId);
    assert.equal(fixture.received.length, 1);
    assert.match(fixture.received[0], /From: Daniela <contacto@example.test>/);
    assert.match(fixture.received[0], /To: recipient@example.test/);
    assert.match(fixture.received[0], /Notificaci=C3=B3n/);
  }
});

test('notification SMTP rejects missing STARTTLS, wrong password, untrusted certificate and hostname', async t => {
  const insecure = await smtpFixture(t, { noStartTls: true });
  await assert.rejects(new SmtpMailAdapter(insecure.config).verifyTransport(), /SMTP_UNAVAILABLE_OR_UNTRUSTED/);
  const fixture = await smtpFixture(t);
  for (const override of [{ pass: 'wrong' }, { tlsCa: undefined }, { tlsServername: 'wrong.invalid' }]) {
    await assert.rejects(new SmtpMailAdapter({ ...fixture.config, ...override }).verifyTransport(), /SMTP_UNAVAILABLE_OR_UNTRUSTED/);
  }
  assert.equal(fixture.received.length, 0);
});

test('SMTP preserves temporary and permanent refusal codes, redacts errors, and marks lost acknowledgement unknown', async t => {
  for (const rejection of [450, 550]) {
    const fixture = await smtpFixture(t, { rejection });
    await assert.rejects(new SmtpMailAdapter(fixture.config).sendMail(message), error => {
      assert.equal(error.smtpCode, rejection);
      assert.equal(error.message, `SMTP_REJECTED_${rejection}`);
      assert.doesNotMatch(error.message, /private|password|recipient@/);
      return true;
    });
  }
  const ambiguous = await smtpFixture(t, { loseAck: true });
  await assert.rejects(new SmtpMailAdapter(ambiguous.config).sendMail(message), error => error.code === 'SMTP_OUTCOME_UNKNOWN' && error.smtpCode === undefined);
  assert.equal(ambiguous.received.length, 1, 'accepted DATA cannot be retried blindly after a lost acknowledgement');
});

test('SMTP blocks header injection, multiple recipients and unexpected attachment/URL fields before delivery', async t => {
  const fixture = await smtpFixture(t);
  const mail = new SmtpMailAdapter(fixture.config);
  for (const override of [{ subject: 'Aviso\r\nBcc: other@example.test' }, { to: 'a@example.test,b@example.test' },
    { from: 'contacto@example.test\r\nBcc: other@example.test' }, { attachments: [{ path: '/secret' }] }]) {
    await assert.rejects(mail.sendMail({ ...message, ...override }), error => error.code === 'SMTP_MESSAGE_INVALID');
  }
  assert.equal(fixture.received.length, 0);
});

test('notification mail requires explicit production enablement, sender, credentials, TLS and activation cutoff', () => {
  const env = { NODE_ENV: 'production', SMTP_HOST: 'smtp-relay.brevo.com', SMTP_PORT: '587',
    SMTP_USER: 'fixture', SMTP_PASSWORD: fixtureSecret, SMTP_FROM: message.from };
  assert.equal(notificationMailSettings(env).smtp, null);
  const settings = notificationMailSettings({ ...env, NOTIFICATION_MAIL_ENABLED: 'true' });
  assert.equal(settings.from, message.from);
  assert.equal(settings.smtp.pass, fixtureSecret);
  assert.equal(settings.smtp.secure, false, 'port 587 uses required STARTTLS');
  assert.throws(() => notificationMailSettings({ ...env, NOTIFICATION_MAIL_ENABLED: 'true', SMTP_FROM: '' }), /SMTP_FROM_INVALID/);
  assert.throws(() => notificationMailSettings({ ...env, NOTIFICATION_MAIL_ENABLED: 'true', SMTP_PORT: '25' }), /SMTP_PORT_OR_TLS_INVALID/);
  assert.throws(() => new SmtpMailAdapter({ host: 'smtp-relay.brevo.com', port: 587 }), /SMTP_CONFIG_INVALID/);
  assert.throws(() => new SmtpMailAdapter({ ...settings.smtp, allowInsecureLocal: true }), /SMTP_CONFIG_INVALID/);
  assert.throws(() => notificationEmailCutoff({ ...env, NOTIFICATION_MAIL_ENABLED: 'true' }), /NOTIFICATION_EMAIL_CUTOFF_REQUIRED/);
  assert.equal(notificationEmailCutoff({ NOTIFICATION_EMAIL_NOT_BEFORE: '2026-12-11T00:00:00Z' }), Date.parse('2026-12-11T00:00:00Z'));
  assert.ok(INSTITUTIONAL_OUTBOX_EVENT_TYPES.includes('notify'));
  assert.ok(!INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES.includes('notify'));
});

test('historical or undated outbox events retain in-app notifications; only new events may email', async () => {
  const calls = [];
  const handler = createNotifyJobHandler({ async enqueueNotification(input) {
    calls.push(input);
    return { notificationId: 'notification', deliveries: [] };
  } }, { emailNotBefore: 1000 });
  for (const eventCreatedAt of [undefined, 999, 1000, 1001]) {
    await handler({ tenantId: 'tenant', eventId: `event-${eventCreatedAt}`, userId: 'student', eventCreatedAt });
  }
  assert.deepEqual(calls.map(call => call.channels), [['in_app'], ['in_app'], undefined, undefined]);
  assert.ok(calls.every(call => call.tenantId === 'tenant' && call.userId === 'student'));
});
