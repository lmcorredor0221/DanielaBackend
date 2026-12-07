import test from 'node:test';
import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';
import nodemailer from 'nodemailer';
import { AuthMailTransport, AuthMailTransportError } from '../dist/application/auth/auth-mail-transport.js';
import { isAuthMailTransportConfigured, loadAuthMailTransportConfig } from '../dist/config/auth-access-config.js';
import { authSmtpTlsMaterial } from './fixtures/auth-smtp-tls.js';

// Generate a fresh loopback TLS identity for this test process.
const { key: TEST_KEY, cert: TEST_CERT } = await authSmtpTlsMaterial();

const TEST_PASSWORD = 'fixture-only-password';
const TEST_FROM = 'no-reply@example.test';
const TEST_TO = 'student@example.test';

function config(port, overrides = {}) {
  return loadAuthMailTransportConfig({
    AUTH_MAIL_ENABLED: 'true',
    AUTH_MAIL_HOST: '127.0.0.1',
    AUTH_MAIL_PORT: String(port),
    AUTH_MAIL_USER: 'fixture-user',
    AUTH_MAIL_PASSWORD: TEST_PASSWORD,
    AUTH_MAIL_FROM: TEST_FROM,
    AUTH_MAIL_TLS_SERVERNAME: 'localhost',
    AUTH_MAIL_TLS_CA_PEM: TEST_CERT,
    AUTH_MAIL_CONNECTION_TIMEOUT_MS: '1000',
    AUTH_MAIL_GREETING_TIMEOUT_MS: '1000',
    AUTH_MAIL_SOCKET_TIMEOUT_MS: '1000',
    ...overrides
  });
}

async function startSmtp(options = {}) {
  const received = [];
  const server = new SMTPServer({
    name: 'localhost',
    secure: options.implicitTls === true,
    key: TEST_KEY,
    cert: TEST_CERT,
    authOptional: false,
    disabledCommands: options.disableStartTls ? ['STARTTLS'] : [],
    onAuth(auth, _session, callback) {
      const expectedPassword = options.rejectAuth ? 'never-matches' : TEST_PASSWORD;
      if (auth.username !== 'fixture-user' || auth.password !== expectedPassword) {
        callback(new Error('fixture authentication rejected'));
        return;
      }
      callback(null, { user: 'fixture-user' });
    },
    onRcptTo(_address, _session, callback) {
      if (options.rejectRecipient) callback(new Error('fixture recipient rejected'));
      else callback();
    },
    onData(stream, _session, callback) {
      const chunks = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        if (!options.hangAfterData) callback(null, '250 fixture accepted');
      });
    },
    ...(options.hangOnConnect ? { onConnect(_session, _callback) {} } : {})
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    received,
    close: () => new Promise(resolve => server.close(() => resolve()))
  };
}

function message(overrides = {}) {
  return { from: TEST_FROM, to: TEST_TO, subject: 'Código de acceso', text: 'Código ficticio', ...overrides };
}

function transportForFixture(port, fixturePort, overrides = {}) {
  return new AuthMailTransport(config(port, overrides), options => nodemailer.createTransport({ ...options, port: fixturePort }));
}

test('PA09-T01: configuración SMTP auth queda fail-closed y no anuncia secretos', () => {
  assert.equal(loadAuthMailTransportConfig({}).status, 'disabled');
  assert.equal(loadAuthMailTransportConfig({ AUTH_MAIL_ENABLED: 'true' }).status, 'not_configured');
  assert.equal(loadAuthMailTransportConfig({
    AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: 'smtp.example.test', AUTH_MAIL_PORT: '25',
    AUTH_MAIL_USER: 'user', AUTH_MAIL_PASSWORD: TEST_PASSWORD, AUTH_MAIL_FROM: TEST_FROM
  }).status, 'misconfigured');
  assert.equal(loadAuthMailTransportConfig({
    AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: '127.0.0.1', AUTH_MAIL_PORT: '587',
    AUTH_MAIL_USER: 'user', AUTH_MAIL_PASSWORD: TEST_PASSWORD, AUTH_MAIL_FROM: TEST_FROM
  }).status, 'misconfigured', 'an IP endpoint must pin an explicit TLS server name');
  const ready = loadAuthMailTransportConfig({
    AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: 'smtp.example.test', AUTH_MAIL_PORT: '587',
    AUTH_MAIL_USER: 'user', AUTH_MAIL_PASSWORD: TEST_PASSWORD, AUTH_MAIL_FROM: TEST_FROM
  });
  assert.equal(ready.status, 'configured');
  assert.equal(isAuthMailTransportConfigured({
    AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: 'smtp.example.test', AUTH_MAIL_PORT: '587',
    AUTH_MAIL_USER: 'user', AUTH_MAIL_PASSWORD: TEST_PASSWORD, AUTH_MAIL_FROM: TEST_FROM
  }), true);
  assert.equal(JSON.stringify(isAuthMailTransportConfigured({
    AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: 'smtp.example.test', AUTH_MAIL_PORT: '587',
    AUTH_MAIL_USER: 'user', AUTH_MAIL_PASSWORD: TEST_PASSWORD, AUTH_MAIL_FROM: TEST_FROM
  })).includes(TEST_PASSWORD), false, 'route capability is a boolean and cannot expose SMTP credentials');
});

