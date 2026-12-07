import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import {
  PgTenantRepository,
  PgUserRepository,
  PgAcademicRepository,
  PgAuditRepository
} from '../dist/infrastructure/pg/index.js';
import {
  Tenant,
  User,
  AcademicPeriod,
  Subject,
  ClassSection,
  Enrollment,
  Competency
} from '@plataforma/domain';
import { newId } from '../dist/util/ids.js';

test('T041 - Repositorios Lote 1: Tenant, User, Academic y Audit (CRUD y aislamiento)', async () => {
  await withTestDb(async (pool) => {
    const tenantRepo = new PgTenantRepository(pool);
    const userRepo = new PgUserRepository(pool);
    const academicRepo = new PgAcademicRepository(pool);
    const auditRepo = new PgAuditRepository(pool);

    const now = Date.now();

    // 1. TenantRepository
    const tenantA = new Tenant(
      'tnt_repo_a',
      'slug-a',
      'Colegio Alpha',
      'alpha.edu',
      'MINORS_STRICT_LEY1581',
      true,
      'ACTIVE',
      { name: 'Alpha', color: '#111' },
      { timezone: 'America/Bogota', locale: 'es-CO' },
      now,
      now
    );
    const tenantB = new Tenant(
      'tnt_repo_b',
      'slug-b',
      'Colegio Beta',
      'beta.edu',
      'MINORS_STRICT_LEY1581',
      true,
      'ACTIVE',
      { name: 'Beta', color: '#222' },
      { timezone: 'America/Bogota', locale: 'es-CO' },
      now,
      now
    );

    await tenantRepo.save(tenantA);
    await tenantRepo.save(tenantB);

    const foundA = await tenantRepo.findById('tnt_repo_a');
    assert.equal(foundA?.name, 'Colegio Alpha');
    const foundSlugB = await tenantRepo.findBySlug('slug-b');
    assert.equal(foundSlugB?.id, 'tnt_repo_b');

    // 2. UserRepository
    const userA = new User(
      newId('usr'),
      'tnt_repo_a',
      'profesor@alpha.edu',
      'Profesor Alpha',
      'docente',
      'local',
      'ACTIVE',
      now
    );
    const userB = new User(
      newId('usr'),
      'tnt_repo_b',
      'profesor@beta.edu',
      'Profesor Beta',
      'docente',
      'local',
      'ACTIVE',
      now
    );

    await userRepo.save(userA);
    await userRepo.save(userB);

    // Búsqueda por ID y aislamiento
    const foundUserA = await userRepo.findById('tnt_repo_a', userA.id);
    assert.equal(foundUserA?.email, 'profesor@alpha.edu');

    // Tenant B no debe poder encontrar usuario de Tenant A (aislamiento RLS)
    const crossUser = await userRepo.findById('tnt_repo_b', userA.id);
    assert.equal(crossUser, null, 'Tenant B no debe ver usuarios de Tenant A');

    const usersA = await userRepo.listByTenant('tnt_repo_a');
    assert.equal(usersA.length, 1);
    assert.equal(usersA[0].id, userA.id);

    // 3. AcademicRepository
    // Periodo
    const periodA = new AcademicPeriod(
      newId('prd'),
      'tnt_repo_a',
      '2026-1',
      true,
      now,
      now + 86400000 * 120
    );
    await academicRepo.savePeriod(periodA);
    const foundPeriod = await academicRepo.findPeriodById('tnt_repo_a', periodA.id);
    assert.equal(foundPeriod?.name, '2026-1');

    // Materia (Subject) - requiere faculty_id (insertamos facultad primero para integridad FK)
    await pool.query(`
      INSERT INTO faculties (id, tenant_id, code, name)
      VALUES ('fac_1', 'tnt_repo_a', 'CEX', 'Ciencias Exactas');
    `);

    const subjectA = new Subject(
      newId('sub'),
      'tnt_repo_a',
      'fac_1',
      'MAT101',
      'Matemáticas Fundamentales',
      4
    );
    await academicRepo.saveSubject(subjectA);
    const foundSub = await academicRepo.findSubjectById('tnt_repo_a', subjectA.id);
    assert.equal(foundSub?.name, 'Matemáticas Fundamentales');

    // Sección
    const sectionA = new ClassSection(
      newId('sec'),
      'tnt_repo_a',
      subjectA.id,
      'Grupo A1',
      periodA.id,
      { days: ['LUN', 'MIE'], startTime: '08:00', endTime: '10:00' },
      userA.id,
      35,
      0
    );
    await academicRepo.saveSection(sectionA);
    const foundSec = await academicRepo.findSectionById('tnt_repo_a', sectionA.id);
    assert.equal(foundSec?.groupName, 'Grupo A1');

    // Matrícula (Enrollment)
    const studentA = new User(
      newId('usr'),
      'tnt_repo_a',
      'alumno@alpha.edu',
      'Alumno Alpha',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );
    await userRepo.save(studentA);

    const enrollmentA = new Enrollment(
      newId('enr'),
      'tnt_repo_a',
      studentA.id,
      subjectA.id,
      sectionA.id,
      'ACTIVE',
      now
    );
    await academicRepo.saveEnrollment(enrollmentA);
    const enrList = await academicRepo.listEnrollmentsByStudent('tnt_repo_a', studentA.id);
    assert.equal(enrList.length, 1);
    assert.equal(enrList[0].subjectId, subjectA.id);

    // Competencia
    const compA = new Competency(
      newId('cmp'),
      'tnt_repo_a',
      subjectA.id,
      'Razonamiento Cuantitativo',
      'Capacidad de formular y resolver problemas formales'
    );
    await academicRepo.saveCompetency(compA);
    const compList = await academicRepo.listCompetenciesBySubject('tnt_repo_a', subjectA.id);
    assert.equal(compList.length, 1);
    assert.equal(compList[0].name, 'Razonamiento Cuantitativo');

    // 4. AuditRepository (append-only)
    const eventId = newId('aud');
    await auditRepo.append({
      id: eventId,
      tenantId: 'tnt_repo_a',
      actorId: userA.id,
      actorRole: 'docente',
      action: 'WORKSHOP_PUBLISHED',
      entity: 'workshop',
      entityId: 'w_1',
      correlationId: 'req_123',
      timestamp: now,
      metadata: { version: 1 }
    });

    const auditList = await auditRepo.listByTenant('tnt_repo_a');
    assert.equal(auditList.length, 1);
    assert.equal(auditList[0].action, 'WORKSHOP_PUBLISHED');

    // Tenant B no debe ver auditoría de Tenant A
    const auditListB = await auditRepo.listByTenant('tnt_repo_b');
    assert.equal(auditListB.length, 0, 'Tenant B no debe ver eventos de auditoría de Tenant A');
  });
});
