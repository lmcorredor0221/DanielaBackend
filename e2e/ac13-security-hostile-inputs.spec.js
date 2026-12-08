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
    tokens = await harness.createTokens('inst_andina',{docenteId:seed.teacher1.id,estudianteId:seed.student1.id});
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Autoría con HTML hostil no devuelve scripts y rechaza formatos no admitidos', async ({ request }) => {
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

    // The current document endpoint receives JSON; a multipart request exercised
    // missing parameters, not the unsupported-file policy. Do not accept HTTP 500.
    const uploadRes = await request.post(`${harness.apiUrl}/api/v1/authoring/parse-document`, {
      headers: { Authorization: `Bearer ${tokens.docente}` },
      data: { subjectId:seed.subjectId, fileName:'malicious.zip',
        documentBase64:Buffer.from('PK0304FAKEZIPBOMB').toString('base64') }
    });
    expect(uploadRes.status(),await uploadRes.text()).toBe(400);
    expect((await uploadRes.json()).errorCode).toBe('UNSUPPORTED_MIME');
  });
});
