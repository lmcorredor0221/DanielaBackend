import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';
import { completePublishedWorkshopCycle } from './fixtures/workshop-lifecycle.js';
import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';

test.describe('AC-11 revisión docente, modificación y publicación trazable', () => {
  let harness;
  let tokens;
  let seed;
  let teacherCookie;
  let studentCookie;
  let previousMathTraceDir;
  let traceDirectory;

  test.beforeAll(async () => {
    previousMathTraceDir = process.env.MATH_TRACE_DIR;
    traceDirectory = await mkdtemp(path.join(os.tmpdir(), 'daniela-ac11-math-traces-'));
    process.env.MATH_TRACE_DIR = traceDirectory;
    harness = new E2EHarness();
    await harness.start();
    await seedTenantAiConfig(harness.pool, 'inst_andina', {
      activeProvider: 'openai', openaiApiKey: 'e2e-local-key', monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000, dailyTokensPerUser: 5000000, tokensPerMinute: 5000000
    });
    seed = await seedE2EData(harness.pool, 'inst_andina', {
      prefix: `rce04b_review_${Date.now()}`,
      workshopConfig: {
        title: 'RCE04b sesión para revisión docente',
        evalMode: 'Manual',
        knowledgeMode: 'AI_ONLY',
        scoringPolicy: 'RUBRIC_LEGACY',
        rubricCriteria: [{ id: 'rce04b_criterion', name: 'Resolución', weight: 100, description: 'Despeja y comprueba la ecuación.' }],
        phases: [{ name: 'Ecuaciones', items: [{ id: 'rce04b_item', question: '¿Cuánto es x si x + 2 = 5?', scenario: 'Una ecuación lineal debe resolverse y comprobarse.', expectedSolution: '3', maxPoints: 10,
          hints: ['Identifica la operación que acompaña a x.', 'Aplica la operación inversa en ambos miembros.', 'Sustituye el valor obtenido para comprobarlo.'] }] }]
      }
    });
    await harness.pool.query(`INSERT INTO section_teacher_assignments
      (tenant_id,id,section_id,teacher_id,grant_kind,source,valid_from,created_at)
      VALUES($1,$2,$3,$4,'CURRENT_ASSIGNMENT','SECTION_WRITE',$5,$5) ON CONFLICT DO NOTHING`,
    ['inst_andina', `rce04b_grant_${Date.now()}`, seed.section1Id, seed.teacher1.id, Date.now() - 60_000]);
    tokens = await harness.createTokens('inst_andina', {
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

  test('E09: sesión real, modificar con revisión exacta, publicar y mostrar la misma nota al estudiante', async ({ browser }) => {
    const cycle = await completePublishedWorkshopCycle({
      browser,
      harness,
      assignmentId: seed.assignmentId,
      studentCookie,
      teacherCookie,
      expectedQuestion: '¿Cuánto es x si x + 2 = 5?',
      expectedAnswer: '3',
      modifyBeforeApprove: true
    });

    expect(cycle.finalScore).toBe(4.25);
    const audit = await harness.pool.query(
      `SELECT revision,operation,note FROM evaluation_review_events
       WHERE tenant_id='inst_andina' AND evaluation_id=$1 ORDER BY revision`,
      [cycle.evaluationId]
    );
    expect(audit.rows.map(row => row.operation)).toEqual(['MODIFY']);
    expect(audit.rows[0].note).toContain('Ajuste docente justificado');
    const published = await harness.pool.query(
      `SELECT e.status,e.final_score,g.score,g.is_published
       FROM final_evaluations e JOIN grades g ON g.tenant_id=e.tenant_id AND g.assignment_id=e.assignment_id AND g.student_id=e.student_id
       WHERE e.tenant_id='inst_andina' AND e.id=$1`,
      [cycle.evaluationId]
    );
    expect(published.rows[0]).toMatchObject({ status: 'PUBLISHED', is_published: true });
    expect(Number(published.rows[0].final_score)).toBe(4.25);
    expect(Number(published.rows[0].score)).toBe(4.25);
    const profile = await harness.pool.query(
      'SELECT id FROM learning_profiles WHERE tenant_id=$1 AND student_id=$2 AND section_id=$3',
      ['inst_andina', seed.student1.id, seed.section1Id]
    );
    expect(profile.rows).toHaveLength(1);
    expect(profile.rows[0].id.length).toBeLessThanOrEqual(64);
  });
});
