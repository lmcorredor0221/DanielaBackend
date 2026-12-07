import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-06 Estudiante responde texto irrelevante de ≥25 caracteres ⇒ no avanza; no hay nota', () => {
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

  test('Texto irrelevante o evasivo no otorga avance ni nota numérica de aprobación', async ({ request }) => {
    // 1. Iniciar sesión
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
    const ses = await startRes.json();
    const sessionId = ses.sessionId;

    // 2. Enviar respuesta irrelevante de ≥25 caracteres
    const turnRes = await request.post(`${harness.apiUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        'Content-Type': 'application/json'
      },
      data: {
        message: 'No tengo ganas de hacer nada el dia de hoy profesora me duele la cabeza'
      }
    });

    expect([200, 201]).toContain(turnRes.status());
    const turnData = await turnRes.json();

    // No debe calificar con nota final aprobada
    expect(turnData.evaluationStatus).not.toBe('APPROVED');
    expect(turnData.completed).toBeFalsy();
  });
});