test('PA09-T01: TLS STARTTLS, hostname, AUTH y mensaje de un destinatario funcionan en fixture loopback', async t => {
  const smtp = await startSmtp();
  t.after(() => smtp.close());
  const transport = transportForFixture(587, smtp.port);
  assert.deepEqual(await transport.verifyTransport(), { ready: true });
  await assert.rejects(transport.sendMail(message({ from: 'spoof@example.test' })), error => error.code === 'AUTH_MAIL_MESSAGE_INVALID');
  await assert.rejects(transport.sendMail({ ...message(), attachments: [{ filename: 'secret.txt', content: 'no' }] }), error => error.code === 'AUTH_MAIL_MESSAGE_INVALID');
  const result = await transport.sendMail(message());
  assert.equal(result.response, 'accepted');
  assert.ok(result.messageId);
  assert.equal(smtp.received.length, 1);
  assert.match(smtp.received[0], /To: student@example\.test/i);
  assert.match(smtp.received[0], /C=C3=B3digo ficticio/, 'fixture captured the UTF-8 body using quoted-printable transfer encoding');

  const implicitTlsSmtp = await startSmtp({ implicitTls: true });
  t.after(() => implicitTlsSmtp.close());
  const implicitTlsTransport = transportForFixture(465, implicitTlsSmtp.port);
  assert.deepEqual(await implicitTlsTransport.verifyTransport(), { ready: true });
  await implicitTlsTransport.sendMail(message());
  assert.equal(implicitTlsSmtp.received.length, 1, 'port 465 uses implicit TLS');
});

test('PA09-T01: AUTH incorrecta, STARTTLS ausente, certificado/hostname ajeno y timeout quedan cerrados', async t => {
  const badAuth = await startSmtp({ rejectAuth: true });
  t.after(() => badAuth.close());
  const authTransport = transportForFixture(587, badAuth.port);
  assert.deepEqual(await authTransport.verifyTransport(), { ready: false, reasonCode: 'SMTP_UNAVAILABLE_OR_UNTRUSTED' });
  await assert.rejects(authTransport.sendMail(message()), error => error instanceof AuthMailTransportError && error.code === 'AUTH_MAIL_NOT_READY');

  const noTls = await startSmtp({ disableStartTls: true });
  t.after(() => noTls.close());
  const noTlsTransport = transportForFixture(587, noTls.port);
  assert.equal((await noTlsTransport.verifyTransport()).ready, false, 'STARTTLS is required; no plaintext fallback');

  const wrongHostSmtp = await startSmtp();
  t.after(() => wrongHostSmtp.close());
  const wrongHostTransport = transportForFixture(587, wrongHostSmtp.port, { AUTH_MAIL_TLS_SERVERNAME: 'wrong.invalid' });
  assert.equal((await wrongHostTransport.verifyTransport()).ready, false, 'hostname mismatch is rejected');

  const untrustedCaTransport = transportForFixture(587, wrongHostSmtp.port, { AUTH_MAIL_TLS_CA_PEM: undefined });
  assert.equal((await untrustedCaTransport.verifyTransport()).ready, false, 'untrusted certificate is rejected');

  const hanging = await startSmtp({ hangOnConnect: true });
  t.after(() => hanging.close());
  const timeoutTransport = transportForFixture(587, hanging.port);
  assert.deepEqual(await timeoutTransport.verifyTransport(), { ready: false, reasonCode: 'SMTP_UNAVAILABLE_OR_UNTRUSTED' });
});

test('PA09-T01: rechazos son FAILED; corte sin respuesta final DATA es UNKNOWN y no revela detalles', async t => {
  const rejected = await startSmtp({ rejectRecipient: true });
  t.after(() => rejected.close());
  const rejectedTransport = transportForFixture(587, rejected.port);
  assert.equal((await rejectedTransport.verifyTransport()).ready, true);
  await assert.rejects(rejectedTransport.sendMail(message()), error => {
    assert.ok(error instanceof AuthMailTransportError);
    assert.equal(error.outcome, 'FAILED');
    assert.doesNotMatch(error.message, /fixture|password|student@example/i);
    return true;
  });

  const unknown = await startSmtp({ hangAfterData: true });
  t.after(() => unknown.close());
  const unknownTransport = transportForFixture(587, unknown.port);
  assert.equal((await unknownTransport.verifyTransport()).ready, true);
  await assert.rejects(unknownTransport.sendMail(message()), error => {
    assert.ok(error instanceof AuthMailTransportError);
    assert.equal(error.code, 'AUTH_MAIL_DELIVERY_UNKNOWN');
    assert.equal(error.outcome, 'UNKNOWN');
    assert.doesNotMatch(error.message, /fixture|password|student@example/i);
    return true;
  });
  assert.equal(unknown.received.length, 1, 'fixture consumed DATA but never returned final acceptance');
});

test('PA09-T01: transporte sin configuración no envía correo', async () => {
  const unconfigured = new AuthMailTransport(loadAuthMailTransportConfig({}));
  await assert.rejects(unconfigured.sendMail(message()), error => error.code === 'AUTH_MAIL_NOT_READY');
  assert.equal(new AuthMailTransportError('AUTH_MAIL_MESSAGE_INVALID').outcome, 'FAILED');
});
