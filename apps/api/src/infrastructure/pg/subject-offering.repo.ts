import type pg from 'pg';
import type { SubjectOfferingDto, SubjectOfferingStatus } from '@plataforma/contracts';
import { SubjectOffering } from '@plataforma/domain';

export type OfferingMode = 'LEGACY' | 'PREPARING' | 'ACTIVE';

export interface SubjectOfferingFilters {
  subjectId?: string;
  periodId?: string;
  teacherId?: string;
}

export interface AcademicOfferingBackfillPair {
  subjectId: string;
  periodId: string;
  offeringId: string;
  sectionIds: string[];
  enrollmentIds: string[];
}

export interface AcademicOfferingBackfillBatch {
  pairs: AcademicOfferingBackfillPair[];
  unresolvedEnrollmentIds: string[];
}

export class PgSubjectOfferingRepository {
  async backfillSnapshot(client: pg.PoolClient, tenantId: string) {
    // A PoolClient owns one transaction/connection; overlapping query() calls
    // are unsupported. Preserve a consistent transaction snapshot sequentially.
    const settings = await client.query('SELECT offering_mode,offering_revision FROM academic_tenant_settings WHERE tenant_id=$1', [tenantId]);
    const sections = await client.query(`SELECT id,subject_id,period_id,offering_id,scope_resolution FROM class_sections WHERE tenant_id=$1 ORDER BY id`, [tenantId]);
    const enrollments = await client.query(`SELECT id,subject_id,section_id,offering_id,scope_resolution FROM enrollments WHERE tenant_id=$1 ORDER BY id`, [tenantId]);
    const offerings = await client.query(`SELECT id,subject_id,period_id,status FROM subject_offerings WHERE tenant_id=$1 ORDER BY subject_id,period_id,id`, [tenantId]);
    return {
      offeringMode: (settings.rows[0]?.offering_mode || 'LEGACY') as OfferingMode,
      offeringRevision: Number(settings.rows[0]?.offering_revision || 0),
      sections: sections.rows,
      enrollments: enrollments.rows,
      offerings: offerings.rows
    };
  }

