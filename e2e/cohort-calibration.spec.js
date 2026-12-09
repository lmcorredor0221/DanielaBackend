import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { seedCohortFixture } from '../apps/api/test/helpers/cohort-fixture.ts';
import path from 'node:path';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('[GC-READ] consulta de cohorte, privacidad, accesibilidad y aislamiento de contexto', async ({ browser }) => {
  test.setTimeout(120000);
  const harness = new E2EHarness();
  const contexts = [];
  await harness.start();
  try {
    const f = await seedCohortFixture(harness.pool);
    const otherSection = `${f.tenant}_gauss_section_empty`;
    const otherWorkshop = `${f.tenant}_gauss_workshop_empty`;
    const otherAssignment = `${f.tenant}_gauss_assignment_empty`;
    const now = Date.now();
    await harness.pool.query(
      `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
       VALUES($1,$2,$3,'B',$4,'[]',$5)`,
      [otherSection, f.tenant, f.subject, f.periodId, f.teacher]
    );
    await harness.pool.query(
      `INSERT INTO section_teacher_assignments(tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,valid_to,reason,created_by,created_at)
       VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,NULL,NULL,$6,$7)`,
      [f.tenant, `${f.tenant}_gauss_section_grant`, otherSection, f.teacher, now - 60000, f.admin, now]
    );
    await harness.pool.query(
      `INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
       VALUES($1,$2,$3,'Taller sin notas de prueba','PUBLISHED',1,'{}')`,
      [otherWorkshop, f.tenant, f.subject]
    );
    await harness.pool.query(
      `INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
       VALUES($1,$2,$3,$4,1,100,true,'Manual',80,$5,'PUBLISHED')`,
      [otherAssignment, f.tenant, otherWorkshop, otherSection, now + 86400000]
    );

    const token = await harness.createSessionToken({
      tenantId: f.tenant, userId: f.teacher, email: `${f.teacher}@fixture.invalid`, role: 'docente', name: 'Docente GC07'
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    contexts.push(context);
    await context.addCookies([{ name: 'at', value: token, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    await page.goto(harness.webUrl + '/#/login');
    await page.waitForFunction(() => window.App?.S().session.auth);

    const analyticsPath = `/api/v1/analytics/section/${f.section}/gauss`;
    const analyticsUrl = url => url.pathname === analyticsPath;
    const analyticsRequest = request => {
      try { return new URL(request.url()).pathname === analyticsPath; } catch { return false; }
    };
    const dtoPromise = page.waitForResponse(response => analyticsRequest(response.request()) && response.status() === 200);
    await page.goto(harness.webUrl + '/#/docente/gauss');
    await expect(page.locator('#gauss-assignment-selector')).toHaveValue(f.assignments[0].assignmentId);
    await expect(page.locator('.cohort-gauss-chart')).toBeVisible();
    await expect(page.locator('.cohort-gauss-table')).toBeVisible();
    await expect(page.locator('#view')).toContainText('Materia de notas · Grupo A');
    const dtoResponse = await dtoPromise;
    const envelope = await dtoResponse.json();
    const dto = envelope;
    expect(dto.sectionId).toBe(f.section);
    expect(dto.assignmentId).toBe(f.assignments[0].assignmentId);
    expect(dto.suppression.isSuppressed).toBe(false);
    const tableCounts = await page.locator('.cohort-gauss-table tbody tr td:first-of-type').allTextContents();
    expect(tableCounts.map(Number)).toEqual(dto.histogram.map(item => item.count));
    await expect(page.locator('.cohort-gauss-chart .cohort-gauss-bar')).toHaveCount(dto.histogram.length);
    await expect(page.locator('.cohort-gauss-chart > path.cohort-gauss-normal')).toBeVisible();
    await expect(page.locator('#view')).not.toContainText(f.student);
    await expect(page.locator('#view')).not.toContainText('@fixture.invalid');

    await page.locator('#ctx-sec').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#gauss-assignment-selector')).toBeFocused();

    for (const width of [360, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const dimensions = await page.locator('.cohort-gauss-page').evaluate(element => ({
        client: element.clientWidth,
        scroll: element.scrollWidth,
        chartClient: element.querySelector('.cohort-gauss-chart-scroll').clientWidth,
        chartScroll: element.querySelector('.cohort-gauss-chart-scroll').scrollWidth
      }));
      expect(dimensions.scroll, `desbordamiento de la vista a ${width}px`).toBeLessThanOrEqual(dimensions.client + 2);
      if (width === 360) expect(dimensions.chartScroll).toBeGreaterThan(dimensions.chartClient);
    }
    await page.setViewportSize({ width: 1440, height: 1600 });
    await page.screenshot({ path: path.join(process.env.DANIELA_E2E_OUTPUT_DIR, 'gc07-read-desktop.png'), fullPage: true });

    const failOnce = route => route.fulfill({
      status: 503, contentType: 'application/problem+json', body: JSON.stringify({ code: 'TEMPORARY_FAILURE', error: 'Fallo temporal controlado.' })
    });
    await page.route(analyticsUrl, failOnce);
    await page.getByRole('button', { name: 'Actualizar', exact: true }).click();
    await expect(page.locator('.cohort-gauss-results')).toContainText('Fallo temporal controlado');
    await page.unroute(analyticsUrl, failOnce);
    await page.getByRole('button', { name: 'Reintentar consulta' }).click();
    await expect(page.locator('.cohort-gauss-chart')).toBeVisible();

    await harness.pool.query(
      `INSERT INTO tenant_analytics_thresholds(tenant_id,min_k_anonymity,green_min_percentage,yellow_min_percentage,updated_at)
       VALUES($1,7,70,50,$2)
       ON CONFLICT(tenant_id) DO UPDATE SET min_k_anonymity=7,updated_at=EXCLUDED.updated_at`,
      [f.tenant, Date.now()]
    );
    await page.getByRole('button', { name: 'Actualizar', exact: true }).click();
    await expect(page.locator('.cohort-gauss-results')).toContainText('no alcanza el umbral de privacidad');
    await expect(page.locator('.cohort-gauss-kpis')).toHaveCount(0);
    await expect(page.locator('.cohort-gauss-chart')).toHaveCount(0);
    await expect(page.locator('.cohort-gauss-table')).toHaveCount(0);
    const suppressedText = await page.locator('.cohort-gauss-results').innerText();
    expect(suppressedText).not.toContain('officialIncludedCount');
    expect(suppressedText).not.toContain(String(dto.counts.officialIncludedCount));
    await page.screenshot({ path: path.join(process.env.DANIELA_E2E_OUTPUT_DIR, 'gc07-read-suppressed.png'), fullPage: true });

    await expect(page.locator('#ctx-sec option')).toHaveCount(2);
    await page.locator('#ctx-sec').selectOption(otherSection);
    await expect(page.locator('#gauss-assignment-selector')).toHaveValue(otherAssignment);
    await expect(page.locator('#view')).toContainText('Materia de notas · Grupo B');
    await expect(page.locator('.cohort-gauss-results')).toContainText('no alcanza el umbral de privacidad');
    await expect(page.locator('#view')).not.toContainText('Taller 1');
    await page.locator('#ctx-sec').selectOption(f.section);
    await expect(page.locator('#gauss-assignment-selector')).toHaveValue(f.assignments[0].assignmentId);
    await expect(page.locator('#view')).toContainText('Materia de notas · Grupo A');

    const delayed = async route => { await wait(350); await route.continue(); };
    await page.route(analyticsUrl, delayed);
    const pendingAnalyticsRequest = page.waitForRequest(analyticsRequest);
    await page.getByRole('button', { name: 'Actualizar', exact: true }).click();
    await pendingAnalyticsRequest;
    await expect(page.locator('.cohort-gauss-results')).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => window.App.go('docente', 'group'));
    await page.waitForFunction(() => window.App?.parse().key === 'group');
    await wait(500);
    await expect(page.locator('.cohort-gauss-page')).toHaveCount(0);
    await page.unroute(analyticsUrl, delayed);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter(message => !message.includes('503 (Service Unavailable)'))).toEqual([]);
    expect(consoleErrors.some(message => message.includes('503 (Service Unavailable)'))).toBe(true);
    expect(harness.aiRequestCount).toBe(0);
    expect(harness.idpRequestCount).toBe(0);
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})));
    await harness.stop();
  }
});
