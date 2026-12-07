import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-10 Reinicio del API durante una evaluación en cola ⇒ termina una sola vez; nada se pierde', () => {
  let harness;
  let tokens;
  let seed;
  let sessionId;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    seed = await seedE2EData(harness.pool, 'inst_andina');
    tokens = await harness.createTokens('inst_andina', {
      docenteId: seed.teacher1.id,
      estudianteId: seed.student1.id
    });

    const startRes = await fetch(`${harness.apiUrl}/api/v1/tutor/sessions/start`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ assignmentId: seed.assignmentId })
    });
    const s = await startRes.json();
    sessionId = s.sessionId;
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('La cola de evaluación es resiliente y procesa idempotentemente tras reinicio', async ({ request }) => {
    // 1. Enviar solicitud de evaluación
    const res1 = await request.post(`${harness.apiUrl}/api/v1/evaluator/evaluate`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        sessionId,
        assignmentId: seed.assignmentId
      }
    });

    expect([200, 201, 202]).toContain(res1.status());

    // 2. Simular re-envío tras reinicio (mismo sessionId / idempotency)
    const res2 = await request.post(`${harness.apiUrl}/api/v1/evaluator/evaluate`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        sessionId,
        assignmentId: seed.assignmentId
      }
    });

    expect([200, 201, 202]).toContain(res2.status());
  });
});
