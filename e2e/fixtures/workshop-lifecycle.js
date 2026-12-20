import assert from 'node:assert/strict';
import cleanupContract from '../../scripts/exec/cleanup-contract.cjs';

const { attemptCleanupSteps, createCleanupAggregate } = cleanupContract;
const dialogReadyPages = new WeakSet();

const waitFor = (page, method, suffix) => page.waitForResponse(response =>
  response.request().method() === method && new URL(response.url()).pathname.endsWith(suffix)
);

/** Read durable physical-call and logical-operation metrics for a local comparison window. */
export async function snapshotAiAccounting(pool, tenantId) {
  const [calls, operations, drafts] = await Promise.all([
    pool.query(`SELECT COALESCE(workflow_type,'UNKNOWN') AS workflow_type,
                       COALESCE(usage_stage,'UNKNOWN') AS usage_stage,
                       COUNT(*)::int AS calls,
                       COALESCE(SUM(input_tokens),0)::bigint AS input_tokens,
                       COALESCE(SUM(output_tokens),0)::bigint AS output_tokens,
                       COALESCE(SUM(cached_tokens),0)::bigint AS cached_tokens,
                       COALESCE(SUM(latency_ms),0)::bigint AS latency_total_ms,
                       COALESCE(SUM(estimated_cost_usd),0)::numeric AS cost_usd,
                       MIN(provider) AS provider,MIN(model) AS model,
                       MIN(price_catalog_id) AS price_catalog_id,
                       MIN(price_effective_from) AS price_effective_from,
                       MIN(input_cost_per_m) AS input_cost_per_m,
                       MIN(output_cost_per_m) AS output_cost_per_m,
                       MIN(cached_input_cost_per_m) AS cached_input_cost_per_m
                FROM ai_calls WHERE tenant_id=$1
                GROUP BY 1,2 ORDER BY 1,2`, [tenantId]),
    pool.query(`SELECT scope,status,usage_status,COUNT(*)::int AS operations,
                       COALESCE(SUM(prompt_tokens),0)::bigint AS input_tokens,
                       COALESCE(SUM(completion_tokens),0)::bigint AS output_tokens,
                       COALESCE(SUM(cached_tokens),0)::bigint AS cached_tokens,
                       COALESCE(SUM(duration_ms),0)::bigint AS duration_ms,
                       COALESCE(SUM(cost_usd),0)::numeric AS cost_usd
                FROM authoring_operations WHERE tenant_id=$1
                GROUP BY scope,status,usage_status ORDER BY scope,status,usage_status`, [tenantId]),
    pool.query(`SELECT COALESCE(creation_mode,'UNKNOWN') AS creation_mode,COUNT(*)::int AS drafts
                FROM workshop_drafts WHERE tenant_id=$1 GROUP BY 1 ORDER BY 1`, [tenantId])
  ]);
  return {
    physicalCalls: calls.rows.map(row => ({
      workflowType: row.workflow_type, stage: row.usage_stage, calls: Number(row.calls),
      inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens),
      cachedTokens: Number(row.cached_tokens), latencyTotalMs: Number(row.latency_total_ms),
      costUsd: Number(row.cost_usd), provider: row.provider, model: row.model,
      priceCatalogId: row.price_catalog_id, priceEffectiveFrom: row.price_effective_from == null ? null : Number(row.price_effective_from),
      inputCostPerM: row.input_cost_per_m == null ? null : Number(row.input_cost_per_m),
      outputCostPerM: row.output_cost_per_m == null ? null : Number(row.output_cost_per_m),
      cachedInputCostPerM: row.cached_input_cost_per_m == null ? null : Number(row.cached_input_cost_per_m),
      costBasis: row.provider === 'mock-provider' || row.provider === 'mock'
        ? 'ZERO_RATE_MOCK_FIXTURE'
        : row.price_catalog_id ? 'CATALOG_RATE' : 'MISSING_RATE',
      costComparable: !['mock-provider', 'mock'].includes(row.provider) && Boolean(row.price_catalog_id)
    })),
    logicalOperations: operations.rows.map(row => ({
      scope: row.scope, status: row.status, usageStatus: row.usage_status,
      operations: Number(row.operations), inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens), cachedTokens: Number(row.cached_tokens),
      durationMs: Number(row.duration_ms), costUsd: Number(row.cost_usd)
    })),
    drafts: drafts.rows.map(row => ({ creationMode: row.creation_mode, drafts: Number(row.drafts) }))
  };
}

