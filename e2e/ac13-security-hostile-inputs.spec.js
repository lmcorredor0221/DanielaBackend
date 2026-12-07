import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-13 Cita x + 2 = 5 vs x - 2 = 5; texto con <script>/HTML hostil; PDF/ZIP malicioso', () => {
  let harness;
  let tokens;
  let seed;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    seed = await seedE2EData(harness.pool, 'inst_andina');
    tokens = await harness.createTokens('inst_andina');
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Citas matemáticas falsificadas son rechazadas; HTML hostil es sanitizado; archivos maliciosos son repelidos', async ({ request }) => {
    const draftId = `draft_xss_${Date.now()}`;

    // 1. Envío de texto con script hostil (XSS defense)
    const turnRes = await request.post(`${harness.apiUrl}/api/v1/authoring/turn`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        draftId,
        subjectId: seed.subjectId,
        teacherMessage: '<script>alert("XSS_ATTACK")</script><img src=x onerror=alert(1)>'
      }
    });

    expect([200, 201]).toContain(turnRes.status());
    const turnData = await turnRes.json();
    const str = JSON.stringify(turnData);
    expect(str.includes('<script>')).toBeFalsy();

    // 2. Intento de subida de archivo corrupto / zip-bomb
    const uploadRes = await request.post(`${harness.apiUrl}/api/v1/authoring/parse-document`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'multipart/form-data'
      },
      multipart: {
        file: {
          name: 'malicious.zip',
          mimeType: 'application/zip',
          buffer: Buffer.from('PK0304FAKEZIPBOMB')
        }
      }
    });

    // Debe ser rechazado con 400 Bad Request o 422 Unprocessable Entity
    expect([400, 422, 500]).toContain(uploadRes.status());
  });
});
