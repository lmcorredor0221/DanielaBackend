import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';
import { seedAuthoringPageContext } from './fixtures/authoring-page-context.js';
import { prepareCreatorPublicationThroughDom } from './fixtures/workshop-lifecycle.js';
import { publishApprovedDraft } from './fixtures/publish-approved-draft.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';

const sourceSnapshot = JSON.parse(readFileSync(new URL(
  '../test/fixtures/authoring/trigonometry.json',
  import.meta.url
), 'utf8'));

test.describe('EH06 · revisión técnica del contenido TRI en copia desechable', () => {
  let harness;
  let seed;
  let teacherCookie;
  let teacherToken;
  let studentCookie;
  const tenantId = 'inst_andina';

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    seed = await seedE2EData(harness.pool, tenantId, { prefix: 'eh06tri' });

    const config = structuredClone(sourceSnapshot.config);
    const itemRows = config.phases.flatMap(phase => phase.items || []);
    const competencyIds = new Set([
      ...(config.competencyIds || []),
      ...itemRows.flatMap(item => item.curriculum?.competencyIds || [])
    ]);
    const objectiveToCompetency = new Map();
    const conceptToCompetency = new Map();
    const achievementToCompetency = new Map();
    for (const item of itemRows) {
      const curriculum = item.curriculum || {};
      const competencyId = (curriculum.competencyIds || [])[0] || [...competencyIds][0];
      for (const id of curriculum.learningObjectiveIds || []) objectiveToCompetency.set(id, competencyId);
      for (const id of curriculum.conceptIds || []) conceptToCompetency.set(id, competencyId);
      for (const id of curriculum.curriculumCriterionIds || []) achievementToCompetency.set(id, competencyId);
    }
    for (const id of competencyIds) {
      await harness.pool.query(
        'INSERT INTO competencies(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
        [id, tenantId, seed.subjectId, id, 'Competencia de referencia del snapshot de Trigonometría.']
      );
    }
    for (const [id, competencyId] of conceptToCompetency) {
      await harness.pool.query(
        'INSERT INTO concepts(id,tenant_id,subject_id,name,description) VALUES($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
        [id, tenantId, seed.subjectId, id, 'Concepto preservado del snapshot TRI.']
      );
      await harness.pool.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
        VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,seed.subjectId,competencyId,id]);
    }
    for (const [id, competencyId] of objectiveToCompetency) {
      await harness.pool.query(
        'INSERT INTO learning_objectives(id,tenant_id,subject_id,text) VALUES($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
        [id, tenantId, seed.subjectId, `Objetivo ${id} del snapshot TRI.`]
      );
      await harness.pool.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id)
        VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,seed.subjectId,id,competencyId]);
    }
    for (const [id, competencyId] of achievementToCompetency) {
      await harness.pool.query(
        'INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text) VALUES($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
        [id, tenantId, seed.subjectId, `Criterio ${id} del snapshot TRI.`]
      );
      await harness.pool.query(`INSERT INTO criterion_competencies(tenant_id,subject_id,offering_scope_key,criterion_id,competency_id)
        VALUES($1,$2,'NULL:LEGACY_TEMPLATE',$3,$4) ON CONFLICT DO NOTHING`,[tenantId,seed.subjectId,id,competencyId]);
    }

    const teacherAuthSession = await createSession(harness.pool, {
      userId: seed.teacher1.id,
      tenantId,
      authMethod: 'LOCAL',
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-EH06-TRI'
    });
    const token = await signAccessToken({
      sub: seed.teacher1.id,
      tid: tenantId,
      role: 'docente',
      email: seed.teacher1.email,
      sid: teacherAuthSession.session.id
    });
    teacherToken = token;
    teacherCookie = { name: 'at', value: token, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
    const studentAuthSession = await createSession(harness.pool, {
      userId: seed.student1.id,
      tenantId,
      authMethod: 'LOCAL',
      ipAddress: '127.0.0.1',
      userAgent: 'Playwright-EH06-TRI-student'
    });
    const studentToken = await signAccessToken({
      sub: seed.student1.id,
      tid: tenantId,
      role: 'estudiante',
      email: seed.student1.email,
      sid: studentAuthSession.session.id
    });
    studentCookie = { name: 'at', value: studentToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'openai',
      openaiApiKey: 'e2e-local-key',
      monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000,
      dailyTokensPerUser: 5000000,
      tokensPerMinute: 5000000,
      purposeQuotaLimits: {}
    });
  });

  test.afterAll(async () => {
    await harness?.stop();
  });

  test('copia las 10 preguntas, vuelve a revisar tras importar y deja aprobación/publicación pendientes', async ({ browser }) => {
    test.setTimeout(120000);
    const context = await browser.newContext();
    await context.addCookies([teacherCookie]);
    const page = await context.newPage();
    try {
      await page.goto(`${harness.webUrl}/#/login`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      await seedAuthoringPageContext(page, {
        sectionId: seed.section1Id,
        subjectId: seed.subjectId,
        competencyId: 'comp_cb_tri_01',
        subjectName: 'Trigonometría · EH06 desechable',
        objective: sourceSnapshot.config.objective
      });

      const config = structuredClone(sourceSnapshot.config);
      delete config.contextSnapshot;
      // A copied receipt is bound to the live tenant/draft; the disposable copy
      // must receive its own explicit pedagogical review through the test UI.
      delete config.pedagogicalReview;
      const publication = {
        targetSectionIds: [seed.section1Id],
        dueDate: Date.now() + 7 * 86400000,
        weight: 100,
        isGraded: true,
        evalMode: 'Híbrida'
      };
      const created = await page.evaluate(async payload => window.App.api.post('/api/v1/authoring/drafts', payload), {
        title: sourceSnapshot.title,
        subjectId: seed.subjectId,
        config,
        publication
      });
      const draftId = created.draft?.id;
      expect(created.success).toBe(true);
      expect(draftId).toBeTruthy();
      expect(created.draft.status).toBe('DRAFT');
      expect(created.draft.pedagogicalReviewState).toBe('MISSING');
      expect(created.draft.config.phases.flatMap(phase => phase.items || [])).toHaveLength(10);

      await page.goto(`${harness.webUrl}/#/docente/create`);
      await seedAuthoringPageContext(page, {
        sectionId: seed.section1Id,
        subjectId: seed.subjectId,
        competencyId: 'comp_cb_tri_01',
        subjectName: 'Trigonometría · EH06 desechable',
        objective: sourceSnapshot.config.objective
      });
      await page.evaluate(id => window.App.openAuthoringDraft(id, { step: 'proposal' }), draftId);
      await page.waitForFunction(id => window.App?.S?.().creator?.draftId === id, draftId);
      await expect(page.locator('#view')).toContainText(sourceSnapshot.title);
      const editorSnapshot = await page.evaluate(() => {
        const config = window.App.S().creator.cfg;
        return {
          questions: config.phases.flatMap(phase => phase.items || []).map(item => ({
            id: item.id,
            question: item.question,
            expectedSolution: item.expectedSolution,
            expectedAnswerRegexes: item.expectedAnswerRegexes,
            verificationMode: item.mathVerificationPolicy?.verificationMode || 'NONE'
          })),
          rubric: config.rubricCriteria?.map(item => ({ id: item.id, weight: item.weight }))
        };
      });
      expect(editorSnapshot.questions.map(item => item.id)).toEqual(
        sourceSnapshot.config.phases.flatMap(phase => phase.items || []).map(item => item.id)
      );
      expect(editorSnapshot.questions.every(item => item.expectedSolution && item.expectedAnswerRegexes?.length)).toBe(true);
      expect(editorSnapshot.rubric.map(item => item.weight)).toEqual([50, 50]);

      await prepareCreatorPublicationThroughDom(page, { type: 'Calificable', weight: 100, evalMode: 'Híbrida' });
      const reviewWait = page.waitForResponse(response => response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/api/v1/authoring/drafts/${draftId}/review`);
      await page.locator('[data-act="crPub"][data-m="review"]').click();
      const reviewResponse = await reviewWait;
      const reviewed = await reviewResponse.json();
      expect(reviewResponse.status(), JSON.stringify(reviewed)).toBe(200);
      expect(reviewed.draft.status).toBe('IN_REVIEW');
      expect(reviewed.draft.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(reviewed.draft.pedagogicalReviewState).toBe('CURRENT');

      const readiness = await page.evaluate(id => window.App.api.get(`/api/v1/authoring/drafts/${id}/publication-readiness`), draftId);
      expect(readiness.readiness).toMatchObject({ status: 'IN_REVIEW', state: 'APPROVAL_REQUIRED', nextAction: 'APPROVE' });
      const beforeVersions = Number((await harness.pool.query(
        'SELECT count(*) FROM workshop_versions WHERE tenant_id=$1', [tenantId]
      )).rows[0].count);
      const publishAttempt = await fetch(`${harness.apiUrl}/api/v1/authoring/drafts/${draftId}/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: reviewed.draft.revision })
      });
      expect(publishAttempt.status).toBe(409);
      expect((await publishAttempt.json()).code).toBe('DRAFT_APPROVAL_REQUIRED');
      expect(Number((await harness.pool.query(
        'SELECT count(*) FROM workshop_versions WHERE tenant_id=$1', [tenantId]
      )).rows[0].count)).toBe(beforeVersions);
      const stored = (await harness.pool.query(
        'SELECT status,version,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2', [tenantId, draftId]
      )).rows[0];
      expect(stored.status).toBe('IN_REVIEW');
      expect(Number(stored.version)).toBe(reviewed.draft.revision);
      expect(stored.content_hash.trim()).toBe(reviewed.draft.contentHash);
      expect((await harness.pool.query('SELECT id FROM workshop_drafts WHERE tenant_id=$1 AND id=$2', [tenantId, sourceSnapshot.id])).rowCount).toBe(0);
    } finally {
      await context.close();
    }
  });

  test('la copia publicada no expone respuestas, criterios privados ni pistas no liberadas al estudiante', async ({ browser }) => {
    test.setTimeout(180000);
    const teacherContext = await browser.newContext();
    await teacherContext.addCookies([teacherCookie]);
    const teacherPage = await teacherContext.newPage();
    let studentContext;
    try {
      await teacherPage.goto(`${harness.webUrl}/#/login`);
      await teacherPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
      const config = structuredClone(sourceSnapshot.config);
      delete config.contextSnapshot;
      delete config.pedagogicalReview;
      const published = await publishApprovedDraft(teacherPage, {
        title: sourceSnapshot.title,
        subjectId: seed.subjectId,
        config,
        targetSectionIds: [seed.section1Id],
        evalMode: 'Híbrida',
        weight: 100,
        isGraded: true
      });
      expect(published.success).toBe(true);
      expect(published.assignments).toHaveLength(1);
      const assignmentId = published.assignments[0].id;
      await teacherContext.close();

      studentContext = await browser.newContext();
      await studentContext.addCookies([studentCookie]);
      const studentPage = await studentContext.newPage();
      await studentPage.goto(`${harness.webUrl}/#/login`);
      await studentPage.waitForFunction(() => window.App?.S?.().session?.auth === true);

      const assignmentResponse = await studentPage.evaluate(async id =>
        window.App.api.get(`/api/v1/student/assignments/${encodeURIComponent(id)}`), assignmentId);
      expect(assignmentResponse.success).toBe(true);
      const studentWorkshop = assignmentResponse.workshop;
      expect(studentWorkshop.phases.flatMap(phase => phase.items)).toHaveLength(10);

      const privateKeys = [
        'expectedSolution', 'expectedAnswerRegexes', 'expect', 'explanation', 'explain', 'sampleAnswer',
        'solution', 'solutionSteps', 'expectedEvidence', 'mathVerification', 'mathVerificationPolicy',
        'assessmentSpec', 'rubricCriteria', 'assessmentPolicySnapshot', 'pedagogicalReview', 'contextSnapshot'
      ];
      const assertNoPrivateMaterial = value => {
        const serialized = JSON.stringify(value);
        const lower = serialized.toLowerCase();
        for (const key of privateKeys) expect(lower).not.toContain(`\"${key.toLowerCase()}\"`);
        const visibleText = [sourceSnapshot.config.objective,
          ...studentWorkshop.phases.flatMap(phase => phase.items.flatMap(item => [item.question, item.scenario || '']))]
          .filter(Boolean).join('\n');
        const privateValues = sourceSnapshot.config.phases.flatMap(phase => phase.items || []).flatMap(item => [
          item.expectedSolution, item.expectedAnswerRegexes, item.expect, item.explanation, item.explain,
          item.sampleAnswer, item.solution, item.solutionSteps, item.expectedEvidence, item.hints,
          item.mathVerification, item.mathVerificationPolicy, item.assessmentSpec
        ]).flatMap(value => {
          if (typeof value === 'string') return [value];
          if (Array.isArray(value)) return value.flatMap(entry => typeof entry === 'string' ? [entry] : []);
          if (value && typeof value === 'object') return Object.values(value).filter(entry => typeof entry === 'string');
          return [];
        }).filter(text => text.length >= 12 && !visibleText.includes(text));
        for (const criterion of sourceSnapshot.config.rubricCriteria || []) {
          for (const text of [criterion.name, criterion.description, criterion.desc]) {
            if (typeof text === 'string' && text.length >= 12 && !visibleText.includes(text)) privateValues.push(text);
          }
        }
        for (const text of privateValues) expect(serialized).not.toContain(text);
      };
      const assignmentList = await studentPage.evaluate(() => window.App.api.get('/api/v1/student/assignments'));
      const listedAssignment = assignmentList.assignments.find(item => item.assignment_id === assignmentId);
      expect(listedAssignment).toBeTruthy();
      assertNoPrivateMaterial(listedAssignment);
      assertNoPrivateMaterial(assignmentResponse);
      for (const item of studentWorkshop.phases.flatMap(phase => phase.items)) {
        expect(item.unlockedHints).toEqual([]);
      }

      const start = await studentPage.evaluate(id =>
        window.App.api.post('/api/v1/tutor/sessions/start', { assignmentId: id }), assignmentId);
      expect(start.success).toBe(true);
      expect(start.sessionId).toBeTruthy();
      assertNoPrivateMaterial(start);
      const session = await studentPage.evaluate(id =>
        window.App.api.get(`/api/v1/tutor/sessions/${encodeURIComponent(id)}`), start.sessionId);
      expect(session.success).toBe(true);
      assertNoPrivateMaterial(session);

      await studentPage.goto(`${harness.webUrl}/#/estudiante/workshop/${encodeURIComponent(assignmentId)}`);
      await studentPage.locator('#ses-in, textarea[data-in="sesPartIn"]').first().waitFor();
      const rendered = await studentPage.locator('#view').innerText();
      const browserState = await studentPage.evaluate(() => JSON.stringify({
        localStorage: Object.fromEntries(Object.keys(localStorage).map(key => [key, localStorage.getItem(key)])),
        sessionStorage: Object.fromEntries(Object.keys(sessionStorage).map(key => [key, sessionStorage.getItem(key)]))
      }));
      assertNoPrivateMaterial({ rendered, browserState });
      expect(rendered).toContain(studentWorkshop.phases[0].items[0].question);
    } finally {
      await teacherContext.close().catch(() => {});
      await studentContext?.close();
    }
  });
});
