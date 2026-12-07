import type { PromptDefinition } from './registry.js';
import { EvaluatorNormalizer, type EvaluatorExtractionPromptInput } from '../evaluator/evaluator-normalizer.js';

export interface EvaluatorPromptParams extends EvaluatorExtractionPromptInput {
  workshopId?: string;
  assignmentId?: string;
}

export const evaluatorForensicPrompt: PromptDefinition<EvaluatorPromptParams> = {
  id: 'evaluator:forensic_extraction',
  version: '1.0.0',
  description: 'Prompt forense para extracción estricta de citas verbatim, afirmaciones y alineación con rúbricas',
  compileSystemPrompt: (input: EvaluatorPromptParams) => {
    return EvaluatorNormalizer.buildForensicExtractionPrompt(input);
  },
  deriveCacheKey: (input: EvaluatorPromptParams) => {
    const ws = input.workshopId || input.assignmentId || 'ws';
    return `eval_forensic_${ws}`;
  }
};
