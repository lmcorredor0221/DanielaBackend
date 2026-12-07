import test from 'node:test';
import assert from 'node:assert/strict';
import { withMtFixture } from './helpers/mt-fixture.js';
import { parseCsv } from '../src/application/roster-import.ts';

test('MT00a-T02 Importación de matrículas aislada y autenticada por sesión', async t => {
  const { cleanup } = await withMtFixture(async fixture => {
    const { apiPool: pool, baseUrl, tenants, actors, tokens, academic, assertTenantContext } = fixture;
    const auth = token => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
    const csvCode = academic.subjectCode;
    const sectionCode = academic.sectionCode;

    await t.test('IM01a-T02 el adaptador legacy comparte parser y conserva sectionCode/ssoGroups', () => {
      const [row] = parseCsv('email,name,sectionCode,ssoGroups\nteacher@mt-a.test,Teacher,SEC-1,faculty_staff');
      assert.deepEqual(row, { email: 'teacher@mt-a.test', name: 'Teacher', sectionCode: 'SEC-1', ssoGroups: 'faculty_staff' });
      assert.throws(() => parseCsv('email,name,oid\nteacher@mt-a.test,Teacher,opaque-id'), /no está permitido/);
    });

    await t.test('MT00a-T02a dry-run informa sin persistir', async () => {
      const csv = `email,name,role,subjectCode,sectionCode,ssoGroups\nstudent-dry-${academic.periodA1.slice(-8)}@mt-a.test,Dry Student,estudiante,${csvCode},${sectionCode},students`;
      const res = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
        method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: csv, dryRun: true })
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.dryRun, true);
      assert.equal(data.totalRows, 1);
      assert.equal(data.createdUsers, 1);
      assert.equal(data.createdEnrollments, 1);
      assert.equal(data.failedRows, 0);
      const persisted = await assertTenantContext(tenants.A, client => client.query(
        'SELECT id FROM users WHERE tenant_id=$1 AND email LIKE $2', [tenants.A, 'student-dry-%@mt-a.test']
      ));
      assert.equal(persisted.rowCount, 0, 'dry-run no debe insertar usuarios');
    });

    await t.test('MT00a-T02b importa usuarios y matrículas; repetir es idempotente', async () => {
      const csv = `email,name,ssoGroups,subjectCode,sectionCode\nteacher-${academic.periodA1.slice(-8)}@mt-a.test,Teacher,faculty_staff,${csvCode},${sectionCode}\nstudent-one-${academic.periodA1.slice(-8)}@mt-a.test,Student One,students_eng,${csvCode},${sectionCode}\nstudent-two-${academic.periodA1.slice(-8)}@mt-a.test,Student Two,students_eng,${csvCode},${sectionCode}`;
      const groupRoleMappings = { faculty_staff: 'docente', students_eng: 'estudiante' };
      const invoke = () => fetch(`${baseUrl}/api/v1/academic/roster/import`, {
        method: 'POST', headers: auth(tokens.adminA),
        body: JSON.stringify({ csvContent: csv, dryRun: false, groupRoleMappings })
      });

      const first = await invoke();
      assert.equal(first.status, 200);
      const firstData = await first.json();
      assert.equal(firstData.success, true);
      assert.equal(firstData.createdUsers, 3);
      assert.equal(firstData.createdEnrollments, 2);
      assert.equal(firstData.failedRows, 0);

      const importedTeacher = await assertTenantContext(tenants.A, client => client.query(
        'SELECT role FROM users WHERE tenant_id=$1 AND email=$2', [tenants.A, `teacher-${academic.periodA1.slice(-8)}@mt-a.test`]
      ));
      assert.equal(importedTeacher.rows[0]?.role, 'docente');

      const second = await invoke();
      assert.equal(second.status, 200);
      const secondData = await second.json();
      assert.equal(secondData.success, true);
      assert.equal(secondData.createdUsers, 0);
      assert.equal(secondData.existingUsers, 3);
      assert.equal(secondData.createdEnrollments, 0);
      assert.equal(secondData.existingEnrollments, 2);

      const persisted = await assertTenantContext(tenants.A, client => client.query(
        "SELECT count(*)::int AS count FROM users WHERE tenant_id=$1 AND email LIKE $2",
        [tenants.A, `student-%-${academic.periodA1.slice(-8)}@mt-a.test`]
      ));
      assert.equal(persisted.rows[0].count, 2);
    });

    await t.test('MT00a-T02c filas inválidas se reportan y no descartan filas válidas', async () => {
      const suffix = academic.periodA1.slice(-8);
      const csv = `email,name,role,subjectCode,sectionCode\nstudent-valid-${suffix}@mt-a.test,Valid Student,estudiante,${csvCode},${sectionCode}\nnot-an-email,Invalid Email,estudiante,${csvCode},${sectionCode}\nstudent-wrong-subject-${suffix}@mt-a.test,Wrong Subject,estudiante,NOT_FOUND,${sectionCode}\nstudent-valid-two-${suffix}@mt-a.test,Valid Student Two,estudiante,${csvCode},${sectionCode}`;
      const res = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
        method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: csv, dryRun: false })
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.totalRows, 4);
      assert.equal(data.successfulRows, 2);
      assert.equal(data.failedRows, 2);
      assert.ok(data.errors.length >= 2);
      assert.ok(data.errors.some(error => error.row === 3 && error.field === 'email'));
      assert.ok(data.errors.some(error => error.row === 4 && error.field === 'subjectCode'));
      const valid = await assertTenantContext(tenants.A, client => client.query(
        'SELECT email FROM users WHERE tenant_id=$1 AND email = ANY($2::varchar[])',
        [tenants.A, [`student-valid-${suffix}@mt-a.test`, `student-valid-two-${suffix}@mt-a.test`]]
      ));
      assert.equal(valid.rowCount, 2);
    });

    await t.test('MT00a-T02d RBAC rechaza docente y estudiante con sesión válida', async () => {
      const csvContent = 'email,name\nnew-user@mt-a.test,New User';
      for (const key of ['teacherA', 'studentA']) {
        const res = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
          method: 'POST', headers: auth(tokens[key]), body: JSON.stringify({ csvContent })
        });
        assert.equal(res.status, 403, `${actors[key].role} debe recibir 403`);
      }
    });

    await t.test('ID04-T03 CSV no asigna admin y no modifica una cuenta con rol local distinto', async () => {
      const suffix = academic.periodA1.slice(-8);
      const importedTeacherEmail = `teacher-${suffix}@mt-a.test`;
      const adminCsv = `email,name,role\nforbidden-admin-${suffix}@mt-a.test,Forbidden Admin,admin`;
      const adminRow = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
        method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: adminCsv })
      });
      assert.equal(adminRow.status, 200);
      const adminResult = await adminRow.json();
      assert.equal(adminResult.failedRows, 1);
      assert.equal(adminResult.createdUsers, 0);
      assert.equal(adminResult.errors[0].field, 'role');
      const adminNotCreated = await assertTenantContext(tenants.A, client => client.query(
        'SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND email=$2', [tenants.A, `forbidden-admin-${suffix}@mt-a.test`]
      ));
      assert.equal(adminNotCreated.rows[0].n, 0);

      const conflictingCsv = `email,name,role\n${importedTeacherEmail},Teacher,estudiante`;
      const conflict = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
        method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: conflictingCsv })
      });
      assert.equal(conflict.status, 200);
      const conflictResult = await conflict.json();
      assert.equal(conflictResult.failedRows, 1);
      assert.equal(conflictResult.errors[0].field, 'role');
      assert.match(conflictResult.errors[0].message, /rol diferente/);
      const preservedRole = await assertTenantContext(tenants.A, client => client.query(
        'SELECT role FROM users WHERE tenant_id=$1 AND email=$2', [tenants.A, importedTeacherEmail]
      ));
      assert.equal(preservedRole.rows[0]?.role, 'docente');

      for (const options of [
        { defaultRole: 'admin' },
        { groupRoleMappings: { adminGroup: 'admin' } }
      ]) {
        const rejectedOptions = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
          method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: 'email,name\nvalid@example.test,Valid User', ...options })
        });
        assert.equal(rejectedOptions.status, 400, 'el contrato HTTP debe impedir opciones que asignen admin');
      }
    });

    await t.test('IM03b-T01 ACTIVE bloquea la aplicación legacy sin writes y PREPARING exige el contexto de vista previa', async () => {
      const setOfferingMode = mode => assertTenantContext(tenants.A, client => client.query(
        `INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
         VALUES($1,$2,1,$3) ON CONFLICT(tenant_id) DO UPDATE
         SET offering_mode=EXCLUDED.offering_mode,offering_revision=EXCLUDED.offering_revision,updated_at=EXCLUDED.updated_at`,
        [tenants.A, mode, Date.now()]
      ));
      const suffix = academic.periodA1.slice(-8);
      const activeEmail = `legacy-active-${suffix}@mt-a.test`;
      const preparingEmail = `legacy-preparing-${suffix}@mt-a.test`;
      const csvFor = email => `email,name,role,subjectCode,sectionCode\n${email},Legacy Guard,estudiante,${csvCode},${sectionCode}`;
      try {
        await setOfferingMode('ACTIVE');
        const active = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
          method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: csvFor(activeEmail), dryRun: false })
        });
        assert.equal(active.status, 409);
        assert.equal((await active.json()).code, 'ROSTER_PREVIEW_REQUIRED');
        const activeWrites = await assertTenantContext(tenants.A, client => client.query(
          `SELECT (SELECT count(*)::int FROM users WHERE tenant_id=$1 AND email=$2) AS users,
                  (SELECT count(*)::int FROM enrollments e JOIN users u ON u.tenant_id=e.tenant_id AND u.id=e.student_id WHERE e.tenant_id=$1 AND u.email=$2) AS enrollments`,
          [tenants.A, activeEmail]
        ));
        assert.deepEqual(activeWrites.rows[0], { users: 0, enrollments: 0 });

        await setOfferingMode('PREPARING');
        const preparing = await fetch(`${baseUrl}/api/v1/academic/roster/import`, {
          method: 'POST', headers: auth(tokens.adminA), body: JSON.stringify({ csvContent: csvFor(preparingEmail), dryRun: false })
        });
        assert.equal(preparing.status, 409);
        assert.equal((await preparing.json()).code, 'OFFERING_NOT_ACTIVE');
        const preparingWrites = await assertTenantContext(tenants.A, client => client.query(
          'SELECT count(*)::int AS count FROM users WHERE tenant_id=$1 AND email=$2', [tenants.A, preparingEmail]
        ));
        assert.equal(preparingWrites.rows[0].count, 0);
      } finally {
        await setOfferingMode('LEGACY');
      }
    });

    // Guard against accidental fixture drift into a fixed/operational tenant.
    assert.ok(tenants.A.startsWith('mt_a_'));
    assert.ok(tenants.B.startsWith('mt_b_'));
    assert.notEqual(actors.adminA.tenantId, actors.adminB.tenantId);
    assert.ok(pool);
  });

  assert.equal(cleanup.deletedFixtureTenants, 2);
  for (const counts of Object.values(cleanup.residuals)) {
    assert.deepEqual(counts, { users: 0, periods: 0, auth_sessions: 0, faculties: 0, subjects: 0, class_sections: 0 });
  }
});