  async assertBackfillActor(client: pg.PoolClient, tenantId: string, actorId: string): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM users WHERE tenant_id=$1 AND id=$2 AND role='admin' AND status='ACTIVE'`, [tenantId, actorId]
    );
    return result.rowCount === 1;
  }

  async applyBackfillBatch(client: pg.PoolClient, tenantId: string, actorId: string, expectedRevision: number, batch: AcademicOfferingBackfillBatch) {
    const settings = (await client.query(
      `SELECT offering_mode,offering_revision FROM academic_tenant_settings WHERE tenant_id=$1 FOR UPDATE`, [tenantId]
    )).rows[0];
    if (!settings) throw Object.assign(new Error('La configuración académica del tenant no existe.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONTEXT_INVALID' });
    if (Number(settings.offering_revision) !== expectedRevision) {
      throw Object.assign(new Error('La revisión académica cambió desde el plan. Vuelve a generar el plan o reanuda con la revisión actual.'), { status: 409, code: 'ACADEMIC_BACKFILL_REVISION_CONFLICT' });
    }
    if (settings.offering_mode === 'ACTIVE') {
      throw Object.assign(new Error('No se ejecuta backfill con el gate académico ACTIVE.'), { status: 409, code: 'ACADEMIC_BACKFILL_GATE_ACTIVE' });
    }
    if (!await this.assertBackfillActor(client, tenantId, actorId)) {
      throw Object.assign(new Error('El actor debe ser un administrador institucional activo del tenant allowlisted.'), { status: 403, code: 'FORBIDDEN' });
    }

    const counts = { offeringsCreated: 0, sectionsResolved: 0, enrollmentsResolved: 0, enrollmentsUnresolved: 0 };
    let changed = false;
    for (const pair of batch.pairs) {
      if (!await this.scopeExists(client, tenantId, pair.subjectId, pair.periodId)) {
        throw Object.assign(new Error('La materia o período cambió después del plan.'), { status: 409, code: 'ACADEMIC_BACKFILL_SOURCE_CHANGED' });
      }
      let offering = (await client.query(
        `SELECT id,status FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND period_id=$3 FOR UPDATE`,
        [tenantId, pair.subjectId, pair.periodId]
      )).rows[0];
      if (offering && offering.id !== pair.offeringId) {
        throw Object.assign(new Error('Ya existe otra edición para la materia y período del plan.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONFLICT' });
      }
      if (!offering) {
        const now = Date.now();
        const inserted = await client.query(
          `INSERT INTO subject_offerings
           (id,tenant_id,subject_id,period_id,status,revision,academic_snapshot,pedagogy_snapshot,created_by,created_at,updated_at)
           VALUES($1,$2,$3,$4,'PREPARING',1,$5::jsonb,'{}'::jsonb,$6,$7,$7)
           ON CONFLICT (tenant_id,subject_id,period_id) DO NOTHING RETURNING id,status`,
          [pair.offeringId,tenantId,pair.subjectId,pair.periodId,JSON.stringify({schemaVersion:1,provenance:'STRUCTURAL_BACKFILL'}),actorId,now]
        );
        offering = inserted.rows[0] || (await client.query(
          `SELECT id,status FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND period_id=$3 FOR UPDATE`,
          [tenantId,pair.subjectId,pair.periodId]
        )).rows[0];
        if (!offering || offering.id !== pair.offeringId) {
          throw Object.assign(new Error('La edición determinista colisionó con otro registro.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONFLICT' });
        }
        if (inserted.rowCount) { counts.offeringsCreated += 1; changed = true; }
      }

      if (pair.sectionIds.length) {
        const sections = await client.query(
          `SELECT id,subject_id,period_id,offering_id,scope_resolution FROM class_sections WHERE tenant_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE`,
          [tenantId,pair.sectionIds]
        );
        if (sections.rowCount !== pair.sectionIds.length) throw Object.assign(new Error('Cambió una sección del plan.'), { status: 409, code: 'ACADEMIC_BACKFILL_SOURCE_CHANGED' });
        for (const section of sections.rows) {
          if (section.subject_id !== pair.subjectId || section.period_id !== pair.periodId) throw Object.assign(new Error('Cambió la materia o período de una sección.'), { status: 409, code: 'ACADEMIC_BACKFILL_SOURCE_CHANGED' });
          if (section.offering_id === pair.offeringId && section.scope_resolution === 'RESOLVED') continue;
          if (section.offering_id !== null || !['LEGACY_TEMPLATE','UNRESOLVED'].includes(section.scope_resolution)) {
            throw Object.assign(new Error('La sección tiene una resolución incompatible; no se modifica automáticamente.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONFLICT' });
          }
          await client.query(
            `UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED' WHERE tenant_id=$1 AND id=$2`,
            [tenantId,section.id,pair.offeringId]
          );
          counts.sectionsResolved += 1; changed = true;
        }
      }

      if (pair.enrollmentIds.length) {
        const enrollments = await client.query(
          `SELECT e.id,e.subject_id,e.section_id,e.offering_id,e.scope_resolution,
                  cs.subject_id AS section_subject_id,cs.period_id AS section_period_id,
                  cs.offering_id AS section_offering_id,cs.scope_resolution AS section_scope_resolution
             FROM enrollments e JOIN class_sections cs
               ON cs.tenant_id=e.tenant_id AND cs.id=e.section_id
            WHERE e.tenant_id=$1 AND e.id=ANY($2::varchar[]) ORDER BY e.id FOR UPDATE OF e,cs`,
          [tenantId,pair.enrollmentIds]
        );
        if (enrollments.rowCount !== pair.enrollmentIds.length) throw Object.assign(new Error('Cambió una matrícula del plan.'), { status: 409, code: 'ACADEMIC_BACKFILL_SOURCE_CHANGED' });
        for (const enrollment of enrollments.rows) {
          if (enrollment.subject_id !== pair.subjectId || enrollment.section_subject_id !== pair.subjectId ||
              enrollment.section_period_id !== pair.periodId || enrollment.section_offering_id !== pair.offeringId ||
              enrollment.section_scope_resolution !== 'RESOLVED') {
            throw Object.assign(new Error('La matrícula no coincide con la sección del plan.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONFLICT' });
          }
          if (enrollment.offering_id === pair.offeringId && enrollment.scope_resolution === 'RESOLVED') continue;
          if (enrollment.offering_id !== null || !['LEGACY_TEMPLATE','UNRESOLVED'].includes(enrollment.scope_resolution)) {
            throw Object.assign(new Error('La matrícula tiene una resolución incompatible; no se modifica automáticamente.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONFLICT' });
          }
          await client.query(
            `UPDATE enrollments SET offering_id=$3,scope_resolution='RESOLVED' WHERE tenant_id=$1 AND id=$2`,
            [tenantId,enrollment.id,pair.offeringId]
          );
          counts.enrollmentsResolved += 1; changed = true;
        }
      }
    }

    if (batch.unresolvedEnrollmentIds.length) {
      const rows = await client.query(
        `SELECT id,section_id,offering_id,scope_resolution FROM enrollments WHERE tenant_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE`,
        [tenantId,batch.unresolvedEnrollmentIds]
      );
      if (rows.rowCount !== batch.unresolvedEnrollmentIds.length) throw Object.assign(new Error('Cambió una matrícula sin sección del plan.'), { status: 409, code: 'ACADEMIC_BACKFILL_SOURCE_CHANGED' });
      for (const enrollment of rows.rows) {
        if (enrollment.section_id !== null || enrollment.offering_id !== null) {
          throw Object.assign(new Error('La matrícula ya tiene sección o edición; no se fuerza UNRESOLVED.'), { status: 409, code: 'ACADEMIC_BACKFILL_CONFLICT' });
        }
        if (enrollment.scope_resolution === 'UNRESOLVED') continue;
        await client.query(`UPDATE enrollments SET scope_resolution='UNRESOLVED' WHERE tenant_id=$1 AND id=$2`, [tenantId,enrollment.id]);
        counts.enrollmentsUnresolved += 1; changed = true;
      }
    }

    let resultingRevision = expectedRevision;
    if (changed) {
      const result = await client.query(
        `UPDATE academic_tenant_settings SET offering_revision=offering_revision+1,updated_at=$3
         WHERE tenant_id=$1 AND offering_revision=$2 AND offering_mode<>'ACTIVE' RETURNING offering_revision`,
        [tenantId,expectedRevision,Date.now()]
      );
      if (result.rowCount !== 1) throw Object.assign(new Error('La revisión académica cambió durante el backfill.'), { status: 409, code: 'ACADEMIC_BACKFILL_REVISION_CONFLICT' });
      resultingRevision = Number(result.rows[0].offering_revision);
    }
    return { changed, counts, resultingRevision };
  }

  async capabilities(client: pg.PoolClient, tenantId: string): Promise<{ offeringMode: OfferingMode; offeringRevision: number }> {
    const result = await client.query(
      'SELECT offering_mode, offering_revision FROM academic_tenant_settings WHERE tenant_id=$1',
      [tenantId]
    );
    const row = result.rows[0];
    return {
      offeringMode: (row?.offering_mode || 'LEGACY') as OfferingMode,
      offeringRevision: Number(row?.offering_revision || 0)
    };
  }

  async scopeExists(client: pg.PoolClient, tenantId: string, subjectId: string, periodId: string): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM subjects s JOIN academic_periods p ON p.tenant_id=s.tenant_id
       WHERE s.tenant_id=$1 AND s.id=$2 AND p.id=$3`,
      [tenantId, subjectId, periodId]
    );
    return result.rowCount === 1;
  }

  async findById(client: pg.PoolClient, tenantId: string, id: string, lock = false): Promise<SubjectOfferingDto | null> {
    const result = await client.query(
      `SELECT * FROM subject_offerings WHERE tenant_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
      [tenantId, id]
    );
    return result.rows[0] ? this.toDto(result.rows[0]) : null;
  }

  async list(client: pg.PoolClient, tenantId: string, filters: SubjectOfferingFilters = {}): Promise<SubjectOfferingDto[]> {
    const result = await client.query(
      `SELECT so.* FROM subject_offerings so
       WHERE so.tenant_id=$1
         AND ($2::varchar IS NULL OR so.subject_id=$2)
         AND ($3::varchar IS NULL OR so.period_id=$3)
         AND ($4::varchar IS NULL OR EXISTS (
           SELECT 1 FROM class_sections cs WHERE cs.tenant_id=so.tenant_id
             AND cs.subject_id=so.subject_id AND cs.period_id=so.period_id
             AND cs.teacher_id=$4
             AND (cs.offering_id=so.id OR (cs.offering_id IS NULL AND cs.scope_resolution='LEGACY_TEMPLATE'))
         ))
       ORDER BY so.period_id, so.subject_id, so.id`,
      [tenantId, filters.subjectId || null, filters.periodId || null, filters.teacherId || null]
    );
    return result.rows.map(row => this.toDto(row));
  }

  async hasTeachingAssignment(client: pg.PoolClient, tenantId: string, teacherId: string, subjectId: string, periodId: string, offeringId?: string): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM class_sections cs WHERE cs.tenant_id=$1 AND cs.teacher_id=$2
         AND cs.subject_id=$3 AND cs.period_id=$4
         AND ($5::varchar IS NULL
           AND cs.offering_id IS NULL AND cs.scope_resolution='LEGACY_TEMPLATE'
           OR $5::varchar IS NOT NULL
             AND (cs.offering_id=$5 OR (cs.offering_id IS NULL AND cs.scope_resolution='LEGACY_TEMPLATE')))
       LIMIT 1`,
      [tenantId, teacherId, subjectId, periodId, offeringId || null]
    );
    return result.rowCount === 1;
  }

  async create(client: pg.PoolClient, input: {
    id: string; tenantId: string; subjectId: string; periodId: string; sourceOfferingId: string | null; createdBy: string; now: number;
  }): Promise<SubjectOfferingDto> {
    const entity = SubjectOffering.create({
      id: input.id, tenantId: input.tenantId, subjectId: input.subjectId, periodId: input.periodId,
      sourceOfferingId: input.sourceOfferingId, status: 'PREPARING', revision: 1,
      createdBy: input.createdBy, createdAt: input.now, updatedAt: input.now
    });
    const dto = entity.toDto();
    const result = await client.query(
      `INSERT INTO subject_offerings
       (id,tenant_id,subject_id,period_id,source_offering_id,status,revision,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [dto.id,dto.tenantId,dto.subjectId,dto.periodId,dto.sourceOfferingId,dto.status,dto.revision,dto.createdBy,dto.createdAt,dto.updatedAt]
    );
    return this.toDto(result.rows[0]);
  }

  async updateStatus(client: pg.PoolClient, tenantId: string, id: string, expectedRevision: number, status: SubjectOfferingStatus, now: number): Promise<SubjectOfferingDto | null> {
    const result = await client.query(
      `UPDATE subject_offerings SET status=$4,revision=revision+1,updated_at=$5
       WHERE tenant_id=$1 AND id=$2 AND revision=$3 RETURNING *`,
      [tenantId,id,expectedRevision,status,now]
    );
    return result.rows[0] ? this.toDto(result.rows[0]) : null;
  }

  private toDto(row: any): SubjectOfferingDto {
    return SubjectOffering.create({
      id: row.id, tenantId: row.tenant_id, subjectId: row.subject_id, periodId: row.period_id,
      sourceOfferingId: row.source_offering_id ?? null, status: row.status as SubjectOfferingStatus,
      revision: Number(row.revision), createdBy: row.created_by, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
    }).toDto();
  }
}
