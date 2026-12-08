import { test, expect } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';
import { completePublishedWorkshopCycle } from './fixtures/workshop-lifecycle.js';
import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';

test.describe('AC-10 evaluación en cola, reinicio de proceso e idempotencia', () => {
  let harness;
  let tokens;
  let seed;
  let tenantId;
  let studentCookie;
  let teacherCookie;
  let traceDirectory;
  let previousMathTraceDir;

  test.beforeAll(async () => {
    previousMathTraceDir = process.env.MATH_TRACE_DIR;
    traceDirectory = await mkdtemp(path.join(os.tmpdir(), 'daniela-ac10-math-traces-'));
    process.env.MATH_TRACE_DIR = traceDirectory;
    harness = new E2EHarness();
    await harness.start();
    const suffix = Date.now().toString(36);
    tenantId = `rce04b_${suffix}`;
    seed = await seedE2EData(harness.pool, tenantId, {
      prefix: `rce04b_${suffix}`,
      workshopConfig: {
        title: 'RCE04b cola durable',
        evalMode: 'Manual',
        scoringPolicy: 'RUBRIC_LEGACY',
        knowledgeMode: 'AI_ONLY',
        rubricCriteria: [{ id: 'rce04b_criterion', name: 'Resolución', weight: 100, description: 'Despeja y comprueba la ecuación.' }],
        phases: [{ name: 'Ecuaciones', items: [{ id: 'rce04b_item', question: '¿Cuánto es x si x + 2 = 5?', scenario: 'Una ecuación lineal debe resolverse y comprobarse.', expectedSolution: '3', maxPoints: 10,
          hints: ['Identifica la operación que acompaña a x.', 'Aplica la operación inversa en ambos miembros.', 'Sustituye el valor obtenido para comprobarlo.'] }] }]
      }
    });
    await harness.pool.query(`INSERT INTO section_teacher_assignments
      (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
      VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5) ON CONFLICT DO NOTHING`,
    [tenantId, `rce04b_grant_${suffix}`, seed.section1Id, seed.teacher1.id, Date.now() - 60_000]);
    await seedTenantAiConfig(harness.pool, tenantId, {
      activeProvider: 'openai', openaiApiKey: 'e2e-local-key', monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000, dailyTokensPerUser: 5000000, tokensPerMinute: 5000000
    });
    tokens = await harness.createTokens(tenantId, {
      docenteId: seed.teacher1.id,
      estudianteId: seed.student1.id
    });
    teacherCookie = { name: 'at', value: tokens.docente, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
    studentCookie = { name: 'at', value: tokens.estudiante, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' };
  });

  test.afterAll(async () => {
    await harness?.stop();
    if (previousMathTraceDir === undefined) delete process.env.MATH_TRACE_DIR;
    else process.env.MATH_TRACE_DIR = previousMathTraceDir;
    if (traceDirectory) await rm(traceDirectory, { recursive: true, force: true });
  });

  test('La cola de evaluación es resiliente y procesa idempotentemente tras reinicio', async ({ browser }, testInfo) => {
    let firstProcess;
    const cycle = await completePublishedWorkshopCycle({
      browser,
      harness,
      assignmentId: seed.assignmentId,
      studentCookie,
      teacherCookie,
      expectedQuestion: '¿Cuánto es x si x + 2 = 5?',
      expectedAnswer: '3',
      modifyBeforeApprove: true,
      processEvaluationEvent: async (_event, jobData) => {
        firstProcess = await harness.runOwnedEvaluationProcess({ mode: 'consume', tenantId });
        expect(firstProcess.processedCount).toBe(firstProcess.deliveries.length);
        const finalDelivery = firstProcess.deliveries.find(delivery => delivery.eventId === jobData.eventId);
        expect(finalDelivery).toBeTruthy();
        expect(finalDelivery.result.success).toBe(true);
        return finalDelivery.result;
      }
    });

    expect(cycle.finalScore).toBe(4.25);
    const event = (await harness.pool.query(
      `SELECT id,tenant_id,payload,status FROM outbox_events
       WHERE event_type='evaluate_evidence' AND payload->>'sessionId'=$1 AND payload->>'evidenceId' IS NULL`,
      [cycle.sessionId]
    )).rows;
    expect(event).toHaveLength(1);
    expect(event[0].status).toBe('PUBLISHED');

    const before = await harness.pool.query(
      `SELECT (SELECT count(*)::int FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2) AS evaluations,
              (SELECT count(*)::int FROM evaluation_runs WHERE tenant_id=$1 AND session_id=$2) AS runs`,
      [tenantId, cycle.sessionId]
    );
    expect(before.rows[0].evaluations).toBe(1);
    expect(before.rows[0].runs).toBeGreaterThan(0);

    const jobData = { ...event[0].payload, tenantId, eventId: event[0].id };
    const restartedProcess = await harness.runOwnedEvaluationProcess({ mode: 'replay', tenantId, eventData: jobData });
    expect(restartedProcess.processId).not.toBe(firstProcess.processId);
    expect(restartedProcess.eventId).toBe(jobData.eventId);
    expect(restartedProcess.job.success).toBe(true);
    expect(restartedProcess.job.replayed).toBe(true);
    expect(restartedProcess.job.evaluationId).toBe(cycle.evaluationId);

    const after = await harness.pool.query(
      `SELECT (SELECT count(*)::int FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2) AS evaluations,
              (SELECT count(*)::int FROM evaluation_runs WHERE tenant_id=$1 AND session_id=$2) AS runs`,
      [tenantId, cycle.sessionId]
    );
    expect(after.rows[0].evaluations).toBe(1);
    expect(after.rows[0].runs).toBe(before.rows[0].runs);
    await writeFile(testInfo.outputPath('e08-process-restart-receipt.json'), JSON.stringify({
        sessionId: cycle.sessionId,
        finalEvaluationId: cycle.evaluationId,
        eventId: event[0].id,
        eventStatus: event[0].status,
        firstWorkerPid: firstProcess.processId,
        replayWorkerPid: restartedProcess.processId,
        firstJob: { success: firstProcess.deliveries.find(delivery => delivery.eventId === jobData.eventId).result.success,
          evaluationId: firstProcess.deliveries.find(delivery => delivery.eventId === jobData.eventId).result.evaluationId },
        replayJob: { success: restartedProcess.job.success, replayed: restartedProcess.job.replayed,
          evaluationId: restartedProcess.job.evaluationId },
        countsBeforeReplay: before.rows[0],
        countsAfterReplay: after.rows[0]
      }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  });
});
