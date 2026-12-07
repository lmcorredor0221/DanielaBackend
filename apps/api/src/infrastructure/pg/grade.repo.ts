import type pg from 'pg';
import type { GradeDto } from '@plataforma/contracts';
import type { GradeRepository } from '@plataforma/domain';
import { ValidationError } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export class PgGradeRepository implements GradeRepository {
  constructor(private readonly pool: pg.Pool) {}

  private fromRow(row: any): GradeDto {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      assignmentId: row.assignment_id,
      studentId: row.student_id,
      sectionId: row.section_id,
      score: Number(row.score),
      scale: row.scale,
      isPublished: Boolean(row.is_published),
      publishedAt: Number(row.published_at)
    };
  }

  async saveGrade(grade: GradeDto): Promise<void> {
    if (grade.isPublished) throw new ValidationError('Publica las notas mediante la revisión versionada de evaluación.');
    await withTenant(this.pool, grade.tenantId, async (client) => {
      const saved = await client.query(
        `INSERT INTO grades (
          id, tenant_id, assignment_id, student_id, section_id,
          score, scale, is_published, published_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (tenant_id, student_id, assignment_id) DO UPDATE SET
          section_id = EXCLUDED.section_id,
          score = EXCLUDED.score,
          scale = EXCLUDED.scale,
          is_published = EXCLUDED.is_published,
          published_at = EXCLUDED.published_at
        WHERE grades.is_published=FALSE;`,
        [
          grade.id,
          grade.tenantId,
          grade.assignmentId,
          grade.studentId,
          grade.sectionId,
          grade.score,
          grade.scale,
          grade.isPublished,
          grade.publishedAt
        ]
      );
      if (!saved.rowCount) throw new ValidationError('La nota oficial requiere una nueva revisión; no puede sobrescribirse.');
    });
  }

  async findGrade(
    tenantId: string,
    studentId: string,
    assignmentId: string
  ): Promise<GradeDto | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM grades WHERE tenant_id = $1 AND student_id = $2 AND assignment_id = $3;',
        [tenantId, studentId, assignmentId]
      );
      if (res.rows.length === 0) return null;
      return this.fromRow(res.rows[0]);
    });
  }

  async listGradesBySection(
    tenantId: string,
    sectionId: string,
    assignmentId?: string
  ): Promise<GradeDto[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      let query = 'SELECT * FROM grades WHERE tenant_id = $1 AND section_id = $2';
      const params: any[] = [tenantId, sectionId];

      if (assignmentId) {
        query += ' AND assignment_id = $3';
        params.push(assignmentId);
      }

      query += ' ORDER BY student_id ASC;';

      const res = await client.query(query, params);
      return res.rows.map((r) => this.fromRow(r));
    });
  }
}