function subtractGroups(beforeRows, afterRows, keys, fields) {
  const id = row => keys.map(key => row[key]).join('|');
  const beforeById = new Map(beforeRows.map(row => [id(row), row]));
  const afterById = new Map(afterRows.map(row => [id(row), row]));
  return [...new Set([...beforeById.keys(), ...afterById.keys()])].sort().map(key => {
    const before = beforeById.get(key) || {};
    const after = afterById.get(key) || {};
    const delta = Object.fromEntries(fields.map(field => [field, Number(after[field] || 0) - Number(before[field] || 0)]));
    return { ...before, ...after,
      ...Object.fromEntries(keys.map(field => [field, after[field] ?? before[field]])), ...delta };
  }).filter(row => fields.some(field => row[field] !== 0));
}

export async function reportAiAccountingDelta(pool, tenantId, mode, before) {
  const after = await snapshotAiAccounting(pool, tenantId);
  const physicalCalls = subtractGroups(before.physicalCalls, after.physicalCalls,
    ['workflowType', 'stage'], ['calls', 'inputTokens', 'outputTokens', 'cachedTokens', 'latencyTotalMs', 'costUsd'])
    .map(row => ({ ...row, averageLatencyMs: row.calls ? Math.round(row.latencyTotalMs / row.calls) : 0 }));
  const logicalOperations = subtractGroups(before.logicalOperations, after.logicalOperations,
    ['scope', 'status', 'usageStatus'], ['operations', 'inputTokens', 'outputTokens', 'cachedTokens', 'durationMs', 'costUsd']);
  const drafts = subtractGroups(before.drafts, after.drafts, ['creationMode'], ['drafts']);
  const report = { mode, physicalCalls, logicalOperations, drafts };
  console.log(`[TT11 L4 usage] ${JSON.stringify(report)}`);
  return { after, report };
}

export async function editCreatorItemThroughDom(page, { phase = 0, item = 0, question, expected, hints, explanation }) {
  await page.locator(`[data-work-anchor^="question:"] [data-act="crEditItem"][data-pi="${phase}"][data-ii="${item}"]`).click();
  const modal = page.locator('form.mod');
  await modal.locator('[name="question"]').fill(question);
  await modal.locator('[name="expected"]').fill(expected);
  await modal.locator('[name="hints"]').fill(hints.join('\n'));
  await modal.locator('[name="explanation"]').fill(explanation);
  await modal.getByRole('button', { name: 'Guardar Cambios' }).click();
}

export async function editCreatorFieldThroughDom(page, field, value) {
  const details=page.locator('#authoring-panel-config');
  if(await details.count()&&!await details.isVisible())await page.locator('[data-panel-view="both"]').click();
  await page.locator(`[data-act="crEdit"][data-k="${field}"]`).click();
  const modal = page.locator('form.mod');
  if (field === 'example') {
    await modal.locator('[name="a"]').fill(value.question);
    await modal.locator('[name="b"]').fill(value.answer);
  } else {
    await modal.locator('[name="v"]').fill(value);
  }
  await page.evaluate(() => {
    window.__authoringToastMessages = [];
    const toasts = document.getElementById('toasts');
    new MutationObserver(() => {
      window.__authoringToastMessages.push(...[...toasts.querySelectorAll('.toast')].map(toast => toast.innerText));
    }).observe(toasts, { childList: true, subtree: true });
  });
  await modal.getByRole('button', { name: 'Guardar' }).click();
  // Field edits now persist against the server revision before the modal closes.
  try {
    await modal.waitFor({ state: 'detached', timeout: 15000 });
  } catch {
    const messages = await page.evaluate(() => window.__authoringToastMessages || []);
    throw new Error(`El editor no cerró después de guardar ${field}. Mensajes: ${messages.join(' | ') || 'sin feedback visible'}`);
  }
}

export async function editCreatorRubricThroughDom(page, { row = 0, name, weight, description }) {
  await page.locator(`[data-act="crEditCriterion"][data-ri="${row}"]`).click();
  const modal = page.locator('form.mod');
  await modal.locator('[name="name"]').fill(name);
  await modal.locator('[name="weight"]').fill(String(weight));
  await modal.locator('[name="desc"]').fill(description);
  await modal.getByRole('button', { name: 'Guardar' }).click();
}

