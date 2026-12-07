import type pg from 'pg';
import crypto from 'node:crypto';
import { withTenant } from '../../db/tenant-context.js';
import type { BlobStore } from '../files/blob-store.port.js';
import { TutorRuntimeError } from '../tutor-runtime.js';
import { PgRosterImportRepository } from '../../infrastructure/pg/roster-import.repo.js';
import { PgUserAccessInvitationRepository } from '../../infrastructure/pg/user-access-invitation.repo.js';

export interface PersonalDataExport {
  user: {
    id: string;
    email: string;
    name: string;
    role: string;
    provider: string;
    status: string;
    createdAt: number;
  };
  consents: Array<{
    id: string;
    consentType: string;
    granted: boolean;
    ipAddress?: string | null;
    createdAt: number;
  }>;
  enrollments: Array<{
    id: string;
    sectionId: string;
    subjectId: string;
    status: string;
    enrolledAt: number;
  }>;
  learningSessions: Array<{
    id: string;
    assignmentId: string;
    status: string;
    turnsCount: number;
    startedAt: number;
  }>;
  evaluations: Array<{
    id: string;
    assignmentId: string;
    status: string;
    teacherNote?: string;
  }>;
  grades: Array<{
    id: string;
    assignmentId: string;
    score: number;
    scale?: string;
  }>;
  profile?: {
    id: string;
    subjectId: string;
    overallMasteryPercentage: number;
  } | null;
  files: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    createdAt: number;
  }>;
  notifications: Array<{
    id: string;
    title: string;
    body: string;
    read: boolean;
    createdAt: number;
  }>;
}

export interface DeleteUserDataResult {
  success: boolean;
  userId: string;
  alreadyDeleted?: boolean;
  anonymized: boolean;
  purgedFilesCount: number;
  message: string;
}

export interface DeleteSourceResult {
  success: boolean;
  sourceId: string;
  deletedChunksCount: number;
  deletedFileBlob?: boolean;
  scope?: 'GLOBAL_SOURCE';
  message: string;
}

export interface RetentionPurgeResult {
  success: boolean;
  purgedSessionsCount: number;
  purgedJobsCount: number;
  purgedRateLimitsCount: number;
  purgedRosterPiiCount: number;
  expiredRosterJobsCount: number;
  expiredInvitationsCount: number;
  timestamp: number;
}

export class DataLifecycleService {
  private readonly rosterImports: PgRosterImportRepository;
  private readonly invitations: PgUserAccessInvitationRepository;

  constructor(
    private readonly pool: pg.Pool,
    private readonly blobStore: BlobStore,
    private readonly now: () => number = Date.now
  ) {
    this.rosterImports = new PgRosterImportRepository(pool);
    this.invitations = new PgUserAccessInvitationRepository();
  }

