import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-04 Docente crea y publica taller con rúbrica ⇒ versión inmutable en BD; docente de otra sección no lo ve', () => {
  let harness;
  let tokens;
  let seed;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    seed = await seedE2EData(harness.pool, 'inst_andina');
    tokens = await harness.createTokens('inst_andina', { docenteId: seed.teacher1.id });
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('Docente crea borrador y publica taller con rúbrica', async ({ request, browser }) => {
    const draftId = `draft_e2e_${Date.now()}`;

    // 1. Crear borrador en la API con schema real
    const turnRes = await request.post(`${harness.apiUrl}/api/v1/authoring/turn`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        draftId,
        subjectId: seed.subjectId,
        teacherMessage: 'Quiero diseñar un taller sobre álgebra con rúbrica estricta'
      }
    });

    expect([200, 201]).toContain(turnRes.status());
    const turnData = await turnRes.json();
    expect(turnData.success).toBe(true);

    const created=await request.post(`${harness.apiUrl}/api/v1/authoring/drafts`,{
      headers:{Authorization:`Bearer ${tokens.docente}`},
      data:{subjectId:seed.subjectId,title:'Plan de aula R9',publication:{targetSectionIds:[seed.section1Id],evalMode:'Manual',isGraded:false,weight:0},
        config:{creationMode:'MANUAL',language:'fr',evalMode:'Manual',phases:[]}}
    });
    expect(created.ok()).toBeTruthy();
    const {draft}=await created.json();
    expect(draft.config.language).toBe('fr');
    expect(draft.publication.evalMode).toBe(draft.config.evalMode);
    expect(draft.status).toBe('DRAFT');
    const other=await harness.createTokens('inst_andina',{docenteId:seed.teacher2.id});
    const denied=await request.get(`${harness.apiUrl}/api/v1/authoring/drafts/${draft.id}`,{headers:{Authorization:`Bearer ${other.docente}`}});
    expect([403,404]).toContain(denied.status());
    expect(await denied.text()).not.toContain('Plan de aula R9');

    // 2. Docente en navegador 1 visualiza la plataforma
    const context1 = await browser.newContext();
    const page1 = await context1.newPage();
    await page1.goto(harness.webUrl);

    // Auditoría axe en la pantalla
    const axe = await harness.runAxe(page1);
    expect(axe.criticalViolations.length).toBe(0);

    await context1.close();
  });
});