export async function prepareCreatorPublicationThroughDom(page, { type = 'Calificable', weight = 100, evalMode = 'Híbrida' } = {}) {
  // Some editor actions persist asynchronously and keep crStep guarded while
  // crSending is true. Do not turn that normal busy window into an opaque
  // timeout waiting for publication controls that cannot render yet.
  try {
    await page.waitForFunction(() => window.App?.ui?.f?.crSending !== true, null, { timeout: 20000 });
  } catch {
    const state = await page.evaluate(() => ({
      sending: window.App?.ui?.f?.crSending,
      typing: window.App?.ui?.typing,
      step: window.App?.S?.()?.creator?.step,
      draftId: window.App?.S?.()?.creator?.draftId,
      progress: window.App?.ui?.f?.crActionProgress?.stage,
      transitions: window.__crSendingTransitions || []
    }));
    throw new Error(`Authoring editor stayed busy before publication navigation: ${JSON.stringify(state)}`);
  }
  await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
  await page.waitForFunction(() => window.App?.S?.()?.creator?.step === 'publish', null, { timeout: 20000 });
  await page.locator('select[name="sec"]').waitFor({ state: 'visible' });
  await page.locator('select[name="type"]').selectOption(type);
  await page.locator('input[name="weight"]').fill(String(weight));
  await page.locator('select[name="evalMode"]').selectOption(evalMode);
}

export async function keepOnlyFirstCreatorPhaseThroughDom(page) {
  if (!dialogReadyPages.has(page)) {
    page.on('dialog', dialog => dialog.accept());
    dialogReadyPages.add(page);
  }
  let count = await page.locator('[data-act="crDeletePhase"]').count();
  while (count > 1) {
    await page.getByTestId(`btn-phase-more-${count - 1}`).click();
    await page.locator(`[data-act="crDeletePhase"][data-pi="${count - 1}"]`).click();
    count = await page.locator('[data-act="crDeletePhase"]').count();
  }
}

export async function saveCreatorDraftThroughDom(page, options = {}) {
  await prepareCreatorPublicationThroughDom(page, options);
  const responseWait = page.waitForResponse(response => {
    const pathname = new URL(response.url()).pathname;
    return ['POST', 'PUT'].includes(response.request().method()) &&
      /^\/api\/v1\/authoring\/drafts(?:\/[^/]+)?$/.test(pathname);
  });
  await page.locator('[data-act="crPub"][data-m="draft"]').click();
  const response = await responseWait;
  const body = await response.json();
  assert.ok([200, 201].includes(response.status()), JSON.stringify(body));
  assert.ok(body.draft?.id, JSON.stringify(body));
  return body.draft;
}

/** Publish the currently open creator draft only through its visible UI controls. */
export async function publishCreatorThroughDom(page, options = {}) {
  if (!dialogReadyPages.has(page)) {
    page.on('dialog', dialog => dialog.accept());
    dialogReadyPages.add(page);
  }
  await prepareCreatorPublicationThroughDom(page, options);
  // Review, prepare, approve and publish are four distinct teacher actions.
  const reviewButton = page.locator('[data-act="crPub"][data-m="review"]');
  await options.recordState?.('entrega');
  const reviewWait = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/v1\/authoring\/drafts\/[^/]+\/review$/.test(new URL(response.url()).pathname));
  await reviewButton.click();
  const reviewResponse=await reviewWait,reviewBody=await reviewResponse.json();
  assert.equal(reviewResponse.status(), 200, JSON.stringify(reviewBody));
  assert.equal(reviewBody.draft?.status, 'IN_REVIEW');
  assert.match(reviewBody.draft?.contentHash || '', /^[a-f0-9]{64}$/);

  const prepareButton=page.locator('[data-act="crPub"][data-m="prepare"]');
  await prepareButton.waitFor({state:'visible'});
  await options.recordState?.('revisada');
  const prepareWait=page.waitForResponse(response=>response.request().method()==='POST'&&/\/api\/v1\/authoring\/drafts\/[^/]+\/prepare-publication$/.test(new URL(response.url()).pathname));
  await prepareButton.click();
  const prepareResponse=await prepareWait,prepareBody=await prepareResponse.json();
  assert.equal(prepareResponse.status(),200,JSON.stringify(prepareBody));
  assert.equal(prepareBody.draft?.status,'IN_REVIEW');
  assert.equal(prepareBody.draft?.contentHash,reviewBody.draft.contentHash);

  const approveButton=page.locator('[data-act="crPub"][data-m="approve"]');
  await approveButton.waitFor({state:'visible'});
  await options.recordState?.('preparada');
  const approvalWait = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/v1\/authoring\/drafts\/[^/]+\/approve$/.test(new URL(response.url()).pathname));
  let publishRequests=[];
  const publishButton=page.locator('[data-act="crPub"][data-m="publish"]');
  page.on('request',request=>{if(request.method()==='POST'&&/\/api\/v1\/authoring\/drafts\/[^/]+\/publish$/.test(new URL(request.url()).pathname))publishRequests.push(request.url())});
  await approveButton.click();
  const approvalResponse=await approvalWait,approvalBody=await approvalResponse.json();
  assert.equal(approvalResponse.status(), 200, JSON.stringify(approvalBody));
  assert.equal(approvalBody.draft?.status, 'APPROVED');
  assert.equal(approvalBody.draft?.approval?.contentHash, reviewBody.draft.contentHash);
  await publishButton.waitFor({state:'visible'});
  assert.deepEqual(publishRequests,[], 'approval must not publish the draft');
  await options.recordState?.('aprobada');

  const publishWait = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/v1\/authoring\/drafts\/[^/]+\/publish$/.test(new URL(response.url()).pathname));
  await publishButton.click();
  const publishResponse=await publishWait,publishedBody=await publishResponse.json();
  assert.equal(publishResponse.status(), 200, JSON.stringify(publishedBody));
  assert.equal(publishRequests.length,1);
  return { ...publishedBody, draft: reviewBody.draft, approvalVerified: true, reviewedContentHash: reviewBody.draft.contentHash };
}

