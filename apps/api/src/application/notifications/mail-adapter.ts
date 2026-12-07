import net from 'net';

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
}

export class SmtpMailAdapter implements MailPort {
  constructor(private readonly config: SmtpConfig | null) {}

  async sendMail(message: EmailMessage): Promise<{ messageId: string; response: string }> {
    if (!this.config || !this.config.host) {
      const err = new Error('SMTP no configurado');
      (err as any).code = 'NOT_CONFIGURED';
      throw err;
    }

    return new Promise((resolve, reject) => {
      const client = net.createConnection(
        { host: this.config!.host, port: this.config!.port },
        () => {
          // Conexión abierta
        }
      );

      let step = 0;
      let responseLog = '';
      const timeout = setTimeout(() => {
        client.destroy();
        reject(new Error('SMTP Connection Timeout'));
      }, 5000);

      client.setEncoding('utf8');

      client.on('data', (data) => {
        const str = data.toString();
        responseLog += str;
        const code = parseInt(str.slice(0, 3), 10);

        if (code >= 400) {
          clearTimeout(timeout);
          client.end('QUIT\r\n');
          const err = new Error(`SMTP Error: ${str.trim()}`);
          (err as any).smtpCode = code;
          reject(err);
          return;
        }

        if (step === 0 && code === 220) {
          step = 1;
          client.write(`HELO localhost\r\n`);
        } else if (step === 1 && code === 250) {
          step = 2;
          client.write(`MAIL FROM:<${message.from}>\r\n`);
        } else if (step === 2 && code === 250) {
          step = 3;
          client.write(`RCPT TO:<${message.to}>\r\n`);
        } else if (step === 3 && code === 250) {
          step = 4;
          client.write(`DATA\r\n`);
        } else if (step === 4 && code === 354) {
          step = 5;
          const body = message.html || message.text || '';
          const emailData = [
            `From: ${message.from}`,
            `To: ${message.to}`,
            `Subject: ${message.subject}`,
            `MIME-Version: 1.0`,
            `Content-Type: ${message.html ? 'text/html; charset=UTF-8' : 'text/plain; charset=UTF-8'}`,
            '',
            body,
            '.\r\n'
          ].join('\r\n');
          client.write(emailData);
        } else if (step === 5 && code === 250) {
          clearTimeout(timeout);
          client.write(`QUIT\r\n`);
          client.end();
          const messageId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
          resolve({ messageId, response: str.trim() });
        }
      });

      client.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }
}
