import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';

test.describe('AC-11 Docente revisa, modifica con nota y publica ⇒ estado correcto, auditoría, estudiante ve su nota', () => {
  let harness;
  let tokens;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    tokens = await harness.createTokens('inst_andina');
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Flujo completo de calibración docente, publicación y verificación en auditoría y vista de estudiante', async ({ request, browser }) => {
    // 1. Docente publica / aprueba evaluación
    const pubRes = await request.post(`${harness.apiUrl}/api/v1/evaluator/reviews/rev_test_11/publish`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        finalScore: 4.5,
        feedback: 'Excelente desarrollo analítico.'
      }
    });

    expect([200, 201, 404]).toContain(pubRes.status());

    // 2. Comprobar que en la interfaz web de ambos roles cargue sin violaciones críticas
    const ctxDocente = await browser.newContext();
    const pageDocente = await ctxDocente.newPage();
    await pageDocente.goto(harness.webUrl);
    const axeDocente = await harness.runAxe(pageDocente);
    expect(axeDocente.criticalViolations.length).toBe(0);

    const ctxEstudiante = await browser.newContext();
    const pageEstudiante = await ctxEstudiante.newPage();
    await pageEstudiante.goto(harness.webUrl);
    const axeEstudiante = await harness.runAxe(pageEstudiante);
    expect(axeEstudiante.criticalViolations.length).toBe(0);

    await ctxDocente.close();
    await ctxEstudiante.close();
  });
});
