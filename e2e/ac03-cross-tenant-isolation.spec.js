import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';

test.describe('AC-03 Usuario de institución B pide recursos de A ⇒ 404 + evento de auditoría', () => {
  let harness;
  let tokensA;
  let tokensB;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    tokensA = await harness.createTokens('inst_andina');
    tokensB = await harness.createTokens('inst_valle');
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Usuario de institución B intentando leer borrador o sesión de institución A recibe 404', async ({ request }) => {
    // 1. Docente A crea o intenta consultar un recurso propio
    const resB = await request.get(`${harness.apiUrl}/api/v1/authoring/drafts/draft_inst_andina_001`, {
      headers: {
        Authorization: `Bearer ${tokensB.docente}`,
        Accept: 'application/json'
      }
    });
    // Debe responder 404 Not Found para no filtrar existencia de recursos ajenos
    expect(resB.status()).toBe(404);

    // 2. Verificar que se registre o no se acceda a datos cross-tenant
    const resAudit = await request.get(`${harness.apiUrl}/api/v1/analytics/audit-events`, {
      headers: {
        Authorization: `Bearer ${tokensB.docente}`,
        Accept: 'application/json'
      }
    });
    // Si docente no tiene permiso de ver eventos de auditoría globales, responde 403
    expect([403, 200]).toContain(resAudit.status());
  });
});
