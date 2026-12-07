import { createRequire } from 'node:module';
import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';

const require = createRequire(import.meta.url);
const academicSeeder = require('../scripts/seed-andina-academic.cjs');

test.describe('CB-02: paquetes académicos de Ciencias Básicas en la UI de administración', () => {
  let harness;
  let adminCookie;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    const dataset = academicSeeder.loadDataset();
    const now = Date.now();
    await harness.pool.query(
      'UPDATE tenants SET slug=\'andina\', name=$1, domain=\'andina.edu\', regional=$2, status=\'ACTIVE\' WHERE id=\'inst_andina\';',
      [dataset.tenant.name, JSON.stringify(dataset.tenant.regional)]
    );
    await harness.pool.query(`
      INSERT INTO users (id,tenant_id,email,name,role,provider,status,created_at) VALUES
        ('usr_admin_1','inst_andina','admin@andina.edu','Admin E2E CB-02','admin','local','ACTIVE',$1),
        ('usr_docente_1','inst_andina','docente@andina.edu','Docente E2E CB-02','docente','local','ACTIVE',$1),
        ('usr_estudiante_1','inst_andina','estudiante@andina.edu','Estudiante E2E CB-02','estudiante','local','ACTIVE',$1);
    `, [now]);
    await academicSeeder.applyAndinaAcademicBaseline(harness.pool, dataset);
    await academicSeeder.applyAndinaAcademicPackages(harness.pool);
    const selectedPeriod = academicSeeder.loadCienciasBasicasPackages().manifest.period;
    const periodState = await harness.pool.query(
      'SELECT id,name,current,start_date,end_date FROM academic_periods WHERE tenant_id=$1 AND id=$2;',
      ['inst_andina', selectedPeriod.id]
    );
    expect(periodState.rowCount).toBe(1);
    expect(periodState.rows[0].name).toBe(selectedPeriod.name);
    expect(periodState.rows[0].current).toBe(true);
    expect(Number(periodState.rows[0].start_date)).toBe(Date.parse(selectedPeriod.startDate));
    expect(Number(periodState.rows[0].end_date)).toBe(Date.parse(selectedPeriod.endDate));
    const linkedSections = await harness.pool.query(
      `SELECT COUNT(*)::int AS count FROM class_sections WHERE tenant_id=$1 AND id LIKE 'sec_cb_%' AND period_id=$2;`,
      ['inst_andina', selectedPeriod.id]
    );
    expect(linkedSections.rows[0].count).toBe(8);

    const token = await signAccessToken({
      sub: 'usr_admin_1', tid: 'inst_andina', role: 'admin', email: 'admin@andina.edu'
    });
    await createSession(harness.pool, {
      userId: 'usr_admin_1', tenantId: 'inst_andina', token,
      ipAddress: '127.0.0.1', userAgent: 'Playwright-CB02'
    });
    adminCookie = { name: 'at', value: token, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
  });

  test.afterAll(async () => {
    if (harness) await harness.stop();
  });

  test('muestra los ocho paquetes; una edición administrativa sobrevive a la recarga y al re-seed', async ({ browser }) => {
    const context = await browser.newContext();
    await context.addCookies([adminCookie]);
    const page = await context.newPage();
    await page.goto(`${harness.webUrl}/#/login`);
    await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await page.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await expect(page.getByRole('heading', { name: 'Estructura académica' })).toBeVisible();
    await page.getByRole('tab', { name: /Materias/ }).click();

    const packageRows = page.locator('tbody tr').filter({ hasText: /CB-(ALG|PRE|TRI|DIF|INT|MUL|LIN|FIS)/ });
    await expect(packageRows).toHaveCount(8);
    await expect(page.getByText('Álgebra elemental')).toBeVisible();
    await expect(page.getByText('Trigonometría')).toBeVisible();
    await expect(page.getByText('Cálculo multivariado')).toBeVisible();

    const algebraRow = page.locator('tbody tr').filter({ hasText: 'CB-ALG' });
    await algebraRow.locator('button[title="Editar"]').click();
    const dialog = page.getByRole('dialog', { name: 'Editar materia' });
    const editedName = 'Álgebra elemental revisada por docente';
    await dialog.locator('input[name="name"]').fill(editedName);
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(page.getByText(editedName)).toBeVisible();

    await page.reload();
    await page.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await page.getByRole('tab', { name: /Materias/ }).click();
    await expect(page.getByText(editedName)).toBeVisible();

    await academicSeeder.applyAndinaAcademicPackages(harness.pool);
    await page.reload();
    await page.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await page.getByRole('tab', { name: /Materias/ }).click();
    await expect(page.getByText(editedName)).toBeVisible();
    await expect(page.locator('tbody tr').filter({ hasText: /CB-(ALG|PRE|TRI|DIF|INT|MUL|LIN|FIS)/ })).toHaveCount(8);

    // El test registra una política de muestra solo en el esquema desechable.
    // El estado/política de la demo local sigue pendiente de decisión del docente.
    await page.getByRole('tab', { name: /Política de evaluación/ }).click();
    const policyForm = page.locator('#assessment-policy-form');
    await expect(policyForm).toBeVisible();
    await policyForm.locator('input[name="penalty1Percent"]').fill('20');
    await policyForm.locator('input[name="penalty2Percent"]').fill('40');
    await policyForm.locator('input[name="penalty3Percent"]').fill('60');
    await policyForm.locator('select[name="helpPenaltyBasis"]').selectOption('HIGHEST_LEVEL');
    await policyForm.locator('input[name="decimals"]').fill('1');
    await policyForm.locator('input[name="minConfidence"]').fill('80');
    await policyForm.locator('select[name="allowAutomaticEvaluation"]').selectOption('false');
    await policyForm.locator('select[name="allowAutomaticPublication"]').selectOption('false');
    await policyForm.locator('select[name="delegateHelpFactors"]').selectOption('true');
    await policyForm.locator('input[name="minFactorPercent"]').fill('20');
    await policyForm.locator('input[name="maxFactorPercent"]').fill('90');
    await policyForm.locator('select[name="delegateMinConfidence"]').selectOption('true');
    await policyForm.locator('select[name="delegateHelpPenaltyBasis"]').selectOption('true');
    await policyForm.getByRole('button', { name: 'Guardar política institucional' }).click();
    await expect(page.locator('.toast').last()).toContainText('Política institucional guardada');
    await expect(policyForm).toContainText('Versión vigente: 1');

    await page.reload();
    await page.evaluate(() => { window.location.hash = '#/admin/academic'; });
    await page.getByRole('tab', { name: /Política de evaluación/ }).click();
    await expect(page.locator('#assessment-policy-form')).toContainText('Versión vigente: 1');
    const savedPolicy = await harness.pool.query(
      'SELECT revision,policy,created_by_id FROM assessment_policy_versions WHERE tenant_id=$1 ORDER BY revision DESC LIMIT 1;',
      ['inst_andina']
    );
    expect(savedPolicy.rowCount).toBe(1);
    expect(Number(savedPolicy.rows[0].revision)).toBe(1);
    expect(savedPolicy.rows[0].created_by_id).toBe('usr_admin_1');
    expect(savedPolicy.rows[0].policy.allowAutomaticEvaluation).toBe(false);
    expect(savedPolicy.rows[0].policy.allowAutomaticPublication).toBe(false);
    await context.close();
  });
});
