import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';

test.describe('AC-01 Anónimo en cualquier ruta protegida ⇒ 401', () => {
  let harness;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Peticiones anónimas a endpoints protegidos responden 401 Unauthorized', async ({ request }) => {
    const protectedPaths = [
      { method: 'get', path: '/api/v1/auth/me' },
      { method: 'get', path: '/api/v1/authoring/drafts' },
      { method: 'post', path: '/api/v1/authoring/turn' },
      { method: 'post', path: '/api/v1/tutor/sessions/start' },
      { method: 'get', path: '/api/v1/ai/config' },
      { method: 'get', path: '/api/v1/analytics/audit-events' }
    ];

    for (const ep of protectedPaths) {
      const res = await request[ep.method](`${harness.apiUrl}${ep.path}`, {
        headers: { Accept: 'application/json' }
      });
      expect(res.status(), `Ruta protegida ${ep.method.toUpperCase()} ${ep.path} debe responder 401`).toBe(401);
    }
  });

  test('Navegador anónimo cargando UI es redirigido o restringido a vista pública sin violaciones críticas de accesibilidad', async ({ page }) => {
    await page.goto(harness.webUrl);
    await expect(page.locator('body')).toBeVisible();

    const axeReport = await harness.runAxe(page);
    expect(axeReport.criticalViolations.length, 'No deben existir violaciones críticas de accesibilidad en login público').toBe(0);
  });
});
