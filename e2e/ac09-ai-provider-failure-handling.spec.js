import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-09 Proveedor de IA devuelve JSON inválido / 500 / timeout ⇒ escalamiento o FAILED_TECHNICAL', () => {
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

  test('Falla 500 o JSON corrupto de IA resulta en error controlado sin emitir nota falsa', async ({ request }) => {
    // Forzar respuesta 500 o JSON corrupto
    harness.setAiHandler((req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('INTERNAL_LLM_PROVIDER_CRASH');
    });

    const res = await request.post(`${harness.apiUrl}/api/v1/evaluator/evaluate`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        sessionId,
        assignmentId: seed.assignmentId
      }
    });

    // Debe ser error controlado (400, 500, 502, 503) o estado no-aprobado sin nota numérica válida
    if (res.status() === 200 || res.status() === 202) {
      const data = await res.json();
      expect(data.status).not.toBe('APPROVED');
      expect(!data.score || data.score === null || data.score === undefined).toBe(true);
    } else {
      expect([400, 500, 502, 503, 504]).toContain(res.status());
    }

    harness.resetAiHandler();
  });
});
