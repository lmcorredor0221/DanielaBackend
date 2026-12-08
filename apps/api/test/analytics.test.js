import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { PgProfileRepository } from '../dist/infrastructure/pg/profile.repo.js';
import { User, LearningProfile } from '@plataforma/domain';

test('T092 - Analítica agregada con k-anonimato (GET /analytics/section/:id, /analytics/tenant)', async () => {
  let server;
  try {
    const pool = getDbPool();
    const userRepo = new PgUserRepository(pool);
    const profileRepo = new PgProfileRepository(pool);
    const now = Date.now();
    const runId = `${now}_${Math.random().toString(36).slice(2, 6)}`;
    const tenantId = 'inst_andina';

    // 1. Usuarios: Admin y Docente
    const adminUser = new User(
      `usr_adm_an_${runId}`,
      tenantId,
      `adm_an_${runId}@andina.edu`,
      'Admin Analítica',
      'admin',
      'local',
      'ACTIVE',
      now
    );
    const teacherUser = new User(
      `usr_doc_an_${runId}`,
      tenantId,
      `doc_an_${runId}@andina.edu`,
      'Docente Analítica',
      'docente',
      'local',
      'ACTIVE',
      now
    );
    await userRepo.save(adminUser);
    await userRepo.save(teacherUser);

    // 2. Estudiantes para sección grande (6 estudiantes >= k=5)
    const bigStudents = [];
    for (let i = 1; i <= 6; i++) {
      const st = new User(
        `usr_st_big_${i}_${runId}`,
        tenantId,
        `st_big_${i}_${runId}@andina.edu`,
        `Estudiante Big ${i}`,
        'estudiante',
        'local',
        'ACTIVE',
        now
      );
      await userRepo.save(st);
      bigStudents.push(st);
    }

    // 3. Estudiantes para sección pequeña (3 estudiantes < k=5)
    const smallStudents = [];
    for (let i = 1; i <= 3; i++) {
      const st = new User(
        `usr_st_small_${i}_${runId}`,
        tenantId,
        `st_small_${i}_${runId}@andina.edu`,
        `Estudiante Small ${i}`,
        'estudiante',
        'local',
        'ACTIVE',
        now
      );
      await userRepo.save(st);
      smallStudents.push(st);
    }

    // 4. Estructura Académica (Facultad, Periodo, Materia, Secciones)
    const facultyId = `fac_an_${Date.now()}`;
    const periodId = `per_an_${Date.now()}`;
    const subjectId = `sub_an_${Date.now()}`;
    const secBigId = `sec_big_${Date.now()}`;
    const secSmallId = `sec_small_${Date.now()}`;

    await pool.query(
      `INSERT INTO faculties (id, tenant_id, code, name) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING;`,
      [facultyId, tenantId, `FAC_${Date.now()}`, 'Facultad de Ingeniería']
    );
    await pool.query(
      `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
       VALUES ($1, $2, $3, TRUE, $4, $5) ON CONFLICT DO NOTHING;`,
      [periodId, tenantId, `PER_${Date.now()}`, now, now + 1000000]
    );
    await pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
       VALUES ($1, $2, $3, $4, $5, 4) ON CONFLICT DO NOTHING;`,
      [subjectId, tenantId, facultyId, `MAT_${Date.now()}`, 'Estructuras de Datos']
    );

    // Secciones
    await pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, capacity)
       VALUES ($1, $2, $3, 'Grupo Big k>=5', $4, '[]', $5, 30) ON CONFLICT DO NOTHING;`,
      [secBigId, tenantId, subjectId, periodId, teacherUser.id]
    );
    await pool.query(
      `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id, capacity)
       VALUES ($1, $2, $3, 'Grupo Small k=3', $4, '[]', $5, 30) ON CONFLICT DO NOTHING;`,
      [secSmallId, tenantId, subjectId, periodId, teacherUser.id]
    );

    // Matricular 6 estudiantes en secBigId
    for (const st of bigStudents) {
      await pool.query(
        `INSERT INTO enrollments (id, tenant_id, section_id, student_id, subject_id, status, enrolled_at)
         VALUES ($1, $2, $3, $4, $5, 'ENROLLED', $6) ON CONFLICT DO NOTHING;`,
        [`enr_${st.id}`, tenantId, secBigId, st.id, subjectId, now]
      );
    }

    // Matricular 3 estudiantes en secSmallId
    for (const st of smallStudents) {
      await pool.query(
        `INSERT INTO enrollments (id, tenant_id, section_id, student_id, subject_id, status, enrolled_at)
         VALUES ($1, $2, $3, $4, $5, 'ENROLLED', $6) ON CONFLICT DO NOTHING;`,
        [`enr_${st.id}`, tenantId, secSmallId, st.id, subjectId, now]
      );
    }

    // Competencia de prueba
    const compId = `cmp_an_${Date.now()}`;
    await pool.query(
      `INSERT INTO competencies (id, tenant_id, subject_id, code, name, description)
       VALUES ($1, $2, $3, 'CMP_TREES', 'Árboles Binarios', 'Manejo de árboles') ON CONFLICT DO NOTHING;`,
      [compId, tenantId, subjectId]
    );

    // Sembrar perfiles con maestría para los estudiantes de la sección grande (promedio 80% -> GREEN)
    for (const st of bigStudents) {
      const prof = LearningProfile.create({
        id: `prof_${st.id}_${secBigId}`,
        tenantId,
        studentId: st.id,
        subjectId,
        sectionId: secBigId,
        competencies: [{ id: compId, code: 'CMP_TREES', name: 'Árboles Binarios' }]
      });
      prof.overallMasteryPercentage = 80;
      await profileRepo.saveProfile(prof);
    }

    // Levantar servidor HTTP de pruebas
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const adminToken = await issueTestAccessToken(pool, {
      sub: adminUser.id,
      tid: tenantId,
      role: 'admin',
      email: adminUser.email
    });

    const teacherToken = await issueTestAccessToken(pool, {
      sub: teacherUser.id,
      tid: tenantId,
      role: 'docente',
      email: teacherUser.email
    });

    // -------------------------------------------------------------
    // PRUEBA 1: Grupo de 3 matriculados (< k=5) => Suprimido
    // -------------------------------------------------------------
    const smallRes = await fetch(`${baseUrl}/api/v1/analytics/section/${secSmallId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(smallRes.status, 200);
    const smallData = await smallRes.json();
    assert.equal(smallData.success, true);
    assert.equal(smallData.isSuppressed, true, 'Sección con 3 estudiantes debe ser suprimida (k < 5)');
    assert.equal(smallData.kAnonymityPassed, false);
    assert.equal(smallData.enrolledCount, 3);
    assert.ok(smallData.message.includes('Reporte suprimido'));

    // -------------------------------------------------------------
    // PRUEBA 2: Grupo de 6 matriculados (>= k=5) => kAnonymityPassed: true, semáforo GREEN
    // -------------------------------------------------------------
    const bigRes = await fetch(`${baseUrl}/api/v1/analytics/section/${secBigId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(bigRes.status, 200);
    const bigData = await bigRes.json();
    assert.equal(bigData.success, true);
    assert.equal(bigData.isSuppressed, false, 'Sección con 6 estudiantes NO debe ser suprimida');
    assert.equal(bigData.kAnonymityPassed, true);
    assert.equal(bigData.enrolledCount, 6);
    assert.equal(bigData.trafficLight, 'GREEN', '80% promedio debe corresponder a semáforo GREEN');
    assert.ok(Array.isArray(bigData.competencies), 'Debe devolver desglose de competencias');
    assert.equal(bigData.competencies[0].code, 'CMP_TREES');

    // -------------------------------------------------------------
    // PRUEBA 3: Admin pidiendo evidencia individual => 403 Forbidden
    // -------------------------------------------------------------
    const indivEvidenceRes = await fetch(`${baseUrl}/api/v1/analytics/evidence/${bigStudents[0].id}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(indivEvidenceRes.status, 403, 'Admin pidiendo evidencia individual debe recibir 403 Forbidden');
    const indivData = await indivEvidenceRes.json();
    assert.ok(indivData.error.includes('administradores solo pueden consultar métricas agregadas'));

    // -------------------------------------------------------------
    // PRUEBA 4: Analíticas institucionales /tenant consolidando cohortes
    // -------------------------------------------------------------
    const tenantRes = await fetch(`${baseUrl}/api/v1/analytics/tenant`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(tenantRes.status, 200);
    const tenantData = await tenantRes.json();
    assert.equal(tenantData.success, true);
    assert.equal(tenantData.isSuppressed, false);
    assert.equal(tenantData.kAnonymityPassed, true);
    assert.ok(tenantData.totalStudents >= 9);
    assert.ok(['GREEN', 'YELLOW', 'RED'].includes(tenantData.trafficLight));
    assert.ok(Array.isArray(tenantData.sections));
    const smallSectionSummary = tenantData.sections.find((s) => s.sectionId === secSmallId);
    assert.ok(smallSectionSummary);
    assert.equal(smallSectionSummary.isSuppressed, true, 'En reporte institucional la sección pequeña también se suprime');

  } finally {
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    await closeDbPool();
  }
});
