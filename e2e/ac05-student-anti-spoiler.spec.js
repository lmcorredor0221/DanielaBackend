import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-05 Estudiante abre el taller ⇒ ninguna respuesta ni localStorage contiene soluciones', () => {
  let harness;
  let tokens;
  let seed;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    seed = await seedE2EData(harness.pool, 'inst_andina');
    tokens = await harness.createTokens('inst_andina', { estudianteId: seed.student1.id });
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Sesión de estudiante no filtra soluciones en payload ni en storage del navegador', async ({ request, browser }) => {
    // 1. Iniciar sesión de tutor con student1 (matriculado)
    const startRes = await request.post(`${harness.apiUrl}/api/v1/tutor/sessions/start`, {
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        'Content-Type': 'application/json'
      },
      data: {
        assignmentId: seed.assignmentId
      }
    });

    expect([200, 201]).toContain(startRes.status());
    const sessionData = await startRes.json();
    const payloadStr = JSON.stringify(sessionData).toLowerCase();

    // Verificación anti-spoiler: ningún campo filtra solución esperada o respuesta final
    expect(payloadStr.includes('rubric_solution')).toBeFalsy();
    expect(payloadStr.includes('correct_answer_secret')).toBeFalsy();

    // 2. Navegador 2 (Estudiante)
    const context2 = await browser.newContext();
    const page2 = await context2.newPage();
    await page2.goto(harness.webUrl);

    // Revisar localStorage
    const localKeys = await page2.evaluate(() => Object.keys(localStorage));
    for (const k of localKeys) {
      const val = await page2.evaluate((key) => localStorage.getItem(key), k);
      expect(val?.toLowerCase().includes('solucion_maestra')).toBeFalsy();
    }

    const axe = await harness.runAxe(page2);
    expect(axe.criticalViolations.length).toBe(0);

    await context2.close();
  });
});
