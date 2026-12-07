import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';

test.describe('AD03: administración académica Andina con formularios visibles', () => {
  let harness;
  let runId;
  let accounts;
  let adminCookie;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    runId = `ad03_${Date.now()}`;
    accounts = {
      admin: { id: `${runId}_admin`, email: `${runId}.admin@andina.test`, name: 'Admin AD03' },
      teacher: { id: `${runId}_teacher`, email: `${runId}.teacher@andina.test`, name: 'Docente AD03' },
      student: { id: `${runId}_student`, email: `${runId}.student@andina.test`, name: 'Estudiante AD03' }
    };
    const now = Date.now();
    for (const [role, account] of Object.entries(accounts)) {
      await harness.pool.query(
        `INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
         VALUES ($1, 'inst_andina', $2, $3, $4, 'local', 'ACTIVE', $5);`,
        [account.id, account.email, account.name, role === 'teacher' ? 'docente' : role === 'student' ? 'estudiante' : 'admin', now]
      );
    }
    const token = await signAccessToken({
      sub: accounts.admin.id,
      tid: 'inst_andina',
      role: 'admin',
      email: accounts.admin.email
    });
    await createSession(harness.pool, {
      userId: accounts.admin.id,
      tenantId: 'inst_andina',
      token,
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-AD03'
    });
    adminCookie = { name: 'at', value: token, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
  });

  test.afterAll(async () => {
    if (harness) await harness.stop();
  });

  test('crea/edita facultad, período, materia, sección, matrícula e importación desde la UI y conserva los cambios entre contextos', async ({ browser }) => {
    const contextA = await browser.newContext();
    await contextA.addCookies([adminCookie]);
    const pageA = await contextA.newPage();
    await pageA.goto(`${harness.webUrl}/#/login`);
    await pageA.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await pageA.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await expect(pageA.getByRole('heading', { name: 'Estructura académica' })).toBeVisible();

    const facultyName = `Facultad AD03 ${runId}`;
    await pageA.getByRole('tab', { name: /Facultades/ }).click();
    await pageA.getByRole('button', { name: 'Nueva facultad' }).click();
    let dialog = pageA.getByRole('dialog', { name: 'Nueva facultad' });
    await dialog.locator('input[name="code"]').fill(`NEI_${Date.now()}`);
    await dialog.locator('input[name="name"]').fill(facultyName);

    // La API lenta/fallida mantiene el modal abierto; el reintento exitoso confirma desde servidor.
    await pageA.route('**/api/v1/academic/faculties', async route => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ detail: 'Falla controlada de prueba' }) });
      } else await route.continue();
    });
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(dialog).toBeVisible();
    await expect(pageA.locator('.toast').last()).toContainText('Falla controlada de prueba');
    await pageA.unroute('**/api/v1/academic/faculties');
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(pageA.getByText(facultyName)).toBeVisible();

    const facultyId = await harness.pool.query('SELECT id FROM faculties WHERE tenant_id=$1 AND name=$2;', ['inst_andina', facultyName]);
    expect(facultyId.rowCount).toBe(1);

    // Un segundo contexto lee y edita el registro persistido en el servidor.
    const contextB = await browser.newContext();
    await contextB.addCookies([adminCookie]);
    const pageB = await contextB.newPage();
    await pageB.goto(`${harness.webUrl}/#/login`);
    await pageB.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await pageB.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await pageB.getByRole('tab', { name: /Facultades/ }).click();
    await expect(pageB.getByText(facultyName)).toBeVisible();
    await pageB.locator('tr').filter({ hasText: facultyName }).locator('button[title="Editar"]').click();
    dialog = pageB.getByRole('dialog', { name: 'Editar facultad' });
    const editedFacultyName = `${facultyName} editada`;
    await dialog.locator('input[name="name"]').fill(editedFacultyName);
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(pageB.getByText(editedFacultyName)).toBeVisible();
    await pageA.reload();
    await pageA.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await pageA.getByRole('tab', { name: /Facultades/ }).click();
    await expect(pageA.getByText(editedFacultyName)).toBeVisible();

    const periodName = `${new Date().getFullYear()}-8`;
    await pageA.getByRole('tab', { name: /Períodos/ }).click();
    await pageA.getByRole('button', { name: 'Nuevo período' }).click();
    dialog = pageA.getByRole('dialog', { name: 'Nuevo período' });
    await dialog.locator('input[name="name"]').fill(periodName);
    await dialog.getByRole('button', { name: 'Crear' }).click();
    await expect(pageA.getByText(periodName)).toBeVisible();
    await pageA.locator('tr').filter({ hasText: periodName }).getByRole('button', { name: 'Marcar vigente' }).click();
    await expect(pageA.locator('tr').filter({ hasText: periodName })).toContainText('Vigente');

    const subjectCode = `AD03_${Date.now()}`;
    const subjectName = `Matemáticas AD03 ${runId}`;
    await pageA.getByRole('tab', { name: /Materias/ }).click();
    await pageA.getByRole('button', { name: 'Nueva materia' }).click();
    dialog = pageA.getByRole('dialog', { name: 'Nueva materia' });
    await dialog.locator('input[name="code"]').fill(subjectCode);
    await dialog.locator('input[name="name"]').fill(subjectName);
    await dialog.locator('select[name="facultyId"]').selectOption(facultyId.rows[0].id);
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(pageA.getByText(subjectName)).toBeVisible();

    const editedSubjectName = `${subjectName} editada`;
    await pageA.locator('tr').filter({ hasText: subjectCode }).locator('button[title="Editar"]').click();
    dialog = pageA.getByRole('dialog', { name: 'Editar materia' });
    await dialog.locator('input[name="name"]').fill(editedSubjectName);
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(pageA.getByText(editedSubjectName)).toBeVisible();
    const subjectRow = await harness.pool.query('SELECT id FROM subjects WHERE tenant_id=$1 AND code=$2;', ['inst_andina', subjectCode]);
    expect(subjectRow.rowCount).toBe(1);

    await pageA.getByRole('tab', { name: /Secciones/ }).click();
    await pageA.getByRole('button', { name: 'Nueva sección' }).click();
    dialog = pageA.getByRole('dialog', { name: 'Nueva sección' });
    await dialog.locator('select[name="subjectId"]').selectOption(subjectRow.rows[0].id);
    await dialog.locator('input[name="group"]').fill('AD03-A');
    await dialog.locator('input[name="d_Lun"]').check();
    await dialog.locator('input[name="start"]').fill('08:00');
    await dialog.locator('input[name="end"]').fill('10:00');
    await dialog.locator('input[name="room"]').fill('Aula AD03');
    await dialog.locator('select[name="teacherId"]').selectOption(accounts.teacher.id);
    await dialog.locator('input[name="capacity"]').fill('2');
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(pageA.getByText('AD03-A')).toBeVisible();

    await pageA.locator('tr').filter({ hasText: 'AD03-A' }).locator('button[title="Editar"]').click();
    dialog = pageA.getByRole('dialog', { name: 'Editar sección' });
    await dialog.locator('input[name="group"]').fill('AD03-B');
    await dialog.locator('input[name="room"]').fill('Aula AD03 Editada');
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(pageA.getByText('AD03-B')).toBeVisible();
    const sectionRow = await harness.pool.query(
      'SELECT id,teacher_id,subject_id FROM class_sections WHERE tenant_id=$1 AND subject_id=$2;',
      ['inst_andina', subjectRow.rows[0].id]
    );
    expect(sectionRow.rowCount).toBe(1);
    expect(sectionRow.rows[0].teacher_id).toBe(accounts.teacher.id);

    await pageA.getByRole('tab', { name: /Inscripciones/ }).click();
    await pageA.getByRole('button', { name: 'Inscribir' }).click();
    dialog = pageA.getByRole('dialog', { name: 'Inscribir estudiante' });
    await dialog.locator('select[name="studentId"]').selectOption(accounts.student.id);
    await dialog.locator('select[name="subjectId"]').selectOption(subjectRow.rows[0].id);
    await dialog.getByRole('button', { name: 'Inscribir' }).click();
    await expect(pageA.getByText(accounts.student.name)).toBeVisible();

    await pageA.getByRole('button', { name: 'Importar CSV' }).click();
    dialog = pageA.getByRole('dialog', { name: 'Importar estudiantes (CSV)' });
    const importedEmail = `${runId}.import@andina.edu`;
    await dialog.locator('select[name="subjectId"]').selectOption(subjectRow.rows[0].id);
    await dialog.locator('textarea[name="csv"]').fill(`Estudiante Importado AD03,${importedEmail}`);
    await dialog.getByRole('button', { name: 'Importar' }).click();
    await expect(pageA.locator('.toast').last()).toContainText('1 fila(s) procesadas');

    const persisted = await harness.pool.query(
      `SELECT u.id, COUNT(e.id)::int AS enrollments
       FROM users u LEFT JOIN enrollments e ON e.tenant_id=u.tenant_id AND e.student_id=u.id AND e.subject_id=$3
       WHERE u.tenant_id=$1 AND u.email=$2 GROUP BY u.id;`,
      ['inst_andina', importedEmail, subjectRow.rows[0].id]
    );
    expect(persisted.rowCount).toBe(1);
    expect(persisted.rows[0].enrollments).toBe(1);
    await contextB.close();
    await contextA.close();
  });
});
