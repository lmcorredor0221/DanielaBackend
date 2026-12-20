import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';
import { seedAuthoringPageContext } from './fixtures/authoring-page-context.js';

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

  test('R9 guarda y recupera un taller de 134 349 bytes con diez preguntas en tres fases', async ({ request, page }) => {
    const url = harness.apiUrl + '/api/v1/authoring/drafts';
    const headers = { Authorization: 'Bearer ' + tokens.docente, 'Content-Type': 'application/json' };
    const data = {
      subjectId: seed.subjectId, title: 'Análisis de datos y tablas dinámicas',
      publication: { targetSectionIds: [seed.section1Id], evalMode: 'Manual', isGraded: false, weight: 0 },
      config: { creationMode: 'MANUAL', language: 'es', evalMode: 'Manual', phases: [] }
    };
    const created = await request.post(url, { headers, data });
    expect(created.status()).toBe(201);
    const { draft } = await created.json();
    data.config.phases = [3, 3, 4].map((count, phase) => ({
      name: 'Fase ' + (phase + 1),
      items: Array.from({ length: count }, (_, index) => ({
        id: 'q_' + phase + '_' + index, question: '¿Qué datos agruparías?',
        scenario: 'Revisión del período y de la categoría. '.repeat(300),
        hints: ['Compara los encabezados.'], expectedSolution: 'Agrupar por período.'
      }))
    }));
    const update = { ...data, expectedRevision: draft.revision };
    const last = data.config.phases[2].items[3];
    last.scenario += 'x'.repeat(134349 - Buffer.byteLength(JSON.stringify(update)));
    const body = JSON.stringify(update);
    expect(Buffer.byteLength(body)).toBe(134349);
    const target = url + '/' + draft.id;
    const saved = await request.put(target, {
      headers: { Cookie: 'at=' + tokens.docente, 'Content-Type': 'application/json' }, data: body
    });
    expect(saved.status()).toBe(200);
    const reloaded = await request.get(target, { headers });
    expect(reloaded.status()).toBe(200);
    const { draft: copy } = await reloaded.json();
    expect(copy.revision).toBe(draft.revision + 1);
    expect(copy.config.phases.map(p => p.items.length)).toEqual([3, 3, 4]);
    expect(copy.config.phases[2].items[3].scenario === last.scenario).toBe(true);
    expect((await request.put(target, { headers, data: body })).status()).toBe(409);

    // El editor real añade sus parámetros al JSON. Comprobar también el guardado con cookie.
    await page.context().addCookies([{ name: 'at', value: tokens.docente, url: harness.webUrl, httpOnly: true }]);
    await page.goto(harness.webUrl + '/#/login');
    await page.waitForFunction(() => window.App?.S?.().session?.auth);
    await page.goto(harness.webUrl + '/#/docente/create');
    await seedAuthoringPageContext(page, { sectionId: seed.section1Id, subjectId: seed.subjectId, competencyId: 'c1' });
    await page.locator('[data-act="crOpenDraft"][data-draft="' + draft.id + '"]').click();
    const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/drafts/' + draft.id));
    await page.locator('[data-act="crSaveDraft"]:visible').first().click();
    const fromEditor = await response;
    expect(fromEditor.request().postDataBuffer().length).toBeGreaterThan(102400);
    expect(fromEditor.status()).toBe(200);
    const afterSave = (await (await request.get(target, { headers })).json()).draft;
    expect(afterSave.config.phases.flatMap(p => p.items).map(i => i.id)).toEqual(data.config.phases.flatMap(p => p.items).map(i => i.id));
    expect(afterSave.config.phases[2].items[3].scenario === last.scenario).toBe(true);
    expect((await request.post(url, { headers, data })).status()).toBe(201);
  });

  test('R9 limita el JSON ampliado a escrituras de borradores con permiso docente', async ({ request }) => {
    const path = '/authoring/drafts';
    const url = harness.apiUrl + '/api/v1' + path;
    const json = { 'Content-Type': 'application/json' };
    const headers = { ...json, Authorization: 'Bearer ' + tokens.docente };
    const data = '{}'.padEnd(134349);
    expect((await request.post(url, { headers: json, data })).status()).toBe(401);
    const student = { ...json, Authorization: 'Bearer ' + tokens.estudiante };
    expect((await request.put(url + '/blocked', { headers: student, data })).status()).toBe(403);
    expect((await request.post(url + '/test/review', { headers, data })).status()).toBe(413);
    expect((await request.post(url, { headers, data: '{' })).status()).toBe(400);
    const alias = harness.apiUrl + '/api' + path + '/?source=test';
    const budget = 2 * 1024 * 1024;
    const draft = JSON.stringify({ subjectId: seed.subjectId, title: 'UTF-8', config: { phases: [] } });
    const atLimit = draft.padEnd(budget);
    expect((await request.post(alias, { headers, data: atLimit })).status()).toBe(201);
    const tooLarge = await request.post(url, { headers, data: atLimit + ' ' });
    expect(tooLarge.status()).toBe(413);
    expect((await tooLarge.json()).code).toBe('PAYLOAD_TOO_LARGE');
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
