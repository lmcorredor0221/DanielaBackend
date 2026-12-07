import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from '@playwright/test';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';

test.describe('AC-08 Respuesta correcta vs irrelevante con IA guionizada', () => {
  let harness;
  let tokens;
  let seed;
  let sessionId;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
    await seedTenantAiConfig(harness.pool, 'inst_andina', {
      activeProvider: 'openai',
      openaiApiKey: 'e2e-local-key',
      monthlyTokenLimit: 50000000,
      monthlyBudgetUsd: 5000
    });
    seed = await seedE2EData(harness.pool, 'inst_andina', {
      prefix: 'ac08',
      workshopConfig: {
        title: 'Ecuaciones y Fracciones inst_andina',
        phases: [{
          name: 'Fase 1',
          items: [{
            question: '¿Cuánto es x si x + 2 = 5?',
            expectedAnswerRegexes: ['x\\s*=\\s*3', '^3$'],
            expectedSolution: '3',
            mathVerification: { kind: 'EQUATION', expectedExpression: 'x = 3' },
            explanation: 'Resta 2 a ambos lados de la ecuación.',
            hints: [],
            competencyId: 'c1'
          }]
        }],
        rubricCriteria: [{ id: 'crit1', name: 'Procedimiento', weight: 100, description: 'Resolución rigurosa' }]
      }
    });
    tokens = await harness.createTokens('inst_andina', {
      docenteId: seed.teacher1.id,
      estudianteId: seed.student1.id
    });

    // Iniciar sesión y registrar log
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

    const turnRes = await fetch(`${harness.apiUrl}/api/v1/tutor/sessions/${sessionId}/turn`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.estudiante}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ studentMessage: 'x + 2 = 5 → x = 3' })
    });
    const turnData = await turnRes.json();
    if (!turnRes.ok) throw new Error(`El turno inicial de AC08 falló: ${JSON.stringify(turnData)}`);
    if (!(turnData.completed === true || turnData.sessionStats?.status === 'COMPLETED')) {
      throw new Error(`AC08 debe completar la sesión antes de evaluar globalmente: ${JSON.stringify(turnData)}`);
    }
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('IA guionizada evalúa correctamente con citas fundadas', async ({ request }) => {
    // Configurar IA guionizada para respuesta correcta
    harness.setAiHandler((req, res, body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl_scripted_08',
        choices: [{
          message: {
            role: 'assistant',
            content: JSON.stringify({
              evaluation: {
                suggestedScore: 4.8,
                masteryLevel: 3,
                rationale: 'Procedimiento verificado con citas directas del estudiante.',
                criteria: [{
                  criterionId: 'crit1',
                  level: 3,
                  independenceMode: 'INDEPENDENT',
                  rationale: 'Resolución exacta',
                  evidenceQuotes: ['x + 2 = 5']
                }]
              }
            })
          }
        }]
      }));
    });

    const evalRes = await request.post(`${harness.apiUrl}/api/v1/evaluator/evaluate`, {
      headers: {
        Authorization: `Bearer ${tokens.docente}`,
        'Content-Type': 'application/json'
      },
      data: {
        sessionId,
        assignmentId: seed.assignmentId
      }
    });

    expect([200, 201]).toContain(evalRes.status());
    const evalData = await evalRes.json();
    expect(evalData.success).toBe(true);
    expect(evalData.evaluationId).toBeDefined();

    harness.resetAiHandler();
  });
});
