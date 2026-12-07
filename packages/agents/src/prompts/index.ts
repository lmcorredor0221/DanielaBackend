import { PromptRegistry } from './registry.js';
import { authoringCurriculumPrompt } from './authoring.prompt.js';
import { tutorSocraticPrompt } from './tutor.prompt.js';
import { evaluatorForensicPrompt } from './evaluator.prompt.js';
import { courseCurriculumExtractionPrompt } from './course-curriculum.prompt.js';
import { authoringGuidancePrompt } from './authoring-guidance.prompt.js';

// Auto-registro de prompts iniciales con id y versión
PromptRegistry.register(authoringCurriculumPrompt);
PromptRegistry.register(tutorSocraticPrompt);
PromptRegistry.register(evaluatorForensicPrompt);
PromptRegistry.register(courseCurriculumExtractionPrompt);
PromptRegistry.register(authoringGuidancePrompt);

export * from './registry.js';
export * from './authoring.prompt.js';
export * from './tutor.prompt.js';
export * from './evaluator.prompt.js';
export * from './course-curriculum.prompt.js';
export * from './authoring-guidance.prompt.js';
