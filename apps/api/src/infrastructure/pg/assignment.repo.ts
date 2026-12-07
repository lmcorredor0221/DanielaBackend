import type pg from 'pg';
import {
  WorkshopAssignment,
  type AssignmentRepository
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgAssignmentRepository implements AssignmentRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): WorkshopAssignment {
    return new WorkshopAssignment(
      row.id,
      row.tenant_id,
      row.workshop_id,
      row.section_id,
      row.published_version_number,
      Number(row.weight),
      Boolean(row.is_graded),
      row.eval_mode,
      row.min_confidence,
      Number(row.due_date),
      row.status
    );
  }

  async findById(tenantId: string, id: string): Promise<WorkshopAssignment | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_assignments WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.fromRow(res.rows[0]);
    });
  }

  async save(assignment: WorkshopAssignment): Promise<void> {
    await withTenant(this.pool, assignment.tenantId, async (client) => {
      await client.query(
        `INSERT INTO workshop_assignments (
          id, tenant_id, workshop_id, section_id, published_version_number,
          weight, is_graded, eval_mode, min_confidence, due_date, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (tenant_id, workshop_id, section_id) DO UPDATE SET
          published_version_number = EXCLUDED.published_version_number,
          weight = EXCLUDED.weight,
          is_graded = EXCLUDED.is_graded,
          eval_mode = EXCLUDED.eval_mode,
          min_confidence = EXCLUDED.min_confidence,
          due_date = EXCLUDED.due_date,
          status = EXCLUDED.status;`,
        [
          assignment.id,
          assignment.tenantId,
          assignment.workshopId,
          assignment.sectionId,
          assignment.publishedVersionNumber,
          assignment.weight,
          assignment.isGraded,
          assignment.evalMode,
          assignment.minConfidence,
          assignment.dueDate,
          assignment.status
        ]
      );
    });
  }

  async listBySection(tenantId: string, sectionId: string): Promise<WorkshopAssignment[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_assignments WHERE tenant_id = $1 AND section_id = $2 ORDER BY due_date ASC;',
        [tenantId, sectionId]
      );
      return res.rows.map((r) => this.fromRow(r));
    });
  }

  async listByWorkshop(tenantId: string, workshopId: string): Promise<WorkshopAssignment[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM workshop_assignments WHERE tenant_id = $1 AND workshop_id = $2 ORDER BY due_date ASC;',
        [tenantId, workshopId]
      );
      return res.rows.map((r) => this.fromRow(r));
    });
  }
}
