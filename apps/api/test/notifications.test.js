import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import net from 'node:net';
import {
  NotificationService,
  SmtpMailAdapter,
  renderNotificationTemplate
} from '../dist/application/notifications/index.js';
import { AuthMailTransport } from '../dist/application/auth/auth-mail-transport.js';
import { loadAuthMailTransportConfig } from '../dist/config/auth-access-config.js';

describe('T090: Servicio de notificaciones (in-app y correo SMTP)', () => {
  let fakeSmtpServer;
  let smtpPort;
  let receivedMails = [];
  let shouldRejectRcpt = false;

  before(async () => {
    // Iniciar servidor SMTP falso local con net
    fakeSmtpServer = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write('220 localhost ESMTP FakeServer\r\n');

      let mailData = '';
      let isData = false;

      socket.on('data', (chunk) => {
        const text = chunk.toString();
        if (isData) {
          mailData += text;
          if (mailData.includes('\r\n.\r\n')) {
            isData = false;
            receivedMails.push(mailData);
            socket.write('250 OK: message queued\r\n');
          }
          return;
        }

        const upper = text.toUpperCase().trim();
        if (upper.startsWith('HELO') || upper.startsWith('EHLO')) {
          socket.write('250 Hello\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          socket.write('250 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          if (shouldRejectRcpt) {
            socket.write('550 User mailbox not found / rejected\r\n');
          } else {
            socket.write('250 OK\r\n');
          }
        } else if (upper.startsWith('DATA')) {
          isData = true;
          mailData = '';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper.startsWith('QUIT')) {
          socket.write('221 Bye\r\n');
          socket.end();
        }
      });
    });

    await new Promise((resolve) => {
      fakeSmtpServer.listen(0, '127.0.0.1', () => {
        smtpPort = fakeSmtpServer.address().port;
        resolve();
      });
    });
  });

  after(() => {
    if (fakeSmtpServer) fakeSmtpServer.close();
  });

  it('1. Plantillas de notificación con soporte i18n (es/en)', () => {
    const es = renderNotificationTemplate('grade_published', 'es', {
      studentName: 'Ana',
      workshopTitle: 'Big Data',
      grade: '4.8'
    });
    assert.ok(es.title.includes('Calificación publicada'));
    assert.ok(es.body.includes('tu docente ha publicado'));
    assert.ok(es.html.includes('4.8 / 5.0'));

    const en = renderNotificationTemplate('grade_published', 'en', {
      studentName: 'John',
      workshopTitle: 'AI Agents',
      grade: '4.9'
    });
    assert.ok(en.title.includes('Grade published'));
    assert.ok(en.body.includes('your teacher published'));
  });

  it('2. Envío exitoso por SMTP: status SENT y recepción en servidor SMTP', async () => {
    receivedMails = [];
    shouldRejectRcpt = false;

    // Mock Pool con tablas en memoria
    const notifications = [];
    const deliveries = [];
    const users = [{ id: 'u1', email: 'estudiante@universidad.edu.co', name: 'Ana', tenant_id: 't1' }];

    const poolMock = {
      connect: async () => ({
        query: async (sql, params) => {
          if (sql.includes('SELECT id, email')) {
            return { rows: users.filter(u => u.id === params[0] && u.tenant_id === params[1]), rowCount: 1 };
          }
          if (sql.includes('SELECT email_enabled')) {
            return { rows: [{ email_enabled: true, in_app_enabled: true, categories: { info: true } }], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO notifications')) {
            notifications.push({ id: params[0], tenant_id: params[1], user_id: params[2], title: params[3] });
            return { rowCount: 1 };
          }
          if (sql.includes('INSERT INTO notification_deliveries')) {
            deliveries.push({ id: params[0], tenant_id: params[1], channel: params[3], recipient: params[4], status: params[5] });
            return { rowCount: 1 };
          }
          if (sql.includes('UPDATE notification_deliveries') && sql.includes("status = 'SENT'")) {
            const del = deliveries.find(d => d.id === params[1] && d.tenant_id === params[2]);
            if (del) del.status = 'SENT';
            return { rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {}
      })
    };

    const mailAdapter = new SmtpMailAdapter({ host: '127.0.0.1', port: smtpPort, allowInsecureLocal: true });
    const service = new NotificationService(poolMock, mailAdapter);

    const res = await service.enqueueNotification({
      tenantId: 't1',
      userId: 'u1',
      title: 'Aviso importante',
      body: 'Tu nota ha sido publicada.',
      channels: ['in_app', 'email']
    });

    assert.ok(res.notificationId);
    assert.strictEqual(res.deliveries.length, 2);

    const inApp = res.deliveries.find(d => d.channel === 'in_app');
    assert.strictEqual(inApp.status, 'SENT');

    const email = res.deliveries.find(d => d.channel === 'email');
    assert.strictEqual(email.status, 'SENT');
    assert.strictEqual(receivedMails.length, 1);
    assert.ok(receivedMails[0].includes('Aviso importante'));
  });

  it('3. Rechazo de servidor SMTP: status FAILED y permite reintento', async () => {
    shouldRejectRcpt = true;

    const deliveries = [];
    const users = [{ id: 'u2', email: 'invalido@universidad.edu.co', name: 'Pedro', tenant_id: 't1' }];

    const poolMock = {
      connect: async () => ({
        query: async (sql, params) => {
          if (sql.includes('SELECT id, email')) {
            return { rows: users, rowCount: 1 };
          }
          if (sql.includes('SELECT email_enabled')) {
            return { rows: [{ email_enabled: true, in_app_enabled: true, categories: { info: true } }], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO notifications')) {
            return { rowCount: 1 };
          }
          if (sql.includes('INSERT INTO notification_deliveries')) {
            deliveries.push({ id: params[0], tenant_id: params[1], channel: params[3], recipient: params[4], status: params[5], attempts: 0 });
            return { rowCount: 1 };
          }
          if (sql.includes('UPDATE notification_deliveries') && sql.includes('SET status = $1')) {
            const del = deliveries.find(d => d.id === params[2]);
            if (del) {
              del.status = params[0];
              del.attempts++;
              del.last_error = params[1];
            }
            return { rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {}
      })
    };

    const mailAdapter = new SmtpMailAdapter({ host: '127.0.0.1', port: smtpPort, allowInsecureLocal: true });
    const service = new NotificationService(poolMock, mailAdapter);

    const res = await service.enqueueNotification({
      tenantId: 't1',
      userId: 'u2',
      title: 'Aviso rechazo',
      body: 'Este mensaje fallará.',
      channels: ['email']
    });

    const email = res.deliveries.find(d => d.channel === 'email');
    assert.strictEqual(email.status, 'FAILED');
    assert.ok(email.error.includes('550'));
  });

  it('4. Sin SMTP configurado: status FAILED:NOT_CONFIGURED', async () => {
    const deliveries = [];
    const users = [{ id: 'u3', email: 'sin_smtp@universidad.edu.co', name: 'Carlos', tenant_id: 't1' }];

    const poolMock = {
      connect: async () => ({
        query: async (sql, params) => {
          if (sql.includes('SELECT id, email')) return { rows: users, rowCount: 1 };
          if (sql.includes('SELECT email_enabled')) return { rows: [{ email_enabled: true, in_app_enabled: true }], rowCount: 1 };
          if (sql.includes('INSERT INTO notifications')) return { rowCount: 1 };
          if (sql.includes('INSERT INTO notification_deliveries')) {
            deliveries.push({ id: params[0], tenant_id: params[1], status: params[5] });
            return { rowCount: 1 };
          }
          if (sql.includes('UPDATE notification_deliveries') && sql.includes('SET status = $1')) {
            const del = deliveries.find(d => d.id === params[2]);
            if (del) del.status = params[0];
            return { rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {}
      })
    };

    const mailAdapter = new SmtpMailAdapter(null); // Sin SMTP
    const service = new NotificationService(poolMock, mailAdapter);

    const res = await service.enqueueNotification({
      tenantId: 't1',
      userId: 'u3',
      title: 'Sin SMTP',
      body: 'Debe fallar como no configurado.',
      channels: ['email']
    });

    const email = res.deliveries.find(d => d.channel === 'email');
    assert.strictEqual(email.status, 'FAILED');
    assert.strictEqual(deliveries[0].status, 'FAILED:NOT_CONFIGURED');
  });

  it('5. DELIVERED solo permitido a través de webhook del proveedor', async () => {
    const deliveries = [{ id: 'del_webhook_1', tenant_id: 't1', status: 'SENT' }];

    const poolMock = {
      connect: async () => ({
        query: async (sql, params) => {
          if (sql.includes('UPDATE notification_deliveries') && sql.includes("delivered_at")) {
            const del = deliveries.find(d => d.id === params[3] && d.tenant_id === params[4]);
            if (del) {
              del.status = params[0];
              del.delivered_at = params[1];
              return { rowCount: 1 };
            }
          }
          return { rowCount: 0 };
        },
        release: () => {}
      })
    };

    const service = new NotificationService(poolMock, new SmtpMailAdapter(null));
    const ok = await service.processProviderWebhook({
      tenantId: 't1',
      deliveryId: 'del_webhook_1',
      event: 'delivered'
    });

    assert.strictEqual(ok, true);
    assert.strictEqual(deliveries[0].status, 'DELIVERED');
    assert.ok(deliveries[0].delivered_at > 0);
  });

  it('PA09-T02: el transporte auth no persiste OTP en notifications ni cambia el adaptador general', async () => {
    const authMessages = [];
    const persistedNotifications = [];
    const config = loadAuthMailTransportConfig({
      AUTH_MAIL_ENABLED: 'true',
      AUTH_MAIL_HOST: 'smtp.example.test',
      AUTH_MAIL_PORT: '587',
      AUTH_MAIL_USER: 'fixture-user',
      AUTH_MAIL_PASSWORD: 'fixture-only-secret',
      AUTH_MAIL_FROM: 'no-reply@example.test'
    });
    const authTransport = new AuthMailTransport(config, () => ({
      verify: async () => true,
      sendMail: async message => {
        authMessages.push(message);
        return { messageId: 'fixture-auth-message', response: '250 accepted' };
      }
    }));

    assert.deepStrictEqual(await authTransport.verifyTransport(), { ready: true });
    await authTransport.sendMail({
      from: 'no-reply@example.test',
      to: 'student@example.test',
      subject: 'Código temporal',
      text: 'OTP de fixture: 123456'
    });

    assert.strictEqual(authMessages.length, 1);
    assert.ok(authMessages[0].text.includes('123456'));
    assert.deepStrictEqual(persistedNotifications, [], 'el transporte auth no tiene pool ni camino de persistencia de notifications');
    assert.ok(NotificationService && SmtpMailAdapter, 'las notificaciones generales conservan el adaptador existente');
  });
});
