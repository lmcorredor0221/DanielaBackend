import crypto from 'node:crypto';
import type pg from 'pg';
import { LtiAdvantageService } from '@plataforma/integrations';
import { withTenant } from '../../db/tenant-context.js';
import { decrypt } from '../../security/crypto.js';

export interface LtiSyncJobPayload {
  tenantId: string;
  evaluationId?: string;
  sessionId?: string;
  gradeId?: string;
  gradeRevision: number;
  gradeRevisionId: string;
  assignmentId: string;
  studentId: string;
  score: number;
  scoreExact?: string;
  publishedAt: number;
  timeoutMs?: number;
}

export interface LtiSyncDeliveryRecord {
  id: string;
  tenantId: string;
  gradeId: string | null;
  gradeRevision: number;
  gradeRevisionId: string;
  assignmentId: string;
  studentId: string;
  lineItemUrl: string | null;
  idempotencyKey: string;
  status: 'NOT_CONFIGURED' | 'PENDING' | 'SENT' | 'ACKNOWLEDGED' | 'FAILED';
  httpStatus: number | null;
  remoteAck: any;
  payload: any;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  acknowledgedAt: number | null;
}

export class LtiSyncError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'LtiSyncError';
  }
}

export class LtiSyncService {
  constructor(private readonly pool: pg.Pool) {}

