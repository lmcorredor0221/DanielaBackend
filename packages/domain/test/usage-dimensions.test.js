import test from 'node:test';
import assert from 'node:assert/strict';
import { AI_USAGE_DIMENSIONS_VERSION, classifyAiUsageDimensions } from '../dist/analytics/usage-dimensions.js';

test('AP-11-02: la dimensión de uso es determinista, versionada y conserva valores desconocidos', () => {
  assert.deepEqual(classifyAiUsageDimensions({ workflowType: 'AUTHORING_GENERATION', taskType: 'authoring_design', stage: 'ITEM' }), {
    version: AI_USAGE_DIMENSIONS_VERSION, feature: 'AUTHORING', classification: 'CLASSIFIED', basis: 'WORKFLOW_TYPE'
  });
  assert.equal(classifyAiUsageDimensions({ workflowType: 'AUTHORING_GUIDANCE' }).feature, 'AUTHORING_HELP');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'SUBJECT_TUTOR' }).feature, 'TUTORING');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'REMEDIATION_TUTOR' }).feature, 'REMEDIATION');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'WORKSHOP_EVALUATION' }).feature, 'EVALUATION');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'AUTHORING_PREVIEW' }).feature, 'TEACHER_TESTS');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'AUTHORING_DOCUMENT' }).feature, 'DOCUMENTS');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'PLATFORM_AI_CONNECTION_PROBE' }).feature, 'PLATFORM_OPERATIONS');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'OTHER' }).feature, 'OTHER');

  assert.equal(classifyAiUsageDimensions({ taskType: 'normalize_evidence', stage: 'semantic_evaluation' }).feature, 'EVALUATION');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'TUTOR_TURN', taskType: 'normalize_evidence', stage: 'semantic_evaluation' }).feature, 'EVALUATION',
    'La dimensión analítica reconoce al evaluador sin cambiar el workflow que determina la cuota.');
  assert.equal(classifyAiUsageDimensions({ workflowType: 'future_workflow', taskType: 'normalize_evidence', stage: 'RESPONSE' }).feature, 'UNCLASSIFIED');
  assert.deepEqual(classifyAiUsageDimensions({ workflowType: null, taskType: null, stage: null }), {
    version: AI_USAGE_DIMENSIONS_VERSION, feature: 'UNCLASSIFIED', classification: 'UNCLASSIFIED', basis: 'NONE'
  });
});
