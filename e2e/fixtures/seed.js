/**
 * Seed compartido para que las pruebas cuenten con registros reales en BD:
 * - Soporte multi-tenant con contextos independientes (e.g. inst_andina, inst_costa)
 * - Docentes, estudiantes matriculados y no matriculados
 * - Periodo, materia, secciones
 * - Taller publicado y asignación
 * - Cleanup quirúrgico limitado exclusivamente a los recursos creados por la prueba
 */
import crypto from 'node:crypto';
import { User } from '@plataforma/domain';
import { PgUserRepository } from '../../apps/api/dist/infrastructure/pg/index.js';

export async function seedE2EData(pool, tenantId = 'inst_andina', options = {}) {
  const prefix = options.prefix || (tenantId === 'inst_andina' ? 'e2e' : `e2e_${tenantId}`);
  const now = Date.now();
  const userRepo = new PgUserRepository(pool);

  // 0. Asegurar que el tenant exista en tenants
  await pool.query(
    `INSERT INTO tenants (id, slug, name, domain, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId, tenantId, `Institución ${tenantId}`, `${tenantId}.edu`, now]
  );

  // 1. Usuarios de prueba
  const teacher1 = new User(
    `usr_doc_${prefix}_1`,
    tenantId,
    `docente1@${tenantId}.edu`,
    `Docente Titular ${tenantId}`,
    'docente',
    'local',
    'ACTIVE',
    now
  );
  const teacher2 = new User(
    `usr_doc_${prefix}_2`,
    tenantId,
    `docente2@${tenantId}.edu`,
    `Docente Ajeno ${tenantId}`,
    'docente',
    'local',
    'ACTIVE',
    now
  );
  const student1 = new User(
    `usr_est_${prefix}_1`,
    tenantId,
    `estudiante1@${tenantId}.edu`,
    `Estudiante Titular ${tenantId}`,
    'estudiante',
    'local',
    'ACTIVE',
    now
  );
  const student2 = new User(
    `usr_est_${prefix}_2`,
    tenantId,
    `estudiante2@${tenantId}.edu`,
    `Estudiante Ajeno ${tenantId}`,
    'estudiante',
    'local',
    'ACTIVE',
    now
  );

  await userRepo.save(teacher1);
  await userRepo.save(teacher2);
  await userRepo.save(student1);
  await userRepo.save(student2);

  // 2. Facultad, Periodo, Materia
  const facultyId = `fac_${prefix}_ciencias`;
  const existingFac = await pool.query(
    `SELECT id FROM faculties WHERE id = $1 OR (tenant_id = $2 AND (code = $3 OR code = $4));`,
    [facultyId, tenantId, `FC_${prefix.toUpperCase()}`, `FC${prefix.toUpperCase()}`]
  );
  if (existingFac.rows.length === 0) {
    await pool.query(
      `INSERT INTO faculties (id, tenant_id, name, code)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING;`,
      [facultyId, tenantId, `Facultad Ciencias ${tenantId}`, `FC_${prefix.toUpperCase()}`]
    );
  }

  const periodId = `per_${prefix}_2026`;
  const existingPer = await pool.query(
    `SELECT id FROM academic_periods WHERE id = $1 OR (tenant_id = $2 AND name = $3);`,
    [periodId, tenantId, `2026-${prefix}`]
  );
  if (existingPer.rows.length === 0) {
    await pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5)
       ON CONFLICT (id) DO NOTHING;`,
      [periodId, tenantId, `2026-${prefix}`, now - 100000, now + 10000000]
    );
  }

  const subjectId = `sub_${prefix}_mat`;
  const existingSub = await pool.query(
    `SELECT id FROM subjects WHERE id = $1 OR (tenant_id = $2 AND code = $3);`,
    [subjectId, tenantId, `MAT_${prefix.toUpperCase()}`]
  );
  if (existingSub.rows.length === 0) {
    await pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
       VALUES ($1, $2, $3, $4, $5, 4)
       ON CONFLICT (id) DO NOTHING;`,
      [subjectId, tenantId, facultyId, `MAT_${prefix.toUpperCase()}`, `Matemáticas ${tenantId}`]
    );
  }

  const section1Id = `sec_${prefix}_g1`;
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G1', $4, '[]', $5)
     ON CONFLICT (id) DO NOTHING;`,
    [section1Id, tenantId, subjectId, periodId, teacher1.id]
  );

  const section2Id = `sec_${prefix}_g2`;
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G2', $4, '[]', $5)
     ON CONFLICT (id) DO NOTHING;`,
    [section2Id, tenantId, subjectId, periodId, teacher2.id]
  );

  // Matricular student1 en section1
  const enrollmentId = `enr_${prefix}_1`;
  await pool.query(
    `INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
     ON CONFLICT (tenant_id, student_id, subject_id) WHERE offering_id IS NULL
     DO UPDATE SET section_id = EXCLUDED.section_id;`,
    [enrollmentId, tenantId, student1.id, subjectId, section1Id, now]
  );

  // 3. Workshop y WorkshopVersion
  const workshopId = `ws_${prefix}_demo`;
  const workshopConfig = options.workshopConfig || {
    title: `Ecuaciones y Fracciones ${tenantId}`,
    phases: [
      {
        name: 'Fase 1',
        question: '¿Cuánto es x si x + 2 = 5?',
        expectedSolution: '3',
        competencyId: 'c1'
      }
    ],
    rubricCriteria: [
      { id: 'crit1', name: 'Procedimiento', weight: 100, description: 'Resolución rigurosa' }
    ]
  };

  await pool.query(
    `INSERT INTO workshops (id, tenant_id, subject_id, title, status, published_version_number, config)
     VALUES ($1, $2, $3, $4, 'PUBLISHED', 1, $5)
     ON CONFLICT (id) DO NOTHING;`,
    [workshopId, tenantId, subjectId, `Ecuaciones y Fracciones ${tenantId}`, JSON.stringify(workshopConfig)]
  );

  const contentHash = crypto.createHash('sha256').update(JSON.stringify(workshopConfig)).digest('hex');
  const versionId = `wv_${workshopId}_1`;
  await pool.query(
    `INSERT INTO workshop_versions (
      id, workshop_id, version_number, created_at, created_by_id, change_note,
      config, tutor_prompt_spec, evaluator_prompt_spec, tenant_id, content_hash
    ) VALUES ($1, $2, 1, $3, $4, 'Versión 1 E2E', $5, $6, $7, $8, $9)
    ON CONFLICT (workshop_id, version_number) DO NOTHING;`,
    [
      versionId,
      workshopId,
      now,
      teacher1.id,
      JSON.stringify(workshopConfig),
      'Tutor prompt',
      'Evaluator prompt',
      tenantId,
      contentHash
    ]
  );

  const assignmentId = `asg_${prefix}_demo`;
  await pool.query(
    `INSERT INTO workshop_assignments (
      id, tenant_id, workshop_id, section_id, published_version_number, weight,
      is_graded, eval_mode, min_confidence, due_date, status
    ) VALUES ($1, $2, $3, $4, 1, 100, TRUE, 'Híbrida', 75, $5, 'PUBLISHED')
    ON CONFLICT (tenant_id, workshop_id, section_id) DO UPDATE SET status = 'PUBLISHED';`,
    [assignmentId, tenantId, workshopId, section1Id, now + 86400000]
  );

  const createdIds = {
    userIds: [teacher1.id, teacher2.id, student1.id, student2.id],
    facultyId,
    periodId,
    subjectId,
    sectionIds: [section1Id, section2Id],
    enrollmentId,
    workshopId,
    versionId,
    assignmentId,
    tenantId
  };

  return {
    teacher1,
    teacher2,
    student1,
    student2,
    subjectId,
    section1Id,
    section2Id,
    workshopId,
    assignmentId,
    createdIds
  };
}

/**
 * Cleanup quirúrgico limitado estrictamente a los recursos creados por la prueba
 */
export async function cleanupE2EData(pool, createdIds) {
  if (!createdIds) return;
  const { tenantId, assignmentId, versionId, workshopId, enrollmentId, sectionIds, subjectId, periodId, facultyId, userIds } = createdIds;

  try {
    if (assignmentId) await pool.query('DELETE FROM workshop_assignments WHERE id = $1;', [assignmentId]);
    if (versionId) await pool.query('DELETE FROM workshop_versions WHERE id = $1;', [versionId]);
    if (workshopId) await pool.query('DELETE FROM workshops WHERE id = $1;', [workshopId]);
    if (enrollmentId) await pool.query('DELETE FROM enrollments WHERE id = $1;', [enrollmentId]);
    if (sectionIds && sectionIds.length > 0) {
      await pool.query('DELETE FROM class_sections WHERE id = ANY($1::text[]);', [sectionIds]);
    }
    if (subjectId) await pool.query('DELETE FROM subjects WHERE id = $1;', [subjectId]);
    if (periodId) await pool.query('DELETE FROM academic_periods WHERE id = $1;', [periodId]);
    if (facultyId) await pool.query('DELETE FROM faculties WHERE id = $1;', [facultyId]);
    if (userIds && userIds.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::text[]);', [userIds]);
    }
  } catch (err) {
    console.warn('[cleanupE2EData] Error en limpieza parcial:', err.message);
  }
}
