import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { createSession, rotateSession } from '../dist/security/sessions.js';
import { assertDisposableDatabase } from './helpers/db.js';
import { config } from '../dist/config.js';
import { can } from '@plataforma/domain';

after(async () => {
  await closeDbPool();
});

test('S12 - Matriz de seguridad con recursos existentes: dos tenants, dos docentes y dos alumnos', async () => {
  assertDisposableDatabase(config.DATABASE_URL);
  const pool = getDbPool();
  const now = Date.now();

  const tenantAlpha = `tnt_sm_a_${now}`;
  const tenantBeta = `tnt_sm_b_${now}`;

  // Limpieza inicial defensiva
  await pool.query('DELETE FROM files WHERE id IN ($1, $2, $3);', ['file_sm_a1', 'file_sm_a2', 'file_sm_b1']);

  try {
    // 1. Sembrar dos Tenants (Tenant Alpha y Tenant Beta)
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES 
        ($1, 'Tenant Alpha SM', 'tnt-sm-a', 'alpha.test', 'ACTIVE', $3, $3),
        ($2, 'Tenant Beta SM', 'tnt-sm-b', 'beta.test', 'ACTIVE', $3, $3);
    `, [tenantAlpha, tenantBeta, now]);

    // 2. Sembrar Usuarios: 2 docentes y 2 alumnos en Alpha, 1 docente y 1 alumno en Beta
    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES 
        ('doc_sm_a1', $1, 'docente1@alpha.edu', 'Profesor A1', 'TEACHER', 'ACTIVE', $3),
        ('doc_sm_a2', $1, 'docente2@alpha.edu', 'Profesor A2', 'TEACHER', 'ACTIVE', $3),
        ('est_sm_a1', $1, 'alumno1@alpha.edu', 'Estudiante A1', 'STUDENT', 'ACTIVE', $3),
        ('est_sm_a2', $1, 'alumno2@alpha.edu', 'Estudiante A2', 'STUDENT', 'ACTIVE', $3),
        ('doc_sm_b1', $2, 'docente1@beta.edu', 'Profesor B1', 'TEACHER', 'ACTIVE', $3),
        ('est_sm_b1', $2, 'alumno1@beta.edu', 'Estudiante B1', 'STUDENT', 'ACTIVE', $3),
        ('adm_sm_a1', $1, 'admin1@alpha.edu', 'Admin A1', 'ADMIN', 'ACTIVE', $3);
    `, [tenantAlpha, tenantBeta, now]);

    // 3. Sembrar Facultades, Periodos y Materias
    await pool.query(`
      INSERT INTO faculties (id, tenant_id, code, name)
      VALUES 
        ('fac_sm_a', $1, 'ING-A', 'Facultad de Ingeniería Alpha'),
        ('fac_sm_b', $2, 'ING-B', 'Facultad de Ingeniería Beta');
    `, [tenantAlpha, tenantBeta]);

    await pool.query(`
      INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
      VALUES 
        ('per_sm_a', $1, '2026-A', TRUE, $3, $4),
        ('per_sm_b', $2, '2026-B', TRUE, $3, $4);
    `, [tenantAlpha, tenantBeta, now - 10000, now + 1000000]);

    await pool.query(`
      INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
      VALUES 
        ('sub_sm_a1', $1, 'fac_sm_a', 'MAT-101', 'Cálculo Diferencial', 3),
        ('sub_sm_a2', $1, 'fac_sm_a', 'FIS-101', 'Física Mecánica', 3),
        ('sub_sm_b1', $2, 'fac_sm_b', 'PROG-101', 'Programación I', 3);
    `, [tenantAlpha, tenantBeta]);

    // 4. Sembrar Secciones
    await pool.query(`
      INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
      VALUES 
        ('sec_sm_a1', $1, 'sub_sm_a1', 'Grupo 101', 'per_sm_a', '[]', 'doc_sm_a1'),
        ('sec_sm_a2', $1, 'sub_sm_a2', 'Grupo 201', 'per_sm_a', '[]', 'doc_sm_a2'),
        ('sec_sm_b1', $2, 'sub_sm_b1', 'Grupo B01', 'per_sm_b', '[]', 'doc_sm_b1');
    `, [tenantAlpha, tenantBeta]);

    // 5. Matricular Estudiantes: est_a1 en sec_a1, est_a2 en sec_a2, est_b1 en sec_b1
    await pool.query(`
      INSERT INTO enrollments (id, tenant_id, student_id, subject_id, section_id, status, enrolled_at)
      VALUES 
        ('enr_sm_a1', $1, 'est_sm_a1', 'sub_sm_a1', 'sec_sm_a1', 'ACTIVE', $3),
        ('enr_sm_a2', $1, 'est_sm_a2', 'sub_sm_a2', 'sec_sm_a2', 'ACTIVE', $3),
        ('enr_sm_b1', $2, 'est_sm_b1', 'sub_sm_b1', 'sec_sm_b1', 'ACTIVE', $3);
    `, [tenantAlpha, tenantBeta, now]);

    // 6. Sembrar Archivos Reales en la base de datos
    await pool.query(`
      INSERT INTO files (id, tenant_id, uploaded_by, filename, mime_type, size_bytes, storage_key, created_at)
      VALUES 
        ('file_sm_a1', $1, 'doc_sm_a1', 'guia_calculo_doc1.pdf', 'application/pdf', 1024, 'key_blob_a1', $3),
        ('file_sm_a2', $1, 'doc_sm_a2', 'parcial_fisica_doc2.pdf', 'application/pdf', 2048, 'key_blob_a2', $3),
        ('file_sm_b1', $2, 'doc_sm_b1', 'lab_prog_beta.pdf', 'application/pdf', 4096, 'key_blob_b1', $3);
    `, [tenantAlpha, tenantBeta, now]);

    // 7. Firmar JWTs legítimos para los 6 actores
    const [sessionDocA1,sessionDocA2,sessionEstA1,sessionEstA2,sessionDocB1,sessionEstB1] = await Promise.all([
      createSession(pool,{tenantId:tenantAlpha,userId:'doc_sm_a1'}),
      createSession(pool,{tenantId:tenantAlpha,userId:'doc_sm_a2'}),
      createSession(pool,{tenantId:tenantAlpha,userId:'est_sm_a1'}),
      createSession(pool,{tenantId:tenantAlpha,userId:'est_sm_a2'}),
      createSession(pool,{tenantId:tenantBeta,userId:'doc_sm_b1'}),
      createSession(pool,{tenantId:tenantBeta,userId:'est_sm_b1'})
    ]);
    const tokenDocA1 = await signAccessToken({ sub: 'doc_sm_a1', tid: tenantAlpha, role: 'docente', sid:sessionDocA1.session.id });
    const tokenDocA2 = await signAccessToken({ sub: 'doc_sm_a2', tid: tenantAlpha, role: 'docente', sid:sessionDocA2.session.id });
    const tokenEstA1 = await signAccessToken({ sub: 'est_sm_a1', tid: tenantAlpha, role: 'estudiante', sid:sessionEstA1.session.id });
    const tokenEstA2 = await signAccessToken({ sub: 'est_sm_a2', tid: tenantAlpha, role: 'estudiante', sid:sessionEstA2.session.id });
    const tokenDocB1 = await signAccessToken({ sub: 'doc_sm_b1', tid: tenantBeta, role: 'docente', sid:sessionDocB1.session.id });
    const tokenEstB1 = await signAccessToken({ sub: 'est_sm_b1', tid: tenantBeta, role: 'estudiante', sid:sessionEstB1.session.id });

    // =========================================================================
    // I. ANÓNIMO => 401 UNAUTHORIZED en rutas protegidas
    // =========================================================================
    const anonAuthoring = await request(app).get('/api/authoring/workshops');
    assert.equal(anonAuthoring.status, 401, 'Anónimo en autoría debe responder 401');

    const anonFiles = await request(app).get('/api/v1/files/meta/file_sm_a1');
    assert.equal(anonFiles.status, 401, 'Anónimo en files/meta debe responder 401');

    const anonInsight = await request(app).get('/api/v1/insight/cohort/section/sec_sm_a1');
    assert.equal(anonInsight.status, 401, 'Anónimo en cohort insight debe responder 401');

    // =========================================================================
    // II. ROL INSUFICIENTE => 403 FORBIDDEN
    // =========================================================================
    // Alumno intentando acceder a autoría docente
    const estAuthoring = await request(app)
      .get('/api/authoring/workshops')
      .set('Authorization', `Bearer ${tokenEstA1}`);
    assert.equal(estAuthoring.status, 403, 'Alumno accediendo a autoría debe recibir 403');

    // Alumno intentando consultar analíticas de cohorte institucional
    const estCohort = await request(app)
      .get('/api/v1/insight/cohort/section/sec_sm_a1')
      .set('Authorization', `Bearer ${tokenEstA1}`);
    assert.equal(estCohort.status, 403, 'Alumno accediendo a analíticas de cohorte debe recibir 403');

    // Alumno intentando crear materia en catálogo institucional
    const estCreateSubject = await request(app)
      .post('/api/v1/academic/subjects')
      .set('Authorization', `Bearer ${tokenEstA1}`)
      .send({ code: 'HACK-101', name: 'Materia Ilegal' });
    assert.equal(estCreateSubject.status, 403, 'Alumno intentando crear materia debe recibir 403');

    // =========================================================================
    // III. RECURSO AJENO EXISTENTE => 404 NOT_FOUND (Anti-IDOR y multi-tenant)
    // =========================================================================
    // 1. Docente A2 intentando consultar cohorte de la sección de Docente A1 (sec_sm_a1) en su mismo tenant => 404
    const docA2ForeignSection = await request(app)
      .get('/api/v1/insight/cohort/section/sec_sm_a1')
      .set('Authorization', `Bearer ${tokenDocA2}`);
    assert.equal(
      docA2ForeignSection.status,
      404,
      'Docente A2 consultando sección de Docente A1 debe recibir 404 NOT_FOUND'
    );

    // 2. Docente B1 (otro tenant) intentando consultar sec_sm_a1 => 404
    const docB1CrossTenantSection = await request(app)
      .get('/api/v1/insight/cohort/section/sec_sm_a1')
      .set('Authorization', `Bearer ${tokenDocB1}`);
    assert.equal(
      docB1CrossTenantSection.status,
      404,
      'Docente de otro tenant consultando sección ajena debe recibir 404 NOT_FOUND'
    );

    // 3. Estudiante A2 intentando consultar el perfil de Estudiante A1 => 404
    const estA2ForeignProfile = await request(app)
      .get('/api/v1/insight/student/est_sm_a1')
      .set('Authorization', `Bearer ${tokenEstA2}`);
    assert.equal(
      estA2ForeignProfile.status,
      404,
      'Estudiante A2 intentando consultar progreso de Estudiante A1 debe recibir 404 NOT_FOUND'
    );

    // 4. Estudiante B1 (otro tenant) intentando consultar perfil de Estudiante A1 => 404
    const estB1CrossTenantProfile = await request(app)
      .get('/api/v1/insight/student/est_sm_a1')
      .set('Authorization', `Bearer ${tokenEstB1}`);
    assert.equal(
      estB1CrossTenantProfile.status,
      404,
      'Estudiante de otro tenant consultando perfil ajeno debe recibir 404 NOT_FOUND'
    );

    // =========================================================================
    // IV. IDs VÁLIDOS DE ARCHIVOS AJENOS NO GENERAN ENLACES => 404 NOT_FOUND
    // =========================================================================
    // 1. Docente A2 pide metadatos y URL firmada del archivo existente de Docente A1 (file_sm_a1)
    const docA2ForeignFile = await request(app)
      .get('/api/v1/files/meta/file_sm_a1')
      .set('Authorization', `Bearer ${tokenDocA2}`);
    assert.equal(
      docA2ForeignFile.status,
      404,
      'ID válido de archivo de otro docente no debe generar enlace ni metadatos (404)'
    );

    // 2. Estudiante A1 pide metadatos del archivo de Docente A1 (file_sm_a1)
    const estA1ForeignFile = await request(app)
      .get('/api/v1/files/meta/file_sm_a1')
      .set('Authorization', `Bearer ${tokenEstA1}`);
    assert.equal(
      estA1ForeignFile.status,
      404,
      'Estudiante no debe generar enlace de archivo docente ajeno (404)'
    );

    // 3. Usuario de otro tenant (Docente B1) pide file_sm_a1 => 404
    const docB1CrossTenantFile = await request(app)
      .get('/api/v1/files/meta/file_sm_a1')
      .set('Authorization', `Bearer ${tokenDocB1}`);
    assert.equal(
      docB1CrossTenantFile.status,
      404,
      'Usuario de otro tenant pidiendo archivo ajeno debe recibir 404'
    );

    // 4. Docente A1 como legítimo propietario solicita file_sm_a1 => 200 OK con enlace firmado
    const docA1OwnFile = await request(app)
      .get('/api/v1/files/meta/file_sm_a1')
      .set('Authorization', `Bearer ${tokenDocA1}`);
    assert.equal(docA1OwnFile.status, 200, 'Propietario legítimo debe recibir 200 OK');
    assert.equal(docA1OwnFile.body.success, true);
    assert.ok(typeof docA1OwnFile.body.file.downloadUrl === 'string');
    assert.ok(docA1OwnFile.body.file.downloadUrl.includes('/api/v1/files/download/file_sm_a1'));

    // =========================================================================
    // V. Sesión activa, cambio de rol y baja invalidan access y refresh tokens
    // =========================================================================
    const teacherSession = await createSession(pool, { tenantId: tenantAlpha, userId: 'doc_sm_a1' });
    const teacherSessionToken = await signAccessToken({
      sub: 'doc_sm_a1', tid: tenantAlpha, role: 'docente', sid: teacherSession.session.id
    });
    const adminSession = await createSession(pool, { tenantId: tenantAlpha, userId: 'adm_sm_a1' });
    const adminSessionToken = await signAccessToken({
      sub: 'adm_sm_a1', tid: tenantAlpha, role: 'admin', sid: adminSession.session.id
    });

    assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${teacherSessionToken}`)).status, 200);
    const changedRole = await request(app)
      .put('/api/v1/academic/users/doc_sm_a1/role')
      .set('Authorization', `Bearer ${adminSessionToken}`)
      .send({ role: 'estudiante' });
    assert.equal(changedRole.status, 200);
    assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${teacherSessionToken}`)).status, 401);
    await assert.rejects(
      () => rotateSession(pool, { tenantId: tenantAlpha, rawRefreshToken: teacherSession.rawRefreshToken }),
      (error) => error.code === 'TOKEN_REUSE_DETECTED'
    );

    const studentSession = await createSession(pool, { tenantId: tenantAlpha, userId: 'est_sm_a1' });
    const studentSessionToken = await signAccessToken({
      sub: 'est_sm_a1', tid: tenantAlpha, role: 'estudiante', sid: studentSession.session.id
    });
    assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${studentSessionToken}`)).status, 200);
    const deactivated = await request(app)
      .delete('/api/v1/academic/users/est_sm_a1')
      .set('Authorization', `Bearer ${adminSessionToken}`);
    assert.equal(deactivated.status, 200);
    assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${studentSessionToken}`)).status, 401);
    await assert.rejects(
      () => rotateSession(pool, { tenantId: tenantAlpha, rawRefreshToken: studentSession.rawRefreshToken }),
      (error) => error.code === 'TOKEN_REUSE_DETECTED'
    );
  } finally {
    // Limpieza de datos sembrados
    await pool.query('DELETE FROM files WHERE id IN ($1, $2, $3);', ['file_sm_a1', 'file_sm_a2', 'file_sm_b1']);
    await pool.query('DELETE FROM enrollments WHERE id IN ($1, $2, $3);', ['enr_sm_a1', 'enr_sm_a2', 'enr_sm_b1']);
    await pool.query('DELETE FROM class_sections WHERE id IN ($1, $2, $3);', ['sec_sm_a1', 'sec_sm_a2', 'sec_sm_b1']);
    await pool.query('DELETE FROM subjects WHERE id IN ($1, $2, $3);', ['sub_sm_a1', 'sub_sm_a2', 'sub_sm_b1']);
    await pool.query('DELETE FROM academic_periods WHERE id IN ($1, $2);', ['per_sm_a', 'per_sm_b']);
    await pool.query('DELETE FROM faculties WHERE id IN ($1, $2);', ['fac_sm_a', 'fac_sm_b']);
    await pool.query('DELETE FROM users WHERE tenant_id IN ($1, $2);', [tenantAlpha, tenantBeta]);
    await pool.query('DELETE FROM tenants WHERE id IN ($1, $2);', [tenantAlpha, tenantBeta]);
  }
});

