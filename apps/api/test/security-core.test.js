import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../dist/server.js';
import { ROUTES } from '../dist/routes/route-registry.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { createSession } from '../dist/security/sessions.js';
import { closeDbPool, getDbPool } from '../dist/db/pool.js';

after(async () => {
  await closeDbPool();
});

test('T037 - Registro de rutas deny-by-default: todas las rutas tienen permiso asignado o son public', () => {
  assert.ok(ROUTES.length > 0, 'Debe haber rutas registradas en el registro de seguridad');

  for (const r of ROUTES) {
    assert.ok(
      r.permission,
      `La ruta ${r.method.toUpperCase()} ${r.path} debe tener permiso definido`
    );
    assert.ok(
      r.permission === 'public' || typeof r.permission === 'string',
      `La ruta ${r.method.toUpperCase()} ${r.path} debe tener permiso válido`
    );
  }
});

test('T037 - Petición anónima a ruta protegida responde 401 UNAUTHORIZED', async () => {
  const res = await request(app)
    .post('/api/authoring/turn')
    .send({ teacherMessage: 'Hola' });

  assert.equal(res.status, 401);
  assert.equal(res.headers['content-type'], 'application/problem+json; charset=utf-8');
  assert.equal(res.body.code, 'UNAUTHORIZED');
});

test('T037 - Petición anónima con cabeceras falsas (x-tenant-id, x-user-id) responde 401', async () => {
  const res = await request(app)
    .get('/api/auth/me')
    .set('x-tenant-id', 'inst_andina')
    .set('x-user-id', 'u_admin')
    .set('x-user-role', 'admin');

  assert.equal(res.status, 401, 'No debe confiar en cabeceras x-*');
  assert.equal(res.body.code, 'UNAUTHORIZED');
});

test('T037 - Rol insuficiente responde 403 FORBIDDEN', async () => {
  // Generar token legítimo para rol estudiante
  await getDbPool().query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES('usr_student_1','inst_andina','security_student@fixture.invalid','Security student','estudiante','local','ACTIVE',$1)
    ON CONFLICT(id) DO NOTHING`,[Date.now()]);
  const studentSession = await createSession(getDbPool(), { tenantId:'inst_andina', userId:'usr_student_1' });
  const studentToken = await signAccessToken({
    sub: 'usr_student_1',
    tid: 'inst_andina',
    role: 'estudiante',
    email: 'estudiante@andina.edu',
    sid: studentSession.session.id
  });

  // Estudiante intentando acceder a ruta de autoría docente
  const res = await request(app)
    .post('/api/authoring/turn')
    .set('Authorization', `Bearer ${studentToken}`)
    .send({ teacherMessage: 'Crear taller' });

  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'FORBIDDEN');
  assert.ok(res.body.detail.includes('Permiso insuficiente'));
});

test('T037 - Usuario con rol y permiso correspondiente accede con éxito', async () => {
  await getDbPool().query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES('usr_teacher_1','inst_andina','security_teacher@fixture.invalid','Security teacher','docente','local','ACTIVE',$1) ON CONFLICT(id) DO NOTHING`,[Date.now()]);
  await getDbPool().query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES('fac_security','inst_andina','SEC','Security') ON CONFLICT DO NOTHING`);
  await getDbPool().query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES('sub_test_security','inst_andina','fac_security','SEC','Security subject',3) ON CONFLICT DO NOTHING`);
  await getDbPool().query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES('period_security','inst_andina','Security period',true,0,9999999999999) ON CONFLICT DO NOTHING`);
  await getDbPool().query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES('section_security','inst_andina','sub_test_security','A','period_security','{}','usr_teacher_1') ON CONFLICT DO NOTHING`);
  // Token legítimo para docente
  const teacherSession = await createSession(getDbPool(), { tenantId:'inst_andina', userId:'usr_teacher_1' });
  const teacherToken = await signAccessToken({
    sub: 'usr_teacher_1',
    tid: 'inst_andina',
    role: 'docente',
    email: 'security_teacher@fixture.invalid',
    sid: teacherSession.session.id
  });

  const res = await request(app)
    .post('/api/authoring/turn')
    .set('Authorization', `Bearer ${teacherToken}`)
    .send({ subjectId: 'sub_test_security', teacherMessage: 'Quiero trabajar fracciones' });

  assert.equal(res.status, 200,JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.agent, 'AuthoringAgent');
});

test('T037 - Ruta pública /api/auth/login es accesible sin token y emite JWT firmado', async () => {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ role: 'docente' });

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(typeof res.body.token === 'string' && res.body.token.split('.').length === 3);

  // Probar acceso a /api/auth/me con el token emitido
  const meRes = await request(app)
    .get('/api/auth/me')
    .set('Authorization', `Bearer ${res.body.token}`);

  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.role, 'docente');
  assert.ok(Array.isArray(meRes.body.roles), 'roles debe ser un arreglo');
  assert.ok(meRes.body.roles.includes('docente'));
  assert.ok(meRes.body.id || meRes.body.userId, 'debe contener id o userId');
  assert.ok(meRes.body.tenantId, 'debe contener tenantId');
  assert.equal(meRes.body.password, undefined, 'no debe exponer password');
  assert.equal(meRes.body.secret, undefined, 'no debe exponer secret');
  assert.equal(meRes.body.kek, undefined, 'no debe exponer kek');
});
