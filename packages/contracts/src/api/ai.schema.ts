import { z } from 'zod';

export const AiInfoSchema = {};

export const AiConfigSchema = {};

export const AiPutConfigSchema = {
  body: z.object({
    provider: z.string().optional(),
    model: z.string().optional(),
    apiKey: z.string().optional(),
    maxTokens: z.number().optional(),
    temperature: z.number().optional()
  })
};

export const AiTestConnectionSchema = {
  body: z.object({
    provider: z.string().optional(),
    apiKey: z.string().optional()
  }).optional()
};

export const AiCompleteSchema = {
  body: z.object({
    prompt: z.string().optional(),
    messages: z.array(z.record(z.any())).optional(),
    temperature: z.number().optional()
  })
};

export const AiEvaluateSchema = {
  body: z.object({
    criteria: z.array(z.record(z.any())).optional(),
    studentEvidence: z.record(z.any()).optional()
  })
};