  /**
   * Exporta toda la información personal de un usuario (Ley 1581 / Habeas Data).
   * Aislamiento estricto: la consulta solo accede a datos del usuario y tenant solicitados.
   */
  async exportUserData(tenantId: string, userId: string, actorId: string, actorRole: string): Promise<PersonalDataExport> {
    return withTenant(this.pool, tenantId, async (client) => {
      // 1. Usuario
      const userRes = await client.query(
        `SELECT id, email, name, role, provider, status, created_at
         FROM users
         WHERE tenant_id = $1 AND id = $2;`,
        [tenantId, userId]
      );

      if (userRes.rows.length === 0) {
        throw new Error(`Usuario con ID '${userId}' no encontrado en el tenant.`);
      }

      const u = userRes.rows[0];

      // 2. Consentimientos
      const consentsRes = await client.query(
        `SELECT id, consent_type, granted, ip_address, created_at
         FROM consent_records
         WHERE tenant_id = $1 AND user_id = $2
         ORDER BY created_at DESC;`,
        [tenantId, userId]
      );

      // 3. Inscripciones
      const enrRes = await client.query(
        `SELECT id, section_id, subject_id, status, enrolled_at
         FROM enrollments
         WHERE tenant_id = $1 AND student_id = $2;`,
        [tenantId, userId]
      );

      // 4. Sesiones de aprendizaje
      const sessRes = await client.query(
        `SELECT id, assignment_id, status, log, started_at
         FROM learning_sessions
         WHERE tenant_id = $1 AND student_id = $2;`,
        [tenantId, userId]
      );

      // 5. Evaluaciones y Notas
      const evRes = await client.query(
        `SELECT id, assignment_id, status, teacher_note
         FROM final_evaluations
         WHERE tenant_id = $1 AND student_id = $2;`,
        [tenantId, userId]
      );

      const grRes = await client.query(
        `SELECT id, assignment_id, score, scale
         FROM grades
         WHERE tenant_id = $1 AND student_id = $2;`,
        [tenantId, userId]
      );

      // 6. Perfil pedagógico
      const profRes = await client.query(
        `SELECT id, subject_id, overall_mastery_percentage
         FROM learning_profiles
         WHERE tenant_id = $1 AND student_id = $2
         LIMIT 1;`,
        [tenantId, userId]
      );

      // 7. Archivos subidos (sin exponer storage_key interno)
      const filesRes = await client.query(
        `SELECT id, filename, mime_type, size_bytes, created_at
         FROM files
         WHERE tenant_id = $1 AND uploaded_by = $2;`,
        [tenantId, userId]
      );

      // 8. Notificaciones
      const notifRes = await client.query(
        `SELECT id, title, body, read, created_at
         FROM notifications
         WHERE tenant_id = $1 AND user_id = $2;`,
        [tenantId, userId]
      );

      // Registrar auditoría
      const auditId = `aud_exp_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      await client.query(
        `INSERT INTO audit_events (
          id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata
        ) VALUES ($1, $2, $3, $4, 'PERSONAL_DATA_EXPORTED', 'User', $5, $6, $7, $8);`,
        [
          auditId,
          tenantId,
          actorId,
          actorRole,
          userId,
          `corr_${auditId}`,
          Date.now(),
          JSON.stringify({ targetUserId: userId, exportedTablesCount: 8 })
        ]
      );

      return {
        user: {
          id: u.id,
          email: u.email,
          name: u.name,
          role: u.role,
          provider: u.provider,
          status: u.status,
          createdAt: Number(u.created_at)
        },
        consents: consentsRes.rows.map((r) => ({
          id: r.id,
          consentType: r.consent_type,
          granted: Boolean(r.granted),
          ipAddress: r.ip_address,
          createdAt: Number(r.created_at)
        })),
        enrollments: enrRes.rows.map((r) => ({
          id: r.id,
          sectionId: r.section_id,
          subjectId: r.subject_id,
          status: r.status,
          enrolledAt: Number(r.enrolled_at)
        })),
        learningSessions: sessRes.rows.map((r) => ({
          id: r.id,
          assignmentId: r.assignment_id,
          status: r.status,
          turnsCount: Array.isArray(r.log) ? r.log.length : 0,
          startedAt: Number(r.started_at)
        })),
        evaluations: evRes.rows.map((r) => ({
          id: r.id,
          assignmentId: r.assignment_id,
          status: r.status,
          teacherNote: r.teacher_note
        })),
        grades: grRes.rows.map((r) => ({
          id: r.id,
          assignmentId: r.assignment_id,
          score: Number(r.score),
          scale: r.scale
        })),
        profile:
          profRes.rows.length > 0
            ? {
                id: profRes.rows[0].id,
                subjectId: profRes.rows[0].subject_id,
                overallMasteryPercentage: Number(profRes.rows[0].overall_mastery_percentage)
              }
            : null,
        files: filesRes.rows.map((r) => ({
          id: r.id,
          filename: r.filename,
          mimeType: r.mime_type,
          sizeBytes: Number(r.size_bytes),
          createdAt: Number(r.created_at)
        })),
        notifications: notifRes.rows.map((r) => ({
          id: r.id,
          title: r.title,
          body: r.body,
          read: Boolean(r.read),
          createdAt: Number(r.created_at)
        }))
      };
    });
  }

  /**
   * Borrado / anonimización autorizado de cuenta de usuario (Ley 1581 / Habeas Data / Supresión).
   * Elimina sesiones, identidades, blobs físicos, notificaciones y limpia PII.
   * Idempotente: si el usuario ya no existe o está en 'DELETED', devuelve éxito sin error.
   */
  async deleteUserData(tenantId: string, userId: string, actorId: string, actorRole: string): Promise<DeleteUserDataResult> {
    return withTenant(this.pool, tenantId, async (client) => {
      // 1. Verificar existencia
      const userRes = await client.query(
        `SELECT id, email, status FROM users WHERE tenant_id = $1 AND id = $2;`,
        [tenantId, userId]
      );

      if (userRes.rows.length === 0 || userRes.rows[0].status === 'DELETED') {
        return {
          success: true,
          userId,
          alreadyDeleted: true,
          anonymized: true,
          purgedFilesCount: 0,
          message: 'El usuario ya ha sido eliminado o no existe (idempotente).'
        };
      }

      // 2. Revocar y eliminar sesiones activas
      await client.query(
        `DELETE FROM auth_sessions WHERE tenant_id = $1 AND user_id = $2;`,
        [tenantId, userId]
      );

      // 3. Eliminar identidades de autenticación
      await client.query(
        `DELETE FROM auth_identities WHERE tenant_id = $1 AND user_id = $2;`,
        [tenantId, userId]
      );

      // 4. Blobs y Archivos asociados al usuario
      // A course-library blob belongs to the course repository. Removing its
      // original uploader must not cascade into sources used by tutors/workshops.
      await client.query(`UPDATE files f SET uploaded_by=NULL
        WHERE f.tenant_id=$1 AND f.uploaded_by=$2 AND (
          f.course_subject_id IS NOT NULL
          OR EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.tenant_id=f.tenant_id AND s.file_id=f.id)
          OR EXISTS(SELECT 1 FROM knowledge_ingestions i WHERE i.tenant_id=f.tenant_id AND i.file_id=f.id)
        )`,[tenantId,userId]);

      const personalFilesRes = await client.query(`SELECT id,storage_key FROM files f
        WHERE f.tenant_id=$1 AND f.uploaded_by=$2 AND f.course_subject_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.tenant_id=f.tenant_id AND s.file_id=f.id)
          AND NOT EXISTS(SELECT 1 FROM knowledge_ingestions i WHERE i.tenant_id=f.tenant_id AND i.file_id=f.id)`,[tenantId,userId]);

      let purgedFilesCount = 0;
      for (const row of personalFilesRes.rows) {
        try {
          if (row.storage_key) {
            await this.blobStore.delete(row.storage_key);
            purgedFilesCount++;
          }
        } catch (_err) {
          // Continuar borrado incluso si el blob físico ya no existía
        }
      }

      // Eliminar registros de document_jobs y files
      await client.query(
        `DELETE FROM document_jobs WHERE tenant_id = $1 AND file_id IN (
          SELECT id FROM files WHERE tenant_id = $1 AND uploaded_by = $2 AND course_subject_id IS NULL
            AND NOT EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.tenant_id=files.tenant_id AND s.file_id=files.id)
            AND NOT EXISTS(SELECT 1 FROM knowledge_ingestions i WHERE i.tenant_id=files.tenant_id AND i.file_id=files.id)
        );`,
        [tenantId, userId]
      );
      await client.query(
        `DELETE FROM files f WHERE f.tenant_id = $1 AND f.uploaded_by = $2 AND f.course_subject_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.tenant_id=f.tenant_id AND s.file_id=f.id)
          AND NOT EXISTS(SELECT 1 FROM knowledge_ingestions i WHERE i.tenant_id=f.tenant_id AND i.file_id=f.id);`,
        [tenantId, userId]
      );

      // 5. Notificaciones y preferencias
      await client.query(
        `DELETE FROM notification_preferences WHERE tenant_id = $1 AND user_id = $2;`,
        [tenantId, userId]
      );
      await client.query(
        `DELETE FROM notifications WHERE tenant_id = $1 AND user_id = $2;`,
        [tenantId, userId]
      );

      // 6. Consentimientos
      await client.query(
        `DELETE FROM consent_records WHERE tenant_id = $1 AND user_id = $2;`,
        [tenantId, userId]
      );

      // 7. Destrucción de PII en tabla users
      // Para preservar integridad referencial de registros académicos institucionales (actas, notas),
      // se anonimiza totalmente el PII (nombre y correo reemplazados con seudónimos opacos irreversibles)
      // y se marca status = 'DELETED'. Si no tiene dependencias de FK, se intenta eliminar la fila.
      let anonymized = true;
      try {
        await client.query(
          `DELETE FROM users WHERE tenant_id = $1 AND id = $2;`,
          [tenantId, userId]
        );
        anonymized = false; // Se eliminó completamente la fila
      } catch (_fkError) {
        // En caso de claves foráneas con restricción académica, anonimizar PII de forma irreversible
        const anonymizedEmail = `deleted_${userId.slice(0, 12)}_${Date.now()}@anonymized.local`;
        await client.query(
          `UPDATE users
           SET name = 'Usuario Anonimizado',
               email = $1,
               status = 'DELETED'
           WHERE tenant_id = $2 AND id = $3;`,
          [anonymizedEmail, tenantId, userId]
        );
        anonymized = true;
      }

      // 8. Auditoría institucional (sin incluir PII)
      const auditId = `aud_del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      await client.query(
        `INSERT INTO audit_events (
          id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata
        ) VALUES ($1, $2, $3, $4, 'USER_DATA_DELETED', 'User', $5, $6, $7, $8);`,
        [
          auditId,
          tenantId,
          actorId,
          actorRole,
          userId,
          `corr_${auditId}`,
          Date.now(),
          JSON.stringify({ targetUserId: userId, anonymized, purgedFilesCount })
        ]
      );

      return {
        success: true,
        userId,
        alreadyDeleted: false,
        anonymized,
        purgedFilesCount,
        message: 'Datos personales eliminados y anonimizados exitosamente conforme a Ley 1581.'
      };
    });
  }

  /**
   * Archiva una fuente de curso. El catálogo deja de ofrecerla para nuevas selecciones,
   * pero conserva archivo, fragmentos y referencias para versiones/sesiones históricas.
   * Idempotente: si no existe, devuelve éxito sin fallar.
   */
  async deleteKnowledgeSource(tenantId: string, sourceId: string, actorId: string, actorRole: string): Promise<DeleteSourceResult> {
    return withTenant(this.pool, tenantId, async (client) => {
      // 1. Verificar existencia
      const srcRes = await client.query(
        `SELECT id, source_status FROM knowledge_sources WHERE tenant_id = $1 AND id = $2 FOR UPDATE;`,
        [tenantId, sourceId]
      );

      if (srcRes.rows.length === 0) {
        return {
          success: true,
          sourceId,
          deletedChunksCount: 0,
          message: 'Fuente inexistente o ya archivada (idempotente).'
        };
      }

      const source = srcRes.rows[0];
      const activeBindings=Number((await client.query(`SELECT count(*)::int AS count FROM knowledge_source_bindings
        WHERE tenant_id=$1 AND source_id=$2 AND binding_type='REFERENCE' AND binding_status='ACTIVE'`,[tenantId,sourceId])).rows[0]?.count||0);
      if(activeBindings>0)throw new TutorRuntimeError('SOURCE_SCOPE_REQUIRED',
        `La fuente tiene ${activeBindings} vínculo(s) activo(s). Retírala de cada edición desde su contexto antes de archivarla globalmente.`,409);
      const changed=source.source_status!=='ARCHIVED';
      if(changed)await client.query(`UPDATE knowledge_sources SET source_status='ARCHIVED' WHERE tenant_id=$1 AND id=$2`,[tenantId,sourceId]);
      const deletedChunksCount=0,deletedFileBlob=false;

      // 5. Auditoría
      const auditId = `aud_src_del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      await client.query(
        `INSERT INTO audit_events (
          id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata
        ) VALUES ($1, $2, $3, $4, 'KNOWLEDGE_SOURCE_ARCHIVED', 'KnowledgeSource', $5, $6, $7, $8);`,
        [
          auditId,
          tenantId,
          actorId,
          actorRole,
          sourceId,
          `corr_${auditId}`,
          Date.now(),
          JSON.stringify({ sourceId, sourceStatus:'ARCHIVED', scope:'GLOBAL_SOURCE',activeBindings,
            preservedChunks:true, preservedFile:true,historicalReferencesPreserved:true })
        ]
      );

      return {
        success: true,
        sourceId,
        deletedChunksCount,
        deletedFileBlob,
        scope:'GLOBAL_SOURCE',
        message: changed?'Fuente archivada. Se conservaron su archivo, fragmentos y vínculos históricos.':'La fuente ya estaba archivada.'
      };
    });
  }

  /**
   * Purga datos transitorios que han superado el período de retención legal/institucional:
   * - Sesiones expiradas (auth_sessions)
   * - Jobs de documentos finalizados antiguos (document_jobs)
   * - Rate limits vencidos (rate_limits)
   * - PII vencida de vistas previas de importación (conserva los recibos agregados)
   */
  async purgeRetention(tenantId: string, actorId: string, actorRole: string): Promise<RetentionPurgeResult> {
    return withTenant(
      this.pool,
      tenantId,
      async (client) => {
        const now = this.now();
        const jobRetentionCutoff = now - 30 * 24 * 3600 * 1000; // 30 días

        // 1. Purga de sesiones expiradas
        const sessRes = await client.query(
          `DELETE FROM auth_sessions WHERE tenant_id = $1 AND expires_at < $2;`,
          [tenantId, now]
        );
        const purgedSessionsCount = sessRes.rowCount || 0;

        // 2. Purga de document_jobs completados o fallidos antiguos
        const jobsRes = await client.query(
          `DELETE FROM document_jobs WHERE tenant_id = $1 AND status IN ('COMPLETED', 'FAILED') AND updated_at < $2;`,
          [tenantId, jobRetentionCutoff]
        );
        const purgedJobsCount = jobsRes.rowCount || 0;

        // Only abandoned staging is temporary. Failed-page checkpoints remain
        // recoverable; cancelled pages may expire without deleting the original.
        const stagingRes=await client.query(`DELETE FROM knowledge_ingestion_chunks c USING knowledge_ingestions i
          WHERE c.tenant_id=$1 AND i.tenant_id=c.tenant_id AND i.id=c.ingestion_id
          AND i.status IN ('FAILED','CANCELLED') AND i.updated_at<$2 AND i.lease_token IS NULL`,[tenantId,jobRetentionCutoff]);
        const unitsRes=await client.query(`DELETE FROM document_job_units u USING knowledge_ingestions i
          WHERE u.tenant_id=$1 AND i.tenant_id=u.tenant_id AND i.id=u.ingestion_id
          AND i.status='CANCELLED' AND i.updated_at<$2 AND i.lease_token IS NULL`,[tenantId,jobRetentionCutoff]);

        // 3. Purga de rate_limits expirados (tabla técnica global)
        const rateRes = await client.query(
          `DELETE FROM rate_limits WHERE reset_at < $1;`,
          [now]
        );
        const purgedRateLimitsCount = rateRes.rowCount || 0;

        // Expire/purge through the existing repositories in this same tenant
        // transaction. Active leases are protected; receipts survive row cleanup.
        const rosterRetention = await this.rosterImports.purgeExpiredPiiInTransaction(client, tenantId, now, 100);
        const purgedRosterPiiCount = rosterRetention.purgedRowsCount;
        const expiredRosterJobsCount = rosterRetention.expiredJobsCount;
        // Invitation bearers are never stored. Preserve their SHA-256 digests,
        // rows, identities and audit history; only materialize pending expiry.
        const expiredInvitationsCount = await this.invitations.expireDueInTransaction(client, tenantId, now, 100);

        // 4. Auditoría
        const auditId = `aud_ret_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
        await client.query(
          `INSERT INTO audit_events (
            id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp, metadata
          ) VALUES ($1, $2, $3, $4, 'RETENTION_PURGE_EXECUTED', 'System', 'retention_policy', $5, $6, $7);`,
          [
            auditId,
            tenantId,
            actorId,
            actorRole,
            `corr_${auditId}`,
            now,
            JSON.stringify({ purgedSessionsCount, purgedJobsCount, purgedRateLimitsCount,
              purgedDocumentStaging:stagingRes.rowCount||0,purgedCancelledPages:unitsRes.rowCount||0,
              purgedRosterPiiCount, expiredRosterJobsCount, expiredInvitationsCount })
          ]
        );

        return {
          success: true,
          purgedSessionsCount,
          purgedJobsCount,
          purgedRateLimitsCount,
          purgedRosterPiiCount,
          expiredRosterJobsCount,
          expiredInvitationsCount,
          timestamp: now
        };
      },
      { setRole: false }
    );
  }
}