test('IA01b-T01 - El permiso de escritura institucional desaparece y el rechazo legacy es estable por rol y alias', async () => {
  assertDisposableDatabase(config.DATABASE_URL);
  const pool = getDbPool();
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const tenantId = `tnt_ia01b_${suffix}`;
  const adminId = `adm_ia01b_${suffix}`;
  const teacherId = `tch_ia01b_${suffix}`;
  const studentId = `std_ia01b_${suffix}`;
  const now = Date.now();
  let sessions = [];

  try {
    await pool.query(`INSERT INTO tenants(id,name,slug,domain,status,created_at,updated_at)
      VALUES($1,'Tenant IA01b','ia01b-'||$2,'ia01b.test','ACTIVE',$3,$3)`, [tenantId, suffix, now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,status,created_at)
      VALUES($1,$4,$5,'Admin IA01b','ADMIN','ACTIVE',$7),
            ($2,$4,$6,'Docente IA01b','TEACHER','ACTIVE',$7),
            ($3,$4,$8,'Estudiante IA01b','STUDENT','ACTIVE',$7)`,
    [adminId, teacherId, studentId, tenantId, `admin-${suffix}@ia01b.test`, `docente-${suffix}@ia01b.test`, now, `estudiante-${suffix}@ia01b.test`]);

    const [adminSession, teacherSession, studentSession] = await Promise.all([
      createSession(pool, { tenantId, userId: adminId }),
      createSession(pool, { tenantId, userId: teacherId }),
      createSession(pool, { tenantId, userId: studentId })
    ]);
    sessions = [adminSession.session.id, teacherSession.session.id, studentSession.session.id];
    const [adminToken, teacherToken, studentToken] = await Promise.all([
      signAccessToken({ sub: adminId, tid: tenantId, role: 'ADMIN', sid: adminSession.session.id }),
      signAccessToken({ sub: teacherId, tid: tenantId, role: 'TEACHER', sid: teacherSession.session.id }),
      signAccessToken({ sub: studentId, tid: tenantId, role: 'STUDENT', sid: studentSession.session.id })
    ]);

    assert.equal(can({ userId: adminId, tenantId, role: 'ADMIN' }, 'ai_config:read'), true);
    assert.equal(can({ userId: adminId, tenantId, role: 'ADMIN' }, 'ai_config:write'), false,
      'El alias ADMIN no conserva permiso de escritura institucional');
    assert.equal(can({ userId: teacherId, tenantId, role: 'TEACHER' }, 'ai_config:write'), false);

    const anonymous = await request(app).put('/api/v1/ai/config').send({});
    assert.equal(anonymous.status, 401, 'Sin sesión el rechazo es UNAUTHORIZED');

    const incompleteAdmin = await request(app).put('/api/v1/ai/config')
      .set('Authorization', `Bearer ${adminToken}`).send({});
    assert.equal(incompleteAdmin.status, 403);
    assert.equal(incompleteAdmin.body.code, 'PLATFORM_ADMIN_REQUIRED', 'El cuerpo incompleto no cambia el rechazo del administrador');

    const teacherLegacy = await request(app).post('/api/v1/ai/test-connection')
      .set('Authorization', `Bearer ${teacherToken}`).send({ providerName: 'deepseek' });
    assert.equal(teacherLegacy.status, 403);
    assert.equal(teacherLegacy.body.code, 'PLATFORM_ADMIN_REQUIRED');

    const studentLegacy = await request(app).put('/api/v1/ai/config')
      .set('Authorization', `Bearer ${studentToken}`).send({});
    assert.equal(studentLegacy.status, 403);
    assert.equal(studentLegacy.body.code, 'FORBIDDEN', 'El estudiante conserva la denegación RBAC genérica');

    const deprecatedAlias = await request(app).put('/api/ai/config')
      .set('Authorization', `Bearer ${adminToken}`).send({ activeProvider: 'openai' });
    assert.equal(deprecatedAlias.status, 403);
    assert.equal(deprecatedAlias.body.code, 'PLATFORM_ADMIN_REQUIRED');
    assert.match(deprecatedAlias.headers.deprecation || '', /deprecated/i);

    const unsupportedPatch = await request(app).patch('/api/v1/ai/config')
      .set('Authorization', `Bearer ${adminToken}`).send({ activeProvider: 'openai' });
    assert.equal(unsupportedPatch.status, 404, 'La ruta tenant no incorpora un writer PATCH');

    const rows = await pool.query('SELECT count(*)::int AS count FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]);
    assert.equal(rows.rows[0].count, 0, 'Las denegaciones no crean configuración institucional');
  } finally {
    await pool.query('DELETE FROM audit_events WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM auth_sessions WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE tenant_id=$1', [tenantId]).catch(() => {});
    await pool.query('DELETE FROM tenants WHERE id=$1', [tenantId]).catch(() => {});
  }
});
