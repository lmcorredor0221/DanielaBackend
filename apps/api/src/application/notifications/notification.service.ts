import pg from 'pg';
import crypto from 'node:crypto';
import { withTenant } from '../../db/tenant-context.js';
import { MailPort } from './mail-adapter.js';
import { renderNotificationTemplate, TemplateContext } from './template-engine.js';

export interface EnqueueNotificationParams {
  tenantId: string;
  userId: string;
  category?: 'retro' | 'recordatorio' | 'intervencion' | 'horario' | 'info';
  templateKey?: string;
  lang?: string;
  context?: TemplateContext;
  title?: string;
  body?: string;
  link?: string;
  channels?: Array<'in_app' | 'email'>;
  /** Stable originating outbox event; retries reuse the persisted notification. */
  idempotencyKey?: string;
}

export interface DeliveryResult {
  notificationId: string;
  deliveries: Array<{
    id: string;
    channel: 'in_app' | 'email';
    status: 'QUEUED' | 'SENDING' | 'UNKNOWN' | 'SENT' | 'DELIVERED' | 'BOUNCED' | 'FAILED';
    error?: string;
    retryable?: boolean;
    attempts?: number;
  }>;
}

export class NotificationService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly mailPort: MailPort,
    private readonly defaultFrom: string = 'Daniela AI <notificaciones@daniela.edu.co>'
  ) {}

  private async configuredMessage(params: EnqueueNotificationParams) {
    const regional = params.templateKey ? await withTenant(this.pool, params.tenantId, async client =>
      (await client.query('SELECT regional FROM tenants WHERE id=$1', [params.tenantId])).rows[0]?.regional || {}) : {};
    const lang = params.lang || regional.notifLang || 'es';
    const context = params.context || {};
    const template = Array.isArray(regional.notificationTemplates)
      ? regional.notificationTemplates.find((item: any) => item.templateKey === params.templateKey) : undefined;
    const custom = template?.tpl?.[lang] || template?.tpl?.es;
    let rendered = params.templateKey ? renderNotificationTemplate(params.templateKey, lang, context) : {
      title: params.title || 'Notificación del sistema', body: params.body || '', html: ''
    };
    if (custom && typeof custom.subject === 'string' && typeof custom.body === 'string') {
      const values = { ...context, nombre: context.studentName || context.name || '', name: context.studentName || context.name || '',
        materia: context.subjectName || '', subject: context.subjectName || '' };
      const substitute = (text: string) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(values,key) ? String((values as any)[key] ?? '') : match);
      const title = substitute(custom.subject), body = substitute(custom.body);
      const escaped = body.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
      rendered = {title,body,html:`<p>${escaped.replace(/\n/g,'<br>')}</p>`};
    }
    const channels = (params.channels || ['in_app','email']).filter(channel =>
      channel === 'in_app' ? template?.inApp !== false : template?.email !== false) as Array<'in_app'|'email'>;
    return { rendered, channels, lang };
  }

  /**
   * Crea la notificación en BD y programa sus entregas (deliveries)
   * respetando las preferencias del usuario.
   */
  async enqueueNotification(params: EnqueueNotificationParams): Promise<DeliveryResult> {
    if (params.idempotencyKey) return this.enqueueDurableNotification(params);
    const {
      tenantId,
      userId,
      category = 'info',
      templateKey,
      context = {},
      link
    } = params;

    const { rendered, channels, lang } = await this.configuredMessage(params);

    const notificationId = `notif_${crypto.randomUUID()}`;
    const now = Date.now();

    return withTenant(this.pool, tenantId, async (client) => {
      // 1. Consultar usuario y sus preferencias
      const userRes = await client.query(
        `SELECT id, email, name, role FROM users WHERE id = $1 AND tenant_id = $2;`,
        [userId, tenantId]
      );
      if (userRes.rowCount === 0) {
        throw new Error(`Usuario con id ${userId} no encontrado en el tenant.`);
      }
      const user = userRes.rows[0];

      const prefRes = await client.query(
        `SELECT email_enabled, in_app_enabled, categories
         FROM notification_preferences
         WHERE user_id = $1 AND tenant_id = $2;`,
        [userId, tenantId]
      );

      const pref = prefRes.rows[0] || {
        email_enabled: true,
        in_app_enabled: true,
        categories: { retro: true, recordatorio: true, intervencion: true, horario: true, info: true }
      };

      const categoriesPref = typeof pref.categories === 'string'
        ? JSON.parse(pref.categories)
        : pref.categories || {};

      // Si la categoría está explícitamente desactivada por el usuario
      if (categoriesPref[category] === false) {
        return { notificationId, deliveries: [] };
      }

      // 2. Guardar notificación
      await client.query(
        `INSERT INTO notifications (
           id, tenant_id, user_id, title, body, read, type, link, metadata, created_at
         ) VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7, $8, $9);`,
        [
          notificationId,
          tenantId,
          userId,
          rendered.title,
          rendered.body,
          category,
          link || null,
          JSON.stringify({ lang, templateKey, context, inAppEnabled: channels.includes('in_app') && pref.in_app_enabled !== false }),
          now
        ]
      );

      const deliveries: DeliveryResult['deliveries'] = [];

      // 3. Crear deliveries
      // 3.1 In-App
      if (channels.includes('in_app') && pref.in_app_enabled !== false) {
        const inAppId = `del_${crypto.randomUUID()}`;
        await client.query(
          `INSERT INTO notification_deliveries (
             id, tenant_id, notification_id, channel, recipient, status, attempts, created_at, sent_at
           ) VALUES ($1, $2, $3, 'in_app', $4, 'SENT', 1, $5, $5);`,
          [inAppId, tenantId, notificationId, userId, now]
        );
        deliveries.push({ id: inAppId, channel: 'in_app', status: 'SENT' });
      }

      // 3.2 Email por SMTP
      if (channels.includes('email') && pref.email_enabled !== false && user.email) {
        const emailDeliveryId = `del_${crypto.randomUUID()}`;
        await client.query(
          `INSERT INTO notification_deliveries (
             id, tenant_id, notification_id, channel, recipient, status, attempts, created_at
           ) VALUES ($1, $2, $3, 'email', $4, 'QUEUED', 0, $5);`,
          [emailDeliveryId, tenantId, notificationId, user.email, now]
        );

        // Procesar envío de correo
        try {
          await this.mailPort.sendMail({
            from: this.defaultFrom,
            to: user.email,
            subject: rendered.title,
            text: rendered.body,
            html: rendered.html
          });

          await client.query(
            `UPDATE notification_deliveries
             SET status = 'SENT', attempts = attempts + 1, sent_at = $1
             WHERE id = $2 AND tenant_id = $3;`,
            [Date.now(), emailDeliveryId, tenantId]
          );

          deliveries.push({ id: emailDeliveryId, channel: 'email', status: 'SENT' });
        } catch (mailErr: any) {
          const isNotConfigured = mailErr.code === 'NOT_CONFIGURED';
          const status = isNotConfigured ? 'FAILED:NOT_CONFIGURED' : 'FAILED';
          const errMsg = mailErr.message || String(mailErr);

          await client.query(
            `UPDATE notification_deliveries
             SET status = $1, attempts = attempts + 1, last_error = $2
             WHERE id = $3 AND tenant_id = $4;`,
            [status, errMsg, emailDeliveryId, tenantId]
          );

          deliveries.push({ id: emailDeliveryId, channel: 'email', status: 'FAILED', error: errMsg });
        }
      }

      return { notificationId, deliveries };
    });
  }

  /** Outbox path: commit local effects before mail, with a durable send claim.
   * A crash after claiming a mail leaves SENDING (outcome unknown), never an
   * automatic resend. This deliberately does not promise SMTP exactly-once.
   */
  private async enqueueDurableNotification(params: EnqueueNotificationParams): Promise<DeliveryResult> {
    const { tenantId, userId, category = 'info', context = {} } = params;
    const notificationId = `notif_${crypto.createHash('sha256').update(JSON.stringify([tenantId, params.idempotencyKey])).digest('hex').slice(0, 48)}`;
    const { rendered, channels, lang } = await this.configuredMessage(params);
    const now = Date.now();
    const rows = await withTenant(this.pool, tenantId, async client => {
      // The unique insert serializes concurrent replays before any delivery is created.
      const user = (await client.query('SELECT id, email FROM users WHERE id = $1 AND tenant_id = $2;', [userId, tenantId])).rows[0];
      if (!user) throw new Error('NOTIFICATION_RECIPIENT_NOT_FOUND');
      const pref = (await client.query(`SELECT email_enabled, in_app_enabled, categories FROM notification_preferences
        WHERE user_id = $1 AND tenant_id = $2;`, [userId, tenantId])).rows[0] || {};
      const categories = typeof pref.categories === 'string' ? JSON.parse(pref.categories) : pref.categories || {};
      if (categories[category] === false) return [];
      const inserted = await client.query(`INSERT INTO notifications
        (id, tenant_id, user_id, title, body, read, type, link, metadata, created_at)
        VALUES ($1,$2,$3,$4,$5,FALSE,$6,$7,$8,$9)
        ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id;`,
        [notificationId, tenantId, userId, rendered.title, rendered.body, category, params.link || null,
          JSON.stringify({ lang, templateKey: params.templateKey, context, outboxEventId: params.idempotencyKey,
            inAppEnabled: channels.includes('in_app') && pref.in_app_enabled !== false }), now]);
      if (inserted.rowCount) {
        for (const channel of channels) {
          if (channel === 'in_app' && pref.in_app_enabled === false) continue;
          if (channel === 'email' && (pref.email_enabled === false || !user.email)) continue;
          const deliveryId = `del_${crypto.createHash('sha256').update(`${notificationId}:${channel}`).digest('hex').slice(0, 48)}`;
          await client.query(`INSERT INTO notification_deliveries
            (id,tenant_id,notification_id,channel,recipient,status,attempts,created_at,sent_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,id) DO NOTHING;`,
            [deliveryId, tenantId, notificationId, channel, channel === 'email' ? user.email : userId,
              channel === 'email' ? 'QUEUED' : 'SENT', channel === 'email' ? 0 : 1, now, channel === 'email' ? null : now]);
        }
      }
      return (await client.query(`SELECT d.id,d.channel,d.status,d.attempts,d.last_error FROM notification_deliveries d
        WHERE d.tenant_id=$1 AND d.notification_id=$2 ORDER BY d.id;`, [tenantId, notificationId])).rows;
    });
    const deliveries: DeliveryResult['deliveries'] = [];
    for (const row of rows) {
      if (row.channel === 'email' && (row.status === 'QUEUED' || (row.status === 'FAILED' && row.attempts < 3))) {
        deliveries.push(await this.deliverDurableEmail(tenantId, row.id));
      } else deliveries.push(this.deliveryResult(row));
    }
    return { notificationId, deliveries };
  }

  private deliveryResult(row: any): DeliveryResult['deliveries'][number] {
    const status = row.status.startsWith('FAILED') ? 'FAILED' : row.status;
    return { id: row.id, channel: row.channel, status, attempts: Number(row.attempts),
      error: row.last_error || undefined, retryable: row.status === 'FAILED' && Number(row.attempts) < 3 };
  }

  private async deliverDurableEmail(tenantId: string, deliveryId: string): Promise<DeliveryResult['deliveries'][number]> {
    const claimed = await withTenant(this.pool, tenantId, async client => {
      const row = (await client.query(`SELECT d.*,n.title,n.body FROM notification_deliveries d
        JOIN notifications n ON n.tenant_id=d.tenant_id AND n.id=d.notification_id
        WHERE d.tenant_id=$1 AND d.id=$2 FOR UPDATE OF d;`, [tenantId, deliveryId])).rows[0];
      if (!row) throw new Error('NOTIFICATION_DELIVERY_NOT_FOUND');
      if (!(row.status === 'QUEUED' || (row.status === 'FAILED' && Number(row.attempts) < 3))) return { row, send: false };
      await client.query(`UPDATE notification_deliveries SET status='SENDING',attempts=attempts+1,last_error=NULL
        WHERE tenant_id=$1 AND id=$2;`, [tenantId, deliveryId]);
      return { row: { ...row, status: 'SENDING', attempts: Number(row.attempts) + 1 }, send: true };
    });
    if (!claimed.send) return this.deliveryResult(claimed.row);
    let status = 'SENT', error: string | null = null;
    try {
      await this.mailPort.sendMail({ from: this.defaultFrom, to: claimed.row.recipient, subject: claimed.row.title, text: claimed.row.body });
    } catch (err: any) {
      // SMTP explicit refusal is safe to classify; a disconnect/timeout may
      // follow remote acceptance and therefore needs reconciliation, not resend.
      status = err.code === 'NOT_CONFIGURED' ? 'FAILED:NOT_CONFIGURED'
        : err.smtpCode >= 500 ? 'FAILED:PERMANENT' : err.smtpCode >= 400 ? 'FAILED' : 'UNKNOWN';
      error = err.code === 'NOT_CONFIGURED' ? 'SMTP_NOT_CONFIGURED' : status === 'UNKNOWN' ? 'SMTP_OUTCOME_UNKNOWN' : `SMTP_REJECTED_${err.smtpCode}`;
    }
    await withTenant(this.pool, tenantId, client => client.query(`UPDATE notification_deliveries
      SET status=$1::varchar(32),last_error=$2,sent_at=CASE WHEN $1::varchar(32)='SENT' THEN $3 ELSE sent_at END
      WHERE tenant_id=$4 AND id=$5 AND status='SENDING';`, [status, error, Date.now(), tenantId, deliveryId]));
    return this.deliveryResult({ ...claimed.row, status, last_error: error });
  }

  /**
   * Actualiza el estado a DELIVERED o BOUNCED a través de webhook del proveedor.
   * Regla de negocio T090: DELIVERED se establece exclusivamente por webhook del proveedor.
   */
  async processProviderWebhook(params: {
    tenantId: string;
    deliveryId: string;
    event: 'delivered' | 'bounced';
    reason?: string;
  }): Promise<boolean> {
    const { tenantId, deliveryId, event, reason } = params;
    const now = Date.now();
    const status = event === 'delivered' ? 'DELIVERED' : 'BOUNCED';

    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `UPDATE notification_deliveries
         SET status = $1::varchar(32), delivered_at = CASE WHEN $1::varchar(32) = 'DELIVERED' THEN $2 ELSE delivered_at END,
             last_error = CASE WHEN $1::varchar(32) = 'BOUNCED' THEN $3 ELSE last_error END
         WHERE id = $4 AND tenant_id = $5
         RETURNING id;`,
        [status, now, reason || 'Bounced by provider', deliveryId, tenantId]
      );
      return (res.rowCount || 0) > 0;
    });
  }

  /**
   * Reintenta entregas en estado FAILED (salvo FAILED:NOT_CONFIGURED)
   */
  async retryFailedDeliveries(tenantId: string, maxAttempts: number = 3): Promise<number> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT d.id, d.recipient, n.title, n.body, n.metadata
         FROM notification_deliveries d
         JOIN notifications n ON n.id = d.notification_id AND n.tenant_id = d.tenant_id
         WHERE d.tenant_id = $1 AND d.channel = 'email' AND d.status = 'FAILED' AND d.attempts < $2;`,
        [tenantId, maxAttempts]
      );

      let retried = 0;
      for (const row of res.rows) {
        const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {};
        if (metadata.outboxEventId) {
          const result = await this.deliverDurableEmail(tenantId, row.id);
          if (result.status === 'SENT') retried++;
          continue;
        }
        try {
          await this.mailPort.sendMail({
            from: this.defaultFrom,
            to: row.recipient,
            subject: row.title,
            text: row.body
          });

          await client.query(
            `UPDATE notification_deliveries
             SET status = 'SENT', attempts = attempts + 1, sent_at = $1, last_error = NULL
             WHERE id = $2 AND tenant_id = $3;`,
            [Date.now(), row.id, tenantId]
          );
          retried++;
        } catch (err: any) {
          await client.query(
            `UPDATE notification_deliveries
             SET attempts = attempts + 1, last_error = $1
             WHERE id = $2 AND tenant_id = $3;`,
            [err.message || String(err), row.id, tenantId]
          );
        }
      }
      return retried;
    });
  }
}
