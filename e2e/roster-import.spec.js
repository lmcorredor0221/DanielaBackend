import crypto from 'node:crypto';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { withTenant } from '../apps/api/dist/db/tenant-context.js';
import { RosterImportService } from '../apps/api/dist/application/roster-import.service.js';

const unique = prefix => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
const csvFile = (email, name, headers = 'email,name') => ({
  name: 'usuarios.csv', mimeType: 'text/csv', buffer: Buffer.from(`${headers}\n${email},${name}\n`, 'utf8')
});

test.describe('IM03a: importación de usuarios desde la interfaz admin', () => {
  let harness, tenantId, adminId, adminToken, cookie;
  let subjectId, subjectCode, activeOfferId, alternateOfferId, preparingOfferId;
  let periodIds;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    tenantId = unique('mt_im03b');
    adminId = `usr_admin_${tenantId}`;
    await harness.ensureTenant(tenantId);
    adminToken = await harness.createSessionToken({
      tenantId, userId: adminId, email: `admin@${tenantId}.test`, role: 'admin', name: 'Admin IM03a'
    });
    const now = Date.now();
    const facultyId = `fac_${tenantId}`;
    subjectId = `sub_${tenantId}`;
    subjectCode = `MAT_${tenantId.toUpperCase()}`;
    periodIds = [`per_a_${tenantId}`, `per_b_${tenantId}`, `per_p_${tenantId}`];
    activeOfferId = `off_a_${tenantId}`;
    alternateOfferId = `off_b_${tenantId}`;
    preparingOfferId = `off_p_${tenantId}`;
    await withTenant(harness.pool, tenantId, async client => {
      await client.query('INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,\'ACTIVE\',7,$2)', [tenantId, now]);
      await client.query('INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,$3,$4)', [facultyId, tenantId, 'Facultad IM03a', `FC_${tenantId}`]);
      await client.query('INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$3,TRUE,$4,$5),($6,$2,$7,FALSE,$4,$5),($8,$2,$9,FALSE,$4,$5)',
        [periodIds[0], tenantId, '2027-1', now - 1000, now + 86400000, periodIds[1], '2027-2', periodIds[2], '2028-1']);
      await client.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,$5,3)', [subjectId, tenantId, facultyId, subjectCode, 'Matemáticas IM03a']);
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',7,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',8,$5,$6,$6),($9,$2,$3,$10,'PREPARING',9,$5,$6,$6)`,
        [activeOfferId, tenantId, subjectId, periodIds[0], adminId, now, alternateOfferId, periodIds[1], preparingOfferId, periodIds[2]]);
      await client.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,offering_id,scope_resolution)
        VALUES($1,$2,$3,'A',$4,'[]',$5,$6,'RESOLVED')`,
        [`sec_${tenantId}`, tenantId, subjectId, periodIds[0], adminId, activeOfferId]);
    });
    cookie = { name: 'at', value: adminToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
  });

  test.afterAll(async () => {
    try {
      if (harness?.pool && tenantId) {
        const cleanup = await harness.pool.query("DELETE FROM tenants WHERE id ~ '^mt_im03b_[0-9a-f]{10}$' RETURNING id");
        if (!cleanup.rows.some(row => row.id === tenantId)) throw new Error('Expected cleanup to remove the current IM03b fixture tenant');
        console.log(`IM03b cleanup removed ${cleanup.rowCount} isolated fixture tenant(s)`);
      }
    } finally {
      await harness?.stop();
    }
  });

  async function adminPage(browser, suffix = '/#/admin/users') {
    const context = await browser.newContext();
    await context.addCookies([cookie]);
    const page = await context.newPage();
    await page.goto(`${harness.webUrl}${suffix}`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    return { context, page };
  }

  test('IM03a-T01: se abre desde Usuarios y Académica con acceso por teclado y sin errores DOM', async ({ browser }) => {
    const errors = [];
    const { context, page } = await adminPage(browser);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    try {
      await expect(page.getByTestId('roster-import-open-users')).toBeVisible();
      await page.getByTestId('roster-import-open-users').click();
      const dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await expect(dialog).toBeVisible();
      const role = page.getByTestId('roster-import-role');
      await expect(role).toHaveValue('estudiante');
      await role.focus();
      await page.keyboard.press('Tab');
      await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('roster-offering');
      await dialog.locator('header').getByRole('button', { name: 'Cerrar' }).click();
      await page.goto(`${harness.webUrl}/#/admin/academic`);
      await expect(page.getByRole('tab', { name: /Inscripciones/ })).toBeVisible();
      await page.getByRole('tab', { name: /Inscripciones/ }).click();
      await page.getByRole('button', { name: 'Importar CSV' }).click();
      await expect(page.getByRole('dialog', { name: 'Importar usuarios' })).toBeVisible();
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });

  test('IM03a-T02: previsualiza, importa estudiante, confirma worker y recupera el recibo tras recargar', async ({ browser }) => {
    const legacyCalls = [];
    const { context, page } = await adminPage(browser);
    await page.route('**/api/v1/academic/roster/import', route => { legacyCalls.push(route.request().url()); return route.continue(); });
    try {
      await page.getByTestId('roster-import-open-users').click();
      const dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await expect(dialog.getByTestId('roster-import-offering')).toHaveValue(activeOfferId);
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile(`student-${tenantId}@test.edu`, 'Estudiante IM03a'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      const review = page.getByRole('dialog', { name: 'Revisar importación' });
      await expect(review.getByTestId('roster-job-status')).toHaveText('Vista previa lista');
      await expect(review.getByText('Crear usuario', { exact: false }).first()).toBeVisible();
      const jobId = await review.getByTestId('roster-import-job').getAttribute('data-job-id');
      await review.getByRole('button', { name: 'Confirmar importación' }).click();
      const queued = page.getByRole('dialog', { name: 'Estado de la importación' });
      await expect(queued.getByTestId('roster-job-status')).toHaveText('En cola');
      const result = await new RosterImportService(harness.pool).runQueuedBatch({ tenantId, jobId });
      expect(result.job.status).toBe('COMPLETED');
      await queued.getByRole('button', { name: 'Actualizar estado' }).click();
      await expect(page.getByTestId('roster-job-status')).toHaveText('Completada');
      await page.reload();
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await page.getByTestId('roster-import-open-users').click();
      await page.getByTestId(`roster-import-recover-${jobId}`).click();
      await expect(page.getByTestId('roster-job-status')).toHaveText('Completada');
      const imported = await page.evaluate(email => App.api.get('/api/v1/academic/users').then(x => x.users.some(u => u.email === email)), `student-${tenantId}@test.edu`);
      expect(imported).toBe(true);
      const enrolled = await page.evaluate(subject => App.api.get('/api/v1/academic/enrollments').then(x => x.enrollments.some(row => row.subject_id === subject)), subjectId);
      expect(enrolled).toBe(true);
      expect(legacyCalls).toEqual([]);
    } finally { await context.close(); }
  });

  test('HA09c-T04: la importación durable matricula al recursante en B y conserva su historial de A', async () => {
    const studentId = unique(`retake_${tenantId}`);
    const email = `${studentId}@test.edu`;
    const destinationSectionId = `sec_b_${tenantId}`;
    const service = new RosterImportService(harness.pool);
    await withTenant(harness.pool, tenantId, async client => {
      await client.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,'Estudiante recursante','estudiante','local','ACTIVE',$4)`, [studentId, tenantId, email, Date.now()]);
      await client.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
        VALUES($1,$2,$3,'B',$4,'[]',$5,30,0,$6,'RESOLVED')`, [destinationSectionId, tenantId, subjectId, periodIds[1], adminId, alternateOfferId]);
      await client.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,previous_section_id,enrolled_at,offering_id,scope_resolution)
        VALUES($1,$2,$3,$4,$5,'ACTIVE',NULL,$6,$7,'RESOLVED')`, [`enr_a_${studentId}`, tenantId, studentId, subjectId, `sec_${tenantId}`, Date.now(), activeOfferId]);
    });
    const preview = await service.preview({
      requestId: unique('ha09c_retake'), offeringId: alternateOfferId, expectedOfferingRevision: 8,
      defaultRole: 'estudiante', csvContent: `email,name,subjectCode,sectionId\n${email},Estudiante recursante,${subjectCode},${destinationSectionId}\n`
    }, tenantId, adminId);
    expect(preview.counts.readyRows).toBe(1);
    expect(preview.offeringId).toBe(alternateOfferId);
    const previewRows = await service.rows(tenantId, preview.id);
    expect(previewRows.rows[0].actions.map(action => action.type)).toEqual(['ENROLL_STUDENT']);
    const queued = await service.apply(tenantId, adminId, preview.id, 8);
    expect(queued.status).toBe('QUEUED');
    const applied = await service.runQueuedBatch({ tenantId, jobId: preview.id });
    expect(applied.job.status).toBe('COMPLETED');
    const receipt = await withTenant(harness.pool, tenantId, async client => (await client.query(`
      SELECT r.outcome,r.actions,q.status,q.result_code FROM roster_import_rows r
      LEFT JOIN roster_import_row_receipts q USING (tenant_id,job_id,row_number)
      WHERE r.tenant_id=$1 AND r.job_id=$2`, [tenantId, preview.id])).rows[0]);
    console.log(JSON.stringify({ ha09cT04: 'worker-result', counts: applied.counts, jobStatus: applied.job.status,
      rowOutcome: receipt?.outcome, appliedStatus: receipt?.status, resultCode: receipt?.result_code }));
    const enrollmentRows = await withTenant(harness.pool, tenantId, async client => (await client.query(`
      SELECT offering_id,period_id FROM enrollments e JOIN subject_offerings o
        ON o.tenant_id=e.tenant_id AND o.id=e.offering_id
      WHERE e.tenant_id=$1 AND e.student_id=$2 AND e.subject_id=$3 ORDER BY o.period_id`, [tenantId, studentId, subjectId])).rows);
    expect(enrollmentRows).toEqual([
      { offering_id: activeOfferId, period_id: periodIds[0] },
      { offering_id: alternateOfferId, period_id: periodIds[1] }
    ]);
  });

  test('IM03a-T03: importa un docente con el rol elegido y confirma el resultado', async ({ browser }) => {
    const { context, page } = await adminPage(browser);
    try {
      await page.getByTestId('roster-import-open-users').click();
      let dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await dialog.getByTestId('roster-import-role').selectOption('docente');
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile(`teacher-${tenantId}@test.edu`, 'Docente IM03a'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      const review = page.getByRole('dialog', { name: 'Revisar importación' });
      await expect(review.getByText('Crear usuario', { exact: false }).first()).toBeVisible();
      const jobId = await review.getByTestId('roster-import-job').getAttribute('data-job-id');
      await review.getByRole('button', { name: 'Confirmar importación' }).click();
      const queued = page.getByRole('dialog', { name: 'Estado de la importación' });
      await expect(queued.getByTestId('roster-job-status')).toHaveText('En cola');
      const result = await new RosterImportService(harness.pool).runQueuedBatch({ tenantId, jobId });
      expect(result.job.status).toBe('COMPLETED');
      await queued.getByRole('button', { name: 'Actualizar estado' }).click();
      await expect(page.getByTestId('roster-job-status')).toHaveText('Completada');
      const role = await withTenant(harness.pool, tenantId, async client => (await client.query('SELECT role FROM users WHERE tenant_id=$1 AND email=$2', [tenantId, `teacher-${tenantId}@test.edu`])).rows[0]?.role);
      expect(role).toBe('docente');
    } finally { await context.close(); }
  });

  test('IM03a-T04: permite cancelar una vista previa sin ejecutar sus acciones', async ({ browser }) => {
    const { context, page } = await adminPage(browser);
    try {
      await page.getByTestId('roster-import-open-users').click();
      const dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await dialog.getByTestId('roster-import-role').selectOption('docente');
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile(`cancel-${tenantId}@test.edu`, 'Cancel IM03a'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      const review = page.getByRole('dialog', { name: 'Revisar importación' });
      await expect(review.getByText('Crear usuario', { exact: false }).first()).toBeVisible();
      await review.getByRole('button', { name: 'Cancelar importación' }).click();
      await expect(page.getByTestId('roster-job-status')).toHaveText('Cancelada');
      const count = await withTenant(harness.pool, tenantId, async client => (await client.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1 AND email=$2', [tenantId, `cancel-${tenantId}@test.edu`])).rows[0].n);
      expect(count).toBe(0);
    } finally { await context.close(); }
  });

  test('IM03a-T05: reintenta un fallo recuperable usando el recibo y su lease vigente', async ({ browser }) => {
    const { context, page } = await adminPage(browser);
    try {
      await page.getByTestId('roster-import-open-users').click();
      let dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile(`retry-${tenantId}@test.edu`, 'Retry IM03a'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      const review = page.getByRole('dialog', { name: 'Revisar importación' });
      const jobId = await review.getByTestId('roster-import-job').getAttribute('data-job-id');
      await withTenant(harness.pool, tenantId, client => client.query(`UPDATE roster_import_jobs SET status='FAILED',failure_code='WORKER_TRANSIENT_EXHAUSTED',lease_generation=3,updated_at=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, jobId, Date.now()]));
      await review.getByRole('button', { name: 'Actualizar estado' }).click();
      const failed = page.getByRole('dialog', { name: 'Estado de la importación' });
      await expect(failed.getByTestId('roster-job-status')).toHaveText('Fallida');
      await failed.getByRole('button', { name: 'Reintentar' }).click();
      await expect(page.getByTestId('roster-job-status')).toHaveText('En cola');
    } finally { await context.close(); }
  });

  test('IM03b-T02: PREPARING solo previsualiza, LEGACY conserva el flujo anterior y los errores son visibles', async ({ browser }) => {
    const { context, page } = await adminPage(browser);
    try {
      await withTenant(harness.pool, tenantId, client => client.query("UPDATE academic_tenant_settings SET offering_mode='PREPARING' WHERE tenant_id=$1", [tenantId]));
      await page.getByTestId('roster-import-open-users').click();
      let dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await expect(dialog.getByTestId('roster-import-offering')).toHaveValue(preparingOfferId);
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile(`preview-${tenantId}@test.edu`, 'Preview IM03a'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      const preview = page.getByRole('dialog', { name: 'Revisar importación' });
      await expect(preview.getByTestId('roster-job-status')).toHaveText('Vista previa lista');
      await expect(preview.getByRole('button', { name: 'Confirmar importación' })).toHaveCount(0);
      await preview.locator('header').getByRole('button', { name: 'Cerrar' }).click();

      await withTenant(harness.pool, tenantId, client => client.query("UPDATE academic_tenant_settings SET offering_mode='LEGACY' WHERE tenant_id=$1", [tenantId]));
      await page.getByTestId('roster-import-open-users').click();
      dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await expect(page.getByTestId('roster-import-legacy')).toContainText('importador legacy');
      await dialog.locator('header').getByRole('button', { name: 'Cerrar' }).click();
      await page.goto(`${harness.webUrl}/#/admin/academic`);
      await page.getByRole('tab', { name: /Inscripciones/ }).click();
      await page.getByRole('button', { name: 'Importar CSV' }).click();
      const legacyDialog = page.getByRole('dialog', { name: 'Importar estudiantes (CSV)' });
      await expect(legacyDialog).toBeVisible();
      const legacyEmail = `legacy-${tenantId}@test.edu`;
      await legacyDialog.locator('select[name="subjectId"]').selectOption(subjectId);
      await legacyDialog.locator('textarea[name="csv"]').fill(`Legacy Student,${legacyEmail}`);
      await legacyDialog.getByRole('button', { name: 'Importar' }).click();
      await expect(legacyDialog).toHaveCount(0);
      await expect.poll(async () => withTenant(harness.pool, tenantId, async client => {
        const user = await client.query('SELECT id,role FROM users WHERE tenant_id=$1 AND email=$2', [tenantId, legacyEmail]);
        if (!user.rows[0]) return false;
        const enrollment = await client.query('SELECT status,scope_resolution FROM enrollments WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3', [tenantId, user.rows[0].id, subjectId]);
        return user.rows[0].role === 'estudiante' && enrollment.rows[0]?.scope_resolution === 'LEGACY_TEMPLATE';
      })).toBe(true);

      await withTenant(harness.pool, tenantId, client => client.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE' WHERE tenant_id=$1", [tenantId]));
      await page.goto(`${harness.webUrl}/#/admin/users`);
      await page.getByTestId('roster-import-open-users').click();
      dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile('bad-header@test.edu', 'Bad header', 'correo,nombre'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      await expect(page.getByRole('alert')).toContainText('estructura inválida');
    } finally { await context.close(); }
  });

  test('IM03a-T07: descarta una respuesta retrasada cuando cambia el período seleccionado', async ({ browser }) => {
    await withTenant(harness.pool, tenantId, client => client.query("UPDATE academic_tenant_settings SET offering_mode='ACTIVE' WHERE tenant_id=$1", [tenantId]));
    const { context, page } = await adminPage(browser);
    let releaseResponse;
    let markResponseStarted;
    const responseStarted = new Promise(resolve => { markResponseStarted = resolve; });
    const gate = new Promise(resolve => { releaseResponse = resolve; });
    await page.route('**/api/v1/academic/roster/imports/preview', async route => {
      const response = await route.fetch();
      markResponseStarted();
      await gate;
      await route.fulfill({ response });
    });
    try {
      await page.getByTestId('roster-import-open-users').click();
      const dialog = page.getByRole('dialog', { name: 'Importar usuarios' });
      await dialog.getByTestId('roster-import-file').setInputFiles(csvFile(`stale-${tenantId}@test.edu`, 'Stale context'));
      await dialog.getByRole('button', { name: 'Revisar archivo' }).click();
      await responseStarted;
      await dialog.getByTestId('roster-import-offering').selectOption(alternateOfferId);
      releaseResponse();
      await expect(page.getByRole('alert')).toContainText('Cambió la materia o el período');
      await expect(page.getByTestId('roster-import-job')).toHaveCount(0);
      await expect(dialog).toBeVisible();
    } finally { releaseResponse?.(); await context.close(); }
  });
});
