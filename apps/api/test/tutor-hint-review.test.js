import test from 'node:test';
import assert from 'node:assert/strict';
import { TutorRuntime } from '../dist/application/tutor-runtime.js';

test('hint quality review can complete under the configured 10000-token ceiling', async () => {
  let captured;
  const runtime = new TutorRuntime({
    retrieve: async () => ({ retrieved: [], isBlockedByStrictDocs: false }),
    dispatch: async request => {
      captured = request;
      return { status: 'COMPLETED', modelMetadata: { provider: 'deepseek' },
        output: { reply: '{"approved":true,"issues":[]}' } };
    }
  });
  const result = await runtime.reviewHelp({ tenantId: 't', userId: 'teacher', sessionId: 'preview',
    subjectId: 'subject', title: 'Taller', config: {}, studentMessage: '', currentQuestion: 'Pregunta',
    evidencePolicy: 'PARAPHRASE_ALLOWED' }, { item: { question: 'Pregunta', assessmentSpec: { requirements: [] } },
    reply: 'Pista breve', previousHelps: [] });
  assert.equal(captured.constraints.maxOutputTokens, 10000);
  assert.deepEqual(result, { approved: true, issues: [] });
});
