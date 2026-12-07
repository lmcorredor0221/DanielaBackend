import type { PromptDefinition } from './registry.js';
import type { WorkshopConfigDto } from '@plataforma/contracts';
import { PromptCompiler } from '../authoring/prompt-compiler.js';
import { buildKnowledgeGovernanceClause, resolveKnowledgeMode } from '../knowledge/knowledge-governance.js';

export interface TutorPromptInput {
  title: string;
  config: Partial<WorkshopConfigDto>;
  sectionId?: string;
  workshopId?: string;
  profile?: 'SUBJECT_TUTOR' | 'WORKSHOP_SUPPORT';
}

export const tutorSocraticPrompt: PromptDefinition<TutorPromptInput> = {
  id: 'tutor:socratic_guidance',
  version: '2.0.0',
  description: 'Prompt para tutor adaptativo socrático con prefijo estático cacheable y sufijo dinámico de sesión',
  compileSystemPrompt: (input: TutorPromptInput) => {
    if(input.profile==='SUBJECT_TUTOR') return PromptCompiler.compileLiveTutorPrompt(input.profile,input.config,
      buildKnowledgeGovernanceClause(resolveKnowledgeMode(input.config.knowledgeMode,Boolean(input.config.knowledgeSourceIds?.length)),[]));
    return PromptCompiler.compileTutorPrompt(input.title, input.config);
  },
  deriveCacheKey: (input: TutorPromptInput) => {
    const section = input.sectionId || 'sec';
    const workshop = input.workshopId || 'ws';
    return `tutor_socratic_${input.profile||'WORKSHOP_SUPPORT'}_${section}_${workshop}`;
  }
};
