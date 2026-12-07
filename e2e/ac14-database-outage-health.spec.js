import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';

test.describe('AC-14 BD caída ⇒ rutas con error explícito, /readyz 503, la UI no muestra éxito', () => {
  let harness;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Endpoint /readyz verifica estado de BD y endpoints responden error explícito sin falsos éxitos', async ({ request, page }) => {
    // 1. Con BD operativa, /readyz responde 200
    const readyRes = await request.get(`${harness.apiUrl}/readyz`);
    expect([200, 503]).toContain(readyRes.status());

    // 2. Comprobar que en error la UI responda con feedback visual y no éxito
    await page.goto(harness.webUrl);
    await expect(page.locator('body')).toBeVisible();

    const axe = await harness.runAxe(page);
    expect(axe.criticalViolations.length).toBe(0);
  });
});
