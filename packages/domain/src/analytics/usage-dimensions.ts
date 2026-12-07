/** Versioned, deterministic feature attribution for AI usage analytics. */
export const AI_USAGE_DIMENSIONS_VERSION = 'ai-usage-dimensions-v1' as const;

export type AiUsageFeature =
  | 'AUTHORING'
  | 'AUTHORING_HELP'
  | 'TUTORING'
  | 'REMEDIATION'
  | 'EVALUATION'
  | 'TEACHER_TESTS'
  | 'DOCUMENTS'
  | 'PLATFORM_OPERATIONS'
  | 'OTHER'
  | 'UNCLASSIFIED';

export interface AiUsageDimensionInput {
  workflowType?: string | null;
  taskType?: string | null;
  stage?: string | null;
}

export interface AiUsageDimensionClassification {
  version: typeof AI_USAGE_DIMENSIONS_VERSION;
  feature: AiUsageFeature;
  classification: 'CLASSIFIED' | 'UNCLASSIFIED';
  basis: 'WORKFLOW_TYPE' | 'TASK_TYPE' | 'STAGE' | 'NONE';
}

const normalize = (value?: string | null) => String(value || '')
  .trim()
  .toUpperCase()
  .replace(/[\s-]+/g, '_');

/**
 * Classifies from structured ledger metadata only. Unknown/missing values stay
 * unclassified; prompts, course names and free-form payloads are never read.
 */
export function classifyAiUsageDimensions(input: AiUsageDimensionInput): AiUsageDimensionClassification {
  const workflow = normalize(input.workflowType);
  const task = normalize(input.taskType);
  const stage = normalize(input.stage);

  const result = (feature: AiUsageFeature, basis: AiUsageDimensionClassification['basis']) => ({
    version: AI_USAGE_DIMENSIONS_VERSION,
    feature,
    classification: feature === 'UNCLASSIFIED' ? 'UNCLASSIFIED' as const : 'CLASSIFIED' as const,
    basis
  });

  // A tutor turn can invoke a separate evaluator. Use its explicit task/stage
  // for analytics, while retaining workflowType for the gateway's quota policy.
  if (['TUTOR_TURN', 'WORKSHOP_SUPPORT', 'SUBJECT_TUTOR'].includes(workflow)
    && ['NORMALIZE_MATH_NOTATION', 'NORMALIZE_EVIDENCE', 'SEMANTIC_EVALUATION'].includes(task)
    && ['MATH_NOTATION_NORMALIZATION', 'SEMANTIC_EVALUATION', 'ANSWER_EVALUATION', 'ANSWER_VERIFICATION'].includes(stage)) {
    return result('EVALUATION', 'STAGE');
  }

  if (['AUTHORING_DOCUMENT', 'ACADEMIC_CURRICULUM_IMPORT', 'DOCUMENT_INGESTION'].includes(workflow)) {
    return result('DOCUMENTS', 'WORKFLOW_TYPE');
  }
  if (['AUTHORING_GUIDANCE', 'AUTHORING_INSTRUCTION'].includes(workflow)) {
    return result('AUTHORING_HELP', 'WORKFLOW_TYPE');
  }
  if (['AUTHORING_PREVIEW', 'TUTOR_PREVIEW', 'TEACHER_PREVIEW'].includes(workflow)) {
    return result('TEACHER_TESTS', 'WORKFLOW_TYPE');
  }
  if (['REMEDIATION_TUTOR', 'REMEDIATION'].includes(workflow)) {
    return result('REMEDIATION', 'WORKFLOW_TYPE');
  }
  if (['WORKSHOP_EVALUATION', 'COMPONENT_REASSESSMENT', 'ANSWER_EVALUATION'].includes(workflow)) {
    return result('EVALUATION', 'WORKFLOW_TYPE');
  }
  if (['SUBJECT_TUTOR', 'WORKSHOP_SUPPORT', 'TUTOR_TURN', 'TUTORING'].includes(workflow)) {
    return result('TUTORING', 'WORKFLOW_TYPE');
  }
  if (['PLATFORM_AI_CONNECTION_PROBE', 'PLATFORM_OPERATION', 'PLATFORM_OPERATIONS'].includes(workflow)) {
    return result('PLATFORM_OPERATIONS', 'WORKFLOW_TYPE');
  }
  if (workflow === 'OTHER') return result('OTHER', 'WORKFLOW_TYPE');
  if (['AUTHORING_GENERATION', 'AUTHORING_REVIEW', 'AUTHORING'].includes(workflow)) {
    return result('AUTHORING', 'WORKFLOW_TYPE');
  }

  // These task names have a unique feature even if older rows lack workflowType.
  if (['COURSE_CURRICULUM_CATALOG_EXTRACTION', 'CURRICULUM_EXTRACTION', 'DOCUMENT_EXTRACTION', 'DOCUMENT_EMBEDDING'].includes(task)) {
    return result('DOCUMENTS', 'TASK_TYPE');
  }
  if (['CONTEXTUAL_GUIDANCE', 'INSTRUCTION_COMPOSITION'].includes(task)) {
    return result('AUTHORING_HELP', 'TASK_TYPE');
  }
  if (['AUTHORING_ITEM_ASSESSMENT', 'ITEM_ASSESSMENT', 'PEDAGOGICAL_WELCOME', 'PEDAGOGICAL_DESIGN_REVIEW'].includes(task)
    || task.startsWith('AUTHORING_')) {
    return result('AUTHORING', 'TASK_TYPE');
  }
  if (['PLATFORM_AI_CONNECTION_PROBE', 'PLATFORM_OPERATION'].includes(task)) {
    return result('PLATFORM_OPERATIONS', 'TASK_TYPE');
  }
  if (['SOCRATIC_GUIDANCE', 'SOCRATIC_HINT', 'HINT_QUALITY_REVIEW'].includes(task)) {
    return result('TUTORING', 'TASK_TYPE');
  }
  if (['NORMALIZE_MATH_NOTATION', 'NORMALIZE_EVIDENCE', 'SEMANTIC_EVALUATION'].includes(task)
    && ['MATH_NOTATION_NORMALIZATION', 'SEMANTIC_EVALUATION', 'ANSWER_EVALUATION', 'ANSWER_VERIFICATION'].includes(stage)) {
    return result('EVALUATION', task === 'SEMANTIC_EVALUATION' ? 'TASK_TYPE' : 'STAGE');
  }

  // Do not guess from a generic task, a stage, or a workflow introduced later.
  return result('UNCLASSIFIED', 'NONE');
}
