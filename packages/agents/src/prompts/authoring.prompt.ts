import type { PromptDefinition } from './registry.js';
import { AuthoringAgent, type ParsedDocumentInput } from '../authoring/authoring.agent.js';

export interface AuthoringExtractionPromptInput extends ParsedDocumentInput {
  tenantId?: string;
  sourceId?: string;
}

export const authoringCurriculumPrompt: PromptDefinition<AuthoringExtractionPromptInput> = {
  id: 'authoring:curriculum_extraction',
  version: '1.0.0',
  description: 'Prompt para extracción estructurada de talleres pedagógicos a partir de sílabos o documentos curriculares',
  compileSystemPrompt: (input: AuthoringExtractionPromptInput) => {
    return AuthoringAgent.buildCurriculumExtractionPrompt(input);
  },
  deriveCacheKey: (input: AuthoringExtractionPromptInput) => {
    const tenant = input.tenantId || 'global';
    const source = input.sourceId || input.fileName || 'doc';
    return `authoring_curr_${tenant}_${source}`;
  }
};
