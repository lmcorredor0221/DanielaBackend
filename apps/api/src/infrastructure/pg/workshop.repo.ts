import type pg from 'pg';
import crypto from 'node:crypto';
import {
  Workshop,
  ImmutableVersionError,
  type WorkshopRepository,
  type WorkshopDraftRecord,
  type WorkshopVersionRecord
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgWorkshopRepository implements WorkshopRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any, versions: any[] = []): Workshop {
    return new Workshop(
      row.id,
      row.tenant_id,
      row.subject_id,
      row.title,
      row.status,
      row.published_version_number,
      typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
      versions.map((v) => ({
        versionNumber: v.version_number,
        workshopId: v.workshop_id,
        createdAt: Number(v.created_at),
        createdById: v.created_by_id,
        changeNote: v.change_note,
        config: typeof v.config === 'string' ? JSON.parse(v.config) : v.config,
        tutorPromptSpec: v.tutor_prompt_spec,
        evaluatorPromptSpec: v.evaluator_prompt_spec
      }))
    );
  }

  async findById(tenantId: string, id: string): Promise<Workshop | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshops WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;

      const vRes = await client.query(
        'SELECT * FROM workshop_versions WHERE workshop_id = $1 ORDER BY version_number ASC;',
        [id]
      );
      return this.fromRow(res.rows[0], vRes.rows);
    });
  }

  async save(workshop: Workshop): Promise<void> {
    await withTenant(this.pool, workshop.tenantId, client => this.saveInTransaction(client, workshop));
  }

  /** Persist a workshop on the caller's tenant-scoped transaction. */
  async saveInTransaction(client: pg.PoolClient, workshop: Workshop): Promise<void> {
      await client.query(
        `INSERT INTO workshops (
          id, tenant_id, subject_id, title, status, published_version_number, config
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (tenant_id, id) DO UPDATE SET
          subject_id = EXCLUDED.subject_id,
          title = EXCLUDED.title,
          status = EXCLUDED.status,
          published_version_number = EXCLUDED.published_version_number,
          config = EXCLUDED.config;`,
        [
          workshop.id,
          workshop.tenantId,
          workshop.subjectId,
          workshop.title,
          workshop.status,
          workshop.publishedVersionNumber,
          JSON.stringify(workshop.config)
        ]
      );
  }

  async listBySubject(tenantId: string, subjectId: string): Promise<Workshop[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshops WHERE tenant_id = $1 AND subject_id = $2 ORDER BY title ASC;',
        [tenantId, subjectId]
      );
      return res.rows.map((r) => this.fromRow(r));
    });
  }

  async listByTenant(tenantId: string, subjectId?: string): Promise<Workshop[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      let query = 'SELECT * FROM workshops WHERE tenant_id = $1';
      const params: any[] = [tenantId];
      if (subjectId) {
        query += ' AND subject_id = $2';
        params.push(subjectId);
      }
      query += ' ORDER BY title ASC;';
      const res = await client.query(query, params);
      return res.rows.map((r) => this.fromRow(r));
    });
  }

  // ================= Borradores =================
  async saveDraft(draft: WorkshopDraftRecord): Promise<void> {
    // Compatibility port: an existing draft must carry its current revision.
    // Creation is explicit through AuthoringDraftService.create, which returns its server ID.
    const {AuthoringDraftService}=await import('../../application/authoring/draft-service.js');
    await new AuthoringDraftService(this.pool).update(
      {tenantId:draft.tenantId,userId:draft.teacherId,role:'docente'},draft.id,
      {subjectId:draft.subjectId,title:draft.title,config:draft.config,publication:draft.publication||{},expectedRevision:draft.version}
    );
  }

  async findDraftById(tenantId: string, id: string): Promise<WorkshopDraftRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_drafts WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        id: r.id,
        tenantId: r.tenant_id,
        teacherId: r.teacher_id,
        subjectId: r.subject_id,
        title:r.title,publication:r.publication||{},
        config: typeof r.config === 'string' ? JSON.parse(r.config) : r.config,
        version: r.version,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at)
      };
    });
  }

  async listDraftsByTeacher(tenantId: string, teacherId: string): Promise<WorkshopDraftRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_drafts WHERE tenant_id = $1 AND teacher_id = $2 ORDER BY updated_at DESC;',
        [tenantId, teacherId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        teacherId: r.teacher_id,
        subjectId: r.subject_id,
        title:r.title,publication:r.publication||{},
        config: typeof r.config === 'string' ? JSON.parse(r.config) : r.config,
        version: r.version,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at)
      }));
    });
  }

  // ================= Versiones Inmutables =================
  async saveVersion(version: WorkshopVersionRecord): Promise<void> {
    await withTenant(this.pool, version.tenantId, client => this.saveVersionInTransaction(client, version));
  }

  /** Insert one immutable version on the caller's tenant-scoped transaction. */
  async saveVersionInTransaction(client: pg.PoolClient, version: WorkshopVersionRecord): Promise<void> {
      // 1. Verificar si ya existe esa versión para el taller
      const existing = await client.query(
        'SELECT id FROM workshop_versions WHERE workshop_id = $1 AND version_number = $2;',
        [version.workshopId, version.versionNumber]
      );
      if (existing.rows.length > 0) {
        throw new ImmutableVersionError(
          `La versión ${version.versionNumber} del taller ${version.workshopId} ya está registrada y es inmutable.`
        );
      }

      // 2. Calcular hash de contenido si no fue provisto
      const contentHash =
        version.contentHash ??
        crypto.createHash('sha256').update(JSON.stringify(version.config)).digest('hex');

      await client.query(
        `INSERT INTO workshop_versions (
          id, workshop_id, tenant_id, version_number, created_at, created_by_id,
          change_note, config, tutor_prompt_spec, evaluator_prompt_spec, content_hash
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11);`,
        [
          version.id,
          version.workshopId,
          version.tenantId,
          version.versionNumber,
          version.createdAt,
          version.createdById,
          version.changeNote,
          JSON.stringify(version.config),
          version.tutorPromptSpec,
          version.evaluatorPromptSpec,
          contentHash
        ]
      );
  }

  async findVersion(
    tenantId: string,
    workshopId: string,
    versionNumber: number
  ): Promise<WorkshopVersionRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_versions WHERE workshop_id = $1 AND version_number = $2;',
        [workshopId, versionNumber]
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        id: r.id,
        workshopId: r.workshop_id,
        tenantId: r.tenant_id,
        versionNumber: r.version_number,
        createdAt: Number(r.created_at),
        createdById: r.created_by_id,
        changeNote: r.change_note,
        config: typeof r.config === 'string' ? JSON.parse(r.config) : r.config,
        tutorPromptSpec: r.tutor_prompt_spec,
        evaluatorPromptSpec: r.evaluator_prompt_spec,
        contentHash: r.content_hash
      };
    });
  }

  async listVersions(tenantId: string, workshopId: string): Promise<WorkshopVersionRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_versions WHERE workshop_id = $1 ORDER BY version_number ASC;',
        [workshopId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        workshopId: r.workshop_id,
        tenantId: r.tenant_id,
        versionNumber: r.version_number,
        createdAt: Number(r.created_at),
        createdById: r.created_by_id,
        changeNote: r.change_note,
        config: typeof r.config === 'string' ? JSON.parse(r.config) : r.config,
        tutorPromptSpec: r.tutor_prompt_spec,
        evaluatorPromptSpec: r.evaluator_prompt_spec,
        contentHash: r.content_hash
      }));
    });
  }
}