/** Complete a one-item published assignment through student and teacher DOMs. */
export async function completePublishedWorkshopCycle({ browser, harness, assignmentId, studentCookie, teacherCookie, expectedQuestion, expectedAnswer, modifyBeforeApprove = false, processEvaluationEvent }) {
  const studentContext = await browser.newContext();
  await studentContext.addCookies([studentCookie]);
  const studentPage = await studentContext.newPage();
  const pageErrors = [];
  studentPage.on('pageerror', error => pageErrors.push(error.message));
  let teacherContext;
  let operationError;
  try {
    await studentPage.goto(`${harness.webUrl}/#/login`);
    await studentPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
    const startedWait = pageResponse(studentPage, response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/tutor/sessions/start')
    );
    await studentPage.goto(`${harness.webUrl}/#/estudiante/workshop/${encodeURIComponent(assignmentId)}`);
    await studentPage.locator('#ses-in, textarea[data-in="sesPartIn"]').first().waitFor();
    const questionText = await studentPage.locator('#view').innerText();
    assert.ok(questionText.includes(expectedQuestion), `published student view should contain the approved prompt: ${expectedQuestion}`);
    const startedResponse = await startedWait;
    assert.equal(startedResponse.status(), 200, await startedResponse.text());
    const started = await startedResponse.json();
    const sessionId = started.sessionId || started.session?.id;
    assert.ok(sessionId, JSON.stringify(started));

    const answer = studentPage.locator('#ses-in, textarea[data-in="sesPartIn"]').first();
    await answer.fill(expectedAnswer);
    const submittedWait = pageResponse(studentPage, response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith(`/sessions/${sessionId}/turn`)
    );
    await studentPage.locator('[data-act="sesSend"]').click();
    const submittedResponse = await submittedWait;
    assert.equal(submittedResponse.status(), 200, await submittedResponse.text());
    const submitted = await submittedResponse.json();
    assert.ok(submitted.completed === true || submitted.sessionStats?.status === 'COMPLETED', JSON.stringify(submitted));

    const event = (await harness.pool.query(
      `SELECT id, tenant_id, payload FROM outbox_events
       WHERE event_type = 'evaluate_evidence' AND payload->>'sessionId' = $1
         AND payload->>'evidenceId' IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    )).rows[0];
    assert.ok(event, 'completed session enqueues its real evaluation job');
    const { executeJob } = await import('../../apps/api/dist/jobs/handlers.js');
    const jobData = { ...event.payload, tenantId: event.tenant_id, eventId: event.id };
    const jobResult = processEvaluationEvent
      ? await processEvaluationEvent(event, jobData)
      : await executeJob('evaluate_evidence', jobData);
    assert.equal(jobResult.success, true, JSON.stringify(jobResult));
    const evaluation = (await harness.pool.query(
      'SELECT id, status, review_revision FROM final_evaluations WHERE tenant_id = $1 AND session_id = $2',
      [event.tenant_id, sessionId]
    )).rows[0];
    assert.ok(evaluation?.id);
    assert.ok(['PENDING_REVIEW', 'FAILED_TECHNICAL'].includes(evaluation.status), `unexpected pre-review state ${evaluation.status}`);
    assert.equal(evaluation.status, 'PENDING_REVIEW', 'successful local provider fixture must produce a reviewable result');

    if(modifyBeforeApprove){
      const response=await fetch(`${harness.apiUrl}/api/v1/evaluator/reviews/${encodeURIComponent(evaluation.id)}/modify`,{
        method:'POST',headers:{Authorization:`Bearer ${teacherCookie.value}`,'Content-Type':'application/json'},
        body:JSON.stringify({level:2,score:4.25,note:'Ajuste docente justificado para validar la revisión de extremo a extremo.',expectedRevision:Number(evaluation.review_revision||0)})
      });
      const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));
      assert.equal(body.evaluation?.status,'MODIFIED');
      const modified=(await harness.pool.query('SELECT status,final_score,review_revision FROM final_evaluations WHERE tenant_id=$1 AND id=$2',[event.tenant_id,evaluation.id])).rows[0];
      assert.equal(modified.status,'MODIFIED');assert.equal(Number(modified.final_score),4.25);assert.equal(Number(modified.review_revision),Number(evaluation.review_revision||0)+1);
    }

    teacherContext = await browser.newContext();
    await teacherContext.addCookies([teacherCookie]);
    const teacherPage = await teacherContext.newPage();
    teacherPage.on('pageerror', error => pageErrors.push(error.message));
    await teacherPage.goto(`${harness.webUrl}/#/login`);
    await teacherPage.waitForFunction(() => window.App?.S?.().session?.auth === true);
    await teacherPage.goto(`${harness.webUrl}/#/docente/review`);
    const reviewRow = teacherPage.locator(`.li[data-evaluation-id="${evaluation.id}"]`);
    await reviewRow.waitFor();
    await reviewRow.getByTestId('review-open').click();
    await teacherPage.getByTestId('review-detail').waitFor();

    if (modifyBeforeApprove) {
      const publishAfterModify = teacherPage.getByTestId('review-publish');
      await publishAfterModify.waitFor({ state: 'visible' });
    } else {
      const approve = teacherPage.getByTestId('review-approve');
      await approve.waitFor({ state: 'visible' });
      const approvedWait = pageResponse(teacherPage, response =>
        response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith(`/reviews/${evaluation.id}/approve`)
      );
      await approve.click();
      assert.equal((await approvedWait).status(), 200);
    }
    const publish = teacherPage.getByTestId('review-publish');
    await publish.waitFor({ state: 'visible' });
    const gradePublishedWait = pageResponse(teacherPage, response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith(`/reviews/${evaluation.id}/publish`)
    );
    await publish.click();
    assert.equal((await gradePublishedWait).status(), 200);

    const publishedGrade = (await harness.pool.query(
      'SELECT status, final_score FROM final_evaluations WHERE tenant_id = $1 AND id = $2',
      [event.tenant_id, evaluation.id]
    )).rows[0];
    assert.equal(publishedGrade.status, 'PUBLISHED');
    assert.notEqual(publishedGrade.final_score, null);

    await studentPage.goto(`${harness.webUrl}/#/estudiante/profile`);
    const grades = await studentPage.evaluate(() => window.App.api.get('/api/v1/evaluator/my-grades'));
    const visibleGrade = grades.grades.find(row => row.assignmentId === assignmentId);
    assert.ok(visibleGrade, JSON.stringify(grades));
    assert.equal(Number(visibleGrade.finalScore), Number(publishedGrade.final_score));
    const gradeCard = studentPage.locator(`[data-official-grade="${visibleGrade.id}"]`);
    await gradeCard.waitFor();
    assert.deepEqual(pageErrors, [], `browser page errors: ${pageErrors.join(' | ')}`);

    return { assignmentId, sessionId, evaluationId: evaluation.id, finalScore: Number(publishedGrade.final_score) };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    const closeFailures = await attemptCleanupSteps([
      { name: 'student context', run: () => studentContext.close() },
      ...(teacherContext ? [{ name: 'teacher context', run: () => teacherContext.close() }] : [])
    ]);
    if (closeFailures.length) {
      const cleanupError = createCleanupAggregate('Cleanup de contextos del ciclo de taller', closeFailures);
      if (operationError) {
        operationError.cleanupError = cleanupError;
        operationError.cleanupState = 'inspect-required';
      } else throw cleanupError;
    } else if (operationError) {
      operationError.cleanupState = 'verified';
    }
  }
}

function pageResponse(page, predicate) {
  const waiting = page.waitForResponse(predicate);
  waiting.catch(() => {});
  return waiting;
}
