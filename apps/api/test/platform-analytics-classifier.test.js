import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { classifyAiUsageDimensions } from '../../../packages/domain/dist/analytics/usage-dimensions.js';

test('AP-11-06a: clasificador SQL normaliza una vez y conserva paridad con el dominio', async () => {
  await withTestDb(async (pool, { platformSchemaName }) => {
    const cases = [
      { workflowType: 'AUTHORING_GENERATION', taskType: 'authoring_design', stage: 'ITEM' },
      { workflowType: '  authoring-generation  ', taskType: 'authoring_design', stage: 'ITEM' },
      { workflowType: 'AUTHORING_GUIDANCE' },
      { workflowType: 'SUBJECT_TUTOR' },
      { workflowType: 'REMEDIATION_TUTOR' },
      { workflowType: 'WORKSHOP_EVALUATION' },
      { workflowType: 'AUTHORING_PREVIEW' },
      { workflowType: 'AUTHORING_DOCUMENT' },
      { workflowType: 'PLATFORM_AI_CONNECTION_PROBE' },
      { workflowType: 'OTHER' },
      { taskType: 'normalize_evidence', stage: 'semantic_evaluation' },
      { workflowType: 'TUTOR_TURN', taskType: 'normalize_evidence', stage: 'semantic_evaluation' },
      { workflowType: 'future_workflow', taskType: 'normalize_evidence', stage: 'RESPONSE' },
      { taskType: 'course_curriculum_catalog_extraction' },
      { taskType: 'contextual_guidance' },
      { taskType: 'authoring_item_assessment' },
      { taskType: 'platform_operation' },
      { taskType: 'socratic_hint' },
      { workflowType: null, taskType: null, stage: null }
    ];

    for (const input of cases) {
      const sql = await pool.query(
        `SELECT "${platformSchemaName}".platform_analytics_feature($1,$2,$3) AS feature`,
        [input.workflowType ?? null, input.taskType ?? null, input.stage ?? null]
      );
      const domain = classifyAiUsageDimensions(input);
      assert.equal(sql.rows[0].feature, domain.feature,
        `desacuerdo SQL/dominio para ${JSON.stringify(input)}`);
    }
  });
});