  private static mapRow(r: any): LtiSyncDeliveryRecord {
    return {
      id: r.id,
      tenantId: r.tenant_id,
      gradeId: r.grade_id || null,
      gradeRevision: Number(r.grade_revision),
      gradeRevisionId: r.grade_revision_id,
      assignmentId: r.assignment_id,
      studentId: r.student_id,
      lineItemUrl: r.line_item_url || null,
      idempotencyKey: r.idempotency_key,
      status: r.status,
      httpStatus: r.http_status == null ? null : Number(r.http_status),
      remoteAck: r.remote_ack || null,
      payload: r.payload || {},
      errorCode: r.error_code || null,
      errorMessage: r.error_message || null,
      attempts: Number(r.attempts || 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      acknowledgedAt: r.acknowledged_at == null ? null : Number(r.acknowledged_at)
    };
  }

  private async resolveConfig(
    tenantId: string,
    assignmentId: string,
    studentId: string
  ): Promise<{
    configured: boolean;
    lineItemUrl: string | null;
    accessToken: string | null;
    studentLmsId: string;
  }> {
    return withTenant(this.pool, tenantId, async (client) => {
      const result = await client.query(`SELECT line_item_url,assignment_line_items,access_token_enc,student_map
        FROM tenant_lti_configs WHERE tenant_id=$1`, [tenantId]);
      const lms = result.rows[0];
      const assignmentLineItems = lms?.assignment_line_items || {};
      const studentMap = lms?.student_map || {};
      const lineItemUrl: string | null = assignmentLineItems[assignmentId] || lms?.line_item_url || null;
      const accessToken: string | null = lms?.access_token_enc ? decrypt(lms.access_token_enc) : null;
      const studentLmsId = studentMap[studentId] || studentId;
      if (lineItemUrl) {
        let target: URL;
        try { target = new URL(lineItemUrl); }
        catch { throw new LtiSyncError('LTI_INVALID_LINE_ITEM', 'La URL line item configurada no es válida.', false, 400); }
        const localTestTarget = process.env.NODE_ENV === 'test' &&
          (target.hostname === '127.0.0.1' || target.hostname === 'localhost' || target.hostname === '::1');
        if ((target.protocol !== 'https:' && !localTestTarget) || target.username || target.password) {
          throw new LtiSyncError('LTI_INVALID_LINE_ITEM', 'La URL line item debe usar HTTPS y no incluir credenciales.', false, 400);
        }
      }

      return {
        configured: Boolean(lineItemUrl && accessToken),
        lineItemUrl,
        accessToken,
        studentLmsId
      };
    });
  }

  async syncCurrentPublishedRevision(tenantId: string, gradeRevisionId: string, timeoutMs?: number) {
    const published = await withTenant(this.pool, tenantId, async (client) => {
      const result = await client.query(`SELECT r.revision,g.id AS grade_id,g.score,g.published_at,
        s.assignment_id,s.student_id
        FROM grade_revisions r
        JOIN learning_sessions s ON s.tenant_id=r.tenant_id AND s.id=r.session_id
        JOIN grades g ON g.tenant_id=s.tenant_id AND g.assignment_id=s.assignment_id AND g.student_id=s.student_id
        WHERE r.tenant_id=$1 AND r.id=$2 AND g.grade_revision_id=r.id
          AND g.grade_revision=r.revision AND g.is_published=TRUE`, [tenantId, gradeRevisionId]);
      return result.rows[0] || null;
    });
    if (!published) {
      throw new LtiSyncError('LTI_GRADE_NOT_PUBLISHED', 'La revisión no corresponde a una nota oficial vigente.', false, 409);
    }
    return this.syncPublishedGrade({
      tenantId,
      gradeRevisionId,
      gradeRevision: Number(published.revision),
      assignmentId: published.assignment_id,
      studentId: published.student_id,
      gradeId: published.grade_id,
      score: Number(published.score),
      scoreExact: String(published.score),
      publishedAt: Number(published.published_at),
      timeoutMs
    });
  }

  async syncPublishedGrade(data: LtiSyncJobPayload): Promise<{
    success: boolean;
    replayed: boolean;
    delivery: LtiSyncDeliveryRecord;
  }> {
    const { tenantId, gradeRevisionId, assignmentId, studentId, gradeRevision } = data;
    if (!tenantId || !gradeRevisionId || !assignmentId || !studentId || !gradeRevision) {
      throw new LtiSyncError('INVALID_LTI_SYNC_JOB', 'Faltan campos obligatorios de publicación/revisión.', false, 400);
    }

    const published = await withTenant(this.pool, tenantId, async (client) => {
      const result = await client.query(`SELECT r.id AS revision_id,r.revision,r.published_score,
        g.id AS grade_id,g.score,g.published_at,s.assignment_id,s.student_id,a.section_id
        FROM grade_revisions r
        JOIN learning_sessions s ON s.tenant_id=r.tenant_id AND s.id=r.session_id
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN grades g ON g.tenant_id=s.tenant_id AND g.assignment_id=s.assignment_id AND g.student_id=s.student_id
        WHERE r.tenant_id=$1 AND r.id=$2 AND r.revision=$3
          AND s.assignment_id=$4 AND s.student_id=$5
          AND g.grade_revision_id=r.id AND g.grade_revision=r.revision AND g.is_published=TRUE`,
      [tenantId, gradeRevisionId, gradeRevision, assignmentId, studentId]);
      return result.rows[0] || null;
    });
    if (!published || (data.gradeId && data.gradeId !== published.grade_id)) {
      throw new LtiSyncError('LTI_GRADE_NOT_PUBLISHED', 'La revisión no corresponde a una nota oficial vigente.', false, 409);
    }
    const officialScore = Number(published.score);
    if (!Number.isFinite(officialScore) || officialScore < 0 || officialScore > 5 ||
        !Number.isFinite(Number(published.published_score)) || Number(published.published_score) !== officialScore ||
        !Number.isFinite(Number(data.score)) || Number(data.score) !== officialScore) {
      throw new LtiSyncError('LTI_GRADE_MISMATCH', 'El puntaje del evento no coincide con la nota oficial publicada.', false, 409);
    }
    data = { ...data, gradeId: published.grade_id, score: officialScore, publishedAt: Number(published.published_at) };

    const timeoutMs = data.timeoutMs ?? 5000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30000) {
      throw new LtiSyncError('INVALID_LTI_TIMEOUT', 'El timeout debe estar entre 50 y 30000 ms.', false, 400);
    }
    const cfg = await this.resolveConfig(tenantId, assignmentId, studentId);
    const idempotencyKey = `${tenantId}:${gradeRevisionId}:${cfg.lineItemUrl || 'unconfigured'}`;
    const now = Date.now();

    // 1. Verificar entrega existente por idempotencyKey
    const existing = await withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM lti_sync_deliveries WHERE tenant_id = $1 AND idempotency_key = $2',
        [tenantId, idempotencyKey]
      );
      return res.rows[0] ? LtiSyncService.mapRow(res.rows[0]) : null;
    });

    if (existing && existing.status === 'ACKNOWLEDGED') {
      return { success: true, replayed: true, delivery: existing };
    }

    // 2. Si la institución no tiene LMS configurado, registrar estado explícito NOT_CONFIGURED sin bloquear nota local
    if (!cfg.configured || !cfg.lineItemUrl || !cfg.accessToken) {
      const deliveryId = existing?.id || `lti_${crypto.randomUUID()}`;
      const saved = await withTenant(this.pool, tenantId, async (client) => {
        const res = await client.query(
          `INSERT INTO lti_sync_deliveries (
            tenant_id, id, grade_id, grade_revision, grade_revision_id, assignment_id, student_id,
            line_item_url, idempotency_key, status, payload, error_code, error_message, attempts, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, 'NOT_CONFIGURED', $9, 'LMS_NOT_CONFIGURED', 'La institución no tiene un conector LMS configurado.', 0, $10, $10)
          ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
            status = 'NOT_CONFIGURED',
            error_code = 'LMS_NOT_CONFIGURED',
            error_message = 'La institución no tiene un conector LMS configurado.',
            updated_at = EXCLUDED.updated_at
          RETURNING *`,
          [
            tenantId,
            deliveryId,
            data.gradeId || null,
            gradeRevision,
            gradeRevisionId,
            assignmentId,
            studentId,
            idempotencyKey,
            JSON.stringify({ score: data.score, publishedAt: data.publishedAt }),
            now
          ]
        );
        return LtiSyncService.mapRow(res.rows[0]);
      });
      return { success: true, replayed: false, delivery: saved };
    }

    // 3. Construir payload oficial LTI 1.3 AGS mediante LtiAdvantageService
    const agsPayload = LtiAdvantageService.buildAgsPayload(
      {
        id: data.gradeId || gradeRevisionId,
        tenantId,
        assignmentId,
        studentId,
        sectionId: published.section_id,
        score: Number(data.score),
        scale: '0.0 - 5.0',
        isPublished: true,
        publishedAt: Number(data.publishedAt || now)
      },
      cfg.studentLmsId
    );

    const deliveryId = existing?.id || `lti_${crypto.randomUUID()}`;
    await withTenant(this.pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO lti_sync_deliveries (
          tenant_id, id, grade_id, grade_revision, grade_revision_id, assignment_id, student_id,
          line_item_url, idempotency_key, status, payload, attempts, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING', $10, 1, $11, $11)
        ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
          status = 'PENDING',
          payload = EXCLUDED.payload,
          attempts = lti_sync_deliveries.attempts + 1,
          updated_at = EXCLUDED.updated_at`,
        [
          tenantId,
          deliveryId,
          data.gradeId || null,
          gradeRevision,
          gradeRevisionId,
          assignmentId,
          studentId,
          cfg.lineItemUrl,
          idempotencyKey,
          JSON.stringify(agsPayload),
          now
        ]
      );
      await client.query(
        `UPDATE lti_sync_deliveries SET status='SENT',updated_at=$3
         WHERE tenant_id=$1 AND id=$2`, [tenantId, deliveryId, now]
      );
    });

    // 4. Enviar al endpoint AGS remoto con control de timeout
    const targetUrl = cfg.lineItemUrl.endsWith('/scores')
      ? cfg.lineItemUrl
      : `${cfg.lineItemUrl.replace(/\/+$/, '')}/scores`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let statusCode = 0;
    let bodyData: any = null;
    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.ims.lis.v1.score+json',
          Authorization: `Bearer ${cfg.accessToken}`,
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify(agsPayload),
        signal: controller.signal
      });
      statusCode = res.status;
      try {
        bodyData = await res.json();
      } catch {
        // 204 No Content
      }
    } catch (err: any) {
      clearTimeout(timer);
      const isTimeout = err?.name === 'AbortError' || /abort|timeout/i.test(err?.message || '');
      const errorCode = isTimeout ? 'LTI_TIMEOUT' : 'LTI_NETWORK_ERROR';
      const errorMsg = isTimeout ? 'Tiempo de espera agotado al conectar con el LMS.' : err?.message || 'Error de red LMS.';
      await this.markFailed(tenantId, deliveryId, null, errorCode, errorMsg);
      throw new LtiSyncError(errorCode, errorMsg, true, 504);
    } finally {
      clearTimeout(timer);
    }

    // 5. Evaluar respuesta HTTP y persistir acuse o fallo reintentable
    if (statusCode === 200 || statusCode === 201 || statusCode === 204) {
      const ackAt = Date.now();
      const ackObj = bodyData || { accepted: true, statusCode, idempotencyKey };
      const saved = await withTenant(this.pool, tenantId, async (client) => {
        const res = await client.query(
          `UPDATE lti_sync_deliveries
           SET status = 'ACKNOWLEDGED',
               http_status = $3,
               remote_ack = $4,
               error_code = NULL,
               error_message = NULL,
               acknowledged_at = $5,
               updated_at = $5
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [tenantId, deliveryId, statusCode, JSON.stringify(ackObj), ackAt]
        );
        return LtiSyncService.mapRow(res.rows[0]);
      });
      return { success: true, replayed: false, delivery: saved };
    }

    const retryable = statusCode === 429 || statusCode >= 500;
    const errorCode =
      statusCode === 401 || statusCode === 403
        ? 'LTI_UNAUTHORIZED'
        : statusCode === 429
          ? 'LTI_RATE_LIMITED'
          : statusCode === 404
            ? 'LTI_LINE_ITEM_NOT_FOUND'
            : `LTI_HTTP_${statusCode}`;
    const errorMsg = `El LMS respondió con estado HTTP ${statusCode}.`;
    await this.markFailed(tenantId, deliveryId, statusCode, errorCode, errorMsg);
    throw new LtiSyncError(errorCode, errorMsg, retryable, statusCode);
  }

  private async markFailed(
    tenantId: string,
    deliveryId: string,
    httpStatus: number | null,
    errorCode: string,
    errorMessage: string
  ) {
    await withTenant(this.pool, tenantId, async (client) => {
      await client.query(
        `UPDATE lti_sync_deliveries
         SET status = 'FAILED',
             http_status = $3,
             error_code = $4,
             error_message = $5,
             updated_at = $6
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, deliveryId, httpStatus, errorCode, errorMessage, Date.now()]
      );
    });
  }

  async listDeliveries(
    tenantId: string,
    filters: { assignmentId?: string; studentId?: string; status?: string } = {}
  ): Promise<LtiSyncDeliveryRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const conditions = ['tenant_id = $1'];
      const params: any[] = [tenantId];
      if (filters.assignmentId) {
        params.push(filters.assignmentId);
        conditions.push(`assignment_id = $${params.length}`);
      }
      if (filters.studentId) {
        params.push(filters.studentId);
        conditions.push(`student_id = $${params.length}`);
      }
      if (filters.status) {
        params.push(filters.status);
        conditions.push(`status = $${params.length}`);
      }
      const res = await client.query(
        `SELECT * FROM lti_sync_deliveries WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC LIMIT 100`,
        params
      );
      return res.rows.map(LtiSyncService.mapRow);
    });
  }

  async retryDelivery(
    tenantId: string,
    deliveryId: string,
    override: { timeoutMs?: number } = {}
  ) {
    const existing = await withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM lti_sync_deliveries WHERE tenant_id = $1 AND id = $2',
        [tenantId, deliveryId]
      );
      return res.rows[0] ? LtiSyncService.mapRow(res.rows[0]) : null;
    });
    if (!existing) {
      throw Object.assign(new Error('Entrega LMS no encontrada.'), { status: 404, code: 'NOT_FOUND' });
    }
    return this.syncPublishedGrade({
      tenantId,
      gradeId: existing.gradeId || undefined,
      gradeRevision: existing.gradeRevision,
      gradeRevisionId: existing.gradeRevisionId,
      assignmentId: existing.assignmentId,
      studentId: existing.studentId,
      score: Number(existing.payload?.scoreGiven ?? existing.payload?.score ?? 0),
      publishedAt: existing.createdAt,
      timeoutMs: override.timeoutMs
    });
  }
}
