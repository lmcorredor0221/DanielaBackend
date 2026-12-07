import type pg from 'pg';
import crypto from 'node:crypto';
import {
  LearningProfile,
  type ProfileRepository
} from '@plataforma/domain';
import type { CompetencyProgressDto } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';

export class PgProfileRepository implements ProfileRepository {
  constructor(private readonly pool: pg.Pool) {}

  private async loadCompetencies(
    client: pg.PoolClient,
    tenantId: string,
    profileId: string
  ): Promise<CompetencyProgressDto[]> {
    const res = await client.query(
      `SELECT cmr.*, c.code AS comp_code, c.name AS comp_name
       FROM competency_mastery_records cmr
       JOIN competencies c ON c.id = cmr.competency_id AND c.tenant_id = cmr.tenant_id
       WHERE cmr.tenant_id = $1 AND cmr.profile_id = $2;`,
      [tenantId, profileId]
    );

    return res.rows.map((r) => ({
      competencyId: r.competency_id,
      competencyCode: r.comp_code ?? '',
      competencyName: r.comp_name ?? '',
      currentLevel: r.current_level,
      status: r.status,
      independentEvidenceCount: r.independent_evidence_count,
      assistedEvidenceCount: r.assisted_evidence_count,
      lastAssessedAt: r.last_assessed_at ? Number(r.last_assessed_at) : null,
      history: typeof r.history === 'string' ? JSON.parse(r.history) : r.history
    }));
  }

  async findByStudentAndSection(
    tenantId: string,
    studentId: string,
    sectionId: string
  ): Promise<LearningProfile | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM learning_profiles WHERE tenant_id = $1 AND student_id = $2 AND section_id = $3;',
        [tenantId, studentId, sectionId]
      );
      if (res.rows.length === 0) return null;
      const row = res.rows[0];
      const comps = await this.loadCompetencies(client, tenantId, row.id);
      return new LearningProfile(
        row.id,
        row.tenant_id,
        row.student_id,
        row.subject_id,
        row.section_id,
        comps,
        row.overall_mastery_percentage,
        Number(row.updated_at)
      );
    });
  }

  async saveProfile(profile: LearningProfile): Promise<void> {
    await withTenant(this.pool, profile.tenantId, async (client) => {
      await client.query(
        `INSERT INTO learning_profiles (
          id, tenant_id, student_id, subject_id, section_id,
          overall_mastery_percentage, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (tenant_id, student_id, section_id) DO UPDATE SET
          overall_mastery_percentage = EXCLUDED.overall_mastery_percentage,
          updated_at = EXCLUDED.updated_at;`,
        [
          profile.id,
          profile.tenantId,
          profile.studentId,
          profile.subjectId,
          profile.sectionId,
          profile.overallMasteryPercentage,
          profile.updatedAt
        ]
      );

      const dto = profile.toDto();
      for (const comp of dto.competencies) {
        const rawCmrId = `cmr_${profile.id}_${comp.competencyId}`;
        const cmrId =
          rawCmrId.length <= 64
            ? rawCmrId
            : `cmr_${crypto.createHash('md5').update(rawCmrId).digest('hex')}`;
        await client.query(
          `INSERT INTO competency_mastery_records (
            id, tenant_id, profile_id, competency_id, current_level,
            status, independent_evidence_count, assisted_evidence_count,
            last_assessed_at, history
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT (id) DO UPDATE SET
            current_level = EXCLUDED.current_level,
            status = EXCLUDED.status,
            independent_evidence_count = EXCLUDED.independent_evidence_count,
            assisted_evidence_count = EXCLUDED.assisted_evidence_count,
            last_assessed_at = EXCLUDED.last_assessed_at,
            history = EXCLUDED.history;`,
          [
            cmrId,
            profile.tenantId,
            profile.id,
            comp.competencyId,
            comp.currentLevel,
            comp.status,
            comp.independentEvidenceCount,
            comp.assistedEvidenceCount,
            comp.lastAssessedAt,
            JSON.stringify(comp.history)
          ]
        );
      }
    });
  }

  async listBySection(tenantId: string, sectionId: string): Promise<LearningProfile[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM learning_profiles WHERE tenant_id = $1 AND section_id = $2 ORDER BY updated_at DESC;',
        [tenantId, sectionId]
      );

      const profiles: LearningProfile[] = [];
      for (const row of res.rows) {
        const comps = await this.loadCompetencies(client, tenantId, row.id);
        profiles.push(
          new LearningProfile(
            row.id,
            row.tenant_id,
            row.student_id,
            row.subject_id,
            row.section_id,
            comps,
            row.overall_mastery_percentage,
            Number(row.updated_at)
          )
        );
      }
      return profiles;
    });
  }
}
